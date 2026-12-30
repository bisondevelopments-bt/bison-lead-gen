-- needs-hub-version: 2026121801   (crew and sales_rep roles, hub_log_action; deploy waits for the Job Tracker to deliver it)
-- Bison Lead Gen: database setup.
-- Safe to run again: every statement checks before it creates or replaces.
-- Everything is prefixed "lg" so it never touches the Job Tracker (jt_) or BuildTrack tables.
-- The one exception is lg_under_contract(), which adds the lot to the hub's shared jobs table.
--
-- One leads table for all three kinds of deal:
--   kind = 'lot'          doublewide and site-built share one list; each lot is underwritten both ways (dw / sb)
--   kind = 'development'  large tracts to cut into lots; a lot cut from one points back to it (parent_id)
--
-- status: active (on the Lots tab) · set_aside (Under ¼ acre, DeKalb paused) · passed · dropped
--         · under_contract (set in the app; the sync never changes it) · closed (bought; leaves the side rail)
--         · off_market (gone from every tab)


create table if not exists public.lg_leads (
  id             text        primary key,
  kind           text        not null default 'lot' check (kind in ('lot', 'development')),
  status         text        not null default 'active'
                 check (status in ('active', 'set_aside', 'passed', 'dropped', 'under_contract', 'closed', 'off_market')),
  status_note    text,                      -- why it was passed, dropped or set aside
  fit            text        not null default 'both' check (fit in ('both', 'doublewide', 'site_built', 'none')),
  address        text        not null,
  county         text,
  acres          numeric,
  price          numeric,
  listing_url    text,
  realtracs_url  text,
  mls            text,
  office         text,
  first_seen     date,
  dom            integer,
  demand         text,
  flagged        boolean     not null default false,   -- restrictions, HOA or thin comps to check before offering
  dw_profit      numeric,                  -- doublewide: Ethos's numbers
  dw_adj         numeric,
  dw_margin      numeric,
  sb_profit      numeric,                  -- site-built: once those numbers are agreed
  best_profit    numeric,                  -- the better of the two, for sorting (kept by lg_touch)
  dev_lots       integer,                  -- development: lots the tract should yield
  dev_per_lot    numeric,                  -- development: land cost per lot
  dw             jsonb       not null default '{}'::jsonb,
  sb             jsonb       not null default '{}'::jsonb,
  dev            jsonb       not null default '{}'::jsonb,
  info           jsonb       not null default '{}'::jsonb,
  search         text,                     -- address, county, MLS #, office, subdivision, lower case (kept by lg_touch)
  mark           text        not null default '' check (mark in ('', 'y', 'x', 'q')),
  mark_pending   boolean     not null default false,   -- marked in the app, not yet written to column A
  mark_by        uuid,
  mark_at        timestamptz,
  parent_id      text        references public.lg_leads (id) on delete set null,
  job_id         text,                     -- the hub job, once under contract
  contract       jsonb,                    -- numbers frozen at contract
  contract_at    timestamptz,
  contract_by    uuid,
  closed_at      date,
  sheet_tab      text,
  sheet_row      integer,
  seen_at        timestamptz,              -- last time a sync found it on the sheet
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);
create index if not exists lg_leads_list_idx    on public.lg_leads (kind, status, best_profit desc nulls last);
create index if not exists lg_leads_county_idx  on public.lg_leads (county);
create index if not exists lg_leads_mark_idx    on public.lg_leads (mark) where mark <> '';
create index if not exists lg_leads_pending_idx on public.lg_leads (mark_pending) where mark_pending;
-- Fast "contains" search on address, MLS #, subdivision, office.
do $$ begin
  create extension if not exists pg_trgm;
  create index if not exists lg_leads_search_idx on public.lg_leads using gin (search gin_trgm_ops);
exception when others then raise notice 'pg_trgm not available; search still works, just without the index';
end $$;

-- Price changes, so a lot whose price drops is easy to spot.
create table if not exists public.lg_price_history (
  id       bigint generated always as identity primary key,
  lead_id  text        not null references public.lg_leads (id) on delete cascade,
  price    numeric,
  at       timestamptz not null default now()
);
create index if not exists lg_price_history_lead_idx on public.lg_price_history (lead_id, at desc);

-- Who did what in Lead Gen (marks, contracts, developments added) is in the hub's activity_log (app 'lot-pipeline').

create table if not exists public.lg_meta (
  id          text        primary key,
  data        jsonb       not null default '{}'::jsonb,
  updated_at  timestamptz not null default now()
);

