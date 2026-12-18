// End-to-end check of the sync function against a fake Google Sheet and a fake database.
// Run: deno test --allow-env --allow-read --allow-run=openssl tests/
import { HEAD } from "./fixtures.ts";
Deno.env.set("SUPABASE_URL", "https://fake.supabase.co");
Deno.env.set("SUPABASE_SERVICE_ROLE_KEY", "service");
Deno.env.set("LG_CRON_SECRET", "cron");
Deno.env.set("LOT_SHEET_ID", "SHEET");
const pem = new TextDecoder().decode(new Deno.Command("openssl", { args: ["genpkey", "-algorithm", "RSA", "-pkeyopt", "rsa_keygen_bits:2048"] }).outputSync().stdout);
Deno.env.set("GOOGLE_SERVICE_ACCOUNT_JSON", btoa(JSON.stringify({ client_email: "bot@x.iam.gserviceaccount.com", private_key: pem })));

function assertEquals(a: unknown, b: unknown) {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  if (x !== y) throw new Error(`Expected ${y}\n     got ${x}`);
}

// ---- fake sheet ----
const row = (mark: string, addr: string, price: number, profit: number) => {
  const r: unknown[] = HEAD.map(() => ""); r[0] = mark; r[2] = addr; r[5] = price; r[19] = profit; r[9] = "Putnam"; return r;
};
let tabs: Record<string, unknown[][]> = {
  Lots: [HEAD, row("", "1 A St", 10000, 50000), row("y", "2 B St", 20000, 40000), row("", "3 C St", 30000, 30000)],
  Passed: [["g4", "Pass reason", "Address", "County"], ["x", "far", "9 Old Rd", "Clay"]],
  "Dropped - Restricted": [["Address", "County", "Price", "Acres", "Why dropped", "Listing URL"], ["7 Rule Rd", "Clay", 9000, 1, "Site-built homes only.", ""]],
};
const writes: { range: string; values: string[][] }[] = [];
const tabOf = (range: string) => range.match(/^'((?:[^']|'')+)'!/)![1].replace(/''/g, "'");

// ---- fake database (only what the sync uses) ----
type Row = Record<string, any>;
const leads: Row[] = [];
const meta: Row[] = [];
function upsertLeads(rows: Row[], seen: string) {
  for (const r of rows) {
    const d = leads.find((x) => x.id === r.id);
    if (!d) { leads.push({ kind: "lot", mark_pending: false, ...r, seen_at: seen }); continue; }
    Object.assign(d, { ...r, status: d.status === "under_contract" ? d.status : r.status, mark: d.mark_pending ? d.mark : r.mark, seen_at: seen });
  }
}
function filt(rows: Row[], params: URLSearchParams) {
  return rows.filter((r) => [...params].every(([k, v]) => {
    if (["select", "on_conflict"].includes(k)) return true;
    const [op, ...rest] = v.split("."); const val = rest.join(".");
    if (op === "eq") return String(r[k]) === val;
    if (op === "lt") return String(r[k]) < val;
    if (op === "in") return val.replace(/^\(|\)$/g, "").split(",").map((s) => s.replace(/"/g, "")).includes(String(r[k]));
    return true;
  }));
}

globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
  const req = input instanceof Request ? input : new Request(input, init);
  const u = new URL(req.url);
  const body = req.method === "GET" ? null : await req.text();
  const ok = (j: unknown, status = 200) => new Response(JSON.stringify(j), { status, headers: { "Content-Type": "application/json" } });
  if (u.host === "oauth2.googleapis.com") return ok({ access_token: "gtok" });
  if (u.host === "sheets.googleapis.com") {
    if (u.pathname.endsWith("values:batchGet")) {
      return ok({ valueRanges: u.searchParams.getAll("ranges").map((r) => {
        const t = tabs[tabOf(r)] || [];
        const cell = r.match(/!([A-Z]+)(\d+)$/);
        if (cell) { const col = cell[1].split("").reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0) - 1; return { values: [[t[+cell[2] - 1]?.[col]]] }; }
        return { values: t };
      }) });
    }
    if (u.pathname.endsWith("values:batchUpdate")) {
      const j = JSON.parse(body!); writes.push(...j.data);
      for (const d of j.data) { const n = +d.range.match(/(\d+)$/)[1]; tabs[tabOf(d.range)][n - 1][0] = d.values[0][0]; }
      return ok({});
    }
  }
  if (u.host === "fake.supabase.co") {
    if (u.pathname === "/rest/v1/rpc/lg_close_finished") return ok(0);
    if (u.pathname === "/rest/v1/rpc/lg_sync_upsert") { const j = JSON.parse(body!); upsertLeads(j.p_rows, j.p_seen); return ok(j.p_rows.length); }
    if (u.pathname === "/rest/v1/lg_leads") {
      if (req.method === "GET") return ok(filt(leads, u.searchParams));
      if (req.method === "PATCH") { const patch = JSON.parse(body!); filt(leads, u.searchParams).forEach((r) => Object.assign(r, patch)); return ok([]); }
    }
    if (u.pathname === "/rest/v1/lg_meta") {
      if (req.method === "GET") return ok(meta[0] ? [meta[0]] : []);
      const r = JSON.parse(body!); meta[0] = r; return ok([]);
    }
    if (u.pathname.startsWith("/auth/v1/user")) {
      const t = req.headers.get("Authorization");
      if (t === "Bearer reptoken") return ok({ id: "u3", email: "rep@x.com", app_metadata: { lg: true, lg_role: "sales_rep" }, aud: "authenticated" });
      if (t === "Bearer oldreptoken") return ok({ id: "u4", email: "old@x.com", app_metadata: { lg: true, lg_role: "sales_rep" }, aud: "authenticated" });
      return t === "Bearer lgtoken" ? ok({ id: "u1", email: "lg@x.com", app_metadata: { lg: true }, aud: "authenticated" })
                                    : ok({ id: "u2", email: "pm@x.com", app_metadata: { jt: true }, aud: "authenticated" });
    }
    // team list: only u3 is an active sales rep (u4's row was turned off; u2 is a project manager)
    if (u.pathname === "/rest/v1/people") {
      const id = (u.searchParams.get("auth_user_id") || "").replace(/^eq\./, "");
      const roles = u.searchParams.get("role") || "";
      return ok(id === "u3" && roles.includes("sales_rep") && u.searchParams.get("active") === "eq.true" ? [{ id: "p3" }] : []);
    }
  }
  throw new Error("unexpected fetch " + req.method + " " + req.url);
};

