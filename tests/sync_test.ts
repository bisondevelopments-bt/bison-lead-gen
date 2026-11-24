// End-to-end check of the sync function against a fake Google Sheet and a fake database.
// Run: deno test --allow-env --allow-read tests/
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

// ---- fake sheet: header + 3 lots ----
const HEAD = ["x = pass / y = favorite", "Note (optional)", "Address", "Listing URL", "Land (list price)", "Profit"];
let sheet: unknown[][] = [HEAD, ["", "", "1 A St", "https://a", 10000, 50000], ["y", "", "2 B St", "https://b", 20000, 40000], ["", "", "3 C St", "https://c", 30000, 30000]];
const writes: unknown[] = [];

// ---- fake database ----
type Row = Record<string, any>;
const tables: Record<string, Row[]> = { lg_lots: [], lg_meta: [] };
function filt(rows: Row[], params: URLSearchParams) {
  return rows.filter((r) => [...params].every(([k, v]) => {
    if (["select", "on_conflict"].includes(k)) return true;
    const [op, ...rest] = v.split("."); const val = rest.join(".");
    const cur = r[k];
    if (op === "eq") return String(cur) === val;
    if (op === "lt") return String(cur) < val;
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
        if (r.startsWith("'Lots'!A1")) return { values: sheet };
        const m = r.match(/^'Lots'!C(\d+)$/); if (m) return { values: [[sheet[+m[1] - 1]?.[2]]] };
        return { values: [["x"], ["y"]] }; // other tabs: 2 rows each
      }) });
    }
    if (u.pathname.endsWith("values:batchUpdate")) {
      const j = JSON.parse(body!); writes.push(...j.data);
      for (const d of j.data) { const row = +d.range.match(/(\d+)$/)[1]; sheet[row - 1][0] = d.values[0][0]; }
      return ok({});
    }
  }
  if (u.host === "fake.supabase.co" && u.pathname.startsWith("/rest/v1/")) {
    const t = tables[u.pathname.split("/").pop()!];
    if (req.method === "GET") return ok(filt(t, u.searchParams));
    if (req.method === "PATCH") { const patch = JSON.parse(body!); filt(t, u.searchParams).forEach((r) => Object.assign(r, patch)); return ok([]); }
    if (req.method === "POST") {
      const rows = [].concat(JSON.parse(body!));
      for (const r of rows as Row[]) {
        const cur = t.find((x) => x.id === r.id);
        if (cur) Object.assign(cur, r); else t.push({ mark: "", mark_pending: false, on_sheet: true, ...r });
      }
      return ok([]);
    }
  }
  if (u.pathname.startsWith("/auth/v1/user")) return ok({ id: "u1", email: "lg@x.com", app_metadata: { lg: true }, aud: "authenticated" });
  throw new Error("unexpected fetch " + req.method + " " + req.url);
};

let handler: (r: Request) => Promise<Response>;
(Deno as any).serve = (h: any) => { handler = h; return {}; };
await import("../supabase/functions/lg-sync/index.ts");
const call = async (mode: string, headers: Record<string, string> = { "x-lg-cron": "cron" }) =>
  (await handler(new Request("http://x", { method: "POST", headers, body: JSON.stringify({ mode }) }))).json();

Deno.test("full sync copies lots and marks from the sheet", async () => {
  const r = await call("full");
  assertEquals([r.ok, r.lots, r.passed], [true, 3, 2]);
  assertEquals(tables.lg_lots.map((l) => [l.id, l.mark, l.sheet_row, l.on_sheet]), [["1-a-st", "", 2, true], ["2-b-st", "y", 3, true], ["3-c-st", "", 4, true]]);
  assertEquals(tables.lg_meta[0].data.lots, 3);
});

Deno.test("a mark made in the app is written to column A", async () => {
  Object.assign(tables.lg_lots[0], { mark: "q", mark_pending: true, mark_at: "t1" });
  const r = await call("marks");
  assertEquals([r.ok, r.pushed], [true, 1]);
  assertEquals(writes.at(-1), { range: "'Lots'!A2", values: [["q"]] });
  assertEquals(tables.lg_lots[0].mark_pending, false);
});

Deno.test("re-sorted sheet: the mark waits instead of landing on the wrong row", async () => {
  Object.assign(tables.lg_lots[2], { mark: "x", mark_pending: true, mark_at: "t2" });
  const real = sheet;
  // Swap rows between the full read and the address check.
  let n = 0;
  const orig = globalThis.fetch;
  globalThis.fetch = async (i: any, init?: any) => {
    const url = i instanceof Request ? i.url : String(i);
    if (decodeURIComponent(url).includes("ranges='Lots'!C") && n++ === 0) sheet = [real[0], real[1], real[3], real[2]];
    return orig(i, init);
  };
  const r = await call("marks");
  globalThis.fetch = orig;
  assertEquals(r.pushed, 0);
  assertEquals(tables.lg_lots[2].mark_pending, true);
  sheet = real;
});

Deno.test("lots that leave the Lots tab drop off; pending app marks survive a full sync", async () => {
  sheet = [HEAD, sheet[1], sheet[3]]; // 2 B St moved to Passed by Ethos; 3 C St still pending x from the app
  const r = await call("full");
  assertEquals(r.lots, 2);
  const byId = Object.fromEntries(tables.lg_lots.map((l) => [l.id, l]));
  assertEquals(byId["2-b-st"].on_sheet, false);
  assertEquals([byId["3-c-st"].mark, byId["3-c-st"].mark_pending], ["x", false]);
  assertEquals(sheet[2][0], "x");
});

Deno.test("only Lead Gen logins and the schedule may call it", async () => {
  const r = await handler(new Request("http://x", { method: "POST", body: "{}" }));
  assertEquals(r.status, 401);
  const bad = await handler(new Request("http://x", { method: "POST", headers: { "x-lg-cron": "nope" }, body: "{}" }));
  assertEquals(bad.status, 401);
  const user = await call("marks", { Authorization: "Bearer usertoken" });
  assertEquals(user.ok, true);
});
