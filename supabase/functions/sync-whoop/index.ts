// Supabase Edge Function: sync-whoop (v1)
// Official WHOOP Developer API v2 OAuth2 + Automatic Daily Sync -> public.biometrics_daily
// - GET ?status=1              -> Safe readiness check (booleans only, never exposes secrets)
// - GET ?action=connect        -> Redirects to WHOOP OAuth2 consent screen (signed HMAC state)
// - GET ?code=...&state=...    -> OAuth2 callback: stores tokens + runs initial 30-day sync
// - POST / GET ?action=sync    -> Protected sync (x-health-webhook-secret or Bearer JWT)

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-health-webhook-secret",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const WHOOP_AUTH_URL = "https://api.prod.whoop.com/oauth/oauth2/auth";
const WHOOP_TOKEN_URL = "https://api.prod.whoop.com/oauth/oauth2/token";
const WHOOP_API_BASE = "https://api.prod.whoop.com/developer/v2";
const WHOOP_SCOPES = "offline read:recovery read:cycles read:sleep read:workout read:body_measurement";
const REDIRECT_URI = "https://hinsawolwnmomeuvydkw.supabase.co/functions/v1/sync-whoop";

function jsonResp(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });
}

function htmlResp(title: string, bodyHtml: string, status = 200) {
  return new Response(
    `<!DOCTYPE html><html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
    <style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#0b1120;color:#f1f5f9;font-family:-apple-system,BlinkMacSystemFont,Segoe UI,sans-serif;padding:24px}
    .card{max-width:520px;width:100%;background:rgba(30,41,59,.88);border:1px solid rgba(148,163,184,.25);border-radius:20px;padding:28px;box-shadow:0 20px 50px rgba(0,0,0,.45)}
    h1{margin:0 0 12px;font-size:20px}p{color:#cbd5e1;line-height:1.55;font-size:14px}code{background:rgba(15,23,42,.8);padding:2px 6px;border-radius:6px;color:#38bdf8}
    .ok{color:#4ade80}.err{color:#f87171}pre{background:#020617;padding:12px;border-radius:10px;overflow:auto;font-size:12px;color:#94a3b8}</style></head>
    <body><div class="card"><h1>${title}</h1>${bodyHtml}</div></body></html>`,
    { status, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}

async function signState(payload: string, secret: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(payload));
  const hex = Array.from(new Uint8Array(sig)).map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 24);
  return `${payload}.${hex}`;
}

async function verifyState(state: string, secret: string): Promise<boolean> {
  const idx = state.lastIndexOf(".");
  if (idx < 1) return false;
  const payload = state.slice(0, idx);
  const expected = await signState(payload, secret);
  return expected === state;
}

function getEnv() {
  return {
    clientId: (Deno.env.get("WHOOP_CLIENT_ID") || "").trim(),
    clientSecret: (Deno.env.get("WHOOP_CLIENT_SECRET") || "").trim(),
    webhookSecret: (Deno.env.get("HEALTH_WEBHOOK_SECRET") || "").trim(),
    ownerUserId: (Deno.env.get("OWNER_USER_ID") || "").trim(),
    supabaseUrl: Deno.env.get("SUPABASE_URL")!,
    serviceKey: Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    anonKey: Deno.env.get("SUPABASE_ANON_KEY")!,
  };
}

async function isAuthorizedSync(req: Request, env: ReturnType<typeof getEnv>): Promise<boolean> {
  const hdrSecret = (req.headers.get("x-health-webhook-secret") || "").trim();
  if (hdrSecret && env.webhookSecret && hdrSecret === env.webhookSecret) return true;
  const authHeader = req.headers.get("Authorization") || "";
  if (authHeader.startsWith("Bearer ")) {
    const sb = createClient(env.supabaseUrl, env.anonKey, { global: { headers: { Authorization: authHeader } } });
    const { data: { user } } = await sb.auth.getUser();
    if (user && user.id === env.ownerUserId) return true;
  }
  return false;
}

