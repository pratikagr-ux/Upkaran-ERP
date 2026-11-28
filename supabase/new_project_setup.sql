-- ONE-TIME SETUP for a brand-new Supabase project that will run Upkaran ERP.
-- Paste this whole file into: Supabase dashboard -> SQL Editor -> New query -> Run.
-- (It is safe to run twice; every statement checks before creating.)

-- 1. The table the app syncs into -------------------------------------------------------------
create table if not exists public.kv_store (
  user_id    uuid        not null references auth.users (id) on delete cascade,
  key        text        not null,
  value      jsonb,
  updated_at timestamptz not null default now(),
  origin_id  text,
  primary key (user_id, key)
);

-- 2. Row-level security: each signed-in user can only see and change their own rows -----------
-- (the grants make the table reachable through the API; the policies below then limit WHICH rows)
grant usage on schema public to anon, authenticated;
grant select, insert, update, delete on public.kv_store to authenticated;

alter table public.kv_store enable row level security;

drop policy if exists "kv_store_select_own" on public.kv_store;
create policy "kv_store_select_own" on public.kv_store
  for select to authenticated using (auth.uid() = user_id);

drop policy if exists "kv_store_insert_own" on public.kv_store;
create policy "kv_store_insert_own" on public.kv_store
  for insert to authenticated with check (auth.uid() = user_id);

drop policy if exists "kv_store_update_own" on public.kv_store;
create policy "kv_store_update_own" on public.kv_store
  for update to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "kv_store_delete_own" on public.kv_store;
create policy "kv_store_delete_own" on public.kv_store
  for delete to authenticated using (auth.uid() = user_id);

-- 3. Live updates between your devices (Realtime) ----------------------------------------------
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'kv_store'
  ) then
    alter publication supabase_realtime add table public.kv_store;
  end if;
end $$;

-- 4. Catalogue photos bucket (public read; only signed-in users can add/remove) ----------------
insert into storage.buckets (id, name, public)
values ('item-photos', 'item-photos', true)
on conflict (id) do nothing;

drop policy if exists "item_photos_insert" on storage.objects;
create policy "item_photos_insert" on storage.objects
  for insert to authenticated with check (bucket_id = 'item-photos');

drop policy if exists "item_photos_delete" on storage.objects;
create policy "item_photos_delete" on storage.objects
  for delete to authenticated using (bucket_id = 'item-photos');

-- 5. Safety guard: the database refuses a save that would remove records unless it is a
--    deliberate deletion (same rule as kv_store_guard.sql) --------------------------------------
create or replace function public.kv_store_protect_records()
returns trigger
language plpgsql
as $$
declare
  lost integer;
begin
  begin
    if new.key like 'data:%'
       and jsonb_typeof(old.value) = 'array'
       and jsonb_typeof(new.value) = 'array'
       and jsonb_array_length(old.value) >= 5
       and coalesce(new.origin_id, '') not like 'del:%' then

      select count(*) into lost
      from (
        select o ->> 'id' as id from jsonb_array_elements(old.value) o
          where jsonb_typeof(o) = 'object' and (o ->> 'id') is not null
        except
        select n ->> 'id' from jsonb_array_elements(new.value) n
          where jsonb_typeof(n) = 'object' and (n ->> 'id') is not null
      ) t;

      if lost > 0 then
        raise exception 'kv_store: refusing to save % — it would remove % existing record(s). This looks like an out-of-date copy of the app; reload it.', new.key, lost
          using errcode = 'P0001';
      end if;
    end if;
  exception
    when sqlstate 'P0001' then
      raise;
    when others then
      return new;
  end;
  return new;
end;
$$;

drop trigger if exists kv_store_protect on public.kv_store;
create trigger kv_store_protect
  before update on public.kv_store
  for each row execute function public.kv_store_protect_records();
