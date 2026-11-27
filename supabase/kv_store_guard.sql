-- OPTIONAL but recommended: a database-side guard for the kv_store table.
--
-- Why: the app now merges saves safely, but a browser tab or phone that is still running an OLD
-- copy of the app can still overwrite a whole list with an out-of-date one (that is how sales
-- and a purchase were lost). This rule makes the DATABASE refuse any update of a `data:*` list
-- that would remove records, unless the app marked it as a deliberate deletion (the app tags
-- those saves with an origin_id starting "del:"). Old copies of the app never add that tag, so
-- their stale overwrites are rejected instead of destroying data.
--
-- How to apply: Supabase dashboard → SQL Editor → paste this whole file → Run. (Once.)
-- How to undo:  drop trigger kv_store_protect on public.kv_store;
--
-- Safe by design: any unexpected error inside the check lets the save through (it never blocks
-- the app because of a bug in the check itself), and it only looks at lists of records with ids.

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
      raise;                      -- our own refusal: let it through to the client
    when others then
      return new;                 -- any other problem inside the check: fail open
  end;
  return new;
end;
$$;

drop trigger if exists kv_store_protect on public.kv_store;
create trigger kv_store_protect
  before update on public.kv_store
  for each row execute function public.kv_store_protect_records();