-------------------------------------------------------------------------------
-- Stamps and price history
-------------------------------------------------------------------------------
-- (Plain columns kept by a trigger rather than generated columns, which live updates can't carry.)
create or replace function public.lg_touch() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  new.best_profit := greatest(new.dw_profit, new.sb_profit);
  new.search := lower(new.address || ' ' || coalesce(new.county, '') || ' ' || coalesce(new.mls, '') || ' ' ||
                      coalesce(new.office, '') || ' ' || coalesce(new.info ->> 'sub', ''));
  return new;
end $$;
drop trigger if exists lg_leads_touch on public.lg_leads;
create trigger lg_leads_touch before insert or update on public.lg_leads for each row execute function public.lg_touch();

create or replace function public.lg_track_price() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.price is not null and (tg_op = 'INSERT' or new.price is distinct from old.price) then
    insert into public.lg_price_history (lead_id, price) values (new.id, new.price);
  end if;
  return null;
end $$;
drop trigger if exists lg_leads_price on public.lg_leads;
create trigger lg_leads_price after insert or update of price on public.lg_leads for each row execute function public.lg_track_price();

-------------------------------------------------------------------------------
-- Who may see leads (Dec 18: decided by the hub's People page, like the Job Tracker and BuildTrack):
--   people.role = 'admin' (Operations) or 'sales_rep', with an active row on the team list.
--   Until it is turned off, the shared Lead Gen login (app_metadata.lg = true, no lg_role) still works too.
-------------------------------------------------------------------------------
-- The signed-in person's role on the team list, sales reps included (the hub's my_role() hides sales reps from the other apps).
create or replace function public.lg_person_role() returns text
language plpgsql stable security definer set search_path = public as $$
declare r text;
begin
  if to_regclass('public.people') is null then return null; end if;
  execute 'select role from public.people where auth_user_id = auth.uid() and active limit 1' into r;
  return r;
end $$;
revoke all on function public.lg_person_role() from public, anon;
grant execute on function public.lg_person_role() to authenticated;

create or replace function public.lg_allowed() returns boolean
language plpgsql stable security definer set search_path = public as $$
begin
  if public.lg_person_role() in ('admin', 'sales_rep') then return true; end if;
  -- shared Lead Gen login (remove once everyone has their own sign-in)
  if coalesce((auth.jwt() -> 'app_metadata' ->> 'lg')::boolean, false)
     and coalesce(auth.jwt() -> 'app_metadata' ->> 'lg_role', '') = '' then return true; end if;
  return false;
end $$;

-- Sales reps made before Dec 18 lived only on their sign-in (app_metadata.lg_role = 'sales_rep'); put them on the team list.
do $$
begin
  if to_regclass('public.people') is null then return; end if;
  insert into public.people (auth_user_id, name, email, role, active)
  select u.id,
         coalesce(nullif(u.raw_app_meta_data ->> 'name', ''), nullif(u.raw_user_meta_data ->> 'name', ''), u.email),
         lower(u.email), 'sales_rep', coalesce((u.raw_app_meta_data ->> 'lg')::boolean, false)
    from auth.users u
   where u.raw_app_meta_data ->> 'lg_role' = 'sales_rep'
     and not exists (select 1 from public.people p where p.auth_user_id = u.id or lower(p.email) = lower(u.email));
end $$;

do $$
declare t text; p record;
begin
  foreach t in array array['lg_leads', 'lg_price_history', 'lg_meta'] loop
    execute format('alter table public.%I enable row level security', t);
    for p in select policyname from pg_policies where schemaname = 'public' and tablename = t loop
      execute format('drop policy %I on public.%I', p.policyname, t);
    end loop;
    execute format('create policy %I on public.%I for select to authenticated using (public.lg_allowed())', t || '_read', t);
  end loop;
end $$;
-- No insert/update/delete rules: people change leads only through the functions below,
-- and only the sync function (server side) writes what comes from the sheet.

-------------------------------------------------------------------------------
-- Marks: y favorite · x pass · q RealTracs lookup. Lots on the Lots tab are written back to column A by the sync.
-------------------------------------------------------------------------------
create or replace function public.lg_set_mark(p_id text, p_mark text) returns void
language plpgsql security definer set search_path = public as $$
declare l public.lg_leads;
begin
  if not public.lg_allowed() then raise exception 'not allowed' using errcode = '42501'; end if;
  if coalesce(p_mark, '') not in ('', 'y', 'x', 'q') then raise exception 'bad mark'; end if;
  select * into l from public.lg_leads where id = p_id;
  if not found or l.status not in ('active', 'set_aside') then raise exception 'This lead can''t be marked right now'; end if;
  update public.lg_leads
     set mark = coalesce(p_mark, ''), mark_by = auth.uid(), mark_at = now(),
         mark_pending = (l.kind = 'lot' and l.sheet_tab is not null)
   where id = p_id;
  perform public.hub_log_action('lg_leads', p_id, 'mark', jsonb_build_object('mark', coalesce(p_mark, '')));
end $$;

-------------------------------------------------------------------------------
-- Developments: added in the app until a search fills them in. The screen is land cost per lot.
-- Lots per acre: 2.5 on sewer, 1 on septic, on the acres left after roads and drainage (25% by default).
-------------------------------------------------------------------------------
create or replace function public.lg_save_development(p jsonb) returns text
language plpgsql security definer set search_path = public as $$
declare
  v_addr  text := nullif(trim(p ->> 'address'), '');
  v_id    text := coalesce(nullif(p ->> 'id', ''), 'dev-' || trim(both '-' from regexp_replace(lower(coalesce(v_addr, '')), '[^a-z0-9]+', '-', 'g')));
  v_ac    numeric := nullif(p ->> 'acres', '')::numeric;
  v_pr    numeric := nullif(p ->> 'price', '')::numeric;
  v_sewer boolean := coalesce((p ->> 'sewer')::boolean, false);
  v_keep  numeric := coalesce(nullif(p ->> 'set_aside_pct', '')::numeric, 25);
  v_lpa   numeric := coalesce(nullif(p ->> 'lots_per_acre', '')::numeric, case when v_sewer then 2.5 else 1 end);
  v_lots  integer;
begin
  if not public.lg_allowed() then raise exception 'not allowed' using errcode = '42501'; end if;
  if v_addr is null then raise exception 'Add the address or a name for the tract'; end if;
  if v_ac is null or v_ac <= 0 then raise exception 'Add the acreage'; end if;
  v_lots := floor(v_ac * (1 - v_keep / 100) * v_lpa);
  insert into public.lg_leads as d (id, kind, status, address, county, acres, price, listing_url, dev_lots, dev_per_lot, dev, info)
  values (v_id, 'development', 'active', v_addr, nullif(p ->> 'county', ''), v_ac, v_pr, nullif(p ->> 'listing_url', ''),
          v_lots, case when v_lots > 0 and v_pr is not null then round(v_pr / v_lots) end,
          jsonb_build_object('sewer', v_sewer, 'set_aside_pct', v_keep, 'lots_per_acre', v_lpa,
                             'water', nullif(p ->> 'water', ''), 'zoning', nullif(p ->> 'zoning', ''), 'flood', nullif(p ->> 'flood', '')),
          jsonb_build_object('notes', nullif(p ->> 'notes', '')))
  on conflict (id) do update set
    address = excluded.address, county = excluded.county, acres = excluded.acres, price = excluded.price,
    listing_url = excluded.listing_url, dev_lots = excluded.dev_lots, dev_per_lot = excluded.dev_per_lot,
    dev = excluded.dev, info = d.info || excluded.info
  where d.kind = 'development';
  perform public.hub_log_action('lg_leads', v_id, 'save_development', p);
  return v_id;
end $$;

-------------------------------------------------------------------------------
-- Under contract: the lot becomes a job in the hub's shared jobs table (stage under_contract),
-- so it shows up in the PM pipeline. Its underwriting is frozen on the lead as the starting budget.
-------------------------------------------------------------------------------
create or replace function public.lg_under_contract(p_id text, p_contract date, p_closing date, p_home text) returns text
language plpgsql security definer set search_path = public as $$
declare
  l public.lg_leads; v_job text; m text[];
  v_home text := case when p_home in ('site', 'site_built') then 'site' else 'mfg' end;  -- the hub's values: site / mfg (Dec 18: was 'manufactured', which the Job Tracker didn't recognize)
