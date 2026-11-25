// Run: deno test --allow-env --allow-read --allow-run=openssl tests/
import { colLetter, collect, fitOf, lotId, parseTab } from "../supabase/functions/lg-sync/sheet.ts";

function assertEquals(a: unknown, b: unknown) {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  if (x !== y) throw new Error(`Expected ${y}\n     got ${x}`);
}

import { HEAD, ROW } from "./fixtures.ts";

Deno.test("a Lots row becomes a lead", () => {
  const { leads } = collect({ Lots: [HEAD, ROW, ["", "", ""]] });
  assertEquals(leads.length, 1);
  const l = leads[0];
  assertEquals([l.id, l.status, l.mark, l.sheet_tab, l.sheet_row, l.fit, l.flagged], ["100-test-rd-smithville-tn-37166", "active", "y", "Lots", 2, "both", true]);
  assertEquals([l.price, l.acres, l.dw_profit, l.dw_margin, l.dw_adj, l.dom, l.mls, l.first_seen, l.county, l.demand], [41100, 0.84, 123500, 0.426, 104975, 12, "1234567", "2026-11-17", "DeKalb", "Slow"]);
  assertEquals([l.dw.sale, l.dw.mh, l.dw.cost, l.dw.nc, l.dw.tab], [290000, 61000, 149100, 3, "DeKalb County, TN"]);
  assertEquals([l.info.sub, l.info.hoa, l.info.note, l.status_note], ["Test Subdivision", "No", "call agent", null]);
});

Deno.test("formatted values and unknown columns", () => {
  const row = HEAD.map(() => "");
  row[2] = "1 Main St"; row[5] = "$32,000"; row[20] = "43.5%"; row[6] = "yes";
  const [p] = parseTab([HEAD, row]);
  assertEquals([p.d.p, p.d.mg, p.d.x], [32000, 0.435, { "Gville Exit": "yes" }]);
});

Deno.test("Passed tab: shifted columns after Perc/Septic are ignored; listing link found anyway", () => {
  const head = ["g4", "Pass reason", "Address", "County", "Profit", "Water", "Perc/Septic notes", "Road frontage", "Listing URL", "RealTracs link (Sandi)", "MLS #"];
  const row = ["x", "too far out", "5 Far Rd", "Smith", 111750, "Private", "", "perc/soil mentioned", "", "https://www.estately.com/5-far", "3591956"];
  const { leads } = collect({ Passed: [head, row] });
  const l = leads[0];
  assertEquals([l.status, l.status_note, l.dw_profit, l.info.wat, l.info.road, l.listing_url, l.mls], ["passed", "too far out", 111750, "Private", undefined, "https://www.estately.com/5-far", null]);
});

Deno.test("Dropped tab: no-manufactured-home lots become site-built candidates; perc failures fit neither", () => {
  const head = ["Address", "County", "Price", "Acres", "Why dropped (quote from listing)", "Listing URL"];
  const { leads } = collect({ "Dropped - Restricted": [head, ["461 S Plantation Dr", "Putnam", 19900, 0.75, "Site-built homes only.", "https://e/1"], ["7 Wet Rd", "Clay", 15000, 1, "Listing says it won't perc", "https://e/2"], ["9 Rule Rd", "Clay", 15000, 1, "All dwellings must be at least 1,800 sq ft site built", ""]] });
  assertEquals(leads.map((l) => [l.status, l.fit, l.price, l.status_note?.slice(0, 10)]), [["dropped", "site_built", 19900, "Site-built"], ["dropped", "none", 15000, "Listing sa"], ["dropped", "site_built", 15000, "All dwelli"]]);
});

Deno.test("the Lots tab wins over Passed for the same address; set-aside tabs keep their reason", () => {
  const passedHead = ["g4", "Pass reason", "Address", "County"];
  const { leads, counts } = collect({
    Lots: [HEAD, ROW],
    Passed: [passedHead, ["x", "old pass", "100 Test Rd, Smithville, TN 37166", "DeKalb"], ["x", "", "6 Other Rd", "Smith"]],
    "Under 0.25 ac": [["x = pass", "Note (optional)", "Address", "County"], ["", "", "8 Tiny Ln", "DeKalb"]],
  });
  assertEquals(leads.map((l) => [l.id, l.status, l.status_note]), [["100-test-rd-smithville-tn-37166", "active", null], ["8-tiny-ln", "set_aside", "Under ¼ acre"], ["6-other-rd", "passed", null]]);
  assertEquals(counts, { Lots: 1, "Under 0.25 ac": 1, "DeKalb (paused)": 0, Passed: 2, "Dropped - Restricted": 0 });
});

Deno.test("restriction wording", () => {
  assertEquals([fitOf({ mhs: "Unknown - check deed restrictions" }), fitOf({ mhs: "Restricted against manufactured homes" }), fitOf({ reason: "No mobile homes" }), fitOf({ perc: "failed perc test" }), fitOf({ notes: "approved for 2 bedrooms or less" })], ["both", "site_built", "site_built", "none", "none"]);
});

Deno.test("helpers", () => {
  assertEquals([colLetter(0), colLetter(25), colLetter(26), colLetter(46)], ["A", "Z", "AA", "AU"]);
  assertEquals(lotId("Lot 6 Sample Rd, Cookeville, TN"), "lot-6-sample-rd-cookeville-tn");
});
