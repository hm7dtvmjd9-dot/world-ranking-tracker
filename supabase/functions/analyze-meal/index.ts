// Supabase Edge Function: analyze-meal (v4)
// - Uses current Gemini Interactions API (/v1/interactions) with `gemini-helium`
// - Sets `generation_config.thinking_level` ("low" for vision, "minimal" for text) so responses finish in ~2-5s instead of hitting high-thinking timeouts!
// - Server-side Open Food Facts DE + Barcode + 2-Stage USDA (Foundation/SR -> FNDDS/Branded)
// - Strict timeouts on all external calls so slow APIs never crash requests
// - NEVER fabricates nutrition facts; preserves NULL for undeclared EU micronutrients

import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-health-webhook-secret",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
};

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json; charset=utf-8" },
  });
}

const MEAL_MODEL = "gemini-helium";

const USDA_NUTRIENT_MAP: Record<number, string> = {
  1008: "kcal", 1003: "protein_g", 1005: "carbs_g", 1079: "fiber_g", 2000: "sugar_g",
  1004: "fat_g", 1258: "sat_fat_g", 1292: "mufa_g", 1293: "pufa_g",
  1106: "vit_a_mcg", 1165: "vit_b1_mg", 1166: "vit_b2_mg", 1167: "vit_b3_mg",
  1175: "vit_b6_mg", 1178: "vit_b12_mcg", 1177: "folate_mcg", 1162: "vit_c_mg",
  1114: "vit_d_mcg", 1109: "vit_e_mg", 1185: "vit_k_mcg",
  1090: "magnesium_mg", 1089: "iron_mg", 1095: "zinc_mg", 1087: "calcium_mg",
  1092: "potassium_mg", 1093: "sodium_mg", 1103: "selenium_mcg",
  1278: "omega3_epa_mg", 1272: "omega3_dha_mg",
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

async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 5000) {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(id);
  }
}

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

async function callGeminiDecomposer(imageBase64: string | null, mimeType: string, userNote: string) {
  const apiKey = Deno.env.get("GEMINI_API_KEY");
  if (!apiKey) throw new Error("GEMINI_API_KEY secret missing in Supabase");

  const systemInstruction = `Du bist ein präziser Lebensmittel-Zerleger für einen Spitzenleichtathleten in Deutschland.
REGELN:
1. Erfinde NIEMALS Nährwerte! Deine einzige Aufgabe ist es, die beschriebene oder fotografierte Mahlzeit in einzelne unverarbeitete oder verpackte Zutaten zu zerlegen, Grammzahlen realistisch zu schätzen, einfache präzise englische USDA-Suchbegriffe zu liefern und bei typischen Kalorienfallen (Bratöl, Butter, Soßen, Dressings, Milch/Getränke, Käse) kurz nachzufragen.
2. WICHTIG für usda_query_en: Nutze klare 1-3 Wörter auf Englisch, die in USDA FoodData Central sicher gefunden werden (z.B. "spiced biscuit cookie" für Spekulatius, "cooked jasmine rice", "chicken breast roasted", "cappuccino coffee milk", "potatoes boiled").
3. Markiere deutsche Markenprodukte oder verpackte Snacks (z.B. Spekulatius, Skyr, Algenöl, Proteinriegel) mit is_packaged_guess: true.
4. Wenn der Athlet nur Text ohne Foto schickt, zerlege die Textbeschreibung präzise mit realistischen Portionsgrößen.
5. Antworte ausschließlich mit validem JSON gemäß Schema.`;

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

  const resp = await fetchWithTimeout(
    "https://generativelanguage.googleapis.com/v1/interactions",
    {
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
        generation_config: {
          thinking_level: imageBase64 ? "low" : "minimal",
        },
        response_format: { type: "text", mime_type: "application/json", schema: MEAL_SCHEMA },
      }),
    },
    50000
  );
  if (!resp.ok) {
    const errText = await resp.text();
    throw new Error(`Gemini Interactions API Fehler (${resp.status}): ${errText.slice(0, 240)}`);
  }
  const interaction = await resp.json();
  return parseJsonSafely(extractInteractionText(interaction) || "{}");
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

  const src = food.dataType === "Foundation"
    ? "usda_foundation"
    : (food.dataType === "SR Legacy" ? "usda_sr" : "usda_fndds");

  return {
    source: src,
    external_id: String(food.fdcId),
    name: food.description,
    brand: food.brandName || food.brandOwner || null,
    is_verified: true,
    serving_default_g: Number(food.servingSize) > 0 && food.servingSizeUnit === "g" ? Number(food.servingSize) : 100,
    serving_label: "100 g",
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
    micro_completeness: Object.keys(micros).length >= 8 ? "full" : (Object.keys(micros).length > 0 ? "partial" : "macros_only"),
  };
}

