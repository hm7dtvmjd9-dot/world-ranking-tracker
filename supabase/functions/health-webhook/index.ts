// Supabase Edge Function: health-webhook
// Secure Bridge for iOS Shortcuts (Apple Health -> Supabase biometrics_daily)
// Protected by X-Health-Webhook-Secret header + single-user OWNER_USER_ID secret.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, jsonResponse } from "../_shared/cors.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ error: "Method not allowed" }, 405);

  try {
    const expectedSecret = Deno.env.get("HEALTH_WEBHOOK_SECRET");
    const ownerUserId = Deno.env.get("OWNER_USER_ID");
    const provided = req.headers.get("x-health-webhook-secret") || "";

    if (!expectedSecret || !ownerUserId || provided !== expectedSecret) {
      return jsonResponse({ error: "Invalid webhook secret" }, 401);
    }

    const payload = await req.json();
    const logDate = String(payload.log_date || new Date().toISOString().slice(0, 10)).slice(0, 10);

    const supabaseAdmin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!
    );

    const updateFields: Record<string, unknown> = {
      user_id: ownerUserId,
      log_date: logDate,
      updated_at: new Date().toISOString(),
    };

    const allowedKeys = [
      "scale_weight_kg", "body_fat_pct", "active_kcal", "basal_kcal",
      "steps", "sleep_hours", "rhr_bpm", "hrv_ms", "whoop_recovery_pct", "whoop_strain"
    ];
    for (const k of allowedKeys) {
      if (payload[k] !== undefined && payload[k] !== null && payload[k] !== "") {
        updateFields[k] = Number(payload[k]);
      }
    }
    updateFields["source_flags"] = {
      ...(payload.source_flags || {}),
      apple_health_webhook: new Date().toISOString(),
    };

    const { data, error } = await supabaseAdmin
      .from("biometrics_daily")
      .upsert(updateFields, { onConflict: "user_id,log_date" })
      .select()
      .single();

    if (error) return jsonResponse({ error: error.message }, 400);
    return jsonResponse({ ok: true, log_date: logDate, record: data });
  } catch (err) {
    return jsonResponse({ error: String(err) }, 500);
  }
});
