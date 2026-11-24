// Turns the Lots tab of "Lot Pipeline – East of Davidson" into lot records.
// Columns are found by their header text, not their letter, so Ethos can add or move columns
// without breaking the app. Any column not listed here is still kept, under data.x.

type Rule = { f: string; h: string; exact?: boolean; num?: boolean; str?: boolean };

// Order matters: exact matches like "profit" must not catch "profit margin".
const RULES: Rule[] = [
  { f: "m", h: "x = pass" },
  { f: "note", h: "note (optional)", exact: true },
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
const SKIP = ["price", "price/acre", "sort key"];

export type Lot = { id: string; row: number; mark: string; data: Record<string, unknown> };

const clean = (h: unknown) => String(h ?? "").trim().toLowerCase().replace(/\s+/g, " ");

export function mapHeaders(headers: unknown[]) {
  const used = new Set<string>();
  return headers.map((raw) => {
    const h = clean(raw);
    if (!h) return null;
    const r = RULES.find((r) => !used.has(r.f) && (r.exact ? h === r.h : h.startsWith(r.h)));
    if (r) { used.add(r.f); return r; }
    if (SKIP.some((s) => h === s || h.startsWith(s + " ") || h.startsWith(s + "("))) return null;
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

// rows: the Lots tab values, header row first (Sheets API, UNFORMATTED_VALUE).
export function parseLots(rows: unknown[][]): Lot[] {
  if (!rows.length) return [];
  const map = mapHeaders(rows[0]);
  if (!map.some((r) => r?.f === "a")) throw new Error("The Lots tab has no Address column");
  const seen = new Map<string, number>();
  const out: Lot[] = [];
  rows.slice(1).forEach((row, i) => {
    const data: Record<string, unknown> = {};
    const x: Record<string, unknown> = {};
    let mark = "";
    map.forEach((r, c) => {
      if (!r) return;
      const v = row[c];
      if (v === undefined || v === null || v === "") return;
      if (r.f === "m") { mark = normMark(v); return; }
      if (r.f.startsWith("x:")) { x[r.f.slice(2)] = v; return; }
      if (r.num) { const n = toNum(v); if (n !== null) data[r.f] = n; return; }
      data[r.f] = r.str || typeof v !== "string" ? String(v).trim() : v.trim();
    });
    const a = String(data.a ?? "").trim();
    if (!a) return; // blank or spacer row
    if (Object.keys(x).length) data.x = x;
    let id = lotId(a);
    const n = (seen.get(id) ?? 0) + 1;
    seen.set(id, n);
    if (n > 1) id += "-" + n;
    out.push({ id, row: i + 2, mark, data });
  });
  return out;
}

// Rows with something in the given column, header excluded (for the Passed / Dropped tab counts).
export function countRows(rows: unknown[][] | undefined) {
  return (rows ?? []).filter((r) => String(r?.[0] ?? "").trim() !== "").length;
}

// Which column letter holds the y / x / q mark (normally A).
export function markColumn(headers: unknown[]) {
  const i = mapHeaders(headers).findIndex((r) => r?.f === "m");
  return colLetter(i < 0 ? 0 : i);
}
export function colLetter(i: number) {
  let s = "";
  for (i++; i > 0; i = Math.floor((i - 1) / 26)) s = String.fromCharCode(65 + ((i - 1) % 26)) + s;
  return s;
}
