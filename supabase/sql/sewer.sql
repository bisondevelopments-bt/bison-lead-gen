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
create or replace function public.lg_parcels_in(w double precision, s double precision, e double precision, n double precision, lim int default 3000)
returns table (county text, id text, props jsonb, geom jsonb, acres double precision)
language sql stable security invoker set search_path = public as $$
  select p.county, p.id, p.props, p.geom, p.acres from public.lg_parcels p
  where p.maxx >= w and p.minx <= e and p.maxy >= s and p.miny <= n
  limit least(greatest(lim, 1), 5000)
$$;

-- How many parcels each county has, for the Sewer Finder's county list.
create or replace function public.lg_parcel_counts()
returns table (county text, n bigint, loaded_at timestamptz)
language sql stable security invoker set search_path = public as $$
  select county, count(*), max(loaded_at) from public.lg_parcels group by county order by county
$$;

grant execute on function public.lg_parcels_in(double precision, double precision, double precision, double precision, int) to authenticated;
grant execute on function public.lg_parcel_counts() to authenticated;
grant execute on function public.lg_is_admin() to authenticated;
