// Lot Pipeline team (hub admins only): list sales reps, invite one, turn a sign-in off or back on.
// Sales reps are on the hub's team list (people) with role "sales_rep" (Dec 18), so the same People page covers every app.
// The database lets them into the Lot Pipeline and nothing in the Job Tracker or BuildTrack (the hub's my_role() hides them).
import { createClient } from "npm:@supabase/supabase-js@2.118.0";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "Content-Type": "application/json" } });
const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const SITE = (Deno.env.get("LG_SITE_URL") || "").replace(/\/?$/, "/");
const isEmail = (s: string) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(s);
type U = { id: string; email?: string; app_metadata?: Record<string, unknown>; user_metadata?: Record<string, unknown>; last_sign_in_at?: string | null; invited_at?: string | null; banned_until?: string | null };

async function adminCaller(req: Request) {
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return null;
  const { data, error } = await db.auth.getUser(token);
  if (error || !data.user) return null;
  const { data: p } = await db.from("people").select("id,name").eq("auth_user_id", data.user.id).eq("role", "admin").eq("active", true).maybeSingle();
  return p;
}
async function allUsers(): Promise<U[]> {
  const out: U[] = [];
  for (let page = 1; page < 20; page++) {
    const { data, error } = await db.auth.admin.listUsers({ page, perPage: 1000 });
    if (error) throw error;
    out.push(...(data.users as U[]));
    if (data.users.length < 1000) break;
  }
  return out;
}
const isRep = (u: U) => u.app_metadata?.lg_role === "sales_rep";
type P = { id: string; auth_user_id: string | null; name: string; email: string | null; active: boolean };
const view = (p: P, u?: U) => ({
  id: p.id, email: p.email, name: p.name,
  status: !p.active ? "off" : u?.last_sign_in_at ? "active" : "invited",
  last_sign_in_at: u?.last_sign_in_at || null,
});
const reps = async () => {
  const { data, error } = await db.from("people").select("id,auth_user_id,name,email,active").eq("role", "sales_rep").order("name");
  if (error) throw error;
  return data as P[];
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const me = await adminCaller(req);
  if (!me) return json({ code: "not_granted", message: "Only Operations (hub admins) can manage the sales team." }, 403);
  try {
    const a = await req.json();

    if (a.action === "list") {
      const users = new Map((await allUsers()).map((u) => [u.id, u]));
      return json({ reps: (await reps()).map((p) => view(p, p.auth_user_id ? users.get(p.auth_user_id) : undefined)) });
    }

    if (a.action === "invite") {
      const name = String(a.name || "").trim(), email = String(a.email || "").trim().toLowerCase();
      if (!name) return json({ code: "invalid", message: "Type their name." }, 400);
      if (!isEmail(email)) return json({ code: "invalid", message: "That email doesn't look right." }, 400);
      const { data: same } = await db.from("people").select("id,role").ilike("email", email).maybeSingle();
      if (same && same.role !== "sales_rep") return json({ code: "invalid", message: "That email already belongs to someone on the Bison team. Change their access on the Job Tracker's People page instead." }, 400);
      const redirectTo = SITE || undefined;
      let user = (await allUsers()).find((u) => (u.email || "").toLowerCase() === email);
      if (user && !isRep(user) && user.app_metadata?.lg) return json({ code: "invalid", message: "That email is the shared Lead Gen login." }, 400);
      let emailed = false, link: string | null = null;
      if (!user) {
        const r = await db.auth.admin.inviteUserByEmail(email, { redirectTo, data: { name } });
        if (!r.error && r.data.user) { user = r.data.user as U; emailed = true; }
        else {
          const g = await db.auth.admin.generateLink({ type: "invite", email, options: { redirectTo, data: { name } } });
          if (g.error) throw g.error;
          user = g.data.user as U; link = g.data.properties.action_link;
        }
      } else {
        const r = await db.auth.resetPasswordForEmail(email, { redirectTo });
        emailed = !r.error;
      }
      // lg_role stays on the sign-in only as a label; access comes from the team list
      await db.auth.admin.updateUserById(user!.id, { app_metadata: { ...(user!.app_metadata || {}), lg_role: "sales_rep", name }, user_metadata: { name }, ban_duration: "none" });
      const row = { auth_user_id: user!.id, name, email, role: "sales_rep", active: true };
      const w = same ? await db.from("people").update(row).eq("id", same.id) : await db.from("people").insert(row);
      if (w.error) throw w.error;
      if (!link) {
        const g = await db.auth.admin.generateLink({ type: user!.last_sign_in_at ? "recovery" : "invite", email, options: { redirectTo } });
        if (!g.error) link = g.data.properties.action_link;
      }
      return json({ emailed, link, rep: { id: user!.id, email, name } });
    }

    if (a.action === "active") {
      const p = (await reps()).find((x) => x.id === a.id);
      if (!p) return json({ code: "invalid", message: "That isn't a sales rep." }, 400);
      const w = await db.from("people").update({ active: !!a.active }).eq("id", p.id);
      if (w.error) throw w.error;
      if (p.auth_user_id) await db.auth.admin.updateUserById(p.auth_user_id, { ban_duration: a.active ? "none" : "876000h" });
      return json({ ok: true });
    }

    return json({ code: "invalid", message: "Unknown action" }, 400);
  } catch (e) {
    return json({ code: "unavailable", message: (e as { message?: string }).message || String(e) }, 400);
  }
});
