# Bison Lead Gen (Lot Pipeline)

The lot pipeline for Bison Developments: Ethos's ranked lots, with y / x / q marks, on GitHub Pages.
It uses the same Supabase database as the Job Tracker, in its own `lg_` tables.

Only James and Allen use it. Lot prices, profit and lender numbers are visible only to logins marked for Lead Gen.
The Job Tracker team login, PMs, field supervisors and accounting see nothing here.

## How it fits together

| Piece | Where | What it does |
|---|---|---|
| The app | `app/index.html` → GitHub Pages | The ranked lot list, lot details, sign-in, and the y / x / q buttons. |
| Database | `supabase/sql/lead_gen.sql` | Tables `lg_lots`, `lg_meta` and `lg_mark_log`, plus the security rules. Names start with `lg` so the Job Tracker and BuildTrack are untouched. |
| Sheet sync | `supabase/functions/lg-sync` | Copies the Lots tab of *Lot Pipeline – East of Davidson* into the hub and writes app marks back to column A. The Google key stays on the server. |
| Daily schedule | `supabase/sql/lead_gen_schedule.sql` | Runs the sync at 8:15 AM Central, after Ethos's 7:42 AM run. |
| Deploy | `.github/workflows/deploy.yml` | Runs on every push: sets up Supabase, then publishes the site. |
| Tests | `tests/` | `deno test --allow-env --allow-read --allow-run=openssl tests/` |

**The sheet stays Ethos's working copy.** Ethos keeps searching, underwriting and ranking in the sheet as he does now.
- The app reads the hub's copy, refreshed every morning and by the **Sync with the sheet now** button.
- A mark made in the app is written to column A within seconds, the same as typing it there.
- Before writing a mark, the sync checks that the row still holds the same address. If Ethos has re-sorted the sheet, the mark waits for the next sync instead of landing on the wrong row.
- A lot that leaves the Lots tab (passed, dropped or sold) drops off the list but stays in the hub.

## One-time setup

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
- **Start Contract and Under contract buttons:** these come after the Job Tracker's jobs become the hub's shared jobs table.
- **Ethos writing to the hub directly:** once that happens, the sheet becomes a backup.
