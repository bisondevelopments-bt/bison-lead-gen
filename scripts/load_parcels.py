#!/usr/bin/env python3
"""Load county tax parcels from the TN Comptroller's parcel download into the hub's lg_parcels table.

Run by hand from GitHub (Actions > Load county parcels), right after submitting the Comptroller's request form
for those counties (each download needs a new form, so this is never scheduled).

For each county: downloads <County>.zip, reads Parcels_##.shp (state plane feet), joins ASSESSMENT_DATA_##.dbf on GISLINK
(owner, mailing address, acres, water/sewer, appraisal, last sale), simplifies the shapes a little, converts them to lat/lng,
and replaces that county's rows in lg_parcels.

Env: SUPABASE_URL, SUPABASE_SERVICE_KEY. Args: county names (e.g. DeKalb Smith). --dir DIR reads <County>.zip from DIR instead.
"""
import io, json, logging, os, sys, time, warnings, zipfile, urllib.request, urllib.error
logging.disable(logging.WARNING); warnings.filterwarnings("ignore")
import shapefile                      # pyshp
from pyproj import CRS, Transformer
from shapely.geometry import shape, mapping
from shapely.ops import transform as shp_transform

BASE = "https://comptroller.tn.gov/content/dam/cot/pa/documents/landuse/maps/parcel-maps-data/"
# Comptroller file names (their spelling) for the counties we search.
FILES = {"dekalb": "Dekalb", "mcminn": "McMinn", "mcnairy": "McNairy", "van buren": "VanBuren"}
KEEP = ["PARCELID", "ADDRESS", "CLASS", "OWNER", "OWNER2", "MAILADDR", "MAILCITY", "STATE", "ZIP", "DEEDAC", "CALCAC",
        "WATER", "SEWER", "ELEC", "GAS", "ROADTYPE", "TOPO", "LANDMKTVAL", "IMPVAL", "APPRAISAL", "SALEDATE", "PRICE",
        "DEED_BOOK", "DEED_PAGE", "SUBDIV", "LOT", "ZONING", "LANDUSE", "IMP", "YRBLT", "SFLA", "BLDGS", "NUM_MH"]
SIMPLIFY_FT = 3.0   # drops points closer than ~3 ft to the line: invisible on the map, much smaller to store


def fetch(county, src_dir):
    name = FILES.get(county.lower(), county.replace(" ", ""))
    if src_dir:
        return open(os.path.join(src_dir, name + ".zip"), "rb").read()
    req = urllib.request.Request(BASE + name + ".zip", headers={"User-Agent": "Bison Developments parcel loader"})
    with urllib.request.urlopen(req, timeout=300) as r:
        return r.read()


def member(z, prefix, ext):
    for n in z.namelist():
        base = n.replace("\\", "/").split("/")[-1]
        if base.lower().startswith(prefix.lower()) and base.lower().endswith(ext):
            return n
    return None


def num(v):
    try:
        f = float(v)
        return f if f == f else None
    except (TypeError, ValueError):
        return None


def clean(v):
    if isinstance(v, bytes):
        v = v.decode("latin1", "replace")
    if isinstance(v, str):
        v = v.strip()
    elif hasattr(v, "isoformat"):      # dbf date fields
        v = v.strftime("%Y%m%d")
    elif v is not None and not isinstance(v, (int, float, bool)):
        v = str(v)
    return v


