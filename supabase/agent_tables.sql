-- Tables for the WhatsApp agent's "Agent" screen inside Upkaran. Run ONCE in the Upkaran Supabase project:
-- SQL Editor -> New query -> paste this whole file -> Run.  (Safe to run twice.)
-- The agent (running on your Mac, using the service key) WRITES these; the app (signed in as you) READS them.
-- None of them is in the Realtime publication, so they add no live-sync traffic.

-- Everything the agent did, saw or decided (one row per line of its local outbox.jsonl)
create table if not exists public.agent_events (
  id         bigint generated always as identity primary key,
  user_id    uuid        not null references auth.users (id) on delete cascade,
  line       int,                                   -- line number in the agent's local outbox: makes re-uploads harmless
  at         timestamptz not null default now(),
  type       text        not null,                  -- message | decision | escalation | promise | send-failed | draft-rejected | auto-paused | mode-change
  kind       text, mode text, status text, dir text,
  party_id   text, name text, phone text,
  text       text, intent text, note text,
  done       boolean     not null default false,    -- for escalations: marked handled in the app
  data       jsonb,
  unique (user_id, line)
);
create index if not exists agent_events_user_at on public.agent_events (user_id, at desc);
create index if not exists agent_events_open_esc on public.agent_events (user_id) where type = 'escalation' and done = false;

-- Promises customers made ("kal dunga") waiting to be added to the Follow-ups screen
create table if not exists public.agent_notes (
  id             bigint generated always as identity primary key,
  user_id        uuid not null references auth.users (id) on delete cascade,
  line           int,
  at             timestamptz not null default now(),
  party_id       text, name text, response text,
  follow_up_date date,
  status         text not null default 'new',        -- new | imported | dismissed
  unique (user_id, line)
);
create index if not exists agent_notes_user_status on public.agent_notes (user_id, status);

-- One row: the agent's heartbeat (written by the agent) and the pause/resume command (written by the app)
create table if not exists public.agent_control (
  user_id      uuid primary key references auth.users (id) on delete cascade,
  command      text,                                  -- 'pause' | 'resume' | null
  command_at   timestamptz,
  heartbeat    jsonb,
  heartbeat_at timestamptz
);

alter table public.agent_events  enable row level security;
alter table public.agent_notes   enable row level security;
alter table public.agent_control enable row level security;

drop policy if exists "own agent events" on public.agent_events;
create policy "own agent events"  on public.agent_events  for all to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "own agent notes" on public.agent_notes;
create policy "own agent notes"   on public.agent_notes   for all to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "own agent control" on public.agent_control;
create policy "own agent control" on public.agent_control for all to authenticated using (auth.uid() = user_id) with check (auth.uid() = user_id);

grant select, insert, update, delete on public.agent_events, public.agent_notes, public.agent_control to authenticated;
grant all on public.agent_events, public.agent_notes, public.agent_control to service_role;
grant usage, select on all sequences in schema public to authenticated, service_role;

-- Settings edited on the app's Agent screen (limits, hours, keyword reply rules, instructions). Safe to run again.
alter table public.agent_control add column if not exists settings    jsonb;
alter table public.agent_control add column if not exists settings_at timestamptz;
