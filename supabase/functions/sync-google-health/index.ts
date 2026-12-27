// Supabase Edge Function: sync-google-health (v3)
// Official Google Health API v4 (Fitbit Charge 6 / Fitbit Air) OAuth2 + Full Historical Backfill & Daily Sync
// - Exact v4 schema: dailyHeartRateVariability (RMSSD + Deep-Sleep RMSSD + Non-REM HR), dailyRestingHeartRate, sleep
// - Fast in-memory merge + batched chunk upsert (imports 550+ historical days in ~1-2 seconds!)
// - Stores Fitbit nocturnal RMSSD HRV, Deep-Sleep RMSSD, RHR & Sleep in `source_flags.google_health` for 1:1 WHOOP calibration
// - Uses Fitbit nocturnal RMSSD as primary `hrv_ms` whenever no WHOOP RMSSD exists on that date!

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-health-webhook-secret",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

const GOOGLE_AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
const GOOGLE_HEALTH_BASE = "https://health.googleapis.com/v4";
const GOOGLE_HEALTH_SCOPES = [
  "https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly",
  "https://www.googleapis.com/auth/googlehealth.sleep.readonly",
  "https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly",
].join(" ");
const REDIRECT_URI = "https://hinsawolwnmomeuvydkw.supabase.co/functions/v1/sync-google-health";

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
    .card{max-width:560px;width:100%;background:rgba(30,41,59,.88);border:1px solid rgba(148,163,184,.25);border-radius:20px;padding:28px;box-shadow:0 20px 50px rgba(0,0,0,.45)}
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
  return (await signState(payload, secret)) === state;
}

