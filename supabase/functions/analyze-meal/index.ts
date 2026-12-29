// Supabase Edge Function: analyze-meal (v5)
// - German-First, AI-First Food Logging Pipeline for Luka (Frankfurt / DACH market)
// - Gemini Helium (`thinking_level: "low"` for Vision, `"minimal"` for Text/Query) ALWAYS analyzes first:
//     * Classifies unprocessed whole foods vs. German/EU supermarket & bakery items
//     * Generates prioritized German search queries (`de_search_queries`)
//     * Suggests natural household units (`g`, `ml`, `TL`, `EL`, `Scheibe`, `Stück`, `Cup`, `Handvoll`, `Portion`)
// - Uses fast Open Food Facts Search-a-licious DACH API (`countries:("en:germany" OR "en:austria" OR "en:switzerland")`)
//   instead of overloaded `/cgi/search.pl`, with macro-vs-kcal sanity validation!
// - USDA Foundation/SR Legacy ONLY for true unprocessed whole foods (or clean fallback), actively filtering out
//   US-fortified / enriched / vitamin-C-added products!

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

const MEAL_MODEL = "gemini-2.5-flash";
const FALLBACK_MODELS = ["gemini-2.5-flash", "gemini-2.5-flash-lite"];
const INTERACTIONS_FALLBACK_MODEL = "gemini-helium";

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

const VALID_UNITS = ["g", "ml", "TL", "EL", "Scheibe", "Stück", "Cup", "Handvoll", "Portion"];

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
          de_search_queries: { type: "array", items: { type: "string" } },
          usda_query_en: { type: "string" },
          is_unprocessed_whole_food: { type: "boolean" },
          unit: { type: "string" },
          unit_amount: { type: "number" },
          grams_per_unit: { type: "number" },
          estimated_grams: { type: "number" },
          portion_label: { type: "string" },
          confidence: { type: "number" },
        },
        required: [
          "name_de",
          "de_search_queries",
          "usda_query_en",
          "is_unprocessed_whole_food",
          "unit",
          "unit_amount",
          "grams_per_unit",
          "estimated_grams",
          "portion_label",
          "confidence",
        ],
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
              de_search_queries: { type: "array", items: { type: "string" } },
              usda_query_en: { type: "string" },
              is_unprocessed_whole_food: { type: "boolean" },
              unit: { type: "string" },
              unit_amount: { type: "number" },
              grams_per_unit: { type: "number" },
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

const SEARCH_INTENT_SCHEMA = {
  type: "object",
  properties: {
    name_de: { type: "string" },
    de_search_queries: { type: "array", items: { type: "string" } },
    usda_query_en: { type: "string" },
    is_unprocessed_whole_food: { type: "boolean" },
    suggested_unit: { type: "string" },
    suggested_amount: { type: "number" },
    grams_per_unit: { type: "number" },
  },
  required: ["name_de", "de_search_queries", "usda_query_en", "is_unprocessed_whole_food"],
};

interface DecomposedItem {
  name_de: string;
  de_search_queries?: string[];
  usda_query_en: string;
  is_unprocessed_whole_food?: boolean;
  unit?: string;
  unit_amount?: number;
  grams_per_unit?: number;
  estimated_grams: number;
  portion_label: string;
  confidence: number;
}