begin
  if not public.lg_allowed() then raise exception 'not allowed' using errcode = '42501'; end if;
  select * into l from public.lg_leads where id = p_id for update;
  if not found then raise exception 'lead not found'; end if;
  if l.status = 'under_contract' then return l.job_id; end if;
  if to_regclass('public.jobs') is null then raise exception 'The hub''s jobs table isn''t set up yet'; end if;
  -- "100 Test Rd, Baxter, TN 38544" -> street, city, state, zip
  m := regexp_match(l.address, '^\s*([^,]+?)\s*,\s*([^,]+?)\s*,\s*([A-Za-z]{2})\s*(\d{5})?');
  -- its deal page may have made the home already
  select x.job_id into v_job from public.lg_deal_jobs x join public.jobs j on j.id = x.job_id where x.deal_key = public.lg_norm(l.address);
  if v_job is null then
    insert into public.jobs (stage, name, street, city, state, zip, county, home_type, contract_date, closing_date)
    values ('under_contract', coalesce(m[1], l.address), coalesce(m[1], l.address), m[2], upper(m[3]), m[4],
            l.county, v_home, coalesce(p_contract, current_date), p_closing)
    returning id into v_job;
    perform public.lg_job_todos(v_job);
    insert into public.lg_deal_jobs (deal_key, job_id) values (public.lg_norm(l.address), v_job) on conflict (deal_key) do update set job_id = excluded.job_id;
  end if;
  update public.lg_leads set
    status = 'under_contract', job_id = v_job, contract_at = now(), contract_by = auth.uid(), mark_pending = false,
    contract = jsonb_build_object('home', v_home, 'price', l.price, 'acres', l.acres, 'contract_date', coalesce(p_contract, current_date),
                                  'closing_date', p_closing, 'dw', l.dw, 'dw_profit', l.dw_profit, 'dw_margin', l.dw_margin,
                                  'sb', l.sb, 'sb_profit', l.sb_profit, 'frozen_at', now())
  where id = p_id;
  perform public.hub_log_action('lg_leads', p_id, 'under_contract', jsonb_build_object('job_id', v_job, 'home', v_home, 'contract_date', p_contract, 'closing_date', p_closing));
  return v_job;
