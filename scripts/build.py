#!/usr/bin/env python3
"""Build the live site into ./site from app/index.html.

Reads SUPABASE_URL, SUPABASE_ANON_KEY, LG_EMAIL and LOT_SHEET_ID from the environment
(GitHub repository variables in the deploy workflow). These are public by design:
the anon key only works together with a Lead Gen sign-in, and the database rules decide what it can see.
"""
import json, os, shutil, sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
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
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<meta name="apple-mobile-web-app-title" content="Lot Pipeline">
<link rel="manifest" href="manifest.webmanifest">
<link rel="apple-touch-icon" href="icon-180.png?v=2">
<link rel="icon" href="icon-192.png?v=2">
<script src="config.js"></script>
<script src="{SUPABASE_JS}"></script>
"""

html = open(os.path.join(ROOT, "app", "index.html"), encoding="utf-8").read()
if "</head>" not in html:
    sys.exit("app/index.html: no </head> found")
open(os.path.join(SITE, "index.html"), "w", encoding="utf-8").write(html.replace("</head>", HEAD + "</head>", 1))

cfg = {"url": url, "anon": anon, "email": email,
       "sheet": f"https://docs.google.com/spreadsheets/d/{sheet_id}/edit" if sheet_id else ""}
open(os.path.join(SITE, "config.js"), "w").write("window.LG_CONFIG=" + json.dumps(cfg) + ";\n")
for f in os.listdir(os.path.join(ROOT, "static")):
    shutil.copy(os.path.join(ROOT, "static", f), SITE)
json.dump({
    "name": "Bison Lot Pipeline", "short_name": "Lot Pipeline", "start_url": "./", "scope": "./",
    "display": "standalone", "background_color": "#2E7D4F", "theme_color": "#2E7D4F",
    "icons": [{"src": "icon-192.png?v=2", "sizes": "192x192", "type": "image/png"},
              {"src": "icon-512.png?v=2", "sizes": "512x512", "type": "image/png"}],
}, open(os.path.join(SITE, "manifest.webmanifest"), "w"))
open(os.path.join(SITE, ".nojekyll"), "w").close()
open(os.path.join(SITE, "robots.txt"), "w").write("User-agent: *\nDisallow: /\n")
print("Built", sorted(os.listdir(SITE)))