async function fetchWithTimeout(url: string, options: RequestInit = {}, timeoutMs = 5500) {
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

async function callGeminiStandardGenerate({
  model,
  apiKey,
  systemInstruction,
  promptText,
  imageBase64 = null,
  mimeType = "image/jpeg",
  schema,
  timeoutMs = 18000,
}: {
  model: string;
  apiKey: string;
  systemInstruction: string;
  promptText: string;
  imageBase64?: string | null;
  mimeType?: string;
  schema: unknown;
  timeoutMs?: number;
}) {
  const parts: unknown[] = [{ text: promptText }];
  if (imageBase64) {
    parts.push({
      inline_data: {
        mime_type: mimeType || "image/jpeg",
        data: imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, ""),
      },
    });
  }
  const resp = await fetchWithTimeout(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: systemInstruction }] },
        contents: [{ role: "user", parts }],
        generationConfig: {
          temperature: 0.15,
          responseMimeType: "application/json",
          responseSchema: schema,
          thinkingConfig: { thinkingBudget: 0 },
        },
      }),
    },
    timeoutMs
  );
  if (!resp.ok) {
    const errText = await resp.text();
    const err: any = new Error(`${model} (${resp.status}): ${errText.slice(0, 180)}`);
    err.status = resp.status;
    throw err;
  }
  const json = await resp.json();
  const txt = (json?.candidates?.[0]?.content?.parts || [])
    .map((p: any) => p?.text || "")
    .join("");
  return { parsed: parseJsonSafely(txt || "{}"), model };
}