def rows_for(county, data):
    z = zipfile.ZipFile(io.BytesIO(data))
    shp_n, dbf_n, shx_n, prj_n = (member(z, "Parcels_", e) for e in (".shp", ".dbf", ".shx", ".prj"))
    if not shp_n:
        raise SystemExit(f"{county}: no Parcels_ layer in the zip")
    to_ll = Transformer.from_crs(CRS.from_wkt(z.read(prj_n).decode()), CRS.from_epsg(4326), always_xy=True)
    owners = {}
    a_n = member(z, "ASSESSMENT_DATA", ".dbf")
    if a_n:
        ar = shapefile.Reader(dbf=io.BytesIO(z.read(a_n)), encoding="latin1")
        names = [f[0] for f in ar.fields[1:]]
        for rec in ar.iterRecords():
            d = dict(zip(names, rec))
            g = clean(d.get("GISLINK"))
            if g:
                owners[g] = {k: clean(d[k]) for k in KEEP if k in d and clean(d[k]) not in ("", None)}
    pr = shapefile.Reader(shp=io.BytesIO(z.read(shp_n)), shx=io.BytesIO(z.read(shx_n)), dbf=io.BytesIO(z.read(dbf_n)), encoding="latin1")
    pnames = [f[0] for f in pr.fields[1:]]
    out, seen, skipped = [], set(), 0
    for sr in pr.iterShapeRecords():
        d = dict(zip(pnames, sr.record))
        try:
            g = shape(sr.shape.__geo_interface__)
        except Exception:
            skipped += 1; continue
        if g.is_empty or g.geom_type not in ("Polygon", "MultiPolygon"):
            skipped += 1; continue
        g = g.simplify(SIMPLIFY_FT, preserve_topology=True)
        g = shp_transform(lambda x, y, z=None: to_ll.transform(x, y), g)
        gj = json.loads(json.dumps(mapping(g)), parse_float=lambda s: round(float(s), 6))
        gis = clean(d.get("GISLINK")) or ""
        props = {"GISLINK": gis, **owners.get(gis, {})}
        acres = num(props.get("DEEDAC")) or num(props.get("CALCAC")) or num(d.get("CALC_ACRE"))
        pid = gis or f"row{len(out)}"
        if pid in seen:
            pid = f"{pid}#{len(out)}"
        seen.add(pid)
        x0, y0, x1, y1 = g.bounds
        out.append({"county": county, "id": pid, "props": props, "geom": gj, "minx": round(x0, 6), "miny": round(y0, 6), "maxx": round(x1, 6), "maxy": round(y1, 6),
                    "acres": round(acres, 3) if acres else None})
    print(f"{county}: {len(out)} parcels, {len(owners)} owner records, {skipped} skipped", flush=True)
    return out


def api(method, path, body=None, prefer=None):
    url, key = os.environ["SUPABASE_URL"].rstrip("/") + "/rest/v1/" + path, os.environ["SUPABASE_SERVICE_KEY"]
    h = {"apikey": key, "Authorization": "Bearer " + key, "Content-Type": "application/json"}
    if prefer:
        h["Prefer"] = prefer
    data = None if body is None else json.dumps(body, separators=(",", ":")).encode()
    for attempt in range(4):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, data=data, method=method, headers=h), timeout=120) as r:
                return r.status
        except urllib.error.HTTPError as e:
            msg = e.read().decode()[:300]
            if e.code >= 500 and attempt < 3:
                time.sleep(5 * (attempt + 1)); continue
            raise SystemExit(f"{method} {path}: {e.code} {msg}")
        except urllib.error.URLError:
            if attempt < 3:
                time.sleep(5 * (attempt + 1)); continue
            raise


def load(county, rows):
    api("DELETE", "lg_parcels?county=eq." + urllib.parse.quote(county))
    for i in range(0, len(rows), 400):
        api("POST", "lg_parcels", rows[i:i + 400], prefer="resolution=merge-duplicates,return=minimal")
    mb = len(json.dumps(rows, separators=(",", ":"))) / 1e6
    print(f"{county}: saved {len(rows)} parcels ({mb:.1f} MB of data)", flush=True)


if __name__ == "__main__":
    import urllib.parse
    args, src = sys.argv[1:], None
    if "--dir" in args:
        i = args.index("--dir"); src = args[i + 1]; del args[i:i + 2]
    dry = "--dry" in args
    args = [a for a in args if a != "--dry"]
    if not args:
        raise SystemExit("Name at least one county, e.g. DeKalb")
    for c in args:
        rows = rows_for(c, fetch(c, src))
        if dry:
            print(json.dumps(rows[0])[:600]); continue
        load(c, rows)