let handler: (r: Request) => Promise<Response>;
(Deno as any).serve = (h: any) => { handler = h; return {}; };
await import("../supabase/functions/lg-sync/index.ts");
const call = async (mode: string, headers: Record<string, string> = { "x-lg-cron": "cron" }) =>
  (await handler(new Request("http://x", { method: "POST", headers, body: JSON.stringify({ mode }) }))).json();
const get = (id: string) => leads.find((l) => l.id === id)!;

Deno.test("full sync brings in every tab", async () => {
  const r = await call("full");
  assertEquals([r.ok, r.leads, r.lots], [true, 5, 3]);
  assertEquals(leads.map((l) => [l.id, l.status, l.mark, l.fit]), [["1-a-st", "active", "", "both"], ["2-b-st", "active", "y", "both"], ["3-c-st", "active", "", "both"], ["9-old-rd", "passed", "", "both"], ["7-rule-rd", "dropped", "", "site_built"]]);
  assertEquals(meta[0].data.tabs.Passed, 1);
});

Deno.test("a mark made in the app is written to column A of its tab", async () => {
  Object.assign(get("1-a-st"), { mark: "q", mark_pending: true, mark_at: "t1", sheet_tab: "Lots" });
  const r = await call("marks");
  assertEquals([r.ok, r.pushed], [true, 1]);
  assertEquals(writes.at(-1), { range: "'Lots'!A2", values: [["q"]] });
  assertEquals(get("1-a-st").mark_pending, false);
});

Deno.test("re-sorted sheet: the mark waits instead of landing on the wrong row", async () => {
  Object.assign(get("3-c-st"), { mark: "x", mark_pending: true, mark_at: "t2", sheet_tab: "Lots" });
  const real = tabs.Lots;
  const orig = globalThis.fetch;
  let n = 0;
  globalThis.fetch = async (i: any, init?: any) => {
    const url = decodeURIComponent(i instanceof Request ? i.url : String(i));
    if (/ranges='Lots'!C\d+/.test(url) && n++ === 0) tabs.Lots = [real[0], real[1], real[3], real[2]];
    return orig(i, init);
  };
  const r = await call("marks");
  globalThis.fetch = orig;
  assertEquals([r.pushed, r.waiting], [0, 1]);
  assertEquals(get("3-c-st").mark_pending, true);
  tabs.Lots = real;
});

Deno.test("lots that leave every tab go off market; pending app marks survive a full sync", async () => {
  tabs.Lots = [HEAD, tabs.Lots[1], tabs.Lots[3]]; // 2 B St gone from the sheet entirely; 3 C St still has the app's x pending
  const r = await call("full");
  assertEquals(r.lots, 2);
  assertEquals(get("2-b-st").status, "off_market");
  assertEquals([get("3-c-st").mark, get("3-c-st").mark_pending, tabs.Lots[2][0]], ["x", false, "x"]);
});

Deno.test("under contract is never undone by a sync", async () => {
  get("1-a-st").status = "under_contract";
  await call("full");
  assertEquals(get("1-a-st").status, "under_contract");
});

Deno.test("only people allowed in the Lot Pipeline and the schedule may call it", async () => {
  assertEquals((await handler(new Request("http://x", { method: "POST", body: "{}" }))).status, 401);
  assertEquals((await handler(new Request("http://x", { method: "POST", headers: { "x-lg-cron": "nope" }, body: "{}" }))).status, 401);
  assertEquals((await handler(new Request("http://x", { method: "POST", headers: { Authorization: "Bearer pmtoken" }, body: "{}" }))).status, 401);
  assertEquals((await call("marks", { Authorization: "Bearer lgtoken" })).ok, true);
  assertEquals((await call("marks", { Authorization: "Bearer reptoken" })).ok, true);
  // a sales rep sign-in alone isn't enough: their row on the team list decides
  assertEquals((await handler(new Request("http://x", { method: "POST", headers: { Authorization: "Bearer oldreptoken" }, body: "{}" }))).status, 401);
});