async function callGeminiDecomposer(imageBase64: string | null, mimeType: string, userNote: string) {
  const apiKey = Deno.env.get("GEMINI_API_KEY");
  if (!apiKey) throw new Error("GEMINI_API_KEY secret missing in Supabase");

  const systemInstruction = `Du bist ein präziser Lebensmittel-Analyst für einen Spitzenleichtathleten in Deutschland (Frankfurt am Main).
REGELN:
1. Erfinde NIEMALS Nährwerte! Deine Aufgabe ist es, die Mahlzeit sauber in einzelne Zutaten zu zerlegen, realistische Haushaltsmaße & Grammzahlen zu bestimmen und optimale Suchbegriffe für deutsche Supermarkt-Datenbanken (Open Food Facts DACH) sowie ggf. USDA zu liefern.
2. DEUTSCHER MARKT ZUERST — Klassifikation von is_unprocessed_whole_food:
   - Setze is_unprocessed_whole_food = TRUE **NUR** für echte, unverarbeitete Naturprodukte mit weltweit identischer Zusammensetzung (z.B. frische Banane, Apfel, Ei, reine Haferflocken, Hähnchenbrust, Lachs, Kartoffel, Basmatireis, Brokkoli, Spinat, Olivenöl, Mandeln, Walnüsse, Milch).
   - Setze is_unprocessed_whole_food = FALSE für **ALLES**, was verarbeitet, gebacken oder regional unterschiedlich ist — insbesondere Brot/Brötchen (Mischbrot, Vollkornbrot, Laugenbrötchen), Skyr, Magerquark, körniger Frischkäse, Joghurt, Apfelmark/Apfelmus, Käse, Wurst, Aufstriche, Müsli, Spekulatius, Proteinriegel, REWE/Aldi/Lidl/dm/Alnatura-Produkte! (US-Produkte wie angereichertes Brot oder Apfelmus mit Vitamin-C-Zusatz verfälschen die Werte!)
3. de_search_queries: Liefere 2–3 kurze, treffsichere deutsche Suchbegriffe für Open Food Facts Deutschland — erst spezifisch (ohne unnötige Füllwörter), dann etwas allgemeiner. Beispiel für "REWE Apfelmark mit Banane": ["apfelmark banane", "apfelmark", "rewe bio apfelmark"]. Beispiel für "körniger Frischkäse": ["körniger frischkäse", "hüttenkäse"]. Beispiel für "Skyr": ["skyr natur", "skyr"].
4. usda_query_en: Kurze, klare 1–3 englische Wörter OHNE Zusätze/Anreicherung (z.B. "banana raw", "oats rolled raw", "applesauce unsweetened", "cottage cheese lowfat", "rye bread").
5. HAUSHALTSMASSE (unit, unit_amount, grams_per_unit, estimated_grams):
   - Wähle eine greifbare Einheit aus exakt dieser Liste: "g", "ml", "TL", "EL", "Scheibe", "Stück", "Cup", "Handvoll", "Portion".
   - Nutze Haushaltsmaße immer, wenn der Athlet sie nennt oder sie im Alltag greifbarer sind (z.B. "1 EL körniger Frischkäse" -> unit="EL", unit_amount=1, grams_per_unit=25, estimated_grams=25; "2 Scheiben Mischbrot" -> unit="Scheibe", unit_amount=2, grams_per_unit=50, estimated_grams=100; "1 EL Olivenöl" -> unit="EL", unit_amount=1, grams_per_unit=10, estimated_grams=10; "250 g Skyr" -> unit="g", unit_amount=250, grams_per_unit=1, estimated_grams=250).
   - estimated_grams muss immer ungefähr unit_amount * grams_per_unit entsprechen!
6. Bei typischen Kalorienfallen (Bratöl, Butter, Soßen, Dressing, Milch im Kaffee) füge max. 1–2 kurze followup_questions hinzu.
7. Antworte ausschließlich mit validem JSON gemäß Schema.`;

  const promptText = imageBase64
    ? `Zerlege die auf dem Foto sichtbare Mahlzeit in einzelne Zutaten (deutscher Markt, realistische Haushaltsmaße & Grammzahlen).\nNotiz des Athleten: "${userNote || "Keine Zusatznotiz"}"`
    : `Zerlege diese Beschreibung einer Mahlzeit/eines Snacks (deutscher Markt, realistische Haushaltsmaße & Grammzahlen):\n"${userNote}"`;

  const errors: string[] = [];
  // 1) Fast resilient generateContent chain: gemini-2.5-flash -> gemini-2.5-flash-lite (2-4s latency, avoids 50s spikes!)
  for (const model of FALLBACK_MODELS) {
    try {
      const { parsed } = await callGeminiStandardGenerate({
        model,
        apiKey,
        systemInstruction,
        promptText,
        imageBase64,
        mimeType,
        schema: MEAL_SCHEMA,
        timeoutMs: imageBase64 ? 22000 : 14000,
      });
      if (parsed && Array.isArray(parsed.items)) {
        parsed._used_model = model;
        return parsed;
      }
    } catch (e: any) {
      errors.push(String(e?.message || e));
      await new Promise((r) => setTimeout(r, 350));
    }
  }

  // 2) Final fallback: Gemini Helium Interactions API
  const inputBlocks: unknown[] = [{ type: "text", text: promptText }];
  if (imageBase64) {
    inputBlocks.push({
      type: "image",
      mime_type: mimeType || "image/jpeg",
      data: imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, ""),
    });
  }
  try {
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
          model: INTERACTIONS_FALLBACK_MODEL,
          system_instruction: systemInstruction,
          input: inputBlocks,
          store: false,
          generation_config: { thinking_level: "minimal" },
          response_format: { type: "text", mime_type: "application/json", schema: MEAL_SCHEMA },
        }),
      },
      25000
    );
    if (resp.ok) {
      const interaction = await resp.json();
      const parsed = parseJsonSafely(extractInteractionText(interaction) || "{}");
      parsed._used_model = INTERACTIONS_FALLBACK_MODEL;
      return parsed;
    }
    errors.push(`helium (${resp.status})`);
  } catch (e: any) {
    errors.push(String(e?.message || e));
  }

  throw new Error(`Gemini aktuell überlastet — bitte in 5 Sek. erneut tippen (${errors.slice(0, 2).join(" | ").slice(0, 180)})`);
}

