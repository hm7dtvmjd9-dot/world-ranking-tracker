// Supabase Edge Function: analyze-meal
// Uses current Gemini Interactions API (/v1/interactions) with `gemini-helium`
// -> Structured JSON decomposition + calorie-trap follow-ups
// -> Verified Lookup Cascade:
//    1. User Food Cache (Supabase food_items)
//    2. Open Food Facts DE (for German packaged foods/snacks when is_packaged_guess or USDA misses)
//    3. USDA FoodData Central (Foundation & SR Legacy — full micronutrient profiles)
// NEVER fabricates nutrition facts! Includes:
//   - GET ?check=1   -> read-only secret & API connectivity check
//   - GET ?search=q  -> live verified USDA FoodData Central search for the unified Produktsuche card
//   - POST           -> real photo + optional text OR text-only meal analysis via Gemini Helium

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

function parseJsonSafely(rawText: string) {
  const cleaned = String(rawText || "{}")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  return JSON.parse(cleaned || "{}");
}

async function callGeminiDecomposer(imageBase64: string | null, mimeType: string, userNote: string) {
  const apiKey = Deno.env.get("GEMINI_API_KEY");
  if (!apiKey) throw new Error("GEMINI_API_KEY secret missing in Supabase");

  const systemInstruction = `Du bist ein präziser Lebensmittel-Zerleger für einen Spitzenleichtathleten in Deutschland.
REGELN:
1. Erfinde NIEMALS Nährwerte! Deine einzige Aufgabe ist es, die beschriebene oder fotografierte Mahlzeit in einzelne unverarbeitete oder verpackte Zutaten zu zerlegen, Grammzahlen realistisch zu schätzen, präzise englische USDA-Suchbegriffe (Foundation/SR Legacy) zu liefern und bei typischen Kalorienfallen (Bratöl, Butter, Soßen, Dressings, Milch/Getränke, Käse) kurz nachzufragen.
2. Markiere typische deutsche/europäische Markenprodukte oder Gebäck/Snacks (z. B. Spekulatius, Proteinriegel, Skyr, Algenöl) mit is_packaged_guess: true.
3. Wenn der Athlet nur Text ohne Foto schickt, zerlege die Textbeschreibung präzise mit realistischen Portionsgrößen.
4. Antworte ausschließlich mit validem JSON gemäß Schema.`;

  const promptText = imageBase64
    ? `Zerlege die auf dem Foto sichtbare Mahlzeit in einzelne Zutaten mit realistischer Grammschätzung.\nNotiz des Athleten: "${userNote || "Keine Zusatznotiz"}"`
    : `Zerlege diese Textbeschreibung einer Mahlzeit/eines Snacks in einzelne Zutaten mit realistischer Grammschätzung:\n"${userNote}"`;

  const inputBlocks: unknown[] = [{ type: "text", text: promptText }];

  if (imageBase64) {
    inputBlocks.push({
      type: "image",
      mime_type: mimeType || "image/jpeg",
      data: imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, ""),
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
  return parseJsonSafely(txt);
}

function parseUsdaFood(food: any) {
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
    kcal_per_100g: Math.round(kcal * 10) / 10,
    protein_g: Math.round(protein_g * 10) / 10,
    carbs_g: Math.round(carbs_g * 10) / 10,
    fiber_g: fiber_g != null ? Math.round(fiber_g * 10) / 10 : null,
    sugar_g: sugar_g != null ? Math.round(sugar_g * 10) / 10 : null,
    fat_g: Math.round(fat_g * 10) / 10,
    sat_fat_g: sat_fat_g != null ? Math.round(sat_fat_g * 10) / 10 : null,
    unsat_fat_g: hasUnsat ? Number((mufa + pufa).toFixed(2)) : null,
    omega3_g: hasOmega3 ? Number(((epa + dha) / 1000).toFixed(3)) : null,
    micronutrients_per_100g: micros,
    micro_completeness: Object.keys(micros).length >= 8 ? "full" : "partial",
  };
}

async function searchUsdaFoods(query: string, pageSize = 6) {
  const usdaKey = Deno.env.get("USDA_FDC_API_KEY") || "DEMO_KEY";
  const url = `https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${encodeURIComponent(usdaKey)}`;
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      query,
      dataType: ["Foundation", "SR Legacy"],
      pageSize,
    }),
  });
  if (!resp.ok) return [];
  const json = await resp.json();
  return (json?.foods || []).map(parseUsdaFood).filter((f: any) => f.kcal_per_100g > 0 || f.protein_g > 0 || f.carbs_g > 0);
}

async function lookupUsdaFood(query: string) {
  const list = await searchUsdaFoods(query, 3);
  return list.length > 0 ? list[0] : null;
}

