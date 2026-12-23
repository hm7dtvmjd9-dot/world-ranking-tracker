// Supabase Edge Function: analyze-meal
// Uses current Gemini Interactions API (/v1/interactions) with `gemini-helium`
// -> Structured JSON decomposition + calorie-trap follow-ups
// -> Verified Lookup Cascade (1. User Food Cache -> 2. USDA FoodData Central)
// NEVER fabricates nutrition facts! Includes read-only ?check=1 secret verifier.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, jsonResponse } from "../_shared/cors.ts";

const MEAL_MODEL = "gemini-helium";

const USDA_NUTRIENT_MAP: Record<number, string> = {
  1008: "kcal",
  1003: "protein_g",
  1005: "carbs_g",
  1079: "fiber_g",
  2000: "sugar_g",
  1004: "fat_g",
  1258: "sat_fat_g",
  1292: "mufa_g",
  1293: "pufa_g",
  1106: "vit_a_mcg",
  1165: "vit_b1_mg",
  1166: "vit_b2_mg",
  1167: "vit_b3_mg",
  1175: "vit_b6_mg",
  1178: "vit_b12_mcg",
  1177: "folate_mcg",
  1162: "vit_c_mg",
  1114: "vit_d_mcg",
  1109: "vit_e_mg",
  1185: "vit_k_mcg",
  1090: "magnesium_mg",
  1089: "iron_mg",
  1095: "zinc_mg",
  1087: "calcium_mg",
  1092: "potassium_mg",
  1093: "sodium_mg",
  1103: "selenium_mcg",
  1278: "omega3_epa_mg",
  1272: "omega3_dha_mg",
};

const MEAL_SCHEMA = {
  type: "object",
  properties: {
    meal_title: { type: "string" },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          name_de: { type: "string" },
          usda_query_en: { type: "string" },
          estimated_grams: { type: "number" },
          portion_label: { type: "string" },
          confidence: { type: "number" },
          is_packaged_guess: { type: "boolean" },
        },
        required: ["name_de", "usda_query_en", "estimated_grams", "portion_label", "confidence"],
      },
    },
    followup_questions: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          question: { type: "string" },
          suggested_item: {
            type: "object",
            properties: {
              name_de: { type: "string" },
              usda_query_en: { type: "string" },
              estimated_grams: { type: "number" },
              portion_label: { type: "string" },
            },
            required: ["name_de", "usda_query_en", "estimated_grams"],
          },
        },
        required: ["id", "question", "suggested_item"],
      },
    },
  },
  required: ["meal_title", "items", "followup_questions"],
};

interface DecomposedItem {
  name_de: string;
  usda_query_en: string;
  estimated_grams: number;
  portion_label: string;
  confidence: number;
  is_packaged_guess?: boolean;
}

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