async function analyzeSearchQueryWithGemini(rawQuery: string) {
  const apiKey = Deno.env.get("GEMINI_API_KEY");
  if (!apiKey) return null;
  const sys = `Du optimierst eine deutsche Lebensmittel-Suchanfrage für Open Food Facts DACH (Deutschland/Österreich/Schweiz) und USDA.
- Setze is_unprocessed_whole_food = true NUR für echte Naturprodukte (Obst, Gemüse, Ei, Fisch, Fleisch, Haferflocken, Reis, Nüsse, Öl).
- Für deutsche Supermarktprodukte/Brot/Milchprodukte (Skyr, Quark, körniger Frischkäse, Apfelmark, Mischbrot, REWE/Aldi/dm-Artikel): is_unprocessed_whole_food = false!
- de_search_queries: 2–3 kurze Suchstrings für Open Food Facts DE (z.B. für "REWE Apfelmark mit Banane" -> ["apfelmark banane", "rewe apfelmark", "apfelmark"]).
- Falls eine Menge/Einheit im Text steht (z.B. "1 EL körniger Frischkäse"), extrahiere suggested_unit ("g"|"ml"|"TL"|"EL"|"Scheibe"|"Stück"|"Cup"|"Handvoll"|"Portion"), suggested_amount und grams_per_unit.`;

  for (const model of ["gemini-2.5-flash-lite", "gemini-2.5-flash"]) {
    try {
      const { parsed } = await callGeminiStandardGenerate({
        model,
        apiKey,
        systemInstruction: sys,
        promptText: `Suchanfrage: "${rawQuery}"`,
        schema: SEARCH_INTENT_SCHEMA,
        timeoutMs: 6500,
      });
      if (parsed?.name_de) return parsed;
    } catch {
      // try next model
    }
  }
  return null;
}

const US_FORTIFIED_RE = /\b(fortified|enriched|vitamin\s*[a-z]\s*added|added\s*vitamin|with\s*added\s*(?:ascorbic|vitamin|calcium|iron)|ascorbic\s*acid\s*added|sweetened)\b/i;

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
    region: "US",
    external_id: String(food.fdcId),
    name: food.description,
    brand: food.brandName || food.brandOwner || "USDA Naturprodukt",
    is_verified: true,
    is_fortified: US_FORTIFIED_RE.test(String(food.description || "")),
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
        body: JSON.stringify({ query, dataType, pageSize: Math.max(pageSize, 8) }),
      },
      5500
    );
    if (!resp.ok) return [];
    const json = await resp.json();
    const parsed = (json?.foods || [])
      .map(parseUsdaFood)
      .filter((f: any) => f.kcal_per_100g > 0 || f.protein_g > 0 || f.carbs_g > 0 || f.fat_g > 0);
    // Prioritize unfortified, non-enriched foods first!
    const clean = parsed.filter((f: any) => !f.is_fortified);
    const fortified = parsed.filter((f: any) => f.is_fortified);
    return [...clean, ...fortified].slice(0, pageSize);
  } catch {
    return [];
  }
}

async function searchUsdaFoods(query: string, pageSize = 6) {
  const clean = query.trim();
  if (!clean) return [];
  let hits = await queryUsdaTypes(clean, ["Foundation", "SR Legacy"], pageSize);
  if (hits.length === 0) {
    hits = await queryUsdaTypes(clean, ["Survey (FNDDS)"], pageSize);
  }
  if (hits.length === 0 && clean.split(/\s+/).length > 2) {
    const shortQ = clean.split(/\s+/).slice(0, 2).join(" ");
    hits = await queryUsdaTypes(shortQ, ["Foundation", "SR Legacy", "Survey (FNDDS)"], pageSize);
  }
  return hits;
}

async function lookupUsdaFood(query: string) {
  const list = await searchUsdaFoods(query, 4);
  return list.length > 0 ? list[0] : null;
}

