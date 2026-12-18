# Bison Lead Gen (Lot Pipeline)

The lead list for Bison Developments: doublewide and site-built lots, and development tracts, on GitHub Pages.
It uses the same Supabase database as the Job Tracker, in its own `lg_` tables.

Only James and Allen use it. Lot prices, profit and lender numbers are visible only to logins marked for Lead Gen.
The Job Tracker team login, PMs, field supervisors and accounting see nothing here.

## How it fits together

| Piece | Where | What it does |
|---|---|---|
| The app | `app/pipeline.html` + `lg-adapter.js` → GitHub Pages | The Lot Pipeline as built in Claude (Dashboard, Doublewide / Site-built / Developments tabs, grades, rental checks, map, deals, docs, Start new contract). `lg-adapter.js` gives it the same calls it had in Claude, backed by the hub: lots from `lg_leads`, comps and rents from `lg_meta`, its own records in `lg_docs`, deal files in the private `lg-files` bucket (served at `blob/<id>` by `sw.js`), Claude through the hub's `jt-ai` function. Sign-in is each person's own hub login. |
| Import | `app/import.html` | One-time page to bring over what was in the Claude version: deals and their files, offers, ★/✕ marks, starred order, comps and rents. |
| Database | `supabase/sql/lead_gen.sql` | One table `lg_leads` for lots and developments, plus `lg_price_history` and the security rules. Who marked or contracted what goes to the hub's `activity_log` (app `lot-pipeline`). Names start with `lg`; the only hub table it writes is `jobs`, when a lot goes under contract. |
| Sheet sync | `supabase/functions/lg-sync` | Copies the Lots, Under 0.25 ac, DeKalb (paused), Passed and Dropped - Restricted tabs of *Lot Pipeline – East of Davidson* into the hub, and writes app marks back to column A. The Google key stays on the server. |
| Daily schedule | `supabase/sql/lead_gen_schedule.sql` | Runs the sync at 8:15 AM Central, after Ethos's 7:42 AM run. |
| Deploy | `.github/workflows/deploy.yml` | Runs on every push: sets up Supabase, then publishes the site. |
| Tests | `tests/` | `deno test --allow-env --allow-read --allow-run=openssl tests/` |

**The sheet stays Ethos's working copy.** Ethos keeps searching, underwriting and ranking in the sheet as he does now.
- The app reads the hub's copy, refreshed every morning and by the **Sync with the sheet now** button.
- A mark made in the app is written to column A within seconds, the same as typing it there.
- Before writing a mark, the sync checks that the row still holds the same address. If Ethos has re-sorted the sheet, the mark waits for the next sync instead of landing on the wrong row.
- Passed, dropped and set-aside lots stay in the hub under **History**, so a lot that comes back is recognized and its price changes are kept.
- Lots dropped for "no manufactured homes" show under **Site-built candidates**. A lot that won't perc fits neither.

**Built for thousands of leads.** The list loads 100 at a time and keeps loading as you scroll. Search, lists, counties and sorting all run in the database. Use ↑ / ↓ to step through leads, y / x / q to mark, / to search.

**Under contract → hub job.** *Mark under contract* adds the lot to the hub's shared `jobs` table at stage `under_contract`, so it shows in the Job Tracker's PM pipeline. The underwriting is frozen on the lead as the starting budget. Nothing is signed or sent.

**Closed deals leave the side rail.** Each deal under contract is listed in the side rail by street, soonest closing first. Once it closes, it drops off and moves to History → Closed. That happens when someone taps *Mark closed*, or by itself on the next sync once the Job Tracker moves the job past under contract.

**Developments** (5+ acres) are added with *+ Add* until a search fills them in. The app works out lots (2.5 per acre on sewer, 1 on septic, after 25% for roads and drainage) and land cost per lot against the $15,000 target ($20,000 with a flag).

## Sewer Finder (Developments → Sewer Finder)

Finds development land near town sewer: county → towns with sewer → sewer lines over tax parcels.
- **Sewer lines** are traced by hand from each town's sewer map and saved in `static/data/sewer/<town>.json` (photo pixel coordinates). The app places them on the map; **Line up the sewer lines** lets you drag them onto the streets, saved for everyone in `lg_docs` (`sewer/<town>`). Swap in the town's GIS files when we get them. Pilot: Alexandria (DeKalb), from the Warren & Associates map of 5/20/2019; Inset #1 isn't traced yet.
- **Parcels** come from the TN Comptroller's county parcel download (business use allowed; the ArcGIS "Public Use" parcel service is not for commercial use, so it isn't used). A hub admin loads a county's zip on `parcels.html`; shapes are converted to lat/lng in the browser (`static/vendor/shp.min.js`, shpjs, MIT) and saved to `lg_parcels` (`supabase/sql/sewer.sql`). Loading a county again replaces it.
- **Click a parcel** for the owner, mailing address, acres and distance to sewer, and **Save as a prospect** (`lg_docs` `prospects/…`, with status and notes). Phone numbers and emails aren't in tax records; they need a skip-trace service and do-not-call compliance.

## One-time setup

Done Dec 5, 2026: Google service account `lead-gen-sync` shares the sheet; GitHub variables, secrets and Pages are set.

### 1. Google access for the sheet sync

1. Go to console.cloud.google.com and sign in as bisondevelopments@gmail.com. Create a project named **Bison Lead Gen**.
2. Under **APIs & Services → Library**, turn on the **Google Sheets API**.
3. Under **IAM & Admin → Service accounts**, create a service account named `lead-gen-sync`. It needs no roles.
4. Open the service account, then go to **Keys → Add key → JSON**. A file downloads.
5. Open the *Lot Pipeline – East of Davidson* sheet. Click **Share** and add the service account's email (it ends in `iam.gserviceaccount.com`) as an **Editor**. Share only this sheet, not the whole folder.

### 2. GitHub settings (Settings → Secrets and variables → Actions)

**Variables** (not secret):

| Name | Value |
|---|---|
| `SUPABASE_URL` | Same as the Job Tracker |
| `SUPABASE_ANON_KEY` | Same as the Job Tracker |
| `LG_EMAIL` | The Lead Gen login's email. **Not** the Job Tracker team login; the deploy refuses that one. |
| `LOT_SHEET_ID` | `1kreOBf1HudzvPPLfEK5TqRR7UiQJxj1Jiw129d7jaj4` |

**Secrets**:

| Name | Value |
|---|---|
| `SUPABASE_ACCESS_TOKEN` | Same as the Job Tracker |
| `LG_PASSWORD` | Password for the Lead Gen login |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | The whole JSON key file from step 1, pasted in |

Also set **Settings → Pages → Source: GitHub Actions**.

Once these are in, push (or re-run the deploy from the Actions tab). The deploy then:
- creates the tables and the login
- schedules the daily sync
- runs a first sync, so the lots are there when you sign in

Delete the downloaded JSON key file after pasting it.

## Later

- **Individual sign-ins:** when the Job Tracker moves off the shared team login, give James's and Allen's own logins `app_metadata.lg = true`. Then remove `LG_EMAIL` and `LG_PASSWORD`.
- **Start Contract button** (prepare the RF404 for review) and drafting the title, lender and broker emails from the Under contract step.
- **Site-built numbers:** the search, comps and build cost per sq ft, once the open questions in the search rules are settled.
- **Ethos writing to the hub directly:** once that happens, the sheet becomes a backup.
