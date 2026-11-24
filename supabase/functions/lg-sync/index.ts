// Bison Lead Gen: keeps the hub's copy of the lots in step with Ethos's Lot Pipeline sheet.
//
//   mode "marks": write y / x / q marks made in the app to column A of the Lots tab (runs right after a tap).
//   mode "full":  the marks, then copy every lot on the Lots tab into lg_lots, plus the other tabs' counts.
//                 Runs every morning at 8:15 AM CT (after Ethos's 7:42 run) and from the app's Sync button.
//
// Who may call it: a signed-in Lead Gen login (app_metadata.lg = true), or the daily schedule (x-lg-cron header).
// The Google key and the database's service key stay here on the server; the app never sees them.

import { createClient } from "npm:@supabase/supabase-js@2";
import { colLetter, countRows, mapHeaders, parseLots } from "./sheet.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const env = (k: string) => Deno.env.get(k) ?? "";
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });

const LOTS = "Lots";
const COUNT_TABS: Record<string, string> = {
  passed: "'Passed'!C2:C",
  dropped: "'Dropped - Restricted'!A2:A",
  small: "'Under 0.25 ac'!C2:C",
  dekalb: "'DeKalb (paused)'!C2:C",
};

/* ---------- who is calling ---------- */
async function caller(req: Request): Promise<string | null> {
  const cron = req.headers.get("x-lg-cron");
  if (cron && env("LG_CRON_SECRET") && cron === env("LG_CRON_SECRET")) return "schedule";
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await db.auth.getUser(token); // checks the sign-in with Supabase itself
  if (error || !data.user || data.user.app_metadata?.lg !== true) return null;
  return data.user.email || data.user.id;
}

/* ---------- Google Sheets ---------- */
const b64url = (b: ArrayBuffer | Uint8Array | string) => {
  const bytes = typeof b === "string" ? new TextEncoder().encode(b) : new Uint8Array(b);
  let s = "";
  bytes.forEach((x) => (s += String.fromCharCode(x)));
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

async function googleToken() {
  const raw = env("GOOGLE_SERVICE_ACCOUNT_JSON");
  if (!raw) throw new Error("The Google service account isn't set up yet (GOOGLE_SERVICE_ACCOUNT_JSON).");
  const sa = JSON.parse(raw.trim().startsWith("{") ? raw : new TextDecoder().decode(Uint8Array.from(atob(raw.trim()), (c) => c.charCodeAt(0))));
  const now = Math.floor(Date.now() / 1000);
  const unsigned = b64url(JSON.stringify({ alg: "RS256", typ: "JWT" })) + "." + b64url(JSON.stringify({
    iss: sa.client_email, scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token", iat: now, exp: now + 3600,
  }));
  const der = Uint8Array.from(atob(String(sa.private_key).replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(unsigned));
  const r = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion: unsigned + "." + b64url(sig) }),
  });
  const j = await r.json();
  if (!r.ok) throw new Error("Google sign-in failed: " + (j.error_description || j.error || r.status));
  return j.access_token as string;
}

