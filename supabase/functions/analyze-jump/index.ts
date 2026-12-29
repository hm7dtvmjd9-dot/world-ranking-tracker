// Supabase Edge Function: analyze-jump (v1)
// Hybrid Athletics.AI + DLV/OSP Long Jump Video Biomechanics Coach
// - Uses Gemini Helium (`gemini-helium`, same GEMINI_API_KEY / Free Tier) via Interactions API
// - Visually inspects up to 6 keyframe JPEGs (2L, 1L, TD, MKF, TO, LAND or sampled frames)
// - Combines visual inspection (bystander/official check, right arm path, head drop, trunk lean, landing loss)
//   with calibrated MediaPipe/DLV metrics to produce:
//     * Athletics.AI-style 0-100 Technique Score & 4 Phase Subscores
//     * #1 Biggest Distance-Costing Flaw (with estimated cm gain)
//     * 5-Phase Breakdown (Penultimate -> Plant -> Takeoff -> Flight/Arms/Head -> Landing)
//     * 2-3 Crisp In-Session Cues & Targeted Corrective Drills (sets/reps)

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });
}

const JUMP_MODEL = "gemini-2.5-flash";
const JUMP_FALLBACK_MODELS = ["gemini-2.5-flash", "gemini-2.5-flash-lite"];
const JUMP_INTERACTIONS_FALLBACK = "gemini-helium";

const JUMP_ANALYSIS_SCHEMA = {
  type: "object",
  properties: {
    overall_score: { type: "number" },
    subscores: {
      type: "object",
      properties: {
        approach_penultimate: { type: "number" },
        plant_takeoff: { type: "number" },
        swing_arms_head: { type: "number" },
        flight_landing: { type: "number" },
      },
      required: ["approach_penultimate", "plant_takeoff", "swing_arms_head", "flight_landing"],
    },
    visual_tracking_check: {
      type: "object",
      properties: {
        athlete_locked_cleanly: { type: "boolean" },
        tracking_warnings: { type: "array", items: { type: "string" } },
      },
      required: ["athlete_locked_cleanly", "tracking_warnings"],
    },
    biggest_limiter: {
      type: "object",
      properties: {
        title: { type: "string" },
        phase: { type: "string" },
        estimated_distance_cost_cm: { type: "string" },
        why_it_matters: { type: "string" },
      },
      required: ["title", "phase", "estimated_distance_cost_cm", "why_it_matters"],
    },
    phase_breakdown: {
      type: "array",
      items: {
        type: "object",
        properties: {
          phase: { type: "string" },
          status: { type: "string" },
          visual_observation: { type: "string" },
          metric_link: { type: "string" },
        },
        required: ["phase", "status", "visual_observation", "metric_link"],
      },
    },
    coaching_cues: { type: "array", items: { type: "string" } },
    corrective_drills: {
      type: "array",
      items: {
        type: "object",
        properties: {
          drill: { type: "string" },
          sets_reps: { type: "string" },
          purpose: { type: "string" },
        },
        required: ["drill", "sets_reps", "purpose"],
      },
    },
    summary_de: { type: "string" },
  },
  required: [
    "overall_score",
    "subscores",
    "visual_tracking_check",
    "biggest_limiter",
    "phase_breakdown",
    "coaching_cues",
    "corrective_drills",
    "summary_de",
  ],
};

