// Turns the tabs of "Lot Pipeline – East of Davidson" into lead records.
// Columns are found by their header text, not their letter, so Ethos can add or move columns
// without breaking the app. Any column not listed here is still kept, under info.x.

type Rule = { f: string; h: string; exact?: boolean; num?: boolean; str?: boolean };

// Order matters: exact matches like "profit" must not catch "profit margin".
const RULES: Rule[] = [
  { f: "m", h: "x = pass" },
  { f: "note", h: "note (optional)", exact: true },
  { f: "reason", h: "pass reason" },
  { f: "reason", h: "why dropped" },
  { f: "dpass", h: "date passed", str: true },
  { f: "a", h: "address", exact: true },
  { f: "u", h: "listing url", exact: true },
  { f: "rt", h: "realtracs link" },
  { f: "p", h: "land (list price)", num: true },
  { f: "dem", h: "market demand", exact: true },
  { f: "c", h: "county", exact: true },
  { f: "tab", h: "comps tab", exact: true },
  { f: "sq", h: "area median sq ft", num: true },
  { f: "sale", h: "est. sale price", num: true },
  { f: "mh", h: "mh (by area", num: true },
  { f: "setup", h: "setup", exact: true, num: true },
  { f: "inf", h: "infrastructure", exact: true, num: true },
  { f: "int_", h: "interest", exact: true, num: true },
  { f: "dispo", h: "dispo", exact: true, num: true },
  { f: "cost", h: "total cost", exact: true, num: true },
  { f: "pr", h: "profit", exact: true, num: true },
  { f: "mg", h: "profit margin", exact: true, num: true },
  { f: "bank", h: "bank tn", num: true },
  { f: "abl", h: "abl", exact: true, num: true },
  { f: "loc", h: "loc", exact: true, num: true },
  { f: "c75", h: "75%", exact: true, num: true },
  { f: "c65", h: "65%", exact: true, num: true },
  { f: "pAlt", h: "price", exact: true, num: true },
  { f: "ac", h: "acres", exact: true, num: true },
  { f: "mhs", h: "manufactured-home" },
  { f: "sew", h: "sewer", exact: true },
  { f: "wat", h: "water", exact: true },
  { f: "nc", h: "# sold comps", num: true },
  { f: "perc", h: "perc/septic" },
  { f: "road", h: "road frontage" },
  { f: "surf", h: "road surface" },
  { f: "flood", h: "flood" },
  { f: "hoa", h: "hoa", exact: true },
  { f: "sub", h: "subdivision", exact: true },
  { f: "dom", h: "days on", num: true },
  { f: "notes", h: "notes", exact: true },
  { f: "mls", h: "mls", str: true },
  { f: "off", h: "listing office" },
  { f: "fs", h: "first seen", str: true },
  { f: "cm", h: "comp match" },
  { f: "adj", h: "demand-adj", num: true },
];
// Columns the app works out itself or doesn't need.
const SKIP = ["price/acre", "sort key", "#ref!", "g4"];

export type Rec = Record<string, unknown>;
export type Parsed = { row: number; mark: string; d: Rec };

const clean = (h: unknown) => String(h ?? "").trim().toLowerCase().replace(/\s+/g, " ");

// cutAt: stop reading named columns at the first header starting with this text
// (the Passed tab's columns are shifted by one from "Perc/Septic notes" on, so only the columns before it are trusted).
export function mapHeaders(headers: unknown[], cutAt?: string) {
  const used = new Set<string>();
  let cut = false;
  return headers.map((raw) => {
    const h = clean(raw);
    if (cutAt && h.startsWith(cutAt)) cut = true;
    if (!h || cut) return null;
    const r = RULES.find((r) => !used.has(r.f) && (r.exact ? h === r.h : h.startsWith(r.h)));
    if (r) { used.add(r.f); return r; }
    if (SKIP.some((s) => h.startsWith(s))) return null;
    return { f: "x:" + String(raw).trim(), h } as Rule;
  });
}

function toNum(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  const s = String(v ?? "").replace(/[$,\s]/g, "");
  if (!s) return null;
  const pct = s.endsWith("%");
  const n = Number(pct ? s.slice(0, -1) : s);
  return Number.isFinite(n) ? (pct ? n / 100 : n) : null;
}

export function normMark(v: unknown) {
  const s = String(v ?? "").trim().toLowerCase();
  return ["y", "x", "q"].includes(s) ? s : "";
}

export function lotId(address: string) {
  return address.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 120);
}