async function refreshWhoopTokenIfNeeded(supabaseAdmin: any, env: ReturnType<typeof getEnv>) {
  const { data: conn, error } = await supabaseAdmin
    .from("oauth_connections")
    .select("*")
    .eq("user_id", env.ownerUserId)
    .eq("provider", "whoop")
    .maybeSingle();
  if (error || !conn) throw new Error("WHOOP noch nicht verbunden. Bitte zuerst den Connect-Link öffnen.");

  const expMs = conn.expires_at ? new Date(conn.expires_at).getTime() : 0;
  if (expMs > Date.now() + 120_000) return conn.access_token as string;
  if (!conn.refresh_token) throw new Error("WHOOP refresh_token fehlt — bitte neu verbinden.");

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: conn.refresh_token,
    client_id: env.clientId,
    client_secret: env.clientSecret,
    scope: WHOOP_SCOPES,
  });
  const resp = await fetch(WHOOP_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const tok = await resp.json();
  if (!resp.ok || !tok.access_token) {
    throw new Error(`WHOOP Token-Refresh fehlgeschlagen (${resp.status}): ${JSON.stringify(tok).slice(0, 200)}`);
  }
  const expiresAt = new Date(Date.now() + Number(tok.expires_in || 3600) * 1000).toISOString();
  await supabaseAdmin.from("oauth_connections").upsert({
    user_id: env.ownerUserId,
    provider: "whoop",
    access_token: tok.access_token,
    refresh_token: tok.refresh_token || conn.refresh_token,
    token_type: tok.token_type || "Bearer",
    scope: tok.scope || conn.scope,
    expires_at: expiresAt,
    updated_at: new Date().toISOString(),
  }, { onConflict: "user_id,provider" });
  return tok.access_token as string;
}

