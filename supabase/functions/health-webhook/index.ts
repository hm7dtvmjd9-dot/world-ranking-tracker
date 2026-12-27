// Supabase Edge Function: health-webhook (v4)
// Secure Bridge for iOS Shortcuts (Apple Health -> Supabase biometrics_daily)
// - Non-destructive per-date merge (never wipes yesterday's weight/HRV/RHR or nocturnal WHOOP HRV!)
// - Guards against Apple Watch + WHOOP 2x Basal Energy double-counting (>3200 kcal)
// - Supports BOTH today's morning biometrics AND yesterday's completed steps/active_kcal/basal_kcal in ONE 09:00 shortcut!

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-health-webhook-secret, x-webhook-secret",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });
}

function parseSingleNumber(token: unknown): number | null {
  if (token === undefined || token === null || token === "") return null;
  if (typeof token === "number") return Number.isFinite(token) ? token : null;
  let s = String(token).trim();
  if (!s) return null;
  if (s.includes(",") && s.includes(".")) {
    if (s.lastIndexOf(",") > s.lastIndexOf(".")) s = s.replace(/\./g, "").replace(",", ".");
    else s = s.replace(/,/g, "");
  } else if (s.includes(",")) {
    s = s.replace(",", ".");
  }
  const m = s.match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number(m[0]);
  return Number.isFinite(n) ? n : null;
}

function parseShortcutMetric(val: unknown, mode: "sum" | "first" | "avg" = "first"): number | null {
  if (val === undefined || val === null || val === "") return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  const parts = Array.isArray(val)
    ? val
    : String(val).split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const nums = parts.map(parseSingleNumber).filter((n): n is number => n !== null);
  if (nums.length === 0) return null;
  if (mode === "sum") return Math.round(nums.reduce((a, b) => a + b, 0) * 100) / 100;
  if (mode === "avg") return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 100) / 100;
  return nums[0];
}

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const dt = new Date(isoDate + "T12:00:00Z");
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