async function sheets(token: string, path: string, init?: RequestInit) {
  const r = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${env("LOT_SHEET_ID")}${path}`, {
    ...init, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
  });
  const j = await r.json();
  if (!r.ok) {
    const msg = j.error?.message || r.status;
    if (r.status === 403 || r.status === 404) throw new Error(`Can't open the lot sheet (${msg}). Share it with the service account's email as an Editor.`);
    throw new Error("Google Sheets: " + msg);
  }
  return j;
}

async function readTabs(token: string, full: boolean) {
  const ranges = [`'${LOTS}'!A1:BZ`, ...(full ? Object.values(COUNT_TABS) : [])];
  const q = ranges.map((r) => "ranges=" + encodeURIComponent(r)).join("&");
  const j = await sheets(token, `/values:batchGet?${q}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`);
  return (j.valueRanges || []).map((v: { values?: unknown[][] }) => v.values || []);
}

/* ---------- the sync ---------- */
async function sync(mode: "marks" | "full", by: string) {
  const started = new Date().toISOString();
  const token = await googleToken();
  const [lotRows, ...counts] = await readTabs(token, mode === "full");
  const lots = parseLots(lotRows);
  const byId = new Map(lots.map((l) => [l.id, l]));
  const markIdx = mapHeaders(lotRows[0] || []).findIndex((r) => r?.f === "m");
  const markCol = colLetter(markIdx < 0 ? 0 : markIdx);

  // 1. Marks made in the app go to the sheet first, so Ethos sees them on his next run.
  const { data: pending, error: pe } = await db.from("lg_lots").select("id, mark, mark_at").eq("mark_pending", true);
  if (pe) throw pe;
  const addrIdx = mapHeaders(lotRows[0] || []).findIndex((r) => r?.f === "a");
  const addrCol = colLetter(addrIdx);
  const gone: string[] = [];
  let todo = (pending || []).flatMap((p) => {
    const lot = byId.get(p.id);
    if (!lot) { gone.push(p.id); return []; } // left the Lots tab (passed, dropped or sold) before the mark was written
    return [{ p, lot }];
  });
  // Ethos may have re-sorted the tab since we read it: check each row still holds the same address before writing.
  if (todo.length) {
    const q = todo.map(({ lot }) => "ranges=" + encodeURIComponent(`'${LOTS}'!${addrCol}${lot.row}`)).join("&");
    const j = await sheets(token, `/values:batchGet?${q}`);
    const now = (j.valueRanges || []).map((v: { values?: unknown[][] }) => String(v.values?.[0]?.[0] ?? "").trim());
    todo = todo.filter(({ lot }, i) => now[i] === String(lot.data.a));
  }
  const writes = todo.map(({ p, lot }) => {
    lot.mark = p.mark;
    return { range: `'${LOTS}'!${markCol}${lot.row}`, values: [[p.mark]] };
  });
  if (writes.length) {
    await sheets(token, "/values:batchUpdate", { method: "POST", body: JSON.stringify({ valueInputOption: "RAW", data: writes }) });
  }
  const done = new Set([...todo.map(({ p }) => p.id), ...gone]); // anything skipped stays pending for the next run
  for (const p of (pending || []).filter((p) => done.has(p.id))) {
    // Only clear it if nobody marked the lot again while we were writing.
    await db.from("lg_lots").update({ mark_pending: false }).eq("id", p.id).eq("mark_at", p.mark_at);
  }

  if (mode === "marks") return { pushed: writes.length, gone: gone.length };

  // 2. Copy every lot. A lot marked in the app in the last few seconds keeps its app mark.
  const { data: still } = await db.from("lg_lots").select("id").eq("mark_pending", true);
  const keep = new Set((still || []).map((r) => r.id));
  const rows = lots.map((l) => ({
    id: l.id, data: l.data, sheet_row: l.row, on_sheet: true, synced_at: started,
    ...(keep.has(l.id) ? {} : { mark: l.mark }),
  }));
  for (let i = 0; i < rows.length; i += 400) {
    const { error } = await db.from("lg_lots").upsert(rows.slice(i, i + 400), { onConflict: "id" });
    if (error) throw error;
  }
  // Lots no longer on the Lots tab stay in the hub but drop off the list.
  await db.from("lg_lots").update({ on_sheet: false }).eq("on_sheet", true).lt("synced_at", started);

  const tabCounts = Object.fromEntries(Object.keys(COUNT_TABS).map((k, i) => [k, countRows(counts[i])]));
  const snap = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", dateStyle: "medium", timeStyle: "short" }).format(new Date());
  await db.from("lg_meta").upsert({
    id: "meta", updated_at: new Date().toISOString(),
    data: {
      snap: snap + " CT", synced_at: started, by, lots: lots.length, pushed: writes.length, error: null,
      ...tabCounts, sheet: `https://docs.google.com/spreadsheets/d/${env("LOT_SHEET_ID")}/edit`,
    },
  });
  return { lots: lots.length, pushed: writes.length, gone: gone.length, ...tabCounts };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const by = await caller(req);
  if (!by) return json({ error: "Not allowed" }, 401);
  const body = await req.json().catch(() => ({}));
  const mode = body?.mode === "marks" ? "marks" : "full";
  try {
    return json({ ok: true, mode, ...(await sync(mode, by)) });
  } catch (e) {
    const msg = e instanceof Error ? e.message : String((e as { message?: string })?.message ?? e);
    console.error("lg-sync failed:", msg);
    if (mode === "full") {
      const { data } = await db.from("lg_meta").select("data").eq("id", "meta").maybeSingle();
      await db.from("lg_meta").upsert({ id: "meta", updated_at: new Date().toISOString(), data: { ...(data?.data || {}), error: msg, error_at: new Date().toISOString() } });
    }
    return json({ ok: false, error: msg }, 500);
  }
});