async function queryUsdaTypes(query: string, dataType: string[], pageSize: number) {
  try {
    const usdaKey = Deno.env.get("USDA_FDC_API_KEY") || "DEMO_KEY";
    const resp = await fetchWithTimeout(
      `https://api.nal.usda.gov/fdc/v1/foods/search?api_key=${encodeURIComponent(usdaKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ query, dataType, pageSize }),
      },
      5500
    );
    if (!resp.ok) return [];
    const json = await resp.json();
    return (json?.foods || [])
      .map(parseUsdaFood)
      .filter((f: any) => f.kcal_per_100g > 0 || f.protein_g > 0 || f.carbs_g > 0 || f.fat_g > 0);
  } catch {
    return [];
  }
}

async function searchUsdaFoods(query: string, pageSize = 6) {
  const clean = query.trim();
  if (!clean) return [];
  // Stage 1: Foundation + SR Legacy (best micronutrient depth)
  let hits = await queryUsdaTypes(clean, ["Foundation", "SR Legacy"], pageSize);
  // Stage 2: Survey (FNDDS) covers prepared meals, baked goods, snacks, drinks!
  if (hits.length === 0) {
    hits = await queryUsdaTypes(clean, ["Survey (FNDDS)", "Branded"], pageSize);
  }
  // Stage 3: Simplified first 2 words fallback if multi-word query was too specific
  if (hits.length === 0 && clean.split(/\s+/).length > 2) {
    const shortQ = clean.split(/\s+/).slice(0, 2).join(" ");
    hits = await queryUsdaTypes(shortQ, ["Foundation", "SR Legacy", "Survey (FNDDS)"], pageSize);
  }
  return hits;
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

function mapOffProduct(p: any, fallbackId = "") {
  const n = p?.nutriments || {};
  let kcal = offNumOrNull(n["energy-kcal_100g"] ?? n["energy-kcal"]);
  if (kcal == null) {
    const kj = offNumOrNull(n["energy-kj_100g"] ?? n["energy_100g"]);
    if (kj != null) kcal = Math.round((kj / 4.184) * 10) / 10;
  }
  const prot = offNumOrNull(n["proteins_100g"]) ?? 0;
  const carbs = offNumOrNull(n["carbohydrates_100g"]) ?? 0;
  const fat = offNumOrNull(n["fat_100g"]) ?? 0;
  if (kcal == null && prot === 0 && carbs === 0 && fat === 0) return null;

  const saltG = offNumOrNull(n["salt_100g"]);
  const sodiumMg = offNumOrNull(n["sodium_100g"]) != null
    ? Math.round(Number(n["sodium_100g"]) * 1000)
    : (saltG != null ? Math.round(saltG * 400) : null);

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
    source: "open_food_facts",
    external_id: String(p.code || fallbackId),
    barcode: p.code ? String(p.code) : null,
    name: p.product_name_de || p.product_name || `Produkt ${p.code || fallbackId}`,
    brand: p.brands || "Open Food Facts DE",
    is_verified: true,
    serving_default_g: offNumOrNull(p.serving_quantity) || 100,
    serving_label: p.serving_size || "100 g",
    kcal_per_100g: Math.round((kcal ?? 0) * 10) / 10,
    protein_g: Math.round(prot * 10) / 10,
    carbs_g: Math.round(carbs * 10) / 10,
    fiber_g: offNumOrNull(n["fiber_100g"]),
    sugar_g: offNumOrNull(n["sugars_100g"]),
    fat_g: Math.round(fat * 10) / 10,
    sat_fat_g: offNumOrNull(n["saturated-fat_100g"]),
    unsat_fat_g: null,
    omega3_g: offNumOrNull(n["omega-3-fat_100g"]),
    micronutrients_per_100g: micros,
    micro_completeness: Object.keys(micros).length >= 5 ? "partial" : "macros_only",
  };
}

async function lookupOffBarcode(ean: string) {
  const clean = ean.replace(/[^0-9]/g, "");
  if (!clean) return null;
  try {
    const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(clean)}.json?fields=code,product_name,product_name_de,brands,serving_quantity,serving_size,nutriments`;
    const resp = await fetchWithTimeout(
      url,
      { headers: { "User-Agent": "LukaPerformanceHub/3.0 (Single-User Nutrition Tracker)" } },
      5500
    );
    if (!resp.ok) return null;
    const json = await resp.json();
    if (json?.status !== 1 || !json?.product) return null;
    return mapOffProduct(json.product, clean);
  } catch {
    return null;
  }
}

async function searchOffDeFoods(query: string, pageSize = 8) {
  const urls = [
    `https://de.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(query)}&search_simple=1&action=process&json=1&page_size=${pageSize}&fields=code,product_name,product_name_de,brands,serving_quantity,serving_size,nutriments`,
    `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(query)}&cc=de&lc=de&search_simple=1&action=process&json=1&page_size=${pageSize}&fields=code,product_name,product_name_de,brands,serving_quantity,serving_size,nutriments`,
  ];
  for (const url of urls) {
    try {
      const resp = await fetchWithTimeout(
        url,
        { headers: { "User-Agent": "LukaPerformanceHub/3.0 (Single-User Nutrition Tracker)" } },
        4500
      );
      if (!resp.ok) continue;
      const json = await resp.json();
      const mapped = (json?.products || [])
        .map((p: any) => mapOffProduct(p, query))
        .filter(Boolean);
      if (mapped.length > 0) return mapped;
    } catch {
      continue;
    }
  }
  return [];
}

async function lookupOffDeFood(query: string) {
  const list = await searchOffDeFoods(query, 5);
  return list.length > 0 ? list[0] : null;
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

    // 1) Read-only secret & connectivity check
    if (url.searchParams.get("check") === "1") {
      const hasGemini = Boolean(Deno.env.get("GEMINI_API_KEY"));
      const hasUsda = Boolean(Deno.env.get("USDA_FDC_API_KEY"));
      const hasNotion = Boolean(Deno.env.get("NOTION_TOKEN"));
      const hasHealthSecret = Boolean(Deno.env.get("HEALTH_WEBHOOK_SECRET"));
      const hasOwner = Boolean(Deno.env.get("OWNER_USER_ID"));

      let usdaOk = false;
      if (hasUsda) usdaOk = Boolean(await lookupUsdaFood("oats rolled raw").catch(() => null));
      let geminiOk = false;
      if (hasGemini) {
        const gRes = await fetchWithTimeout(
          "https://generativelanguage.googleapis.com/v1/interactions",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": Deno.env.get("GEMINI_API_KEY")!,
              "Api-Revision": "2026-05-20",
            },
            body: JSON.stringify({ model: MEAL_MODEL, input: "Antworte mit OK.", store: false, generation_config: { thinking_level: "minimal" } }),
          },
          8000
        ).catch(() => null);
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

    // 2) Server-side EAN Barcode Lookup (?barcode=<ean>) — zero browser CORS issues!
    const barcode = (url.searchParams.get("barcode") || "").trim();
    if (barcode) {
      const product = await lookupOffBarcode(barcode);
      return jsonResponse({ ok: Boolean(product), barcode, product, results: product ? [product] : [] });
    }

    // 3) Server-side Combined Live Product Search (?search=<q>) -> Open Food Facts DE + USDA in parallel!
    const searchQuery = (url.searchParams.get("search") || "").trim();
    if (searchQuery) {
      const [offResults, usdaResults] = await Promise.all([
        searchOffDeFoods(searchQuery, 8),
        searchUsdaFoods(searchQuery, 6),
      ]);
      const combined = [...offResults, ...usdaResults];
      return jsonResponse({
        ok: true,
        query: searchQuery,
        results: combined,
        foods: combined,
        off_count: offResults.length,
        usda_count: usdaResults.length,
      });
    }

    // 4) Real Photo + Note OR Text-Only Meal Analysis via Gemini Helium + Verified DB Cascade
    const { image_base64 = null, mime_type = "image/jpeg", user_note = "" } = await req.json();
    if (!image_base64 && !String(user_note || "").trim()) {
      return jsonResponse({ error: "Bitte ein Foto aufnehmen oder eine Mahlzeit beschreiben." }, 400);
    }

    const decomposed = await callGeminiDecomposer(image_base64, mime_type, user_note);

    const resolvedItems = await Promise.all(
      (decomposed.items || []).map(async (item: DecomposedItem) => {
        try {
          const { data: cached } = await supabase
            .from("food_items").select("*").eq("user_id", user.id)
            .ilike("name", `%${item.name_de}%`).order("use_count", { ascending: false }).limit(1);
          if (cached && cached.length > 0) return { ...item, matched_food: cached[0], match_source: "user_cache" };
        } catch {
          // Non-fatal if cache lookup fails
        }

        if (item.is_packaged_guess) {
          const offMatch = await lookupOffDeFood(item.name_de);
          if (offMatch) return { ...item, matched_food: offMatch, match_source: "open_food_facts" };
          const usdaFallback = await lookupUsdaFood(item.usda_query_en || item.name_de);
          if (usdaFallback) return { ...item, matched_food: usdaFallback, match_source: usdaFallback.source };
        } else {
          const usdaMatch = await lookupUsdaFood(item.usda_query_en || item.name_de);
          if (usdaMatch) return { ...item, matched_food: usdaMatch, match_source: usdaMatch.source };
          const offFallback = await lookupOffDeFood(item.name_de);
          if (offFallback) return { ...item, matched_food: offFallback, match_source: "open_food_facts" };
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