// rows: one tab's values, header row first (Sheets API, UNFORMATTED_VALUE).
export function parseTab(rows: unknown[][], opts: { cutAt?: string; urlScan?: boolean } = {}): Parsed[] {
  if (!rows.length) return [];
  const map = mapHeaders(rows[0], opts.cutAt);
  if (!map.some((r) => r?.f === "a")) throw new Error("A tab has no Address column");
  const out: Parsed[] = [];
  rows.slice(1).forEach((row, i) => {
    const d: Rec = {}, x: Rec = {};
    let mark = "";
    map.forEach((r, c) => {
      if (!r) return;
      const v = row[c];
      if (v === undefined || v === null || v === "") return;
      if (r.f === "m") { mark = normMark(v); return; }
      if (r.f.startsWith("x:")) { x[r.f.slice(2)] = v; return; }
      if (r.num) { const n = toNum(v); if (n !== null) d[r.f] = n; return; }
      d[r.f] = String(v).trim();
    });
    if (!String(d.a ?? "").trim()) return; // blank or spacer row
    if (d.p == null && d.pAlt != null) d.p = d.pAlt;
    delete d.pAlt;
    if (opts.urlScan && !d.u) {
      // Listing link wherever it landed (not a RealTracs link).
      const u = row.find((v) => /^https?:\/\//i.test(String(v ?? "")) && !/realtracs/i.test(String(v)));
      if (u) d.u = String(u).trim();
    }
    if (Object.keys(x).length) d.x = x;
    out.push({ row: i + 2, mark, d });
  });
  return out;
}

const MH_RULED_OUT = /site[- ]?built (homes )?only|no (manufactured|mobile|double ?wide|modular)|(manufactured|mobile)[a-z ]*(not allowed|prohibited|banned)|restricted against (manufactured|mobile|double)|all dwellings must|stick[- ]built/i;
const BOTH_RULED_OUT = /won'?t perc|will not perc|no perc|failed perc|perc (failed|fail)|2 ?(bed|br)(room)?s? (or less|max)/i;

// Which kinds of home a lot can take, from its restriction notes.
export function fitOf(d: Rec) {
  const text = [d.mhs, d.reason, d.notes, d.perc].filter(Boolean).join(" · ");
  if (BOTH_RULED_OUT.test(text)) return "none";
  if (MH_RULED_OUT.test(text)) return "site_built";
  return "both";
}

export function flaggedOf(d: Rec) {
  return /verify|check|restrict|hoa/i.test(String(d.mhs || "")) || d.hoa === "Yes" || /low confidence|thin/i.test(String(d.cm || ""));
}

const DW_KEYS = ["tab", "sq", "sale", "mh", "setup", "inf", "int_", "dispo", "cost", "bank", "abl", "loc", "c75", "c65", "nc", "cm"];
const INFO_KEYS = ["mhs", "sew", "wat", "perc", "road", "surf", "flood", "hoa", "sub", "notes", "note", "x", "dpass"];
const pick = (d: Rec, keys: string[]) => Object.fromEntries(keys.filter((k) => d[k] != null).map((k) => [k, d[k]]));
const date = (v: unknown) => (/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? "")) ? String(v) : null);

// One sheet row -> one lg_leads row for lg_sync_upsert().
export function toLead(p: Parsed, tab: string, status: string, note: string | null) {
  const d = p.d;
  return {
    id: lotId(String(d.a)),
    status,
    status_note: (d.reason as string) || note,
    fit: fitOf(d),
    address: String(d.a).trim(),
    county: (d.c as string) ?? null,
    acres: (d.ac as number) ?? null,
    price: (d.p as number) ?? null,
    listing_url: (d.u as string) ?? null,
    realtracs_url: (d.rt as string) ?? null,
    mls: (d.mls as string) ?? null,
    office: (d.off as string) ?? null,
    first_seen: date(d.fs),
    dom: d.dom != null ? Math.round(d.dom as number) : null,
    demand: (d.dem as string) ?? null,
    flagged: flaggedOf(d),
    dw_profit: (d.pr as number) ?? null,
    dw_adj: (d.adj as number) ?? null,
    dw_margin: (d.mg as number) ?? null,
    dw: pick(d, DW_KEYS),
    info: pick(d, INFO_KEYS),
    mark: p.mark,
    sheet_tab: tab,
    sheet_row: p.row,
  };
}

// The tabs the sync reads, in order of precedence: a lot on the Lots tab wins over the same address on Passed.
export const TABS = [
  { tab: "Lots", status: "active", note: null, opts: {} },
  { tab: "Under 0.25 ac", status: "set_aside", note: "Under ¼ acre", opts: {} },
  { tab: "DeKalb (paused)", status: "set_aside", note: "DeKalb search paused", opts: {} },
  { tab: "Passed", status: "passed", note: null, opts: { cutAt: "perc/septic", urlScan: true } },
  { tab: "Dropped - Restricted", status: "dropped", note: null, opts: {} },
] as const;

export function collect(values: Record<string, unknown[][]>) {
  const byId = new Map<string, ReturnType<typeof toLead>>();
  const counts: Record<string, number> = {};
  for (const t of TABS) {
    const rows = values[t.tab];
    if (!rows || !rows.length) { counts[t.tab] = 0; continue; }
    const parsed = parseTab(rows, t.opts);
    counts[t.tab] = parsed.length;
    for (const p of parsed) {
      const l = toLead(p, t.tab, t.status, t.note);
      if (!byId.has(l.id)) byId.set(l.id, l);
    }
  }
  return { leads: [...byId.values()], counts };
}

export function colLetter(i: number) {
  let s = "";
  for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
  return s;
}