end $$;

-- Closed: the lot is bought. It leaves the side rail's Under contract list and moves to Closed.
-- Happens when someone marks it closed here, or by itself once the Job Tracker moves the job past under contract.
create or replace function public.lg_mark_closed(p_id text, p_date date) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.lg_allowed() then raise exception 'not allowed' using errcode = '42501'; end if;
  update public.lg_leads set status = 'closed', closed_at = coalesce(p_date, current_date)
   where id = p_id and status = 'under_contract';
  if not found then raise exception 'Only a lead under contract can be closed'; end if;
  perform public.hub_log_action('lg_leads', p_id, 'closed', jsonb_build_object('date', coalesce(p_date, current_date)));
end $$;

create or replace function public.lg_close_finished() returns integer
language plpgsql security definer set search_path = public as $$
declare n integer := 0;
begin
  if to_regclass('public.jobs') is null then return 0; end if;
  update public.lg_leads l set status = 'closed', closed_at = coalesce(j.closing_date, current_date)
    from public.jobs j
   where l.status = 'under_contract' and l.job_id = j.id and j.stage not in ('lead', 'under_contract');
  get diagnostics n = row_count;
  return n;
end $$;

-------------------------------------------------------------------------------
-- Counts for the side rail and the tiles, in one call (the list itself loads 100 at a time).
-------------------------------------------------------------------------------
create or replace function public.lg_counts() returns jsonb
language sql stable security invoker set search_path = public as $$
  with a as (select * from public.lg_leads where kind = 'lot' and status = 'active'),
  top as (select address, dw_profit from a where dw_profit is not null order by dw_profit desc limit 1)
  select jsonb_build_object(
    'views', jsonb_build_object(
      'all',      (select count(*) from a where mark <> 'x'),   -- lots marked to pass leave All lots
      'fav',      (select count(*) from a where mark = 'y'),
      'hot',      (select count(*) from a where demand ilike 'hot%'),
      'comps',    (select count(*) from a where dw_profit is not null),
      'clean',    (select count(*) from a where not flagged),
      'nocomps',  (select count(*) from a where dw_profit is null),
      'q',        (select count(*) from a where mark = 'q'),
      'x',        (select count(*) from a where mark = 'x'),
      'sb',       (select count(*) from public.lg_leads where kind = 'lot' and fit = 'site_built' and status in ('active', 'dropped')),
      'set_aside',(select count(*) from public.lg_leads where kind = 'lot' and status = 'set_aside'),
      'passed',   (select count(*) from public.lg_leads where kind = 'lot' and status = 'passed'),
      'dropped',  (select count(*) from public.lg_leads where kind = 'lot' and status = 'dropped'),
      'uc',       (select count(*) from public.lg_leads where status = 'under_contract'),
      'closed',   (select count(*) from public.lg_leads where status = 'closed'),
      'gone',     (select count(*) from public.lg_leads where kind = 'lot' and status = 'off_market'),
      'dev',      (select count(*) from public.lg_leads where kind = 'development' and status = 'active')),
    'counties', coalesce((select jsonb_object_agg(county, n) from (select county, count(*) n from a where county is not null group by county) c), '{}'::jsonb),
    'over50',   (select count(*) from a where dw_profit >= 50000),
    -- Each deal under contract, soonest closing first. Closed deals drop off this list.
    'deals',    coalesce((select jsonb_agg(jsonb_build_object('id', id, 'address', address, 'closing', contract ->> 'closing_date')
                                   order by contract ->> 'closing_date' nulls last, address)
                          from public.lg_leads where status = 'under_contract'), '[]'::jsonb),
    'top',      (select to_jsonb(top) from top))
$$;

