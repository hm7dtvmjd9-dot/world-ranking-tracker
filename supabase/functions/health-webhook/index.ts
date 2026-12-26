// Supabase Edge Function: health-webhook (v3)
// Secure Bridge for iOS Shortcuts (Apple Health -> Supabase biometrics_daily)
// - Newline-safe parser (multi-sample lists are summed for steps/kcal instead of gluing digits!)
// - Supports BOTH today's morning biometrics AND yesterday's completed steps/active_kcal/basal_kcal in ONE single 09:00 shortcut!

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

function parseShortcutMetric(val: unknown, mode: "sum" | "first" = "first"): number | null {
  if (val === undefined || val === null || val === "") return null;
  if (typeof val === "number") return Number.isFinite(val) ? val : null;
  const parts = Array.isArray(val)
    ? val
    : String(val).split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  const nums = parts.map(parseSingleNumber).filter((n): n is number => n !== null);
  if (nums.length === 0) return null;
  if (mode === "sum") return Math.round(nums.reduce((a, b) => a + b, 0) * 100) / 100;
  return nums[0];
}

function shiftIsoDate(isoDate: string, deltaDays: number): string {
  const dt = new Date(isoDate + "T12:00:00Z");
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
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

    const rowsToUpsert: Record<string, unknown>[] = [];

    const todayFields: Record<string, unknown> = {
      user_id: ownerUserId,
      log_date: logDate,
      updated_at: nowIso,
      source_flags: {
        ...(payload.source_flags || {}),
        apple_health_webhook: nowIso,
      },
    };
    const pointKeys = ["scale_weight_kg", "body_fat_pct", "sleep_hours", "rhr_bpm", "hrv_ms", "whoop_recovery_pct", "whoop_strain"];
    const sumKeys = ["steps", "active_kcal", "basal_kcal"];

    let hasTodayMetric = false;
    for (const k of pointKeys) {
      const parsed = parseShortcutMetric(payload[k], "first");
      if (parsed !== null) {
        todayFields[k] = parsed;
        hasTodayMetric = true;
      }
    }
    for (const k of sumKeys) {
      const parsed = parseShortcutMetric(payload[k], "sum");
      if (parsed !== null) {
        todayFields[k] = k === "steps" ? Math.round(parsed) : parsed;
        hasTodayMetric = true;
      }
    }
    if (hasTodayMetric) rowsToUpsert.push(todayFields);

    const yDate = String(payload.yesterday_date || shiftIsoDate(logDate, -1)).slice(0, 10);
    const ySteps = parseShortcutMetric(payload.yesterday_steps, "sum");
    const yActive = parseShortcutMetric(payload.yesterday_active_kcal, "sum");
    const yBasal = parseShortcutMetric(payload.yesterday_basal_kcal, "sum");
    if (ySteps !== null || yActive !== null || yBasal !== null) {
      const yFields: Record<string, unknown> = {
        user_id: ownerUserId,
        log_date: yDate,
        updated_at: nowIso,
        source_flags: { apple_health_webhook_yesterday: nowIso },
      };
      if (ySteps !== null) yFields.steps = Math.round(ySteps);
      if (yActive !== null) yFields.active_kcal = yActive;
      if (yBasal !== null) yFields.basal_kcal = yBasal;
      rowsToUpsert.push(yFields);
    }

    if (rowsToUpsert.length === 0) {
      return jsonResponse({ ok: true, message: "Keine numerischen Health-Werte im Payload gefunden.", log_date: logDate });
    }

    const { data, error } = await supabaseAdmin
      .from("biometrics_daily")
      .upsert(rowsToUpsert, { onConflict: "user_id,log_date" })
      .select();

    if (error) return jsonResponse({ error: error.message }, 400);
    return jsonResponse({ ok: true, synced_dates: rowsToUpsert.map((r) => r.log_date), records: data });
  } catch (err) {
    return jsonResponse({ error: String(err) }, 500);
  }
});