function offNumOrNull(val: any): number | null {
  if (val === undefined || val === null || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

async function lookupOffDeFood(query: string) {
  try {
    const url = `https://de.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(query)}&search_simple=1&action=process&json=1&page_size=5&fields=code,product_name,product_name_de,brands,nutriments`;
    const resp = await fetch(url, {
      headers: { "User-Agent": "LukaPerformanceHub/2.0 (Single-User Nutrition Tracker)" },
    });
    if (!resp.ok) return null;
    const json = await resp.json();
    const candidates = (json?.products || []).filter((p: any) => {
      const n = p?.nutriments || {};
      return (p.product_name_de || p.product_name) && (n["energy-kcal_100g"] != null || n["energy-kcal"] != null);
    });
    const p = candidates[0];
    if (!p) return null;
    const n = p.nutriments || {};
    const kcal = offNumOrNull(n["energy-kcal_100g"] ?? n["energy-kcal"]) ?? 0;
    const saltG = offNumOrNull(n["salt_100g"]);
    const sodiumMg = offNumOrNull(n["sodium_100g"]) != null
      ? Math.round(Number(n["sodium_100g"]) * 1000)
      : (saltG != null ? Math.round(saltG * 400) : null);

    // Strictly preserve NULL for undeclared EU micronutrients (never fake 0!)
    const micros: Record<string, number | null> = {};
    if (sodiumMg != null) micros.sodium_mg = sodiumMg;
    const microMap: Array<[string, string, number]> = [
      ["vitamin-c_100g", "vit_c_mg", 1000],
      ["vitamin-d_100g", "vit_d_mcg", 1e6],
      ["vitamin-b12_100g", "vit_b12_mcg", 1e6],
      ["calcium_100g", "calcium_mg", 1000],
      ["iron_100g", "iron_mg", 1000],
      ["magnesium_100g", "magnesium_mg", 1000],
      ["potassium_100g", "potassium_mg", 1000],
      ["zinc_100g", "zinc_mg", 1000],
    ];
    for (const [offKey, targetKey, mult] of microMap) {
      const raw = offNumOrNull(n[offKey]);
      if (raw != null) micros[targetKey] = Math.round(raw * mult * 100) / 100;
    }

    return {
      source: "openfoodfacts",
      external_id: String(p.code || query),
      barcode: p.code ? String(p.code) : null,
      name: p.product_name_de || p.product_name,
      brand: p.brands || null,
      is_verified: true,
      kcal_per_100g: Math.round(kcal * 10) / 10,
      protein_g: offNumOrNull(n["proteins_100g"]) ?? 0,
      carbs_g: offNumOrNull(n["carbohydrates_100g"]) ?? 0,
      fiber_g: offNumOrNull(n["fiber_100g"]),
      sugar_g: offNumOrNull(n["sugars_100g"]),
      fat_g: offNumOrNull(n["fat_100g"]) ?? 0,
      sat_fat_g: offNumOrNull(n["saturated-fat_100g"]),
      unsat_fat_g: null,
      omega3_g: offNumOrNull(n["omega-3-fat_100g"]),
      micronutrients_per_100g: micros,
      micro_completeness: Object.keys(micros).length >= 5 ? "partial" : "macros_only",
    };
  } catch {
    return null;
  }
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

    const url = new URL(req.url);

    // 1) Read-only Secret & API connectivity check (?check=1) — never leaks secret values!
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

    // 2) Live verified USDA FoodData Central search (?search=<query>) for the unified Produktsuche card
    const searchQuery = (url.searchParams.get("search") || "").trim();
    if (searchQuery) {
      const results = await searchUsdaFoods(searchQuery, 6);
      return jsonResponse({ ok: true, query: searchQuery, results });
    }

    // 3) Real Photo + Note OR Text-Only Meal Analysis via Gemini Helium + DB Cascade
    const { image_base64 = null, mime_type = "image/jpeg", user_note = "" } = await req.json();
    if (!image_base64 && !String(user_note || "").trim()) {
      return jsonResponse({ error: "Bitte ein Foto aufnehmen oder eine Mahlzeit beschreiben." }, 400);
    }

    const decomposed = await callGeminiDecomposer(image_base64, mime_type, user_note);

    const resolvedItems = await Promise.all(
      (decomposed.items || []).map(async (item: DecomposedItem) => {
        // Step 1: User's own Food Cache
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

        // Step 2: If packaged German/EU product guessed -> check Open Food Facts DE first, else USDA first
        if (item.is_packaged_guess) {
          const offMatch = await lookupOffDeFood(item.name_de);
          if (offMatch) {
            return { ...item, matched_food: offMatch, match_source: "openfoodfacts" };
          }
          const usdaFallback = await lookupUsdaFood(item.usda_query_en || item.name_de);
          if (usdaFallback) {
            return { ...item, matched_food: usdaFallback, match_source: usdaFallback.source };
          }
        } else {
          const usdaMatch = await lookupUsdaFood(item.usda_query_en || item.name_de);
          if (usdaMatch) {
            return { ...item, matched_food: usdaMatch, match_source: usdaMatch.source };
          }
          const offFallback = await lookupOffDeFood(item.name_de);
          if (offFallback) {
            return { ...item, matched_food: offFallback, match_source: "openfoodfacts" };
          }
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
