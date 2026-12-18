/* Bison Lot Pipeline: connection to the Bison hub (Supabase).
   The Lot Pipeline was built inside Claude (window.claude.use("db" | "assets" | "sample" | "mcp")).
   This file gives it the same calls, backed by the hub, so the app's code stays the same as the version in Claude:
     lots            -> lg_leads (kept in step with the Lot Pipeline sheet by the lg-sync function every morning)
     comps, rents    -> lg_meta (loaded on the Import page)
     db (deals, offers, dashboard, ★/✕, email finds) -> lg_docs, live between James and Allen
     assets (deal files) -> private storage bucket "lg-files", served at blob/<id> by sw.js
     sample (Claude reads a contract) -> the hub's jt-ai server function
     ★/✕ on the Doublewide tab -> lg_set_mark, which the sync writes to column A of the sheet
   Sign-in is each person's own hub login (the same one as the Job Tracker). Only logins allowed in Lead Gen get in. */
(function () {
  "use strict";
  const CFG = window.LG_CONFIG || {};
  const H = window.BisonHub; // shared with the Job Tracker and BuildTrack (bison-hub.js)
  const sb = H.connect(CFG);
  const hub = { me: null };
  window.lgSupabase = sb;
  window.LG_HUB = hub;
  const lsGet = H.lsGet, lsSet = H.lsSet;
  const clone = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));
  const err = (code, message) => Object.assign(new Error(message), { code });

  let resolveReady;
  const ready = new Promise((r) => (resolveReady = r));
  hub.ready = ready;

  /* ---------- sign-in: shared ---------- */
  const login = H.signIn(sb, { key: "lg", app: "Lot Pipeline", mark: "B", note: "Sign in with your Bison login (the same one as the Job Tracker).", onSignedIn: (s) => afterSignIn(s) });
  const loginScreen = (msg) => login.login(msg);
  async function afterSignIn(session) {
    const { data: me, error } = await sb.rpc("lg_whoami");
    if (error || !me || !me.allowed) {
      await sb.auth.signOut({ scope: "local" });
      loginScreen("Your sign-in works, but it isn't set up for the Lot Pipeline. Ask Allen or James to turn it on.");
      return;
    }
    hub.me = me;
    login.close();
    await swReady; await sendToken(session);
    try { await loadDocs(); } catch (e) { console.error(e); }
    ensureChannel();
    resolveReady(session);
  }
  sb.auth.onAuthStateChange((evt, s) => {
    if (evt === "TOKEN_REFRESHED" || evt === "SIGNED_IN") sendToken(s);
    if (evt === "SIGNED_OUT") { sendToken(null); location.replace(location.pathname); }
  });
  hub.signOut = () => sb.auth.signOut();
  if (/[?&]logout\b/.test(location.search)) sb.auth.signOut();
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", login.boot); else login.boot();

  /* ---------- service worker: serves deal files at blob/<id> with the sign-in token ---------- */
  let swReady = Promise.resolve();
  async function sendToken(session) {
    if (!("serviceWorker" in navigator)) return;
    try {
      const reg = await navigator.serviceWorker.ready;
      const msg = { type: "lg-auth", token: session ? session.access_token : null, cfg: { url: CFG.url, anon: CFG.anon } };
      (navigator.serviceWorker.controller || reg.active)?.postMessage(msg);
    } catch (_) {}
  }
  if ("serviceWorker" in navigator) {
    swReady = navigator.serviceWorker.register("sw.js").then(() => {
      if (navigator.serviceWorker.controller) return;
      return new Promise((r) => { navigator.serviceWorker.addEventListener("controllerchange", r, { once: true }); setTimeout(r, 4000); });
    }).catch(() => {});
    navigator.serviceWorker.addEventListener("message", async (e) => {
      if (e.data && e.data.type === "lg-need-token" && e.ports[0]) {
        const { data } = await sb.auth.getSession();
        e.ports[0].postMessage({ token: data.session ? data.session.access_token : null });
      }
    });
  }

  /* ---------- db: lg_docs, kept live ---------- */
  const DOCS = new Map(); // "coll/id" -> data
  const collSubs = new Map(), docSubs = new Map();
  let loaded = null;
  function loadDocs() {
    return loaded || (loaded = (async () => {
      let from = 0;
      for (;;) {
        const { data, error } = await sb.from("lg_docs").select("coll,id,data").range(from, from + 999);
        if (error) throw error;
        for (const r of data) DOCS.set(r.coll + "/" + r.id, r.data);
        if (data.length < 1000) break;
        from += 1000;
      }
    })());
  }
  const docSnap = (coll, id) => { const k = coll + "/" + id, d = DOCS.get(k); return { id, exists: d !== undefined, data: () => clone(d) }; };
  const collSnap = (coll) => ({ docs: [...DOCS.keys()].filter((k) => k.startsWith(coll + "/")).map((k) => docSnap(coll, k.slice(coll.length + 1))) });
  function notify(coll, id) {
    for (const f of collSubs.get(coll) || []) try { f(collSnap(coll)); } catch (e) { console.error(e); }
    for (const f of docSubs.get(coll + "/" + id) || []) try { f(docSnap(coll, id)); } catch (e) { console.error(e); }
  }
  let channel = null;
  function ensureChannel() {
    if (channel) return;
    channel = sb.channel("lg-docs").on("postgres_changes", { event: "*", schema: "public", table: "lg_docs" }, (p) => {
      const r = p.eventType === "DELETE" ? p.old : p.new;
      if (!r || !r.coll) return;
      const k = r.coll + "/" + r.id;
      if (p.eventType === "DELETE") DOCS.delete(k); else DOCS.set(k, r.data);
      notify(r.coll, r.id);
    }).subscribe();
  }
  const split = (path) => { const i = String(path).indexOf("/"); return [path.slice(0, i), path.slice(i + 1)]; };
  async function write(coll, id, data, mode) {
    const k = coll + "/" + id, before = DOCS.get(k);
    if (mode === "update" && before === undefined) throw err("not_found", "That record isn't there any more");
    const next = mode === "update" ? { ...before, ...clone(data) } : clone(data);
    DOCS.set(k, next); notify(coll, id);
    const { error } = await sb.from("lg_docs").upsert({ coll, id, data: next });
    if (error) { if (before === undefined) DOCS.delete(k); else DOCS.set(k, before); notify(coll, id); throw err("unavailable", error.message); }
  }
  async function remove(coll, id) {
    const k = coll + "/" + id, before = DOCS.get(k);
    DOCS.delete(k); notify(coll, id);
    const { error } = await sb.from("lg_docs").delete().eq("coll", coll).eq("id", id);
    if (error) { if (before !== undefined) DOCS.set(k, before); notify(coll, id); throw err("unavailable", error.message); }
  }
  const db = Object.freeze({
    collection(coll) {
      return {
        doc: (id) => db.doc(coll + "/" + id),
        async get() { await loadDocs(); return collSnap(coll); },
        onSnapshot(fn, onErr) {
          if (!collSubs.has(coll)) collSubs.set(coll, new Set());
          collSubs.get(coll).add(fn);
          loadDocs().then(() => fn(collSnap(coll)), (e) => onErr && onErr(e));
          return () => collSubs.get(coll).delete(fn);
        },
      };
    },
    doc(path) {
      const [coll, id] = split(path);
      return {
        id,
        async get() { await loadDocs(); return docSnap(coll, id); },
        set: (data) => write(coll, id, data, "set"),
        update: (patch) => write(coll, id, patch, "update"),
        delete: () => remove(coll, id),
        onSnapshot(fn, onErr) {
          if (!docSubs.has(path)) docSubs.set(path, new Set());
          docSubs.get(path).add(fn);
          loadDocs().then(() => fn(docSnap(coll, id)), (e) => onErr && onErr(e));
          return () => docSubs.get(path).delete(fn);
        },
      };
    },
  });

  /* ---------- assets: deal files ---------- */
  const hex = (n) => [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const bucket = () => sb.storage.from("lg-files");
  const assetsApi = Object.freeze({
    async upload(blob, opts = {}) {
      if (blob.size > 25 * 1024 * 1024) throw err("too_large", "File is over 25 MB");
      const id = hex(16), contentType = opts.type || blob.type || "application/octet-stream";
      const { error } = await bucket().upload(id, blob, { contentType, upsert: false });
      if (error) throw err(/size/i.test(error.message) ? "too_large" : "unavailable", error.message);
      return { id, url: "blob/" + id, contentType, sizeBytes: blob.size };
    },
    async delete(id) { const { error } = await bucket().remove([id]); if (error) throw err("unavailable", error.message); },
  });

  /* ---------- sample: Claude, through the hub's jt-ai function ---------- */
  const callFn = (name, body) => H.callFn(sb, name, body);
  const sampleApi = H.sample(sb, { maxInputBytes: 65536, images: 5, tools: false });

  /* ---------- lots, comps and rents: what the app used to read from data/*.json ---------- */
  const IDS = new Map(); // address -> lead id, for marks
  const SRC = { "Lots": "lots", "Under 0.25 ac": "small", "DeKalb (paused)": "dekalb" };
  const NO_SB = /won'?t perc|will not perc|no perc|failed perc|unusable|soil|slope|steep|wetland|flood ?way/i;
  function toLot(r) {
    const why = r.status_note || (r.status === "passed" ? "Passed on the doublewide list" : null);
    const l = {
      a: r.address, u: r.listing_url, rt: r.realtracs_url, p: r.price, dem: r.demand, c: r.county, ac: r.acres,
      mls: r.mls, off: r.office, fs: r.first_seen, dom: r.dom, pr: r.dw_profit, adj: r.dw_adj, mg: r.dw_margin,
      ...(r.dw || {}), ...(r.info || {}),
      m: r.mark || null,
      src: r.status === "passed" ? "passed" : r.status === "dropped" ? "dropped" : SRC[r.sheet_tab] || "lots",
    };
    if (why && l.src !== "lots") l.why = why;
    if (r.fit === "none" || (l.src !== "lots" && NO_SB.test(why || ""))) l.sbPass = true;
    for (const k of Object.keys(l)) if (l[k] == null) delete l[k];
    return l;
  }
  async function lotsFile() {
    await ready;
    const rows = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await sb.from("lg_leads")
        .select("id,status,status_note,fit,address,county,acres,price,listing_url,realtracs_url,mls,office,first_seen,dom,demand,dw_profit,dw_adj,dw_margin,dw,info,mark,sheet_tab,seen_at")
        .eq("kind", "lot").in("status", ["active", "set_aside", "passed", "dropped"]).order("id").range(from, from + 999);
      if (error) throw error;
      rows.push(...data);
      if (data.length < 1000) break;
    }
    IDS.clear();
    for (const r of rows) IDS.set(r.address, r.id);
    const seen = rows.reduce((m, r) => (r.seen_at && r.seen_at > m ? r.seen_at : m), "");
    const { data: dm } = await sb.from("lg_meta").select("data").eq("id", "deals").maybeSingle();
    const snap = seen ? new Date(seen).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" }) + " CT" : "not synced yet";
    return {
      lots: rows.map(toLot),
      deals: (dm && dm.data && dm.data.deals) || [],
      meta: { snap, sheet: CFG.sheet || "", dealsSnap: (dm && dm.data && dm.data.snap) || "",
        passed: rows.filter((r) => r.status === "passed").length, dropped: rows.filter((r) => r.status === "dropped").length },
    };
  }
  async function metaFile(id) {
    await ready;
    const { data, error } = await sb.from("lg_meta").select("data").eq("id", id).maybeSingle();
    if (error) throw error;
    return (data && data.data) || {};
  }
  const FILES = { "data/lots.json": lotsFile, "data/comps.json": () => metaFile("comps"), "data/comps_sb.json": () => metaFile("comps_sb"), "data/rents.json": () => metaFile("rents") };
  const realFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const u = typeof input === "string" ? input : input && input.url;
    const name = u && Object.keys(FILES).find((f) => u === f || u.endsWith("/" + f));
    if (!name) return realFetch(input, init);
    return FILES[name]().then(
      (d) => new Response(JSON.stringify(d), { status: 200, headers: { "Content-Type": "application/json" } }),
      (e) => { console.error(e); return new Response("{}", { status: 503, headers: { "Content-Type": "application/json" } }); });
  };

  // ★/✕ on the Doublewide tab: saved on the lead, and the sync writes it to column A of the sheet.
  hub.setMark = async (address, mark) => {
    const id = IDS.get(address);
    if (!id) return false;
    const { error } = await sb.rpc("lg_set_mark", { p_id: id, p_mark: mark || "" });
    return !error;
  };
  hub.syncNow = () => callFn("lg-sync", {});
  hub.team = (body) => callFn("lg-team", body);
  hub.addLead = (lead) => callFn("lg-sync", { action: "add_lead", lead: { ...lead, by_name: hub.me && hub.me.name } });
  /* Sewer Finder: county parcels (lg_parcels) */
  hub.parcelsIn = async (w, s_, e, n, lim) => {
    const { data, error } = await sb.rpc("lg_parcels_in", { w, s: s_, e, n, lim: lim || 3000 });
    if (error) throw err("unavailable", error.message);
    return data || [];
  };
  hub.parcelProspects = async (county, min, max, ft, lim, n, skip) => {
    const { data, error } = await sb.rpc("lg_parcel_prospects", { p_county: county || null, p_min: min, p_max: max, p_ft: ft, lim: lim || 500, p_n: n || 1, p_skip: skip || [] });
    if (error) throw err("unavailable", error.message);
    return data || [];
  };
  hub.sewerNear = async (pts) => {
    const { data, error } = await sb.rpc("lg_sewer_near", { p_lat: pts.map((p) => p[0]), p_lng: pts.map((p) => p[1]), p_km: 1.5 });
    if (error) throw err("unavailable", error.message);
    return data || [];
  };
  hub.parcelCounts = async () => {
    const { data, error } = await sb.rpc("lg_parcel_counts");
    if (error) throw err("unavailable", error.message);
    return data || [];
  };
  hub.parcelsClear = async (county) => {
    const { error } = await sb.from("lg_parcels").delete().eq("county", county);
    if (error) throw err("unavailable", error.message);
  };
  hub.parcelsPut = async (rows) => {
    const { error } = await sb.from("lg_parcels").upsert(rows);
    if (error) throw err("unavailable", error.message);
  };

  const APIS = { db, assets: assetsApi, sample: sampleApi };
  window.claude = Object.freeze({ use: (name) => ready.then(() => APIS[name] || null) });
})();
