-- Bison Lead Gen (Lot Pipeline): database setup.
-- Safe to run again: every statement checks before it creates.
-- Everything is prefixed "lg" so it never touches the Job Tracker (jt_) or BuildTrack tables.

-- 1. One row per lot on the Lots tab of "Lot Pipeline – East of Davidson".
--    data = the lot's numbers and notes as Ethos wrote them in the sheet.
--    mark = y (favorite) / x (pass) / q (RealTracs lookup) / '' (none).
--    mark_pending = marked in the app but not yet written to column A of the sheet.
create table if not exists public.lg_lots (
  id            text        primary key,
  data          jsonb       not null default '{}'::jsonb,
  mark          text        not null default '' check (mark in ('', 'y', 'x', 'q')),
  mark_pending  boolean     not null default false,
  mark_by       uuid,
  mark_at       timestamptz,
  on_sheet      boolean     not null default true,
  sheet_row     integer,
  first_synced  timestamptz not null default now(),
  synced_at     timestamptz not null default now()
);
create index if not exists lg_lots_on_sheet_idx on public.lg_lots (on_sheet);

-- 2. Sync status and tab counts (one row, id = 'meta').
create table if not exists public.lg_meta (
  id          text        primary key,
  data        jsonb       not null default '{}'::jsonb,
  updated_at  timestamptz not null default now()
);

-- 3. Who marked what, and when.
create table if not exists public.lg_mark_log (
  id      bigint generated always as identity primary key,
  lot_id  text        not null,
  mark    text        not null,
  by_user uuid        default auth.uid(),
  at      timestamptz not null default now()
);

-- 4. Only signed-in users flagged for Lead Gen can see lots.
--    (The Job Tracker team login and BuildTrack logins don't have the flag, so they see nothing.)
create or replace function public.lg_allowed() returns boolean
language sql stable as $$
  select coalesce((auth.jwt() -> 'app_metadata' ->> 'lg')::boolean, false)
$$;

alter table public.lg_lots     enable row level security;
alter table public.lg_meta     enable row level security;
alter table public.lg_mark_log enable row level security;

drop policy if exists lg_lots_read on public.lg_lots;
create policy lg_lots_read on public.lg_lots for select to authenticated using (public.lg_allowed());
drop policy if exists lg_meta_read on public.lg_meta;
create policy lg_meta_read on public.lg_meta for select to authenticated using (public.lg_allowed());
drop policy if exists lg_log_read on public.lg_mark_log;
create policy lg_log_read on public.lg_mark_log for select to authenticated using (public.lg_allowed());
-- No insert/update/delete policies: people change marks only through lg_set_mark below,
-- and only the sync function (server side) writes lot data.

-- 5. Mark a lot from the app. The sync function then writes the mark to column A of the sheet.
create or replace function public.lg_set_mark(p_id text, p_mark text) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.lg_allowed() then raise exception 'not allowed' using errcode = '42501'; end if;
  if coalesce(p_mark, '') not in ('', 'y', 'x', 'q') then raise exception 'bad mark'; end if;
  update public.lg_lots
     set mark = coalesce(p_mark, ''), mark_pending = true, mark_by = auth.uid(), mark_at = now()
   where id = p_id and on_sheet;
  if not found then raise exception 'lot not found'; end if;
  insert into public.lg_mark_log (lot_id, mark) values (p_id, coalesce(p_mark, ''));
end $$;
revoke all on function public.lg_set_mark(text, text) from public, anon;
grant execute on function public.lg_set_mark(text, text) to authenticated;

-- 6. Live updates: when Allen marks a lot, James sees it right away (and the other way round).
alter table public.lg_lots replica identity full;
do $$ begin
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'lg_lots') then
    alter publication supabase_realtime add table public.lg_lots;
  end if;
end $$;
