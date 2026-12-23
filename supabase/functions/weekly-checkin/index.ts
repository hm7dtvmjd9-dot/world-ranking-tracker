// Supabase Edge Function: weekly-checkin
// Uses current Gemini Interactions API (/v1/interactions) with `gemini-4-neon`
// Frontier-level sports nutrition coaching strictly grounded on deterministic TDEE, Trend Weight, Season Phase & 14d Micro Gaps.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, jsonResponse } from "../_shared/cors.ts";

const COACH_MODEL = "gemini-4-neon";

const COACH_SCHEMA = {
  type: "object",
  properties: {
    headline: { type: "string" },
    energy_verdict: { type: "string" },
    micro_alerts: { type: "array", items: { type: "string" } },
    action_items: { type: "array", items: { type: "string" } },
    fueling_tip_next_key_session: { type: "string" },
  },
  required: ["headline", "energy_verdict", "micro_alerts", "action_items", "fueling_tip_next_key_session"],
};

function extractInteractionText(interaction: any): string {
  if (typeof interaction?.output_text === "string" && interaction.output_text) {
    return interaction.output_text;
  }
  const parts: string[] = [];
  for (const step of interaction?.steps || []) {
    if (step?.type === "model_output") {
      for (const item of step?.content || []) {
        if (item?.type === "text" && item?.text) parts.push(item.text);
      }
    }
  }
  return parts.join("");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: req.headers.get("Authorization")! } } }
    );
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return jsonResponse({ error: "Unauthorized" }, 401);

    const payload = await req.json();
    const apiKey = Deno.env.get("GEMINI_API_KEY");
    if (!apiKey) return jsonResponse({ error: "GEMINI_API_KEY missing" }, 400);

    const systemInstruction = `Du bist der Performance-Ernährungscoach von Luka Herden (Weitspringer, 8,18 m PB, Ziel-Gewichtskorridor 79–82 kg).
Analysiere ausschließlich die gelieferten harten Daten (TDEE-Trend, Trend-Gewicht, Trainingslast, Saisonphase, Mikronährstoff-Durchschnitte, Supplement-Konsistenz).
Erfinde niemals Zahlen. Antworte auf Deutsch, präzise, motivierend und direkt umsetzbar.`;

    const resp = await fetch("https://generativelanguage.googleapis.com/v1/interactions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey,
        "Api-Revision": "2026-05-20",
      },
      body: JSON.stringify({
        model: COACH_MODEL,
        system_instruction: systemInstruction,
        input: `Wöchentlicher Check-in Datensatz:\n${JSON.stringify(payload, null, 2)}`,
        store: false,
        response_format: {
          type: "text",
          mime_type: "application/json",
          schema: COACH_SCHEMA,
        },
      }),
    });

    if (!resp.ok) {
      const err = await resp.text();
      return jsonResponse({ error: `Gemini Coach Fehler (${resp.status}): ${err.slice(0, 240)}` }, 502);
    }
    const interaction = await resp.json();
    const report = JSON.parse(extractInteractionText(interaction) || "{}");

    if (payload.save_checkin && payload.checkin_record) {
      await supabase.from("weekly_checkins").upsert({
        ...payload.checkin_record,
        user_id: user.id,
        gemini_coach_report: report,
      }, { onConflict: "user_id,checkin_date" });
    }

    return jsonResponse({ ok: true, model: COACH_MODEL, report });
  } catch (err) {
    return jsonResponse({ error: String(err) }, 500);
  }
});