async function mergeUpsertBiometrics(
  supabaseAdmin: any,
  ownerUserId: string,
  logDate: string,
  patch: Record<string, unknown>,
  flagPatch: Record<string, unknown>
) {
  const { data: existing } = await supabaseAdmin
    .from("biometrics_daily")
    .select("*")
    .eq("user_id", ownerUserId)
    .eq("log_date", logDate)
    .maybeSingle();

  const merged: Record<string, unknown> = {
    ...(existing || {}),
    ...patch,
    user_id: ownerUserId,
    log_date: logDate,
    source_flags: {
      ...((existing && existing.source_flags) || {}),
      ...flagPatch,
    },
    updated_at: new Date().toISOString(),
  };

  if (existing && existing.hrv_ms != null && existing.source_flags?.whoop_hrv && patch.hrv_ms != null && !flagPatch.whoop_hrv) {
    merged.hrv_ms = existing.hrv_ms;
    (merged.source_flags as Record<string, unknown>).apple_watch_hrv_ms = patch.hrv_ms;
  }

  const { data, error } = await supabaseAdmin
    .from("biometrics_daily")
    .upsert(merged, { onConflict: "user_id,log_date" })
    .select()
    .single();
  if (error) throw new Error(error.message);
  return data;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  try {
    const expectedSecret = (Deno.env.get("HEALTH_WEBHOOK_SECRET") || "").trim();
    const ownerUserId = (Deno.env.get("OWNER_USER_ID") || "").trim();
    const provided = (
      req.headers.get("x-health-webhook-secret") ||
      req.headers.get("x-webhook-secret") ||
      ""
    ).trim();

    if (!expectedSecret) return jsonResponse({ error: "HEALTH_WEBHOOK_SECRET fehlt in den Supabase Secrets" }, 500);
    if (!ownerUserId) return jsonResponse({ error: "OWNER_USER_ID fehlt in den Supabase Secrets" }, 500);
    if (!provided) return jsonResponse({ error: "Header 'x-health-webhook-secret' fehlt oder ist leer im Kurzbefehl" }, 401);
    if (provided !== expectedSecret) return jsonResponse({ error: "Secret stimmt nicht überein" }, 401);

    const payload = await req.json();
    const logDate = String(payload.log_date || new Date().toISOString().slice(0, 10)).slice(0, 10);
    const nowIso = new Date().toISOString();

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const savedRecords: unknown[] = [];

    const todayPatch: Record<string, unknown> = {};
    const todayFlags: Record<string, unknown> = { ...(payload.source_flags || {}), apple_health_webhook: nowIso };
    const pointKeys = ["scale_weight_kg", "body_fat_pct", "sleep_hours", "rhr_bpm", "hrv_ms", "whoop_recovery_pct", "whoop_strain"];
    for (const k of pointKeys) {
      const parsed = parseShortcutMetric(payload[k], "first");
      if (parsed !== null) todayPatch[k] = parsed;
    }
    const todaySteps = parseShortcutMetric(payload.steps, "sum");
    if (todaySteps !== null) todayPatch.steps = Math.round(todaySteps);
    const todayActive = parseShortcutMetric(payload.active_kcal, "sum");
    if (todayActive !== null) todayPatch.active_kcal = todayActive;
    let todayBasal = parseShortcutMetric(payload.basal_kcal, "avg");
    if (todayBasal !== null) {
      if (todayBasal > 3200) {
        todayFlags.basal_kcal_raw_2x = todayBasal;
        todayBasal = Math.round((todayBasal / 2) * 10) / 10;
      }
      todayPatch.basal_kcal = todayBasal;
    }

    if (Object.keys(todayPatch).length > 0) {
      savedRecords.push(await mergeUpsertBiometrics(supabaseAdmin, ownerUserId, logDate, todayPatch, todayFlags));
    }

    const yDate = String(payload.yesterday_date || shiftIsoDate(logDate, -1)).slice(0, 10);
    const yPatch: Record<string, unknown> = {};
    const yFlags: Record<string, unknown> = { apple_health_webhook_yesterday: nowIso };

    const ySteps = parseShortcutMetric(payload.yesterday_steps, "sum");
    if (ySteps !== null) yPatch.steps = Math.round(ySteps);
    const yActive = parseShortcutMetric(payload.yesterday_active_kcal, "sum");
    if (yActive !== null) yPatch.active_kcal = yActive;
    let yBasal = parseShortcutMetric(payload.yesterday_basal_kcal, "avg");
    if (yBasal !== null) {
      if (yBasal > 3200) {
        yFlags.basal_kcal_raw_2x = yBasal;
        yBasal = Math.round((yBasal / 2) * 10) / 10;
      }
      yPatch.basal_kcal = yBasal;
    }

    if (Object.keys(yPatch).length > 0) {
      savedRecords.push(await mergeUpsertBiometrics(supabaseAdmin, ownerUserId, yDate, yPatch, yFlags));
    }

    // Auto-chain WHOOP API v2 & Google Health (Fitbit) daily sync so ONE 09:00 shortcut syncs all 3 ecosystems!
    const fnBase = `${Deno.env.get("SUPABASE_URL")}/functions/v1`;
    const chainedSync: Record<string, unknown> = {};
    await Promise.all(
      ["sync-whoop", "sync-google-health"].map(async (fn) => {
        try {
          const ctrl = new AbortController();
          const t = setTimeout(() => ctrl.abort(), 9000);
          const r = await fetch(`${fnBase}/${fn}?action=sync&days=7`, {
            method: "POST",
            headers: { "x-health-webhook-secret": expectedSecret },
            signal: ctrl.signal,
          });
          clearTimeout(t);
          const j = await r.json().catch(() => ({}));
          chainedSync[fn] = r.ok ? { ok: true, days_synced: j.days_synced ?? null } : { ok: false, status: r.status };
        } catch (e) {
          chainedSync[fn] = { ok: false, error: String(e).slice(0, 120) };
        }
      })
    );

    return jsonResponse({
      ok: true,
      synced_dates: savedRecords.map((r: any) => r.log_date),
      records: savedRecords,
      chained_wearables: chainedSync,
    });
  } catch (err) {
    return jsonResponse({ error: String(err) }, 500);
  }
});
