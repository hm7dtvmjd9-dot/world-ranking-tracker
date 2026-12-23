// Supabase Edge Function: barcode-lookup
// 1. User Food Cache -> 2. Open Food Facts (EU/DE) -> marks missing micros explicitly as NULL ('undeclared')

import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { corsHeaders, jsonResponse } from "../_shared/cors.ts";

function numOrNull(v: unknown): number | null {
  if (v === undefined || v === null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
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
    const ean = (url.searchParams.get("ean") || "").replace(/[^0-9]/g, "");
    if (!ean) return jsonResponse({ error: "Missing ean parameter" }, 400);

    // 1. Local cache hit
    const { data: cached } = await supabase
      .from("food_items")
      .select("*")
      .eq("user_id", user.id)
      .eq("external_id", ean)
      .limit(1);

    if (cached && cached.length > 0) {
      return jsonResponse({ found: true, source: "user_cache", food: cached[0] });
    }

    // 2. Open Food Facts API v2
    const offRes = await fetch(`https://world.openfoodfacts.org/api/v2/product/${ean}.json`, {
      headers: { "User-Agent": "AthleticsIntelligenceHub/1.0 (single-user)" },
    });
    if (!offRes.ok) return jsonResponse({ found: false, ean }, 404);
    const off = await offRes.json();
    if (off.status !== 1 || !off.product) {
      return jsonResponse({ found: false, ean }, 404);
    }

    const p = off.product;
    const n = p.nutriments || {};
    const micros: Record<string, number | null> = {
      vit_a_mcg: numOrNull(n["vitamin-a_100g"]) !== null ? Number(n["vitamin-a_100g"]) * 1e6 : null,
      vit_b12_mcg: numOrNull(n["vitamin-b12_100g"]) !== null ? Number(n["vitamin-b12_100g"]) * 1e6 : null,
      vit_c_mg: numOrNull(n["vitamin-c_100g"]) !== null ? Number(n["vitamin-c_100g"]) * 1e3 : null,
      vit_d_mcg: numOrNull(n["vitamin-d_100g"]) !== null ? Number(n["vitamin-d_100g"]) * 1e6 : null,
      vit_e_mg: numOrNull(n["vitamin-e_100g"]) !== null ? Number(n["vitamin-e_100g"]) * 1e3 : null,
      magnesium_mg: numOrNull(n["magnesium_100g"]) !== null ? Number(n["magnesium_100g"]) * 1e3 : null,
      iron_mg: numOrNull(n["iron_100g"]) !== null ? Number(n["iron_100g"]) * 1e3 : null,
      zinc_mg: numOrNull(n["zinc_100g"]) !== null ? Number(n["zinc_100g"]) * 1e3 : null,
      calcium_mg: numOrNull(n["calcium_100g"]) !== null ? Number(n["calcium_100g"]) * 1e3 : null,
      potassium_mg: numOrNull(n["potassium_100g"]) !== null ? Number(n["potassium_100g"]) * 1e3 : null,
      sodium_mg: numOrNull(n["sodium_100g"]) !== null
        ? Number(n["sodium_100g"]) * 1e3
        : (numOrNull(n["salt_100g"]) !== null ? Number(n["salt_100g"]) * 400 : null),
    };

    const declaredMicrosCount = Object.values(micros).filter((v) => v !== null).length;
    const foodObj = {
      user_id: user.id,
      source: "open_food_facts",
      external_id: ean,
      name: p.product_name_de || p.product_name || `Produkt ${ean}`,
      brand: p.brands || null,
      is_verified: true,
      serving_default_g: numOrNull(p.serving_quantity) || 100,
      serving_label: p.serving_size || "100 g",
      kcal_per_100g: numOrNull(n["energy-kcal_100g"]) ?? 0,
      protein_g: numOrNull(n["proteins_100g"]) ?? 0,
      carbs_g: numOrNull(n["carbohydrates_100g"]) ?? 0,
      fiber_g: numOrNull(n["fiber_100g"]),
      sugar_g: numOrNull(n["sugars_100g"]),
      fat_g: numOrNull(n["fat_100g"]) ?? 0,
      sat_fat_g: numOrNull(n["saturated-fat_100g"]),
      unsat_fat_g: null,
      omega3_g: numOrNull(n["omega-3-fat_100g"]),
      micronutrients_per_100g: micros,
      micro_completeness: declaredMicrosCount >= 6 ? "full" : declaredMicrosCount >= 2 ? "partial" : "macros_only",
    };

    return jsonResponse({ found: true, source: "open_food_facts", food: foodObj });
  } catch (err) {
    return jsonResponse({ error: String(err) }, 500);
  }
});
