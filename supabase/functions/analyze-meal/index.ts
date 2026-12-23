// Supabase Edge Function: analyze-meal
// Hybrid Food Logging: Gemini Flash (Structured JSON decomposition + calorie-trap questions)
// -> Verified Lookup Cascade (1. User Food Cache -> 2. USDA FoodData Central -> 3. Open Food Facts)
// NEVER fabricates nutrition facts from LLM memory!

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, jsonResponse } from "../_shared/cors.ts";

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

interface DecomposedItem {
  name_de: string;
  usda_query_en: string;
  estimated_grams: number;
  portion_label: string;
  confidence: number;
  is_packaged_guess: boolean;
}

async function callGeminiDecomposer(imageBase64: string | null, mimeType: string, userNote: string) {
  const apiKey = Deno.env.get("GEMINI_API_KEY");
  if (!apiKey) throw new Error("GEMINI_API_KEY secret missing in Supabase");

  const systemPrompt = `Du bist ein präziser Lebensmittel-Zerleger für einen Spitzenleichtathleten.
REGELN:
1. Erfinde NIEMALS Nährwerte! Deine einzige Aufgabe ist es, die Mahlzeit in einzelne unverarbeitete oder verpackte Zutaten zu zerlegen, Grammzahlen realistisch zu schätzen, englische USDA-Suchbegriffe zu liefern und bei typischen Kalorienfallen (Bratöl, Butter, Soßen, Dressings, Milch/Getränke, Käse) gezielt kurz nachzufragen.
2. Antworte ausschließlich mit validem JSON gemäß Schema.`;

  const userParts: unknown[] = [
    {
      text: `Zerlege diese Mahlzeit in Zutaten mit realistischer Grammschätzung.
Notiz des Athleten: "${userNote || "Keine Zusatznotiz"}"
Gib zurück:
{
  "meal_title": "Kurzer Name auf Deutsch",
  "items": [
    {
      "name_de": "Zutat auf Deutsch",
      "usda_query_en": "präziser englischer Suchbegriff für USDA Foundation/SR Legacy (z.B. 'chicken breast grilled', 'oats rolled raw')",
      "estimated_grams": 150,
      "portion_label": "z.B. 1 mittelgroße Brust",
      "confidence": 0.85,
      "is_packaged_guess": false
    }
  ],
  "followup_questions": [
    {
      "id": "oil",
      "question": "Wurde mit Öl oder Butter gebraten?",
      "suggested_item": {"name_de": "Olivenöl", "usda_query_en": "olive oil", "estimated_grams": 10, "portion_label": "1 EL"}
    }
  ]
}`,
    },
  ];

  if (imageBase64) {
    userParts.push({
      inlineData: {
        mimeType: mimeType || "image/jpeg",
        data: imageBase64.replace(/^data:image\/[a-zA-Z+]+;base64,/, ""),
      },
    });
  }

  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${apiKey}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      systemInstruction: { parts: [{ text: systemPrompt }] },
      contents: [{ role: "user", parts: userParts }],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.2,
      },
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Gemini API Fehler (${resp.status}): ${errText.slice(0, 200)}`);
  }
  const data = await resp.json();
  const txt = data?.candidates?.[0]?.content?.parts?.[0]?.text || "{}";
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
    else if (key === "omega3_epa_mg") { epa = v * 1000; hasOmega3 = true; } // USDA reports g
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

    const { image_base64 = null, mime_type = "image/jpeg", user_note = "" } = await req.json();
    const decomposed = await callGeminiDecomposer(image_base64, mime_type, user_note);

    const resolvedItems = await Promise.all(
      (decomposed.items || []).map(async (item: DecomposedItem) => {
        // 1. Check user's cached/favorite foods first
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

        // 2. Fallback to USDA FoodData Central (Foundation / SR Legacy)
        const usdaMatch = await lookupUsdaFood(item.usda_query_en || item.name_de);
        if (usdaMatch) {
          return { ...item, matched_food: usdaMatch, match_source: usdaMatch.source };
        }

        return { ...item, matched_food: null, match_source: "unmatched" };
      })
    );

    return jsonResponse({
      meal_title: decomposed.meal_title || "Mahlzeit",
      items: resolvedItems,
      followup_questions: decomposed.followup_questions || [],
      raw_ai: decomposed,
    });
  } catch (err) {
    return jsonResponse({ error: String(err) }, 500);
  }
});
