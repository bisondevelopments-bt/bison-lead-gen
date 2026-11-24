// Run: deno test tests/  (checks the Lots tab is read the way the app expects)
function assertEquals(a: unknown, b: unknown) {
  const x = JSON.stringify(a), y = JSON.stringify(b);
  if (x !== y) throw new Error(`Expected ${y}\n     got ${x}`);
}
import { colLetter, countRows, lotId, parseLots } from "../supabase/functions/lg-sync/sheet.ts";

const HEAD = ["x = pass / y = favorite / q = RealTracs lookup","Note (optional)","Address","Listing URL","RealTracs link (Sandi)","Land (list price)","Gville Exit","Defeated","Market demand","County","Comps tab","Area median sq ft","Est. sale price","MH (by area sq ft)","Setup","Infrastructure","Interest","Dispo","Total cost","Profit","Profit margin","Bank TN / Citizens","ABL","LOC","75%","65%","Price","Acres","Price/Acre","Manufactured-home status","Sewer","Water","# sold comps","Perc/Septic notes","Road frontage","Road surface","Flood notes","HOA","Subdivision","Days on market (Estately)","Notes","MLS #","Listing office","First seen","Sort key (profit; no comps last)","Comp match","Demand-adj. profit"];

Deno.test("reads a Lots row into the app's fields", () => {
  const row = ["Y","call agent","100 Test Rd, Smithville, TN 37166","https://example.com/listing","",41100,"","","Slow","DeKalb","DeKalb County, TN",1475,290000,61000,10000,30000,7000,17400,149100,123500,0.426,82900,46650,56800,68400,39400,41100,0.84,48929,"Unknown - check deed restrictions","","",3,"","County Road, Gravel","","not stated","No","Test Subdivision",12,"lake/resort-area subdivision",1234567,"Test Realty","2026-11-17",123500,"county - low confidence",104975];
  const [l] = parseLots([HEAD, row, ["", "", ""]]);
  assertEquals(l.row, 2);
  assertEquals(l.mark, "y");
  assertEquals(l.id, "100-test-rd-smithville-tn-37166");
  const d = l.data as Record<string, unknown>;
  assertEquals([d.p, d.pr, d.mg, d.ac, d.nc, d.dom, d.adj, d.sale, d.mh, d.cost], [41100, 123500, 0.426, 0.84, 3, 12, 104975, 290000, 61000, 149100]);
  assertEquals([d.mls, d.fs, d.c, d.tab, d.dem, d.note, d.hoa, d.road], ["1234567", "2026-11-17", "DeKalb", "DeKalb County, TN", "Slow", "call agent", "No", "County Road, Gravel"]);
  assertEquals(d.x, undefined); // empty unknown columns aren't kept
  assertEquals("Price/Acre" in d || "price" in d, false);
});

Deno.test("formatted values and unknown columns", () => {
  const row = HEAD.map(() => "");
  row[2] = "1 Main St"; row[5] = "$32,000"; row[20] = "43.5%"; row[6] = "yes";
  const [l] = parseLots([HEAD, row]);
  const d = l.data as Record<string, unknown>;
  assertEquals([d.p, d.mg], [32000, 0.435]);
  assertEquals(d.x, { "Gville Exit": "yes" });
  assertEquals(l.mark, "");
});

Deno.test("columns moved and a duplicate address", () => {
  const h = ["Address", "Profit", "x = pass / y = favorite", "Profit margin"];
  const lots = parseLots([h, ["A St", 5, "q", 0.1], ["A St", 6, "z", 0.2]]);
  assertEquals(lots.map((l) => [l.id, l.mark, l.row, (l.data as any).pr, (l.data as any).mg]), [["a-st", "q", 2, 5, 0.1], ["a-st-2", "", 3, 6, 0.2]]);
});

Deno.test("helpers", () => {
  assertEquals([colLetter(0), colLetter(25), colLetter(26), colLetter(46)], ["A", "Z", "AA", "AU"]);
  assertEquals(countRows([["a"], [""], [], ["b"]]), 2);
  assertEquals(lotId("Lot 6 Sample Rd, Cookeville, TN"), "lot-6-sample-rd-cookeville-tn");
});
