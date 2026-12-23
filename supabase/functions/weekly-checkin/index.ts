// Supabase Edge Function: weekly-checkin
// Runs Gemini Coach on deterministic TDEE + Trend Weight + Season Phase + 14d Micronutrient Gaps

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, jsonResponse } from "../_shared/cors.ts";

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

    const prompt = `Du bist der Performance-Ernährungscoach von Luka Herden (Weitspringer, 8,18 m PB, Gewichtskorridor 79–82 kg).
Analysiere ausschließlich diese harten Daten aus dem wöchentlichen Check-in und gib 4 konkrete, kurze, umsetzbare Empfehlungen auf Deutsch (JSON-Format):
${JSON.stringify(payload, null, 2)}

Antworte als JSON:
{
  "headline": "1 prägnanter Satz zum Status",
  "energy_verdict": "Bewertung TDEE, Gewichtstrend & Saisonphase",
  "micro_alerts": ["Konkrete Lücken oder Upper-Limit-Warnungen"],
  "action_items": ["3-4 direkt umsetzbare Schritte für die kommende Woche"],
  "fueling_tip_next_key_session": "Spezifischer Carb/Hydration/Supplement-Tipp für die nächste Sprung-/Sprint-Einheit"
}`;

    const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`;
    const resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: "application/json", temperature: 0.3 },
      }),
    });
    if (!resp.ok) {
      const err = await resp.text();
      return jsonResponse({ error: `Gemini Coach Fehler: ${err.slice(0, 200)}` }, 502);
    }
    const g = await resp.json();
    const report = JSON.parse(g?.candidates?.[0]?.content?.parts?.[0]?.text || "{}");

    // Persist check-in if requested
    if (payload.save_checkin && payload.checkin_record) {
      await supabase.from("weekly_checkins").upsert({
        ...payload.checkin_record,
        user_id: user.id,
        gemini_coach_report: report,
      }, { onConflict: "user_id,checkin_date" });
    }

    return jsonResponse({ ok: true, report });
  } catch (err) {
    return jsonResponse({ error: String(err) }, 500);
  }
});
