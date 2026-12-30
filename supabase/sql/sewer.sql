-- Sewer Finder: county tax parcels for the Developments tab.
-- Loaded from the TN Comptroller's parcel download (commercial use allowed) on the app's Parcels page.
-- Only Lead Gen logins can read them; only hub admins can load or replace a county.

create table if not exists public.lg_parcels (
  county   text not null,
  id       text not null,
  props    jsonb not null default '{}'::jsonb,   -- every column from the county file (owner, mailing address, acres...)
  geom     jsonb not null,                        -- GeoJSON geometry in lat/lng
  minx     double precision not null,
  miny     double precision not null,
  maxx     double precision not null,
  maxy     double precision not null,
  acres    double precision,
  loaded_at timestamptz not null default now(),
  primary key (county, id)
);
-- Filled by the loader: feet to the nearest parcel on public sewer (tax record), why it's left out, and a point inside it.
alter table public.lg_parcels add column if not exists sewer_ft double precision;
alter table public.lg_parcels add column if not exists skip text;
alter table public.lg_parcels add column if not exists sewer_d double precision[];  -- feet to the 5 nearest on-sewer parcels
alter table public.lg_parcels add column if not exists cx double precision;
alter table public.lg_parcels add column if not exists cy double precision;
-- Lets the town list count on-sewer parcels quickly.
create index if not exists lg_parcels_onsewer on public.lg_parcels (minx, maxx, miny, maxy) where sewer_ft = 0;
create index if not exists lg_parcels_county_loaded on public.lg_parcels (county, loaded_at);
drop index if exists public.lg_parcels_prospect;
create index if not exists lg_parcels_prospect2 on public.lg_parcels (county, acres);
create index if not exists lg_parcels_box on public.lg_parcels (minx, maxx, miny, maxy);

alter table public.lg_parcels enable row level security;
do $$ declare p record; begin
  for p in select policyname from pg_policies where schemaname = 'public' and tablename = 'lg_parcels' loop
    execute format('drop policy %I on public.lg_parcels', p.policyname);
  end loop;
end $$;
create policy lg_parcels_read on public.lg_parcels for select to authenticated using (public.lg_allowed());

create or replace function public.lg_is_admin() returns boolean language plpgsql stable security definer set search_path = public as $$
begin
  if to_regprocedure('public.is_admin()') is null then return false; end if;
  return public.is_admin();
end $$;

create policy lg_parcels_insert on public.lg_parcels for insert to authenticated with check (public.lg_is_admin());
create policy lg_parcels_update on public.lg_parcels for update to authenticated using (public.lg_is_admin()) with check (public.lg_is_admin());
create policy lg_parcels_delete on public.lg_parcels for delete to authenticated using (public.lg_is_admin());

-- Parcels whose box touches the map view (capped so a wide view can't pull a whole county at once).
drop function if exists public.lg_parcels_in(double precision, double precision, double precision, double precision, int);
create or replace function public.lg_parcels_in(w double precision, s double precision, e double precision, n double precision, lim int default 3000)
returns table (county text, id text, props jsonb, geom jsonb, acres double precision, sewer_ft double precision, sewer_d double precision[], skip text)
language sql stable security invoker set search_path = public as $$
  select p.county, p.id, p.props, p.geom, p.acres, p.sewer_ft, p.sewer_d, p.skip from public.lg_parcels p
  where p.maxx >= w and p.minx <= e and p.maxy >= s and p.miny <= n
  limit least(greatest(lim, 1), 5000)
$$;

-- The prospect list: tracts in the size range where at least p_n parcels on public sewer are within p_ft (tax records),
-- owners in the p_skip groups left out. Biggest first.
drop function if exists public.lg_parcel_prospects(text, double precision, double precision, double precision, int);
create or replace function public.lg_parcel_prospects(p_county text, p_min double precision, p_max double precision, p_ft double precision,
  lim int default 500, p_n int default 1, p_skip text[] default array['Government','Church','Utility','Cemetery','Tax exempt'])
returns table (county text, id text, props jsonb, acres double precision, sewer_ft double precision, sewer_d double precision[], cx double precision, cy double precision, skip text)
language sql stable security invoker set search_path = public as $$
  select p.county, p.id, p.props, p.acres, p.sewer_ft, p.sewer_d, p.cx, p.cy, p.skip from public.lg_parcels p
  where (p.skip is null or not (p.skip = any(coalesce(p_skip, '{}'))))
    and (p_county is null or p_county = '' or p.county = p_county)
    and p.acres >= coalesce(p_min, 0) and (p_max is null or p.acres <= p_max)
    and coalesce(p.sewer_d[greatest(1, least(coalesce(p_n, 1), 5))], case when greatest(1, coalesce(p_n, 1)) = 1 then p.sewer_ft end) <= coalesce(p_ft, 500)
  order by p.acres desc
  limit least(greatest(lim, 1), 2000)
$$;

-- For the town list: how many parcels near each point the tax records list on public sewer (box of about p_km each way).
drop function if exists public.lg_sewer_near(double precision[], double precision[], double precision);
create or replace function public.lg_sewer_near(p_lat double precision[], p_lng double precision[], p_km double precision default 2)
returns table (i int, n bigint)
language plpgsql stable security definer set search_path = public as $$
begin
  -- Checked once here instead of row by row, so the count stays quick.
  if not public.lg_allowed() then raise exception 'not allowed'; end if;
  return query
  select g.k::int, (select count(*) from public.lg_parcels p
     where p.sewer_ft = 0 and p.maxx >= p_lng[g.k] - p_km/90.0 and p.minx <= p_lng[g.k] + p_km/90.0
       and p.maxy >= p_lat[g.k] - p_km/111.0 and p.miny <= p_lat[g.k] + p_km/111.0)
  from generate_subscripts(p_lat, 1) as g(k);
end $$;
grant execute on function public.lg_sewer_near(double precision[], double precision[], double precision) to authenticated;

-- How many parcels each county has, for the Sewer Finder's county list.
create or replace function public.lg_parcel_counts()
returns table (county text, n bigint, loaded_at timestamptz)
language sql stable security invoker set search_path = public as $$
  select county, count(*), max(loaded_at) from public.lg_parcels group by county order by county
$$;

grant execute on function public.lg_parcels_in(double precision, double precision, double precision, double precision, int) to authenticated;
grant execute on function public.lg_parcel_counts() to authenticated;
grant execute on function public.lg_parcel_prospects(text, double precision, double precision, double precision, int, int, text[]) to authenticated;
grant execute on function public.lg_is_admin() to authenticated;