function extractInteractionText(interaction: any): string {
  if (typeof interaction?.output_text === "string" && interaction.output_text) return interaction.output_text;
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

function parseJsonSafely(rawText: string) {
  const cleaned = String(rawText || "{}")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  return JSON.parse(cleaned || "{}");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  try {
    const apiKey = Deno.env.get("GEMINI_API_KEY");
    if (!apiKey) return jsonResponse({ error: "GEMINI_API_KEY missing in Supabase secrets" }, 500);

    const url = new URL(req.url);
    if (req.method === "GET" && url.searchParams.get("check") === "1") {
      return jsonResponse({ ok: true, model: JUMP_MODEL, status: "ready" });
    }

    // Verify authenticated user (Single-User JWT)
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { global: { headers: { Authorization: req.headers.get("Authorization")! } } }
    );
    const { data: { user } } = await supabase.auth.getUser();
    if (!user) return jsonResponse({ error: "Bitte zuerst in der App (⚙ Sync) anmelden." }, 401);

    const body = await req.json().catch(() => ({}));
    const frames = Array.isArray(body.frames) ? body.frames.slice(0, 6) : [];
    const metrics = body.metrics || {};
    const reference = body.reference || null;
    const context = body.context || {};

    if (!frames.length && Object.keys(metrics).length === 0) {
      return jsonResponse({ error: "Bitte zuerst ein Video laden (und optional Phasen markieren)." }, 400);
    }

    const systemInstruction = `Du bist ein Weltklasse-Weitsprung-Biomechaniker (OSP/DLV-Niveau + Athletics.AI-Methodik) für Luka Herden (PB 8,18 m Halle / 8,14 m Freiluft, Ziel ≥ 8,25 m & Hallen-EM Valencia / WM Peking 2027).

BEKANNTE TECHNIK-SCHWERPUNKTE VON LUKA (aus 31 DLV-Diagnostiken + Bundestrainer Charles + Trainer Michael + Ehammer-Sessions):
1. Anlauf & Vorbereitung (2L -> 1L): Häufig zu tiefe Hüfte / frequenzbetonter „Stakkato“-Anlauf statt druckvollem, raumgreifendem Schritt; KSP-Absenkung optimal 0,03–0,06 m (nicht zu tief!).
2. Absprung (TD -> MKF -> TO): Tendenz zu etwas zu starker Rücklage im Absprung; Stemmwinkel Norm 26–33°, Rumpfwinkel TD Norm 85–95°, Rumpfrotation ≤ 12°, Amortisation Knie min. > 138°, Schwungbein-Oberschenkel vs. Horiz. > -13° & ω > 730 °/s.
3. Arme, Kopf & Flug-Rumpfstabilität nach Take-off: Rechter Arm läuft oft nicht lang/eng über hinten durch (führt zu verfrühter Landeeinleitung!), Kopf/Blick sinkt nach Abflug gelegentlich nach unten ab (Kopf-Blickachse Ziel ≥ 0°). AKTUELLER HAUPTBEFUND (Athletics.AI, Dez 2026): Oberkörper im Flug zu instabil (17° Rumpf-Schwankung vs. Profi-Norm ≤ 7° — prüfe flight_trunk_sway_deg und den FLIGHT-Frame gezielt auf Rumpfspannung / Arm-Schwungbein-Timing!).
4. Landung: Häufig 10–30 cm Landeverlust (Lande-Rumpfwinkel Norm 64–104°, Lande-Knie > 125°, Lande-Hüfte 70–114°, Landeweite > 0,43 m).

DEINE AUFGABE:
1. VISUELLER CHECK DER FRAMES (falls Bilder übergeben): Prüfe in den Bildern gezielt Körperposition, Hüfthöhe, Rücklage, rechten Arm, Kopfhaltung, Landebeinstreckung UND ob das eingezeichnete Skelett sauber auf Luka liegt oder in einem Frame (z.B. Landung) auf einen Kampfrichter/Zuschauer gesprungen ist.
2. TECHNIK-SCORE (0–100) nach Athletics.AI-Prinzip: Fair, realistisch für 8-Meter-Niveau (z.B. 72–88 für solide Trainingssprünge, 88–96 für 8,15 m+ Top-Sprünge).
3. GRÖSSTER WEITEN-LIMITIERER (#1 Flaw): Isoliere genau EINEN Haupthebel, der bei diesem Sprung am meisten Zentimeter kostet (mit realistischer Schätzung in cm, z.B. "12–20 cm").
4. 5-PHASEN-BREAKDOWN: status muss exakt "top", "ok" oder "focus" sein. Verbinde visuelle Beobachtung mit den echten kalibrierten Zahlen (erfinde keine fehlenden Zahlen!).
5. COACHING CUES & DRILLS: 2–3 ultra-knappe Cues für den nächsten Sprung + 2–3 konkrete Drills mit exakten Sätzen/Wiederholungen aus Lukas Praxis (z.B. Wickets, 7er/9er/11er, Erhöhung, Pen1, Hinke, ZUL-Schultergurt, Medball-Streckung).
Antworte ausschließlich auf Deutsch in validem JSON gemäß Schema.`;

    const promptText = [
      `SPRUNG-KONTEXT: ${JSON.stringify(context)}`,
      `KALIBRIERTE MEDIAPIPE / DLV METRIKEN: ${JSON.stringify(metrics)}`,
      reference ? `DLV-REFERENZSPRUNG ZUM VERGLEICH: ${JSON.stringify(reference)}` : "",
      frames.length
        ? `ÜBERGEBENE VIDEO-FRAMES (${frames.length}): ${frames.map((f: any, i: number) => `#${i + 1} ${f.phase || "FRAME"} (t=${f.t_s ?? "?"}s)`).join(" | ")}`
        : "Keine Einzelbilder übergeben — stütze dich auf die übergebenen Metriken.",
      "Erstelle jetzt die vollständige Athletics.AI + DLV/OSP Sprung-Analyse (inkl. visuellem Tracking-Check, 0–100 Score, #1 Weiten-Limitierer, 5-Phasen-Analyse, Cues & Drills).",
    ].filter(Boolean).join("\n\n");

    const inputBlocks: unknown[] = [{ type: "text", text: promptText }];
    for (const fr of frames) {
      if (fr?.image_base64) {
        inputBlocks.push({
          type: "text",
          text: `Frame ${fr.phase || "SAMPLE"} (t=${fr.t_s ?? "?"}s):`,
        });
        inputBlocks.push({
          type: "image",
          mime_type: "image/jpeg",
          data: String(fr.image_base64).replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, ""),
        });
      }
    }

    // Fast resilient model chain: gemini-2.5-flash -> gemini-2.5-flash-lite -> gemini-helium
    let analysis: any = null;
    let usedModel = JUMP_MODEL;
    const errors: string[] = [];

    const stdParts: unknown[] = [{ text: promptText }];
    for (const fr of frames) {
      if (fr?.image_base64) {
        stdParts.push({ text: `Frame ${fr.phase || "SAMPLE"} (t=${fr.t_s ?? "?"}s):` });
        stdParts.push({
          inline_data: {
            mime_type: "image/jpeg",
            data: String(fr.image_base64).replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, ""),
          },
        });
      }
    }

    for (const m of JUMP_FALLBACK_MODELS) {
      const ctrl = new AbortController();
      const tmr = setTimeout(() => ctrl.abort(), 28000);
      try {
        const resp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${m}:generateContent?key=${encodeURIComponent(apiKey)}`,
          {
            method: "POST",
            signal: ctrl.signal,
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              systemInstruction: { parts: [{ text: systemInstruction }] },
              contents: [{ role: "user", parts: stdParts }],
              generationConfig: {
                temperature: 0.2,
                responseMimeType: "application/json",
                responseSchema: JUMP_ANALYSIS_SCHEMA,
                thinkingConfig: { thinkingBudget: 0 },
              },
            }),
          }
        );
        if (resp.ok) {
          const j = await resp.json();
          const txt = (j?.candidates?.[0]?.content?.parts || []).map((p: any) => p?.text || "").join("");
          analysis = parseJsonSafely(txt || "{}");
          usedModel = m;
          break;
        }
        errors.push(`${m} (${resp.status})`);
      } catch (e: any) {
        errors.push(`${m}: ${String(e?.message || e)}`);
      } finally {
        clearTimeout(tmr);
      }
    }

    if (!analysis) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 30000);
      try {
        const resp = await fetch("https://generativelanguage.googleapis.com/v1/interactions", {
          method: "POST",
          signal: controller.signal,
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
            "Api-Revision": "2026-05-20",
          },
          body: JSON.stringify({
            model: JUMP_INTERACTIONS_FALLBACK,
            system_instruction: systemInstruction,
            input: inputBlocks,
            store: false,
            generation_config: { thinking_level: "minimal" },
            response_format: {
              type: "text",
              mime_type: "application/json",
              schema: JUMP_ANALYSIS_SCHEMA,
            },
          }),
        });
        if (resp.ok) {
          const interaction = await resp.json();
          analysis = parseJsonSafely(extractInteractionText(interaction) || "{}");
          usedModel = JUMP_INTERACTIONS_FALLBACK;
        } else {
          errors.push(`helium (${resp.status})`);
        }
      } catch (e: any) {
        errors.push(`helium: ${String(e?.message || e)}`);
      } finally {
        clearTimeout(timer);
      }
    }

    if (!analysis) {
      return jsonResponse({ error: `Gemini API aktuell überlastet — bitte kurz erneut versuchen (${errors.join(" | ").slice(0, 220)})` }, 502);
    }

    return jsonResponse({
      ok: true,
      model: usedModel,
      frames_analyzed: frames.length,
      analysis,
    });
  } catch (err) {
    return jsonResponse({ error: String(err) }, 500);
  }
});