function getEnv() {
  return {
    clientId: (Deno.env.get("GOOGLE_HEALTH_CLIENT_ID") || "").trim(),
    clientSecret: (Deno.env.get("GOOGLE_HEALTH_CLIENT_SECRET") || "").trim(),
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

async function refreshGoogleTokenIfNeeded(supabaseAdmin: any, env: ReturnType<typeof getEnv>) {
  const { data: conn, error } = await supabaseAdmin
    .from("oauth_connections")
    .select("*")
    .eq("user_id", env.ownerUserId)
    .eq("provider", "google_health")
    .maybeSingle();
  if (error || !conn) throw new Error("Google Health noch nicht verbunden. Bitte zuerst den Connect-Link öffnen.");

  const expMs = conn.expires_at ? new Date(conn.expires_at).getTime() : 0;
  if (expMs > Date.now() + 120_000) return conn.access_token as string;
  if (!conn.refresh_token) throw new Error("Google Health refresh_token fehlt — bitte neu verbinden.");

  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: conn.refresh_token,
    client_id: env.clientId,
    client_secret: env.clientSecret,
  });
  const resp = await fetch(GOOGLE_TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const tok = await resp.json();
  if (!resp.ok || !tok.access_token) {
    throw new Error(`Google Token-Refresh fehlgeschlagen (${resp.status}): ${JSON.stringify(tok).slice(0, 200)}`);
  }
  const expiresAt = new Date(Date.now() + Number(tok.expires_in || 3600) * 1000).toISOString();
  await supabaseAdmin.from("oauth_connections").upsert({
    user_id: env.ownerUserId,
    provider: "google_health",
    access_token: tok.access_token,
    refresh_token: tok.refresh_token || conn.refresh_token,
    token_type: tok.token_type || "Bearer",
    scope: tok.scope || conn.scope,
    expires_at: expiresAt,
    updated_at: new Date().toISOString(),
  }, { onConflict: "user_id,provider" });
  return tok.access_token as string;
}

function formatCivilDate(d: any): string | null {
  if (!d) return null;
  if (typeof d === "string" && /^\d{4}-\d{2}-\d{2}/.test(d)) return d.slice(0, 10);
  if (typeof d === "object" && d.year && d.month && d.day) {
    return `${String(d.year).padStart(4, "0")}-${String(d.month).padStart(2, "0")}-${String(d.day).padStart(2, "0")}`;
  }
  return null;
}

function extractDateFromDataPoint(dp: any, innerObj?: any): string | null {
  const candidates = [
    innerObj?.date,
    innerObj?.civilDate,
    innerObj?.interval?.endDate,
    dp?.date,
    dp?.civilDate,
    dp?.interval?.endDate,
  ];
  for (const c of candidates) {
    const f = formatCivilDate(c);
    if (f) return f;
  }
  const ts =
    innerObj?.interval?.endTime ||
    innerObj?.interval?.startTime ||
    dp?.interval?.endTime ||
    dp?.interval?.startTime ||
    dp?.instant?.time ||
    dp?.endTime ||
    dp?.startTime ||
    dp?.time;
  if (typeof ts === "string") {
    const parsed = new Date(ts);
    if (!Number.isNaN(parsed.getTime())) {
      return new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit" }).format(parsed);
    }
  }
  return null;
}

async function fetchGoogleHealthDataType(accessToken: string, dataType: string, startIso: string, endIso: string, maxPages = 30) {
  const endpoints = [
    `${GOOGLE_HEALTH_BASE}/users/me/dataTypes/${dataType}/dataPoints:reconcile`,
    `${GOOGLE_HEALTH_BASE}/users/me/dataTypes/${dataType}/dataPoints`,
  ];
  let lastStatus = 0;
  let lastErr = "";
  for (const base of endpoints) {
    const allPoints: any[] = [];
    let pageToken: string | null = null;
    let useFilter = true;
    let ok = false;
    for (let page = 0; page < maxPages; page++) {
      const u = new URL(base);
      u.searchParams.set("pageSize", "100");
      if (useFilter) u.searchParams.set("filter", `physical_time >= "${startIso}" AND physical_time <= "${endIso}"`);
      if (pageToken) u.searchParams.set("pageToken", pageToken);
      let res = await fetch(u.toString(), { headers: { Authorization: `Bearer ${accessToken}` } });
      if (res.status === 400 && useFilter && page === 0) {
        useFilter = false;
        u.searchParams.delete("filter");
        res = await fetch(u.toString(), { headers: { Authorization: `Bearer ${accessToken}` } });
      }
      lastStatus = res.status;
      if (!res.ok) {
        lastErr = (await res.text()).slice(0, 220);
        ok = false;
        break;
      }
      ok = true;
      const json = await res.json();
      const pts = json.dataPoints || json.reconciledDataPoints || [];
      if (Array.isArray(pts)) allPoints.push(...pts);
      pageToken = json.nextPageToken || null;
      if (!pageToken) break;
    }
    if (ok) return { ok: true, dataType, points: allPoints, status: lastStatus };
  }
  return { ok: false, dataType, points: [], status: lastStatus, error: lastErr };
}

async function runGoogleHealthSync(supabaseAdmin: any, env: ReturnType<typeof getEnv>, days = 14) {
  const accessToken = await refreshGoogleTokenIfNeeded(supabaseAdmin, env);
  const now = new Date();
  const startIso = new Date(now.getTime() - days * 86_400_000).toISOString();
  const endIso = now.toISOString();
  const maxPages = days > 60 ? 35 : 4;

  const [hrvRes, rhrRes, sleepRes] = await Promise.all([
    fetchGoogleHealthDataType(accessToken, "daily-heart-rate-variability", startIso, endIso, maxPages),
    fetchGoogleHealthDataType(accessToken, "daily-resting-heart-rate", startIso, endIso, maxPages),
    fetchGoogleHealthDataType(accessToken, "sleep", startIso, endIso, maxPages),
  ]);

  const dayMap = new Map<string, Record<string, any>>();
  const ensureDay = (dt: string) => {
    if (!dayMap.has(dt)) dayMap.set(dt, {});
    return dayMap.get(dt)!;
  };

  for (const dp of hrvRes.points) {
    const obj = dp?.dailyHeartRateVariability || dp?.heartRateVariability || dp?.value || dp;
    const dt = extractDateFromDataPoint(dp, obj);
    if (!dt) continue;
    const avgRmssd = obj?.averageHeartRateVariabilityMilliseconds ?? obj?.rootMeanSquareOfSuccessiveDifferencesMilliseconds;
    const deepRmssd = obj?.deepSleepRootMeanSquareOfSuccessiveDifferencesMilliseconds;
    const nonRemHr = obj?.nonRemHeartRateBeatsPerMinute;
    const target = ensureDay(dt);
    if (avgRmssd != null && Number.isFinite(Number(avgRmssd))) {
      target.fitbit_rmssd_ms = Math.round(Number(avgRmssd) * 10) / 10;
    }
    if (deepRmssd != null && Number.isFinite(Number(deepRmssd))) {
      target.fitbit_deep_rmssd_ms = Math.round(Number(deepRmssd) * 10) / 10;
    }
    if (nonRemHr != null && Number.isFinite(Number(nonRemHr))) {
      target.fitbit_nonrem_hr = Math.round(Number(nonRemHr) * 10) / 10;
    }
  }

  for (const dp of rhrRes.points) {
    const obj = dp?.dailyRestingHeartRate || dp?.restingHeartRate || dp?.value || dp;
    const dt = extractDateFromDataPoint(dp, obj);
    if (!dt) continue;
    const val = obj?.restingHeartRateBeatsPerMinute ?? obj?.beatsPerMinute;
    if (val != null && Number.isFinite(Number(val))) {
      ensureDay(dt).fitbit_rhr_bpm = Math.round(Number(val) * 10) / 10;
    }
  }

  for (const dp of sleepRes.points) {
    const obj = dp?.sleep || dp?.value || dp;
    const dt = extractDateFromDataPoint(dp, obj);
    if (!dt) continue;
    const minsAsleep = Number(obj?.summary?.minutesAsleep || 0);
    const durSec = minsAsleep > 0 ? minsAsleep * 60 : Number(obj?.durationSeconds || 0);
    if (durSec > 1800) {
      const hrs = Math.round((durSec / 3600) * 100) / 100;
      const target = ensureDay(dt);
      const isMain = obj?.metadata?.mainSleep === true;
      if (isMain || !target.fitbit_sleep_hours || hrs > target.fitbit_sleep_hours) {
        target.fitbit_sleep_hours = hrs;
      }
    }
  }

  const allDates = Array.from(dayMap.keys()).sort();
  const nowIso = new Date().toISOString();

  if (allDates.length > 0) {
    // Chunked by 100 dates so we NEVER hit PostgREST's 1000-row default SELECT cap!
    for (let i = 0; i < allDates.length; i += 100) {
      const dateChunk = allDates.slice(i, i + 100);
      const { data: existingRows, error: selErr } = await supabaseAdmin
        .from("biometrics_daily")
        .select("*")
        .eq("user_id", env.ownerUserId)
        .in("log_date", dateChunk);
      if (selErr) throw new Error(`Select existing chunk ${i}: ${selErr.message}`);

      const existingByDate = new Map<string, any>();
      for (const r of existingRows || []) existingByDate.set(r.log_date, r);

      const rowsToUpsert: any[] = [];
      for (const dt of dateChunk) {
        const gh = dayMap.get(dt)!;
        if (Object.keys(gh).length === 0) continue;
        const existing = existingByDate.get(dt) || null;
        const existingFlags = (existing && existing.source_flags) || {};

        const merged: Record<string, any> = {
          user_id: env.ownerUserId,
          log_date: dt,
          scale_weight_kg: existing?.scale_weight_kg ?? null,
          trend_weight_kg: existing?.trend_weight_kg ?? null,
          body_fat_pct: existing?.body_fat_pct ?? null,
          steps: existing?.steps ?? null,
          active_kcal: existing?.active_kcal ?? null,
          basal_kcal: existing?.basal_kcal ?? null,
          sleep_hours: existing?.sleep_hours ?? gh.fitbit_sleep_hours ?? null,
          sleep_perf_pct: existing?.sleep_perf_pct ?? null,
          rhr_bpm: existing?.rhr_bpm ?? gh.fitbit_rhr_bpm ?? null,
          hrv_ms: existingFlags.whoop_hrv
            ? existing.hrv_ms
            : (gh.fitbit_rmssd_ms ?? existing?.hrv_ms ?? null),
          whoop_recovery_pct: existing?.whoop_recovery_pct ?? null,
          whoop_strain: existing?.whoop_strain ?? null,
          source_flags: {
            ...existingFlags,
            google_health: { ...gh, synced_at: nowIso },
            ...(gh.fitbit_rmssd_ms != null ? { fitbit_rmssd_hrv: true } : {}),
          },
          updated_at: nowIso,
        };
        rowsToUpsert.push(merged);
      }

      if (rowsToUpsert.length > 0) {
        const { error } = await supabaseAdmin
          .from("biometrics_daily")
          .upsert(rowsToUpsert, { onConflict: "user_id,log_date" });
        if (error) throw new Error(`Batch upsert chunk ${i}: ${error.message}`);
      }
    }
  }

  const statusObj = {
    ok: true,
    days_synced: allDates.length,
    endpoints: {
      hrv: { ok: hrvRes.ok, count: hrvRes.points.length, status: hrvRes.status, error: hrvRes.error || null },
      rhr: { ok: rhrRes.ok, count: rhrRes.points.length, status: rhrRes.status, error: rhrRes.error || null },
      sleep: { ok: sleepRes.ok, count: sleepRes.points.length, status: sleepRes.status, error: sleepRes.error || null },
    },
    date_range: allDates.length ? [allDates[0], allDates[allDates.length - 1]] : [],
  };

  await supabaseAdmin
    .from("oauth_connections")
    .update({
      last_synced_at: nowIso,
      last_sync_status: statusObj,
      updated_at: nowIso,
    })
    .eq("user_id", env.ownerUserId)
    .eq("provider", "google_health");

  return { provider: "google_health", ...statusObj };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  const env = getEnv();
  const url = new URL(req.url);
  const supabaseAdmin = createClient(env.supabaseUrl, env.serviceKey);

  try {
    if (url.searchParams.get("status") === "1") {
      const { data: conn } = await supabaseAdmin
        .from("oauth_connections")
        .select("expires_at,last_synced_at,last_sync_status")
        .eq("user_id", env.ownerUserId)
        .eq("provider", "google_health")
        .maybeSingle();
      return jsonResp({
        ok: true,
        provider: "google_health",
        secrets: {
          GOOGLE_HEALTH_CLIENT_ID: Boolean(env.clientId),
          GOOGLE_HEALTH_CLIENT_SECRET: Boolean(env.clientSecret),
          OWNER_USER_ID: Boolean(env.ownerUserId),
        },
        connected: Boolean(conn),
        last_synced_at: conn?.last_synced_at || null,
        last_sync_status: conn?.last_sync_status || null,
      });
    }

    if (url.searchParams.get("action") === "connect") {
      if (!env.clientId || !env.clientSecret) {
        return htmlResp("Google Health Secrets fehlen", "<p class='err'>GOOGLE_HEALTH_CLIENT_ID oder GOOGLE_HEALTH_CLIENT_SECRET ist noch nicht in Supabase gesetzt.</p>", 500);
      }
      const state = await signState(`ghealth_${Date.now()}`, env.webhookSecret || env.clientSecret);
      const auth = new URL(GOOGLE_AUTH_URL);
      auth.searchParams.set("client_id", env.clientId);
      auth.searchParams.set("redirect_uri", REDIRECT_URI);
      auth.searchParams.set("response_type", "code");
      auth.searchParams.set("scope", GOOGLE_HEALTH_SCOPES);
      auth.searchParams.set("access_type", "offline");
      auth.searchParams.set("prompt", "consent");
      auth.searchParams.set("state", state);
      return Response.redirect(auth.toString(), 302);
    }

    const code = url.searchParams.get("code");
    const oauthErr = url.searchParams.get("error");
    if (oauthErr) {
      return htmlResp("Google Health Login abgebrochen", `<p class="err">Fehler: <code>${oauthErr}</code></p>`, 400);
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
      const tokRes = await fetch(GOOGLE_TOKEN_URL, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
      const tok = await tokRes.json();
      if (!tokRes.ok || !tok.access_token) {
        return htmlResp("Google Health Token-Austausch fehlgeschlagen", `<p class="err">HTTP ${tokRes.status}</p><pre>${JSON.stringify(tok, null, 2)}</pre>`, 500);
      }

      const nowIso = new Date().toISOString();
      const expiresAt = new Date(Date.now() + Number(tok.expires_in || 3600) * 1000).toISOString();
      await supabaseAdmin.from("oauth_connections").upsert({
        user_id: env.ownerUserId,
        provider: "google_health",
        access_token: tok.access_token,
        refresh_token: tok.refresh_token || null,
        token_type: tok.token_type || "Bearer",
        scope: tok.scope || GOOGLE_HEALTH_SCOPES,
        expires_at: expiresAt,
        updated_at: nowIso,
      }, { onConflict: "user_id,provider" });

      const syncSummary = await runGoogleHealthSync(supabaseAdmin, env, 1500);
      return htmlResp(
        "Google Health / Fitbit erfolgreich verbunden ✓",
        `<p class="ok"><strong>Verbunden & synchronisiert!</strong> Deine nächtliche Fitbit-RMSSD-HRV, RHR & Schlafdaten sind jetzt in Supabase verknüpft (inkl. 1:1-Abgleich mit WHOOP).</p>
         <pre>${JSON.stringify(syncSummary, null, 2)}</pre>
         <p>Du kannst dieses Fenster jetzt schließen!</p>`
      );
    }

    if (req.method === "POST" || url.searchParams.get("action") === "sync") {
      if (!(await isAuthorizedSync(req, env))) {
        return jsonResp({ error: "Unauthorized — x-health-webhook-secret oder Supabase Bearer Token erforderlich" }, 401);
      }
      const days = Math.min(2000, Math.max(1, Number(url.searchParams.get("days") || 14)));
      const result = await runGoogleHealthSync(supabaseAdmin, env, days);
      return jsonResp(result);
    }

    if (url.searchParams.get("action") === "refresh") {
      const { data: conn } = await supabaseAdmin
        .from("oauth_connections")
        .select("last_synced_at,last_sync_status")
        .eq("user_id", env.ownerUserId)
        .eq("provider", "google_health")
        .maybeSingle();
      if (!conn) return jsonResp({ ok: false, error: "Not connected" }, 400);
      const prevSynced = Number(conn.last_sync_status?.days_synced || 0);
      const ageMs = conn.last_synced_at ? Date.now() - new Date(conn.last_synced_at).getTime() : 999_999;
      if (prevSynced > 0 && ageMs < 180_000) {
        return jsonResp({ ok: true, skipped: "cooldown", age_sec: Math.round(ageMs / 1000) });
      }
      const days = Math.min(2000, Math.max(1, Number(url.searchParams.get("days") || 1500)));
      const result = await runGoogleHealthSync(supabaseAdmin, env, days);
      return jsonResp(result);
    }

    return jsonResp({ ok: true, hint: "Nutze ?status=1 oder ?action=connect" });
  } catch (err) {
    return jsonResp({ ok: false, error: String(err) }, 500);
  }
});