function offNumOrNull(val: any): number | null {
  if (val === undefined || val === null || val === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function cleanOffName(p: any, fallbackId = ""): string {
  if (typeof p?.product_name_de === "string" && p.product_name_de.trim()) return p.product_name_de.trim();
  const pn = p?.product_name;
  if (typeof pn === "string" && pn.trim()) return pn.trim();
  if (pn && typeof pn === "object") {
    const pick = pn.de || pn.main || Object.values(pn).find((v) => typeof v === "string" && v.trim());
    if (typeof pick === "string" && pick.trim()) return pick.trim();
  }
  return `Produkt ${p?.code || fallbackId}`;
}

function cleanOffBrand(raw: any): string {
  if (!raw) return "Open Food Facts DE";
  const arr = Array.isArray(raw) ? raw : String(raw).split(",");
  const cleaned = arr
    .map((s) => String(s || "").replace(/^[a-z]{2}:/i, "").replace(/-/g, " ").trim())
    .filter(Boolean)
    .map((s) => s.replace(/\b\w/g, (c) => c.toUpperCase()));
  return cleaned.slice(0, 2).join(", ") || "Open Food Facts DE";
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
  if (kcal == null || (kcal === 0 && prot === 0 && carbs === 0 && fat === 0)) return null;

  // Macro vs. kcal sanity validation (catches kJ-as-kcal or per-serving typos in crowdsourced OFF entries!)
  const macroKcal = prot * 4 + carbs * 4 + fat * 9;
  if (macroKcal >= 25) {
    if (kcal > macroKcal * 2.4 && Math.abs(kcal / 4.184 - macroKcal) < macroKcal * 0.35) {
      kcal = Math.round((kcal / 4.184) * 10) / 10;
    }
    if (kcal < macroKcal * 0.58 || kcal > macroKcal * 1.55) {
      return null; // Reject corrupted nutrition labels (e.g. 53 kcal for 13g P + 4.5g F)
    }
  }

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
    region: "DACH",
    external_id: String(p.code || fallbackId),
    barcode: p.code ? String(p.code) : null,
    name: cleanOffName(p, fallbackId),
    brand: cleanOffBrand(p.brands),
    is_verified: true,
    serving_default_g: offNumOrNull(p.serving_quantity) || 100,
    serving_label: p.serving_size || "100 g",
    kcal_per_100g: Math.round(kcal * 10) / 10,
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
      { headers: { "User-Agent": "LukaPerformanceHub/5.0 (Single-User Nutrition Tracker)" } },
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

// Fast, reliable Open Food Facts Search-a-licious DACH API (zero 503s, German supermarket priority!)
async function searchOffDachFoods(query: string, pageSize = 8) {
  const cleanQ = query.replace(/["'():]/g, " ").replace(/\s+/g, " ").trim();
  if (!cleanQ) return [];
  const params = new URLSearchParams({
    q: `${cleanQ} countries:("en:germany" OR "en:austria" OR "en:switzerland")`,
    page_size: String(Math.max(pageSize * 2, 14)),
    langs: "de",
    sort_by: "-unique_scans_n",
    fields: "code,product_name,brands,serving_size,serving_quantity,nutriments",
  });
  try {
    const resp = await fetchWithTimeout(
      `https://search.openfoodfacts.org/search?${params.toString()}`,
      { headers: { "User-Agent": "LukaPerformanceHub/5.0 (Single-User Nutrition Tracker)" } },
      4500
    );
    if (!resp.ok) return [];
    const json = await resp.json();
    const mapped = (json?.hits || [])
      .map((p: any) => mapOffProduct(p, cleanQ))
      .filter(Boolean);
    // Deduplicate identical name + brand + kcal rows
    const seen = new Set<string>();
    const unique: any[] = [];
    for (const m of mapped) {
      const key = `${m.name.toLowerCase()}|${m.brand.toLowerCase()}|${Math.round(m.kcal_per_100g)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      unique.push(m);
      if (unique.length >= pageSize) break;
    }
    return unique;
  } catch {
    return [];
  }
}

async function lookupOffDachCascade(queries: string[]) {
  const tried = new Set<string>();
  for (const raw of queries) {
    const q = String(raw || "").trim();
    if (!q || tried.has(q.toLowerCase())) continue;
    tried.add(q.toLowerCase());
    const list = await searchOffDachFoods(q, 5);
    if (list.length > 0) return { best: list[0], alternatives: list.slice(1, 4), matched_query: q };
  }
  return null;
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
      let offDachOk = (await searchOffDachFoods("apfelmark banane", 2)).length > 0;
      let geminiOk = false;
      if (hasGemini) {
        const gRes = await fetchWithTimeout(
          `https://generativelanguage.googleapis.com/v1beta/models/${MEAL_MODEL}:generateContent?key=${encodeURIComponent(Deno.env.get("GEMINI_API_KEY")!)}`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [{ text: "Antworte mit OK." }] }],
              generationConfig: { thinkingConfig: { thinkingBudget: 0 } },
            }),
          },
          8000
        ).catch(() => null);
        geminiOk = Boolean(gRes && gRes.ok);
      }

      return jsonResponse({
        ok: true,
        model: MEAL_MODEL,
        off_dach_ok: offDachOk,
        secrets: {
          GEMINI_API_KEY: { set: hasGemini, reachable: geminiOk },
          USDA_FDC_API_KEY: { set: hasUsda, reachable: usdaOk },
          NOTION_TOKEN: { set: hasNotion },
          HEALTH_WEBHOOK_SECRET: { set: hasHealthSecret },
          OWNER_USER_ID: { set: hasOwner },
        },
      });
    }

    // 2) Server-side EAN Barcode Lookup (?barcode=<ean>)
    const barcode = (url.searchParams.get("barcode") || "").trim();
    if (barcode) {
      const product = await lookupOffBarcode(barcode);
      return jsonResponse({ ok: Boolean(product), barcode, product, results: product ? [product] : [] });
    }

    // 3) AI-FIRST GERMAN-PRIORITY LIVE PRODUCT SEARCH (?search=<q>)
    const searchQuery = (url.searchParams.get("search") || "").trim();
    if (searchQuery) {
      // Step 1: Gemini interprets the search intent FIRST + direct DACH search in parallel!
      const [intent, directDach] = await Promise.all([
        analyzeSearchQueryWithGemini(searchQuery),
        searchOffDachFoods(searchQuery, 8),
      ]);

      const deQueries: string[] = [];
      if (intent?.de_search_queries?.length) deQueries.push(...intent.de_search_queries);
      if (intent?.name_de) deQueries.push(intent.name_de);

      // Step 2: If direct DACH search had few hits (e.g. "REWE Apfelmark mit Banane"), run Gemini's clean DACH queries!
      let extraDach: any[] = [];
      if (directDach.length < 4 && deQueries.length > 0) {
        const extraLists = await Promise.all(
          deQueries.slice(0, 2).map((q) => searchOffDachFoods(q, 6))
        );
        extraDach = extraLists.flat();
      }

      // Step 3: USDA ONLY when it's an unprocessed whole food OR as fallback if DACH had < 2 hits!
      const isWholeFood = intent?.is_unprocessed_whole_food === true;
      let usdaResults: any[] = [];
      if (isWholeFood || (directDach.length + extraDach.length) < 2) {
        usdaResults = await searchUsdaFoods(intent?.usda_query_en || searchQuery, isWholeFood ? 5 : 3);
      }

      // Deduplicate & order: Whole foods -> USDA clean + DACH; Supermarket/Regional -> DACH FIRST, USDA only fallback!
      const ordered = isWholeFood
        ? [...directDach.slice(0, 4), ...usdaResults, ...extraDach]
        : [...directDach, ...extraDach, ...usdaResults];

      const seen = new Set<string>();
      const combined: any[] = [];
      for (const item of ordered) {
        const k = `${item.source}|${item.external_id}|${item.name.toLowerCase()}`;
        if (seen.has(k)) continue;
        seen.add(k);
        combined.push(item);
      }

      return jsonResponse({
        ok: true,
        query: searchQuery,
        ai_intent: intent,
        results: combined.slice(0, 14),
        foods: combined.slice(0, 14),
        dach_count: directDach.length + extraDach.length,
        usda_count: usdaResults.length,
      });
    }

    // 4) AI-FIRST GERMAN-PRIORITY MEAL ANALYSIS (Foto + Notiz ODER Freitext)
    const { image_base64 = null, mime_type = "image/jpeg", user_note = "" } = await req.json();
    if (!image_base64 && !String(user_note || "").trim()) {
      return jsonResponse({ error: "Bitte ein Foto aufnehmen oder eine Mahlzeit beschreiben." }, 400);
    }

    const decomposed = await callGeminiDecomposer(image_base64, mime_type, user_note);

    const resolvedItems = await Promise.all(
      (decomposed.items || []).map(async (item: DecomposedItem) => {
        const unit = VALID_UNITS.includes(String(item.unit || "")) ? String(item.unit) : "g";
        const unitAmount = Number(item.unit_amount) > 0 ? Number(item.unit_amount) : Number(item.estimated_grams || 100);
        const gramsPerUnit = Number(item.grams_per_unit) > 0
          ? Number(item.grams_per_unit)
          : (unit === "g" ? 1 : Math.round((Number(item.estimated_grams || 100) / unitAmount) * 10) / 10);
        const estGrams = Math.max(1, Math.round(Number(item.estimated_grams) || unitAmount * gramsPerUnit));

        const baseItem = {
          ...item,
          unit,
          unit_amount: unitAmount,
          grams_per_unit: gramsPerUnit,
          estimated_grams: estGrams,
        };

        // 1. User's own cached / favorite foods first
        try {
          const { data: cached } = await supabase
            .from("food_items").select("*").eq("user_id", user.id)
            .ilike("name", `%${item.name_de}%`).order("use_count", { ascending: false }).limit(1);
          if (cached && cached.length > 0) {
            return { ...baseItem, matched_food: cached[0], match_source: "user_cache", alternatives: [] };
          }
        } catch {
          // Non-fatal
        }

        const deQueries = [
          ...(Array.isArray(item.de_search_queries) ? item.de_search_queries : []),
          item.name_de,
        ];

        // 2. TRUE UNPROCESSED WHOLE FOOD -> USDA Foundation/SR (clean unfortified) first, DACH fallback
        if (item.is_unprocessed_whole_food === true) {
          const usdaMatch = await lookupUsdaFood(item.usda_query_en || item.name_de);
          if (usdaMatch && !usdaMatch.is_fortified) {
            return { ...baseItem, matched_food: usdaMatch, match_source: usdaMatch.source, alternatives: [] };
          }
          const dachHit = await lookupOffDachCascade(deQueries);
          if (dachHit) {
            return { ...baseItem, matched_food: dachHit.best, match_source: "open_food_facts_dach", alternatives: dachHit.alternatives };
          }
          if (usdaMatch) {
            return { ...baseItem, matched_food: usdaMatch, match_source: usdaMatch.source, alternatives: [] };
          }
          return { ...baseItem, matched_food: null, match_source: "unmatched", alternatives: [] };
        }

        // 3. GERMAN / REGIONAL / SUPERMARKET PRODUCT -> Open Food Facts DACH ALWAYS FIRST!
        const dachHit = await lookupOffDachCascade(deQueries);
        if (dachHit) {
          return {
            ...baseItem,
            matched_food: dachHit.best,
            match_source: "open_food_facts_dach",
            alternatives: dachHit.alternatives,
          };
        }

        // Fallback to unfortified USDA ONLY if no DACH entry exists
        const usdaFallback = await lookupUsdaFood(item.usda_query_en || item.name_de);
        if (usdaFallback) {
          return { ...baseItem, matched_food: usdaFallback, match_source: usdaFallback.source, alternatives: [] };
        }

        return { ...baseItem, matched_food: null, match_source: "unmatched", alternatives: [] };
      })
    );

    return jsonResponse({
      model: decomposed._used_model || MEAL_MODEL,
      meal_title: decomposed.meal_title || "Mahlzeit",
      items: resolvedItems,
      followup_questions: decomposed.followup_questions || [],
      raw_ai: decomposed,
    });
  } catch (err) {
    return jsonResponse({ error: String(err) }, 500);
  }
});