-------------------------------------------------------------------------------
-- The sync's write: one call per batch. Keeps what the app owns (under contract, marks not yet written).
-- Only the sync function (service key) may call it.
-------------------------------------------------------------------------------
create or replace function public.lg_sync_upsert(p_rows jsonb, p_seen timestamptz) returns integer
language plpgsql security definer set search_path = public as $$
declare n integer;
begin
  insert into public.lg_leads as d (id, kind, status, status_note, fit, address, county, acres, price, listing_url, realtracs_url,
       mls, office, first_seen, dom, demand, flagged, dw_profit, dw_adj, dw_margin, dw, info, mark, sheet_tab, sheet_row, seen_at)
  select r.id, 'lot', r.status, r.status_note, coalesce(r.fit, 'both'), r.address, r.county, r.acres, r.price, r.listing_url, r.realtracs_url,
       r.mls, r.office, r.first_seen, r.dom, r.demand, coalesce(r.flagged, false), r.dw_profit, r.dw_adj, r.dw_margin,
       coalesce(r.dw, '{}'::jsonb), coalesce(r.info, '{}'::jsonb), coalesce(r.mark, ''), r.sheet_tab, r.sheet_row, p_seen
  from jsonb_to_recordset(p_rows) as r(id text, status text, status_note text, fit text, address text, county text, acres numeric,
       price numeric, listing_url text, realtracs_url text, mls text, office text, first_seen date, dom integer, demand text,
       flagged boolean, dw_profit numeric, dw_adj numeric, dw_margin numeric, dw jsonb, info jsonb, mark text, sheet_tab text, sheet_row integer)
  on conflict (id) do update set
    status        = case when d.status = 'under_contract' then d.status else excluded.status end,
    status_note   = excluded.status_note,
    fit           = excluded.fit,
    address       = excluded.address,
    county        = excluded.county,
    acres         = excluded.acres,
    price         = coalesce(excluded.price, d.price),
    listing_url   = coalesce(excluded.listing_url, d.listing_url),
    realtracs_url = coalesce(excluded.realtracs_url, d.realtracs_url),
    mls           = coalesce(excluded.mls, d.mls),
    office        = coalesce(excluded.office, d.office),
    first_seen    = coalesce(d.first_seen, excluded.first_seen),
    dom           = excluded.dom,
    demand        = excluded.demand,
    flagged       = excluded.flagged,
    dw_profit     = excluded.dw_profit,
    dw_adj        = excluded.dw_adj,
    dw_margin     = excluded.dw_margin,
    dw            = case when excluded.dw = '{}'::jsonb then d.dw else excluded.dw end,
    info          = d.info || excluded.info,
    mark          = case when d.mark_pending then d.mark else excluded.mark end,
    sheet_tab     = excluded.sheet_tab,
    sheet_row     = excluded.sheet_row,
    seen_at       = p_seen
  where d.kind = 'lot';
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.lg_sync_upsert(jsonb, timestamptz) from public, anon, authenticated;
grant execute on function public.lg_sync_upsert(jsonb, timestamptz) to service_role;
revoke all on function public.lg_set_mark(text, text) from public, anon;
revoke all on function public.lg_save_development(jsonb) from public, anon;
revoke all on function public.lg_under_contract(text, date, date, text) from public, anon;
revoke all on function public.lg_mark_closed(text, date) from public, anon;
revoke all on function public.lg_close_finished() from public, anon, authenticated;
grant execute on function public.lg_close_finished() to service_role;
grant execute on function public.lg_mark_closed(text, date) to authenticated;
grant execute on function public.lg_set_mark(text, text) to authenticated;
grant execute on function public.lg_save_development(jsonb) to authenticated;
grant execute on function public.lg_under_contract(text, date, date, text) to authenticated;
grant execute on function public.lg_counts() to authenticated;

-------------------------------------------------------------------------------
-- Live updates: when Allen marks a lead, James sees it right away.
-------------------------------------------------------------------------------
alter table public.lg_leads replica identity full;
do $$ begin
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'lg_leads') then
    alter publication supabase_realtime add table public.lg_leads;
  end if;
end $$;

-- The first version's tables (never went live).
drop table if exists public.lg_lots;
drop table if exists public.lg_mark_log;

-------------------------------------------------------------------------------
-- The app's own records (Dec 10): deals, offers, the dashboard, starred order, ★/✕ per tab,
-- email finds. One row per record, keyed "collection/id", the same shape the app used inside Claude.
-------------------------------------------------------------------------------
create table if not exists public.lg_docs (
  coll        text        not null,
  id          text        not null,
  data        jsonb       not null default '{}'::jsonb,
  updated_at  timestamptz not null default now(),
  updated_by  uuid        default auth.uid(),
  primary key (coll, id)
);
alter table public.lg_docs enable row level security;
do $$ declare p record; begin
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'lg_docs' loop
    execute format('drop policy %I on public.lg_docs', p.policyname);
  end loop;
end $$;
create policy lg_docs_read   on public.lg_docs for select to authenticated using (public.lg_allowed());
create policy lg_docs_insert on public.lg_docs for insert to authenticated with check (public.lg_allowed());
create policy lg_docs_update on public.lg_docs for update to authenticated using (public.lg_allowed()) with check (public.lg_allowed());
create policy lg_docs_delete on public.lg_docs for delete to authenticated using (public.lg_allowed());
create or replace function public.lg_docs_stamp() returns trigger language plpgsql as $$
begin new.updated_at := now(); new.updated_by := auth.uid(); return new; end $$;
drop trigger if exists lg_docs_stamp on public.lg_docs;
create trigger lg_docs_stamp before insert or update on public.lg_docs for each row execute function public.lg_docs_stamp();
alter table public.lg_docs replica identity full;
do $$ begin
  if not exists (select 1 from pg_publication_tables
                 where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'lg_docs') then
    alter publication supabase_realtime add table public.lg_docs;
  end if;
