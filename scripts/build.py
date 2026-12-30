#!/usr/bin/env python3
"""Build the live site into ./site from app/pipeline.html (the Lot Pipeline as built in Claude) and lg-adapter.js.

Reads SUPABASE_URL, SUPABASE_ANON_KEY, LG_EMAIL and LOT_SHEET_ID from the environment
(GitHub repository variables in the deploy workflow). These are public by design:
the anon key only works together with a Lead Gen sign-in, and the database rules decide what it can see.
"""
import json, os, shutil, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# The code all three Bison apps share lives in the Job Tracker repo and is served from its site (same web address host).
HUB_JS = os.environ.get("BISON_HUB_JS", "/bison-job-tracker/bison-hub.js")
import hashlib
LG_V = hashlib.sha256(open(os.path.join(ROOT, "lg-adapter.js"), "rb").read()).hexdigest()[:10]
SITE = os.path.join(ROOT, "site")
SUPABASE_JS = "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.118.0/dist/umd/supabase.js"

url = os.environ.get("SUPABASE_URL", "").strip().rstrip("/")
anon = os.environ.get("SUPABASE_ANON_KEY", "").strip()
email = os.environ.get("LG_EMAIL", "").strip()
sheet_id = os.environ.get("LOT_SHEET_ID", "").strip()
if not url or not anon:
    sys.exit("Set SUPABASE_URL and SUPABASE_ANON_KEY (GitHub: Settings > Secrets and variables > Actions > Variables).")

shutil.rmtree(SITE, ignore_errors=True)
os.makedirs(SITE)

HEAD = f"""<meta name="theme-color" content="#1D2733">
<meta name="robots" content="noindex">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="Lot Pipeline">
<link rel="manifest" href="manifest.webmanifest">
<link rel="apple-touch-icon" href="icon-180.png?v=3">
<link rel="icon" href="icon-192.png?v=3">
<script src="config.js"></script>
<script src="{SUPABASE_JS}"></script>
<script src="{HUB_JS}"></script>
<script src="lg-adapter.js?v={LG_V}"></script>
"""

def page(src, out):
    html = open(os.path.join(ROOT, "app", src), encoding="utf-8").read()
    if "</head>" not in html:
        sys.exit(f"app/{src}: no </head> found")
    # Deal files: Claude served them at /_blob/<id>; here sw.js serves them at blob/<id> (inside the site).
    html = html.replace("/_blob/", "blob/")
    # The app switcher's Lot Pipeline button points here now, not at the copy in Claude.
    html = html.replace("https://claude.ai/artifact/Jq1oQk5tejbRUp5WAYiNbo", "./")
    open(os.path.join(SITE, out), "w", encoding="utf-8").write(html.replace("</head>", HEAD + "</head>", 1))

# Build stamp: the open page checks version.txt now and then and offers a reload when a newer build is live.
BUILD = hashlib.sha256(b"".join(open(os.path.join(ROOT, f), "rb").read() for f in ("app/pipeline.html", "lg-adapter.js"))).hexdigest()[:12]
HEAD += f"""<script>window.LG_BUILD="{BUILD}";</script>
"""
page("pipeline.html", "index.html")
page("import.html", "import.html")
page("parcels.html", "parcels.html")
for f in ("lg-adapter.js", "sw.js"):
    shutil.copy(os.path.join(ROOT, f), SITE)

cfg = {"url": url, "anon": anon, "email": email,
       "sheet": f"https://docs.google.com/spreadsheets/d/{sheet_id}/edit" if sheet_id else ""}
open(os.path.join(SITE, "version.txt"), "w").write(BUILD)
open(os.path.join(SITE, "config.js"), "w").write("window.LG_CONFIG=" + json.dumps(cfg) + ";\n")
shutil.copytree(os.path.join(ROOT, "static"), SITE, dirs_exist_ok=True)
json.dump({
    "name": "Bison Lot Pipeline", "short_name": "Lot Pipeline", "start_url": "./", "scope": "./",
    "display": "standalone", "background_color": "#1D2733", "theme_color": "#1D2733",
    "icons": [{"src": "icon-192.png?v=3", "sizes": "192x192", "type": "image/png"},
              {"src": "icon-512.png?v=3", "sizes": "512x512", "type": "image/png"}],
}, open(os.path.join(SITE, "manifest.webmanifest"), "w"))
open(os.path.join(SITE, ".nojekyll"), "w").close()
open(os.path.join(SITE, "robots.txt"), "w").write("User-agent: *\nDisallow: /\n")
print("Built", sorted(os.listdir(SITE)))