async function callGeminiDecomposer(imageBase64: string | null, mimeType: string, userNote: string) {
  const apiKey = Deno.env.get("GEMINI_API_KEY");
  if (!apiKey) throw new Error("GEMINI_API_KEY secret missing in Supabase");

  const systemInstruction = `Du bist ein präziser Lebensmittel-Zerleger für einen Spitzenleichtathleten.
REGELN:
1. Erfinde NIEMALS Nährwerte! Deine einzige Aufgabe ist es, die Mahlzeit in einzelne unverarbeitete oder verpackte Zutaten zu zerlegen, Grammzahlen realistisch zu schätzen, präzise englische USDA-Suchbegriffe (Foundation/SR Legacy) zu liefern und bei typischen Kalorienfallen (Bratöl, Butter, Soßen, Dressings, Milch/Getränke, Käse) kurz nachzufragen.
2. Antworte ausschließlich mit validem JSON gemäß Schema.`;

  const inputBlocks: unknown[] = [
    {
      type: "text",
      text: `Zerlege diese Mahlzeit in einzelne Zutaten mit realistischer Grammschätzung.
Notiz des Athleten: "${userNote || "Keine Zusatznotiz"}"`,
    },
  ];

  if (imageBase64) {
    inputBlocks.push({
      type: "image",
      mime_type: mimeType || "image/jpeg",
      data: imageBase64.replace(/^data:image\/[a-zA-Z+]+;base64,/, ""),
    });
  }

  const resp = await fetch("https://generativelanguage.googleapis.com/v1/interactions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
      "Api-Revision": "2026-05-20",
    },
    body: JSON.stringify({
      model: MEAL_MODEL,
      system_instruction: systemInstruction,
      input: inputBlocks,
      store: false,
      response_format: {
        type: "text",
        mime_type: "application/json",
        schema: MEAL_SCHEMA,
      },
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Gemini Interactions API Fehler (${resp.status}): ${errText.slice(0, 240)}`);
  }
  const interaction = await resp.json();
  const txt = extractInteractionText(interaction) || "{}";
  return JSON.parse(txt);
}

async function lookupUsdaFood(query: string) {
  const usdaKey = Deno.env.get("USDA_FDC_API_KEY") || "DEMO_KEY";
  const url = `https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${encodeURIComponent(usdaKey)}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query,
      dataType: ["Foundation", "SR Legacy"],
      pageSize: 3,
    }),
  });
  if (!resp.ok) return null;
  const json = await resp.json();
  const food = json?.foods?.[0];
  if (!food) return null;

  const micros: Record<string, number | null> = {};
  let kcal = 0, protein_g = 0, carbs_g = 0, fat_g = 0;
  let fiber_g: number | null = null, sugar_g: number | null = null, sat_fat_g: number | null = null;
  let mufa = 0, pufa = 0, hasUnsat = false, epa = 0, dha = 0, hasOmega3 = false;

  for (const fn of food.foodNutrients || []) {
    const key = USDA_NUTRIENT_MAP[fn.nutrientId];
    if (!key || fn.value == null) continue;
    const v = Number(fn.value);
    if (key === "kcal") kcal = v;
    else if (key === "protein_g") protein_g = v;
    else if (key === "carbs_g") carbs_g = v;
    else if (key === "fat_g") fat_g = v;
    else if (key === "fiber_g") fiber_g = v;
    else if (key === "sugar_g") sugar_g = v;
    else if (key === "sat_fat_g") sat_fat_g = v;
    else if (key === "mufa_g") { mufa = v; hasUnsat = true; }
    else if (key === "pufa_g") { pufa = v; hasUnsat = true; }
    else if (key === "omega3_epa_mg") { epa = v * 1000; hasOmega3 = true; }
    else if (key === "omega3_dha_mg") { dha = v * 1000; hasOmega3 = true; }
    else micros[key] = v;
  }
  if (hasOmega3) micros["omega3_epa_dha_mg"] = Math.round(epa + dha);

  return {
    source: food.dataType === "Foundation" ? "usda_foundation" : "usda_sr",
    external_id: String(food.fdcId),
    name: food.description,
    brand: null,
    is_verified: true,
    kcal_per_100g: kcal,
    protein_g,
    carbs_g,
    fiber_g,
    sugar_g,
    fat_g,
    sat_fat_g,
    unsat_fat_g: hasUnsat ? Number((mufa + pufa).toFixed(2)) : null,
    omega3_g: hasOmega3 ? Number(((epa + dha) / 1000).toFixed(3)) : null,
    micronutrients_per_100g: micros,
    micro_completeness: Object.keys(micros).length >= 8 ? "full" : "partial",
  };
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

    // Read-only Secret & API connectivity check (?check=1) — never leaks secret values!
    const url = new URL(req.url);
    if (url.searchParams.get("check") === "1") {
      const hasGemini = Boolean(Deno.env.get("GEMINI_API_KEY"));
      const hasUsda = Boolean(Deno.env.get("USDA_FDC_API_KEY"));
      const hasNotion = Boolean(Deno.env.get("NOTION_TOKEN"));
      const hasHealthSecret = Boolean(Deno.env.get("HEALTH_WEBHOOK_SECRET"));
      const hasOwner = Boolean(Deno.env.get("OWNER_USER_ID"));

      let usdaOk = false;
      if (hasUsda) {
        const testUsda = await lookupUsdaFood("oats rolled raw").catch(() => null);
        usdaOk = Boolean(testUsda);
      }
      let geminiOk = false;
      if (hasGemini) {
        const gRes = await fetch("https://generativelanguage.googleapis.com/v1/interactions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": Deno.env.get("GEMINI_API_KEY")!,
            "Api-Revision": "2026-05-20",
          },
          body: JSON.stringify({ model: MEAL_MODEL, input: "Antworte mit OK.", store: false }),
        }).catch(() => null);
        geminiOk = Boolean(gRes && gRes.ok);
      }

      return jsonResponse({
        ok: true,
        model: MEAL_MODEL,
        secrets: {
          GEMINI_API_KEY: { set: hasGemini, reachable: geminiOk },
          USDA_FDC_API_KEY: { set: hasUsda, reachable: usdaOk },
          NOTION_TOKEN: { set: hasNotion },
          HEALTH_WEBHOOK_SECRET: { set: hasHealthSecret },
          OWNER_USER_ID: { set: hasOwner },
        },
      });
    }

    const { image_base64 = null, mime_type = "image/jpeg", user_note = "" } = await req.json();
    const decomposed = await callGeminiDecomposer(image_base64, mime_type, user_note);

    const resolvedItems = await Promise.all(
      (decomposed.items || []).map(async (item: DecomposedItem) => {
        const { data: cached } = await supabase
          .from("food_items")
          .select("*")
          .eq("user_id", user.id)
          .ilike("name", `%${item.name_de}%`)
          .order("use_count", { ascending: false })
          .limit(1);

        if (cached && cached.length > 0) {
          return { ...item, matched_food: cached[0], match_source: "user_cache" };
        }

        const usdaMatch = await lookupUsdaFood(item.usda_query_en || item.name_de);
        if (usdaMatch) {
          return { ...item, matched_food: usdaMatch, match_source: usdaMatch.source };
        }

        return { ...item, matched_food: null, match_source: "unmatched" };
      })
    );

    return jsonResponse({
      model: MEAL_MODEL,
      meal_title: decomposed.meal_title || "Mahlzeit",
      items: resolvedItems,
      followup_questions: decomposed.followup_questions || [],
      raw_ai: decomposed,
    });
  } catch (err) {
    return jsonResponse({ error: String(err) }, 500);
  }
});