end $$;

-------------------------------------------------------------------------------
-- A deal under contract is a home in the Job Tracker's Pipeline (Dec 30). It happens here, in the database, so it
-- works however the deal got there: the app, the connector, a skill reading the contract, or an import.
-- lg_deal_jobs remembers which home each deal made, so a deal never makes two (or comes back if the home is removed).
-- Money stays in the Lot Pipeline: only the address, county, home type and dates go across.
-------------------------------------------------------------------------------
create table if not exists public.lg_deal_jobs (
  deal_key    text primary key,
  job_id      text not null,
  created_at  timestamptz not null default now()
);
alter table public.lg_deal_jobs add column if not exists dropped_at timestamptz;   -- the deal was removed, which took its home off too
alter table public.lg_deal_jobs enable row level security;
drop policy if exists lg_deal_jobs_read on public.lg_deal_jobs;
create policy lg_deal_jobs_read on public.lg_deal_jobs for select to authenticated using (public.lg_allowed());

create or replace function public.lg_norm(p text) returns text language sql immutable as $$
  select trim(both '-' from regexp_replace(lower(coalesce(p, '')), '[^a-z0-9]+', '-', 'g')) $$;
create or replace function public.lg_day(p text) returns date language plpgsql stable as $$
begin return case when p ~ '^\d{4}-\d{2}-\d{2}' then left(p, 10)::date end; exception when others then return null; end $$;
create or replace function public.lg_is_contract(d jsonb) returns boolean language sql immutable as $$
  select public.lg_norm(d ->> 'status') in ('contract', 'under-contract', 'bound') and coalesce(d ->> 'removed', '') not in ('true', '1') $$;

-- Gone for good or back to an offer. A closed deal was bought, so it never counts, even when it's tidied off the list.
create or replace function public.lg_is_dropped(d jsonb) returns boolean language sql immutable as $$
  select d is null or (public.lg_norm(d ->> 'status') not in ('closed', 'bought')
    and (coalesce(d ->> 'removed', '') in ('true', '1') or public.lg_norm(d ->> 'status') in
      ('offer', 'counter', 'dropped', 'dead', 'lost', 'terminated', 'cancelled', 'canceled', 'withdrawn', 'expired', 'fell-through', 'removed'))) $$;
-- Removed from the Lot Pipeline = off the Job Tracker's Pipeline. Only a home that hasn't started; it's archived, so nothing on it is lost.
create or replace function public.lg_drop_job(p_key text) returns void
language plpgsql security definer set search_path = public as $$
declare v_job text;
begin
  select x.job_id into v_job from public.lg_deal_jobs x join public.jobs j on j.id = x.job_id and j.stage in ('lead', 'under_contract') where x.deal_key = p_key;
  if v_job is null then return; end if;
  update public.jobs set stage = 'archived' where id = v_job;
  insert into public.jt_job_details as d (job_id, data)
  values (v_job, jsonb_build_object('archivedOn', to_char(now() at time zone 'America/Chicago', 'YYYY-MM-DD'), 'archivedBy', 'Lot Pipeline (deal removed)'))
  on conflict (job_id) do update set data = d.data || excluded.data;
  delete from public.notifications where job_id = v_job and source = 'New deal';
  update public.lg_deal_jobs set dropped_at = now() where deal_key = p_key;
end $$;
revoke all on function public.lg_drop_job(text) from public, anon, authenticated;

-- The Job Tracker's starting pipeline to-dos (Setup > Pipeline to-dos), the same ones "+ Add to pipeline" gives a home.
create or replace function public.lg_job_todos(p_job text) returns void
language plpgsql security definer set search_path = public as $$
declare t jsonb;
begin
  begin select (data ->> 'json')::jsonb -> 'pipeTodos' into t from public.jt_docs where coll = 'config' and id = 'templates';
  exception when others then t := null; end;
  if t is null or jsonb_typeof(t) <> 'array' then t := '["Plans finalized","Selections made","Financing confirmed","Septic permit applied for"]'; end if;
  insert into public.jt_job_details (job_id, data)
  select p_job, jsonb_build_object('created', to_char(now() at time zone 'America/Chicago', 'YYYY-MM-DD'),
    'todos', coalesce((select jsonb_object_agg('p' || substr(md5(random()::text || n), 1, 8), jsonb_build_object('text', x, 'done', false, 'order', n - 1))
                         from jsonb_array_elements_text(t) with ordinality as e(x, n)), '{}'::jsonb))
  on conflict (job_id) do nothing;
end $$;

