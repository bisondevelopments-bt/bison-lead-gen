// Bison Lead Gen: keeps the hub's copy of the lots in step with Ethos's Lot Pipeline sheet.
//
//   mode "marks": write y / x / q marks made in the app to column A of the sheet (runs right after a tap).
//   mode "full":  the marks, then copy every lead on the Lots, Under 0.25 ac, DeKalb (paused), Passed and
//                 Dropped - Restricted tabs into lg_leads.
//                 Runs every morning at 8:15 AM CT (after Ethos's 7:42 run) and from the app's Sync button.
//
// Who may call it: anyone allowed in the Lot Pipeline (admin or sales rep on the hub's People page, or the shared
// Lead Gen login until it's turned off), or the daily schedule (x-lg-cron header).
// The Google key and the database's service key stay here on the server; the app never sees them.

import { createClient } from "npm:@supabase/supabase-js@2";
import { colLetter, collect, lotId, mapHeaders, parseTab, TABS } from "./sheet.ts";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const env = (k: string) => Deno.env.get(k) ?? "";
const db = createClient(env("SUPABASE_URL"), env("SUPABASE_SERVICE_ROLE_KEY"), { auth: { persistSession: false } });
const q = (tab: string) => `'${tab.replace(/'/g, "''")}'`;

/* ---------- who is calling ---------- */
async function caller(req: Request): Promise<string | null> {
  const cron = req.headers.get("x-lg-cron");
  if (cron && env("LG_CRON_SECRET") && cron === env("LG_CRON_SECRET")) return "schedule";
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await db.auth.getUser(token); // checks the sign-in with Supabase itself
  if (error || !data.user) return null;
  const m = data.user.app_metadata || {};
  if (m.lg === true && !m.lg_role) return data.user.email || data.user.id; // shared Lead Gen login
  const { data: p } = await db.from("people").select("id").eq("auth_user_id", data.user.id).in("role", ["admin", "sales_rep"]).eq("active", true).maybeSingle();
  return p ? (data.user.email || data.user.id) : null;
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

async function readTabs(token: string, tabs: string[]) {
  const qs = tabs.map((t) => "ranges=" + encodeURIComponent(`${q(t)}!A1:BZ`)).join("&");
  const j = await sheets(token, `/values:batchGet?${qs}&valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=FORMATTED_STRING`);
  const out: Record<string, unknown[][]> = {};
  (j.valueRanges || []).forEach((v: { values?: unknown[][] }, i: number) => (out[tabs[i]] = v.values || []));
  return out;
}

// Tabs where column A holds the y / x / q mark.
const MARK_TABS = ["Lots", "Under 0.25 ac", "DeKalb (paused)"];

/* ---------- the sync ---------- */
async function sync(mode: "marks" | "full", by: string) {
  const started = new Date().toISOString();
  const token = await googleToken();
  const values = await readTabs(token, mode === "full" ? TABS.map((t) => t.tab) : MARK_TABS);

  // 1. Marks made in the app go to the sheet first, so Ethos sees them on his next run.
  const { data: pending, error: pe } = await db.from("lg_leads").select("id, mark, mark_at, sheet_tab").eq("mark_pending", true);
  if (pe) throw pe;
  type Todo = { id: string; mark: string; mark_at: string; tab: string; row: number; addr: string; addrCol: string; markCol: string };
  const todo: Todo[] = [];
  const gone: string[] = [];
  const index: Record<string, { rows: Map<string, { row: number; addr: string }>; addrCol: string; markCol: string; markIdx: number }> = {};
  for (const tab of MARK_TABS) {
    const rows = values[tab] || [];
    if (!rows.length) continue;
    const map = mapHeaders(rows[0]);
    const m = new Map<string, { row: number; addr: string }>();
    for (const p of parseTab(rows)) { const id = lotId(String(p.d.a)); if (!m.has(id)) m.set(id, { row: p.row, addr: String(p.d.a) }); }
    const mi = map.findIndex((r) => r?.f === "m");
    index[tab] = { rows: m, addrCol: colLetter(map.findIndex((r) => r?.f === "a")), markCol: colLetter(mi < 0 ? 0 : mi), markIdx: mi < 0 ? 0 : mi };
  }
  for (const p of pending || []) {
    const ix = index[p.sheet_tab];
    const hit = ix?.rows.get(p.id);
    if (!hit) { gone.push(p.id); continue; } // left that tab (passed, dropped or sold) before the mark was written
    todo.push({ ...p, tab: p.sheet_tab, row: hit.row, addr: hit.addr, addrCol: ix.addrCol, markCol: ix.markCol });
  }
  // Ethos may have re-sorted the tab since we read it: check each row still holds the same address before writing.
  let ok = todo;
  if (todo.length) {
    const qs = todo.map((t) => "ranges=" + encodeURIComponent(`${q(t.tab)}!${t.addrCol}${t.row}`)).join("&");
    const j = await sheets(token, `/values:batchGet?${qs}`);
    const now = (j.valueRanges || []).map((v: { values?: unknown[][] }) => String(v.values?.[0]?.[0] ?? "").trim());
    ok = todo.filter((t, i) => now[i] === t.addr.trim());
  }
  if (ok.length) {
    const data = ok.map((t) => ({ range: `${q(t.tab)}!${t.markCol}${t.row}`, values: [[t.mark]] }));
    await sheets(token, "/values:batchUpdate", { method: "POST", body: JSON.stringify({ valueInputOption: "RAW", data }) });
    // What we just wrote is now what the sheet says, so the copy below carries it.
    for (const t of ok) { const r = values[t.tab]?.[t.row - 1]; if (r) r[index[t.tab].markIdx] = t.mark; }
  }
  // Only clear it if nobody marked the lead again while we were writing; anything skipped stays pending for next time.
  for (const p of [...ok, ...(pending || []).filter((p) => gone.includes(p.id))]) {
    await db.from("lg_leads").update({ mark_pending: false }).eq("id", p.id).eq("mark_at", p.mark_at);
  }

  if (mode === "marks") return { pushed: ok.length, waiting: todo.length - ok.length, gone: gone.length };

  // 2. Copy every lead from every tab. The database keeps what the app owns (under contract, marks not yet written).
  const { leads, counts } = collect(values);
  for (let i = 0; i < leads.length; i += 500) {
    const { error } = await db.rpc("lg_sync_upsert", { p_rows: leads.slice(i, i + 500), p_seen: started });
    if (error) throw error;
  }
  // Lots that were on the list but are on no tab any more: probably sold or pulled.
  await db.from("lg_leads").update({ status: "off_market", mark_pending: false })
    .eq("kind", "lot").in("status", ["active", "set_aside"]).lt("seen_at", started);

  // Deals the Job Tracker has moved past under contract (bought, build started) leave the Under contract list.
  const { data: closedNow } = await db.rpc("lg_close_finished");

  const snap = new Intl.DateTimeFormat("en-US", { timeZone: "America/Chicago", dateStyle: "medium", timeStyle: "short" }).format(new Date());
  await db.from("lg_meta").upsert({
    id: "meta", updated_at: new Date().toISOString(),
    data: {
      snap: snap + " CT", synced_at: started, by, leads: leads.length, pushed: ok.length, tabs: counts, error: null,
      sheet: `https://docs.google.com/spreadsheets/d/${env("LOT_SHEET_ID")}/edit`,
    },
  });
  return { leads: leads.length, lots: counts["Lots"] ?? 0, pushed: ok.length, gone: gone.length, closed: closedNow ?? 0, tabs: counts };
}


/* ---------- a lead added by hand in the app ----------
   Written into the plain columns of the next empty row on the Lots tab (never into the formula columns, which
   work out comps, costs and profit by themselves), then the normal sync brings it into the app. */
const COLS: Record<string, string> = {
  note: "note (optional)", address: "address", url: "listing url", county: "county", price: "price", acres: "acres",
  mhs: "manufactured-home status", sewer: "sewer", water: "water", sub: "subdivision", notes: "notes", mls: "mls #", seen: "first seen",
};
async function addLead(lead: Record<string, unknown>, by: string) {
  const address = String(lead.address || "").replace(/\s+/g, " ").trim();
  if (!address || !/,/.test(address)) throw new Error("Give the full address: street, city, TN and ZIP (e.g. 123 Main St, Lebanon, TN 37087).");
  const price = Number(String(lead.price ?? "").replace(/[$,\s]/g, ""));
  if (!(price > 0)) throw new Error("Give the asking price.");
  const { data: dup } = await db.from("lg_leads").select("address,status").ilike("address", address).limit(1);
  if (dup && dup.length) return { exists: true, status: dup[0].status, address: dup[0].address };
  const token = await googleToken();
  const tab = (await readTabs(token, ["Lots"]))["Lots"];
  const head = (tab[0] || []).map((h) => String(h ?? "").trim().toLowerCase());
  const at = (k: string) => head.indexOf(COLS[k]);
  const ai = at("address");
  if (ai < 0) throw new Error("Couldn't find the Address column on the Lots tab.");
  let last = 0;
  tab.forEach((r, i) => { if (i && String(r[ai] ?? "").trim()) last = i; });
  const row = last + 2; // sheet rows start at 1, plus the header
  const today = new Date().toLocaleDateString("en-US", { timeZone: "America/Chicago" });
  const who = String(lead.by_name || by).split("@")[0];
  const kind = lead.type === "dev" ? "Development lead" : lead.type === "sb" ? "Site-built lead" : lead.type === "dw" ? "Doublewide lead" : "";
  const vals: Record<string, unknown> = {
    note: [kind, `added by hand by ${who} ${today}`].filter(Boolean).join(", "),
    address, url: String(lead.url || "").trim(), county: String(lead.county || "").replace(/\s*county$/i, "").trim(),
    price, acres: lead.acres ? Number(lead.acres) || "" : "", sub: String(lead.sub || "").trim(),
    notes: String(lead.notes || "").trim(), mls: String(lead.mls || "").trim(), seen: today,
  };
  const data = Object.entries(vals).filter(([k, v]) => at(k) >= 0 && v !== "" && v != null)
    .map(([k, v]) => ({ range: `${q("Lots")}!${colLetter(at(k))}${row}`, values: [[v]] }));
  await sheets(token, "/values:batchUpdate", { method: "POST", body: JSON.stringify({ valueInputOption: "USER_ENTERED", data }) });
  return { added: true, row, address };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const by = await caller(req);
  if (!by) return json({ error: "Not allowed" }, 401);
  const body = await req.json().catch(() => ({}));
  if (body?.action === "add_lead") {
    try {
      const r = await addLead(body.lead || {}, by);
      if (r.exists) return json({ ok: true, ...r });
      const synced = await sync("full", by);
      return json({ ok: true, ...r, synced });
    } catch (e) {
      return json({ ok: false, error: e instanceof Error ? e.message : String(e) }, 400);
    }
  }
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