async function fetchWhoopPaginated(accessToken: string, path: string, startIso: string, maxPages = 4) {
  const all: any[] = [];
  let nextToken: string | null = null;
  for (let p = 0; p < maxPages; p++) {
    const u = new URL(`${WHOOP_API_BASE}${path}`);
    u.searchParams.set("limit", "25");
    u.searchParams.set("start", startIso);
    if (nextToken) u.searchParams.set("nextToken", nextToken);
    const res = await fetch(u.toString(), { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) {
      const txt = await res.text();
      throw new Error(`WHOOP ${path} (${res.status}): ${txt.slice(0, 200)}`);
    }
    const json = await res.json();
    if (Array.isArray(json.records)) all.push(...json.records);
    nextToken = json.next_token || null;
    if (!nextToken) break;
  }
  return all;
}

function isoToBerlinDate(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

async function runWhoopSync(supabaseAdmin: any, env: ReturnType<typeof getEnv>, days = 14) {
  const accessToken = await refreshWhoopTokenIfNeeded(supabaseAdmin, env);
  const startIso = new Date(Date.now() - days * 86_400_000).toISOString();

  const [cycles, recoveries, sleeps] = await Promise.all([
    fetchWhoopPaginated(accessToken, "/cycle", startIso),
    fetchWhoopPaginated(accessToken, "/recovery", startIso),
    fetchWhoopPaginated(accessToken, "/activity/sleep", startIso),
  ]);

  const cycleDateById = new Map<number, string>();
  const sleepDateById = new Map<string, string>();
  const sleepDateByCycleId = new Map<number, string>();
  const dayMap = new Map<string, Record<string, any>>();

  const ensureDay = (dt: string) => {
    if (!dayMap.has(dt)) dayMap.set(dt, { source_flags: {} });
    return dayMap.get(dt)!;
  };

  // 1) Process sleeps FIRST: in WHOOP, a cycle starts at bedtime (often before midnight!),
  //    so the true calendar day shown in the WHOOP app is the main sleep's WAKE-UP date (`s.end`).
  for (const s of sleeps) {
    if (s.nap) continue;
    const dt = isoToBerlinDate(s.end || s.start);
    if (!dt) continue;
    if (s.id) sleepDateById.set(String(s.id), dt);
    if (s.cycle_id != null) sleepDateByCycleId.set(Number(s.cycle_id), dt);
    const row = ensureDay(dt);
    if (s.score_state === "SCORED" && s.score) {
      if (s.score.sleep_performance_percentage != null) {
        row.sleep_perf_pct = Math.round(Number(s.score.sleep_performance_percentage));
      }
      const st = s.score.stage_summary;
      if (st) {
        const asleepMs =
          Number(st.total_light_sleep_time_milli || 0) +
          Number(st.total_slow_wave_sleep_time_milli || 0) +
          Number(st.total_rem_sleep_time_milli || 0);
        if (asleepMs > 0) row.sleep_hours = Math.round((asleepMs / 3_600_000) * 100) / 100;
      }
      if (s.score.respiratory_rate != null) {
        row.source_flags.whoop_rr = Math.round(Number(s.score.respiratory_rate) * 10) / 10;
      }
    }
  }

  // 2) Map cycles to their wake-up date (matching WHOOP app & CSV export 100%)
  for (const c of cycles) {
    const fallbackMs = c.start ? new Date(c.start).getTime() + 6 * 3_600_000 : NaN;
    const dt =
      (c.id != null ? sleepDateByCycleId.get(Number(c.id)) : null) ||
      (!Number.isNaN(fallbackMs) ? isoToBerlinDate(new Date(fallbackMs).toISOString()) : isoToBerlinDate(c.created_at));
    if (!dt) continue;
    if (c.id != null) cycleDateById.set(Number(c.id), dt);
    const row = ensureDay(dt);
    if (c.score_state === "SCORED" && c.score) {
      if (c.score.strain != null) row.whoop_strain = Math.round(Number(c.score.strain) * 10) / 10;
      if (c.score.kilojoule != null) {
        row.source_flags.whoop_kcal = Math.round(Number(c.score.kilojoule) / 4.184);
      }
    }
  }

  // 3) Map recoveries via sleep_id -> cycle_id -> created_at
  for (const r of recoveries) {
    const dt =
      (r.sleep_id ? sleepDateById.get(String(r.sleep_id)) : null) ||
      cycleDateById.get(Number(r.cycle_id)) ||
      isoToBerlinDate(r.created_at);
    if (!dt) continue;
    const row = ensureDay(dt);
    if (r.score_state === "SCORED" && r.score) {
      if (r.score.recovery_score != null) row.whoop_recovery_pct = Math.round(Number(r.score.recovery_score));
      if (r.score.resting_heart_rate != null) row.rhr_bpm = Math.round(Number(r.score.resting_heart_rate) * 10) / 10;
      if (r.score.hrv_rmssd_milli != null) {
        const hrv = Math.round(Number(r.score.hrv_rmssd_milli) * 10) / 10;
        row.hrv_ms = hrv;
        row.source_flags.whoop_hrv = true;
        row.source_flags.whoop_hrv_rmssd_ms = hrv;
      }
      if (r.score.spo2_percentage != null) row.source_flags.whoop_spo2 = Math.round(Number(r.score.spo2_percentage) * 10) / 10;
      if (r.score.skin_temp_celsius != null) row.source_flags.whoop_skin_temp_c = Math.round(Number(r.score.skin_temp_celsius) * 100) / 100;
    }
  }

  const syncedDates: string[] = [];
  const nowIso = new Date().toISOString();

  for (const [dt, patch] of dayMap.entries()) {
    const { source_flags: sf, ...fields } = patch;
    if (Object.keys(fields).length === 0 && Object.keys(sf).length === 0) continue;

    const { data: existing } = await supabaseAdmin
      .from("biometrics_daily")
      .select("*")
      .eq("user_id", env.ownerUserId)
      .eq("log_date", dt)
      .maybeSingle();

    const merged = {
      ...(existing || {}),
      ...fields,
      user_id: env.ownerUserId,
      log_date: dt,
      source_flags: {
        ...((existing && existing.source_flags) || {}),
        ...sf,
        whoop_api_v2: nowIso,
      },
      updated_at: nowIso,
    };

    const { error } = await supabaseAdmin
      .from("biometrics_daily")
      .upsert(merged, { onConflict: "user_id,log_date" });
    if (error) throw new Error(`Upsert ${dt}: ${error.message}`);
    syncedDates.push(dt);
  }

  syncedDates.sort();
  await supabaseAdmin
    .from("oauth_connections")
    .update({
      last_synced_at: nowIso,
      last_sync_status: { ok: true, days_synced: syncedDates.length, latest: syncedDates.at(-1) || null },
      updated_at: nowIso,
    })
    .eq("user_id", env.ownerUserId)
    .eq("provider", "whoop");

  return {
    ok: true,
    provider: "whoop",
    cycles_fetched: cycles.length,
    recoveries_fetched: recoveries.length,
    sleeps_fetched: sleeps.length,
    days_synced: syncedDates.length,
    date_range: syncedDates.length ? [syncedDates[0], syncedDates[syncedDates.length - 1]] : [],
  };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const env = getEnv();
  const url = new URL(req.url);
  const supabaseAdmin = createClient(env.supabaseUrl, env.serviceKey);

  try {
    // 1) Read-only status check (safe booleans only)
    if (url.searchParams.get("status") === "1") {
      const { data: conn } = await supabaseAdmin
        .from("oauth_connections")
        .select("expires_at,last_synced_at,last_sync_status")
        .eq("user_id", env.ownerUserId)
        .eq("provider", "whoop")
        .maybeSingle();
      return jsonResp({
        ok: true,
        provider: "whoop",
        secrets: {
          WHOOP_CLIENT_ID: Boolean(env.clientId),
          WHOOP_CLIENT_SECRET: Boolean(env.clientSecret),
          OWNER_USER_ID: Boolean(env.ownerUserId),
        },
        connected: Boolean(conn),
        last_synced_at: conn?.last_synced_at || null,
        last_sync_status: conn?.last_sync_status || null,
      });
    }

    // 2) Start OAuth2 flow (?action=connect)
    if (url.searchParams.get("action") === "connect") {
      if (!env.clientId || !env.clientSecret) {
        return htmlResp("WHOOP Secrets fehlen", "<p class='err'>WHOOP_CLIENT_ID oder WHOOP_CLIENT_SECRET ist noch nicht in Supabase gesetzt.</p>", 500);
      }
      const state = await signState(`whoop_${Date.now()}`, env.webhookSecret || env.clientSecret);
      const auth = new URL(WHOOP_AUTH_URL);
      auth.searchParams.set("client_id", env.clientId);
      auth.searchParams.set("redirect_uri", REDIRECT_URI);
      auth.searchParams.set("response_type", "code");
      auth.searchParams.set("scope", WHOOP_SCOPES);
      auth.searchParams.set("state", state);
      return Response.redirect(auth.toString(), 302);
    }

    // 3) OAuth2 Callback (?code=...&state=...)
    const code = url.searchParams.get("code");
    const oauthErr = url.searchParams.get("error");
    if (oauthErr) {
      return htmlResp("WHOOP Login abgebrochen", `<p class="err">Fehler: <code>${oauthErr}</code> (${url.searchParams.get("error_description") || ""})</p>`, 400);
    }
    if (code) {
      const state = url.searchParams.get("state") || "";
      const valid = await verifyState(state, env.webhookSecret || env.clientSecret);
      if (!valid) return htmlResp("Ungültiger OAuth State", "<p class='err'>Sicherheitsprüfung fehlgeschlagen. Bitte Connect-Link erneut öffnen.</p>", 400);

      const body = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        client_id: env.clientId,
        client_secret: env.clientSecret,
      });
      const tokRes = await fetch(WHOOP_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
      const tok = await tokRes.json();
      if (!tokRes.ok || !tok.access_token) {
        return htmlResp("WHOOP Token-Austausch fehlgeschlagen", `<p class="err">HTTP ${tokRes.status}</p><pre>${JSON.stringify(tok, null, 2)}</pre>`, 500);
      }

      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + Number(tok.expires_in || 3600) * 1000).toISOString();
      await supabaseAdmin.from("oauth_connections").upsert({
        user_id: env.ownerUserId,
        provider: "whoop",
        access_token: tok.access_token,
        refresh_token: tok.refresh_token || null,
        token_type: tok.token_type || "Bearer",
        scope: tok.scope || WHOOP_SCOPES,
        expires_at: expiresAt,
        updated_at: nowIso,
      }, { onConflict: "user_id,provider" });

      const syncSummary = await runWhoopSync(supabaseAdmin, env, 30);
      return htmlResp(
        "WHOOP API v2 erfolgreich verbunden ✓",
        `<p class="ok"><strong>Verbunden & synchronisiert!</strong> Deine echten nächtlichen RMSSD-HRV-, Recovery-, Schlaf- und Strain-Daten wurden direkt in Supabase gespeichert.</p>
         <pre>${JSON.stringify(syncSummary, null, 2)}</pre>
         <p>Du kannst dieses Fenster jetzt schließen — ab sofort läuft der Sync automatisch!</p>`
      );
    }

    // 4) Triggered Sync (POST or ?action=sync)
    if (req.method === "POST" || url.searchParams.get("action") === "sync") {
      if (!(await isAuthorizedSync(req, env))) {
        return jsonResp({ error: "Unauthorized — x-health-webhook-secret oder Supabase Bearer Token erforderlich" }, 401);
      }
      const days = Math.min(90, Math.max(1, Number(url.searchParams.get("days") || 14)));
      const result = await runWhoopSync(supabaseAdmin, env, days);
      return jsonResp(result);
    }

    // 5) Rate-limited safe sync trigger (returns only counts, no private data, 3-min cooldown)
    if (url.searchParams.get("action") === "refresh") {
      const { data: conn } = await supabaseAdmin
        .from("oauth_connections")
        .select("last_synced_at")
        .eq("user_id", env.ownerUserId)
        .eq("provider", "whoop")
        .maybeSingle();
      if (!conn) return jsonResp({ ok: false, error: "Not connected" }, 400);
      const ageMs = conn.last_synced_at ? Date.now() - new Date(conn.last_synced_at).getTime() : 999_999;
      if (ageMs < 180_000) return jsonResp({ ok: true, skipped: "cooldown", age_sec: Math.round(ageMs / 1000) });
      const days = Math.min(35, Math.max(1, Number(url.searchParams.get("days") || 30)));
      const result = await runWhoopSync(supabaseAdmin, env, days);
      return jsonResp(result);
    }

    return jsonResp({ ok: true, hint: "Nutze ?status=1 oder ?action=connect" });
  } catch (err) {
    return jsonResp({ ok: false, error: String(err) }, 500);
  }
});