create or replace function public.lg_deal_to_job(p_key text, d jsonb) returns text
language plpgsql security definer set search_path = public as $$
declare v_job text; v_addr text := coalesce(nullif(trim(d ->> 'address'), ''), nullif(trim(d ->> 'name'), ''), p_key);
  m text[]; v_street text; o jsonb; v_home text; v_county text;
begin
  select job_id into v_job from public.lg_deal_jobs where deal_key = p_key;
  if found then
    -- the deal is back on: so is the home that was taken off with it (not one a person removed in the Job Tracker)
    if public.lg_is_contract(d) and exists (select 1 from public.lg_deal_jobs where deal_key = p_key and dropped_at is not null) then
      update public.jobs set stage = 'under_contract' where id = v_job and stage = 'archived';
      update public.jt_job_details set data = data - 'archivedOn' - 'archivedBy' where job_id = v_job;
      update public.lg_deal_jobs set dropped_at = null where deal_key = p_key;
    end if;
    return v_job;
  end if;
  if not public.lg_is_contract(d) or to_regclass('public.jobs') is null then return null; end if;
  m := regexp_match(v_addr, '^\s*(.+?)\s*,\s*([^,]+?)\s*,\s*([A-Za-z]{2})\s*(\d{5})?');
  v_street := coalesce(m[1], v_addr);
  -- already put under contract from its lot, or already a home at that street address
  select l.job_id into v_job from public.lg_leads l where l.job_id is not null and public.lg_norm(l.address) = public.lg_norm(v_addr) limit 1;
  if v_job is null then
    select j.id into v_job from public.jobs j
     where public.lg_norm(coalesce(nullif(j.street, ''), j.name)) = public.lg_norm(v_street)
       and (j.stage in ('lead', 'under_contract') or (j.stage = 'active' and v_street !~ '^\s*0\s' and v_street ~ '^\s*\d'))
       and not exists (select 1 from public.lg_deal_jobs x where x.job_id = j.id)
     order by j.created_at limit 1;
  end if;
  -- typed in by hand with only a short name, like "Rich Loop (1)"
  if v_job is null then
    select j.id into v_job from public.jobs j
     where j.stage in ('lead', 'under_contract') and coalesce(j.street, '') = ''
       and length(public.lg_norm(regexp_replace(j.name, '\(.*\)|\d', '', 'g'))) >= 6
       and position(public.lg_norm(regexp_replace(j.name, '\(.*\)|\d', '', 'g')) in public.lg_norm(v_addr)) > 0
       and not exists (select 1 from public.lg_deal_jobs x where x.job_id = j.id)
     order by j.name limit 1;
  end if;
  if v_job is null then
    select data into o from public.lg_docs where coll = 'offers' and id = p_key;
    v_home := lower(coalesce(d ->> 'home', d ->> 'home_type', o ->> 'home', ''));
    v_county := coalesce(nullif(d ->> 'county', ''), nullif(o ->> 'county', ''),
                         (select county from public.lg_leads where public.lg_norm(address) = public.lg_norm(v_addr) and county is not null limit 1),
                         (regexp_match(coalesce(d #>> '{contract,parcel}', ''), '(\w+) County'))[1]);
    insert into public.jobs (stage, name, street, city, state, zip, county, home_type, contract_date, closing_date)
    values ('under_contract', v_street, v_street, m[2], upper(m[3]), m[4], v_county,
            case when v_home ~ '^(double|mfg|manu)' then 'mfg' when v_home ~ '^site' then 'site' end,
            coalesce(public.lg_day(d #>> '{contract,binding_date}'), public.lg_day(d ->> 'since'), (now() at time zone 'America/Chicago')::date),
            coalesce(public.lg_day(d ->> 'close'), public.lg_day(d #>> '{contract,closing_date}')))
    returning id into v_job;
    perform public.lg_job_todos(v_job);
  end if;
  insert into public.lg_deal_jobs (deal_key, job_id) values (p_key, v_job) on conflict (deal_key) do nothing;
  return v_job;
end $$;
revoke all on function public.lg_job_todos(text) from public, anon, authenticated;
revoke all on function public.lg_deal_to_job(text, jsonb) from public, anon, authenticated;

create or replace function public.lg_deal_trg() returns trigger
language plpgsql security definer set search_path = public as $$
declare v_job text; was date; is_now date;
begin
  if tg_op = 'DELETE' then
    if old.coll = 'deals' and not public.lg_is_dropped(old.data) and public.lg_norm(old.data ->> 'status') not in ('closed', 'bought') then
      begin perform public.lg_drop_job(old.id); exception when others then raise warning 'Home for deal % was not taken off: %', old.id, sqlerrm; end;
    end if;
    return old;
  end if;
  if new.coll <> 'deals' then return new; end if;
  begin
    if public.lg_is_dropped(new.data) then perform public.lg_drop_job(new.id); return new; end if;
    v_job := public.lg_deal_to_job(new.id, new.data);
    -- a new closing date follows along, unless someone changed it in the Job Tracker
    if v_job is not null and tg_op = 'UPDATE' then
      was := public.lg_day(old.data ->> 'close'); is_now := public.lg_day(new.data ->> 'close');
      if is_now is not null and is_now is distinct from was then
        update public.jobs set closing_date = is_now where id = v_job and stage = 'under_contract' and (closing_date is null or closing_date = was);
      end if;
    end if;
  exception when others then raise warning 'Deal % did not reach the Job Tracker: %', new.id, sqlerrm;  -- never lose the deal itself
  end;
  return new;
end $$;
drop trigger if exists lg_deal_to_job on public.lg_docs;
create trigger lg_deal_to_job after insert or update of data or delete on public.lg_docs for each row execute function public.lg_deal_trg();

-- Deals already under contract that never made it across.
select public.lg_deal_to_job(id, data) from public.lg_docs where coll = 'deals' and public.lg_is_contract(data);

-- Who is signed in, and may they use Lead Gen? (The app asks once at sign-in.)
create or replace function public.lg_whoami() returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_name text;
begin
  if to_regclass('public.people') is not null then
    execute 'select name from public.people where auth_user_id = auth.uid() and active limit 1' into v_name;
  end if;
  return jsonb_build_object('allowed', public.lg_allowed(),
    'name', coalesce(v_name, auth.jwt() -> 'app_metadata' ->> 'name', auth.jwt() ->> 'email'),
    'admin', coalesce(to_regprocedure('public.is_admin()') is not null and public.is_admin(), false),
    'role', case when public.lg_person_role() = 'sales_rep' then 'sales_rep' else null end);
end $$;
revoke all on function public.lg_whoami() from public, anon;
grant execute on function public.lg_whoami() to authenticated;

-- Reference data the app reads (comps, site-built comps, rents, Deal Tracker snapshot), loaded on the Import page.
create or replace function public.lg_meta_put(p_id text, p_data jsonb) returns void
language plpgsql security definer set search_path = public as $$
begin
  if not public.lg_allowed() then raise exception 'not allowed' using errcode = '42501'; end if;
  if p_id not in ('comps', 'comps_sb', 'rents', 'deals') then raise exception 'unknown reference data %', p_id; end if;
  insert into public.lg_meta (id, data, updated_at) values (p_id, coalesce(p_data, '{}'::jsonb), now())
  on conflict (id) do update set data = excluded.data, updated_at = now();
end $$;
revoke all on function public.lg_meta_put(text, jsonb) from public, anon;
grant execute on function public.lg_meta_put(text, jsonb) to authenticated;

-- Deal files (contracts, inspections): a private bucket only Lead Gen logins can open.
insert into storage.buckets (id, name, public, file_size_limit)
values ('lg-files', 'lg-files', false, 26214400)
on conflict (id) do nothing;
do $$ declare p record; begin
  for p in select policyname from pg_policies where schemaname = 'storage' and tablename = 'objects' and policyname like 'lg_files_%' loop
    execute format('drop policy %I on storage.objects', p.policyname);
  end loop;
end $$;
create policy lg_files_read   on storage.objects for select to authenticated using (bucket_id = 'lg-files' and public.lg_allowed());
create policy lg_files_insert on storage.objects for insert to authenticated with check (bucket_id = 'lg-files' and public.lg_allowed());
create policy lg_files_update on storage.objects for update to authenticated using (bucket_id = 'lg-files' and public.lg_allowed());
create policy lg_files_delete on storage.objects for delete to authenticated using (bucket_id = 'lg-files' and public.lg_allowed());


-------------------------------------------------------------------------------
-- Dec 18: the old lg_activity table. Its history is copied into the hub's activity_log (safe to run again),
-- checked, and then the table is removed. Nothing writes to it any more.
-------------------------------------------------------------------------------
do $$
declare missing bigint;
begin
  if to_regclass('public.lg_activity') is null or to_regclass('public.activity_log') is null then return; end if;
  execute $q$
    insert into public.activity_log (at, actor, actor_name, app, tbl, row_id, action, detail)
    select a.at, a.by_user, (select name from public.people p where p.auth_user_id = a.by_user limit 1),
           'lot-pipeline', 'lg_leads', a.lead_id, a.action, a.detail
      from public.lg_activity a
     where not exists (select 1 from public.activity_log l
                        where l.app = 'lot-pipeline' and l.tbl = 'lg_leads' and l.row_id = a.lead_id and l.action = a.action and l.at = a.at)$q$;
  execute $q$
    select count(*) from public.lg_activity a
     where not exists (select 1 from public.activity_log l
                        where l.app = 'lot-pipeline' and l.tbl = 'lg_leads' and l.row_id = a.lead_id and l.action = a.action and l.at = a.at)$q$
    into missing;
  if missing > 0 then raise exception 'lg_activity: % rows are not in activity_log yet; not removing it', missing; end if;
  drop table public.lg_activity;
end $$;
