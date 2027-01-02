/**
 * Pure Domain Logic: Macro, Micronutrient & Sport Supplement Aggregator
 * Strict NULL handling: undeclared EU micronutrients stay NULL (never coerced to 0).
 * Supplements add seamlessly on top of Food micronutrients with full source breakdown.
 */

export const MACRO_CATALOG = [
  { key: "kcal", name: "Kalorien", category: "macro", unit: "kcal" },
  { key: "protein_g", name: "Protein", category: "macro", unit: "g" },
  { key: "carbs_g", name: "Kohlenhydrate", category: "macro", unit: "g" },
  { key: "fiber_g", name: "Ballaststoffe", category: "macro", unit: "g" },
  { key: "sugar_g", name: "Zucker", category: "macro", unit: "g" },
  { key: "fat_g", name: "Fett gesamt", category: "macro", unit: "g" },
  { key: "sat_fat_g", name: "Gesättigte Fettsäuren", category: "macro", unit: "g" },
  { key: "unsat_fat_g", name: "Ungesättigte Fettsäuren", category: "macro", unit: "g" },
  { key: "omega3_g", name: "Omega-3 Fettsäuren", category: "macro", unit: "g" },
];

export const NUTRIENT_CATALOG = [
  // Vitamins
  { key: "vit_a_mcg", name: "Vitamin A", category: "vitamin", unit: "µg", target: 900, upperLimit: 3000 },
  { key: "vit_b1_mg", name: "Vitamin B1 (Thiamin)", category: "vitamin", unit: "mg", target: 1.5, upperLimit: null },
  { key: "vit_b2_mg", name: "Vitamin B2 (Riboflavin)", category: "vitamin", unit: "mg", target: 1.7, upperLimit: null },
  { key: "vit_b3_mg", name: "Vitamin B3 (Niacin)", category: "vitamin", unit: "mg", target: 18, upperLimit: 35 },
  { key: "vit_b6_mg", name: "Vitamin B6", category: "vitamin", unit: "mg", target: 2.0, upperLimit: 25 },
  { key: "vit_b12_mcg", name: "Vitamin B12", category: "vitamin", unit: "µg", target: 4.0, upperLimit: null },
  { key: "folate_mcg", name: "Folat (B9)", category: "vitamin", unit: "µg", target: 400, upperLimit: 1000 },
  { key: "vit_c_mg", name: "Vitamin C", category: "vitamin", unit: "mg", target: 200, upperLimit: 2000 },
  { key: "vit_d_mcg", name: "Vitamin D3", category: "vitamin", unit: "µg", target: 50, upperLimit: 100 },
  { key: "vit_e_mg", name: "Vitamin E", category: "vitamin", unit: "mg", target: 15, upperLimit: 300 },
  { key: "vit_k_mcg", name: "Vitamin K2/K1", category: "vitamin", unit: "µg", target: 120, upperLimit: null },
  // Minerals & Electrolytes (athlete-calibrated for Track & Field)
  { key: "magnesium_mg", name: "Magnesium", category: "mineral", unit: "mg", target: 450, upperLimit: 900 },
  { key: "iron_mg", name: "Eisen", category: "mineral", unit: "mg", target: 14, upperLimit: 45 },
  { key: "zinc_mg", name: "Zink", category: "mineral", unit: "mg", target: 15, upperLimit: 40 },
  { key: "calcium_mg", name: "Kalzium", category: "mineral", unit: "mg", target: 1200, upperLimit: 2500 },
  { key: "potassium_mg", name: "Kalium", category: "electrolyte", unit: "mg", target: 4000, upperLimit: null },
  { key: "sodium_mg", name: "Natrium", category: "electrolyte", unit: "mg", target: 3000, upperLimit: 6000 },
  { key: "iodine_mcg", name: "Jod", category: "mineral", unit: "µg", target: 200, upperLimit: 600 },
  { key: "selenium_mcg", name: "Selen", category: "mineral", unit: "µg", target: 70, upperLimit: 300 },
  // Fatty Acids & Ergogenics
  { key: "omega3_epa_dha_mg", name: "Omega-3 (EPA+DHA)", category: "fatty_acid", unit: "mg", target: 2000, upperLimit: 5000 },
  { key: "creatine_g", name: "Kreatin", category: "ergogenic", unit: "g", target: 5.0, upperLimit: 10.0 },
  { key: "collagen_g", name: "Kollagen-Peptide", category: "ergogenic", unit: "g", target: 15.0, upperLimit: null },
  { key: "caffeine_mg", name: "Koffein", category: "ergogenic", unit: "mg", target: 0, upperLimit: 400 },
];

export const NUTRIENT_BY_KEY = Object.fromEntries(NUTRIENT_CATALOG.map((n) => [n.key, n]));

/**
 * Scales a food_item (per 100g) to a logged gram amount while preserving NULL for undeclared micros.
 */
export function scaleFoodToGrams(food, grams) {
  const factor = Number(grams) / 100;
  const scaleNullable = (v, dec = 2) =>
    v === null || v === undefined || !Number.isFinite(Number(v))
      ? null
      : Number((Number(v) * factor).toFixed(dec));

  const microsIn = food.micronutrients_per_100g || {};
  const microsOut = {};
  for (const def of NUTRIENT_CATALOG) {
    if (def.category === "ergogenic") continue;
    const rawVal = microsIn[def.key];
    microsOut[def.key] = rawVal === null || rawVal === undefined ? null : Number((Number(rawVal) * factor).toFixed(2));
  }

  return {
    kcal: Number(((Number(food.kcal_per_100g) || 0) * factor).toFixed(1)),
    protein_g: Number(((Number(food.protein_g) || 0) * factor).toFixed(1)),
    carbs_g: Number(((Number(food.carbs_g) || 0) * factor).toFixed(1)),
    fiber_g: scaleNullable(food.fiber_g, 1),
    sugar_g: scaleNullable(food.sugar_g, 1),
    fat_g: Number(((Number(food.fat_g) || 0) * factor).toFixed(1)),
    sat_fat_g: scaleNullable(food.sat_fat_g, 1),
    unsat_fat_g: scaleNullable(food.unsat_fat_g, 1),
    omega3_g: scaleNullable(food.omega3_g, 3),
    micronutrients_snapshot: microsOut,
  };
}

/**
 * Aggregates one day's meals + taken supplements into:
 * - macros (kcal, P, C, F, fiber, sugar, sat/unsat/omega3)
 * - micronutrients split cleanly into fromFood vs fromSupplements vs total + undeclaredCount + status
 */
export function aggregateDayNutrition(mealItems = [], takenSupplements = [], customTargets = {}) {
  const macros = {
    kcal: 0,
    protein_g: 0,
    carbs_g: 0,
    fiber_g: 0,
    sugar_g: 0,
    fat_g: 0,
    sat_fat_g: 0,
    unsat_fat_g: 0,
    omega3_g: 0,
    undeclared_macro_items: 0,
  };

  const macroSources = {};
  for (const def of MACRO_CATALOG) {
    macroSources[def.key] = [];
  }

  const micros = {};
  for (const def of NUTRIENT_CATALOG) {
    const custom = customTargets[def.key] || {};
    micros[def.key] = {
      ...def,
      target: custom.daily_target ?? def.target,
      upperLimit: custom.upper_limit !== undefined ? custom.upper_limit : def.upperLimit,
      fromFood: 0,
      fromSupplements: 0,
      total: 0,
      undeclaredCount: 0,
      pctTarget: 0,
      status: "ok",
      sources: [],
    };
  }

  const pushMacroSource = (key, name, val, kind, extra = {}) => {
    const n = Number(val);
    if (!Number.isFinite(n) || n <= 0) return;
    macroSources[key].push({ name, amount: Number(n.toFixed(key === "omega3_g" ? 3 : 1)), kind, ...extra });
  };

  for (const item of mealItems) {
    const itemName = item.item_name || item.name || "Lebensmittel";
    const grams = item.grams ?? null;
    const addMacro = (k) => {
      const v = Number(item[k]);
      if (item[k] != null && Number.isFinite(v)) {
        macros[k] += v;
        pushMacroSource(k, itemName, v, "food", { grams });
      }
    };
    addMacro("kcal");
    addMacro("protein_g");
    addMacro("carbs_g");
    addMacro("fat_g");
    addMacro("fiber_g");
    addMacro("sugar_g");
    addMacro("sat_fat_g");
    addMacro("unsat_fat_g");
    addMacro("omega3_g");
    if (item.micro_source === "undeclared") macros.undeclared_macro_items += 1;

    const snap = item.micronutrients_snapshot || {};
    for (const def of NUTRIENT_CATALOG) {
      if (def.category === "ergogenic") continue;
      const val = snap[def.key];
      if (val === null || val === undefined) {
        micros[def.key].undeclaredCount += 1;
      } else if (Number.isFinite(Number(val))) {
        const nv = Number(val);
        micros[def.key].fromFood += nv;
        if (nv > 0) {
          micros[def.key].sources.push({ name: itemName, amount: Number(nv.toFixed(2)), kind: "food", grams });
        }
      }
    }
  }

  for (const s of takenSupplements) {
    if (s.taken === false) continue;
    const mult = Number(s.dose_multiplier ?? 1);
    const npd = s.nutrients_per_dose || {};
    const sName = s.name || "Supplement";
    const doseLabel = `${s.default_dose_amount || 1} ${s.default_dose_unit || "Portion"}`;
    for (const [k, rawVal] of Object.entries(npd)) {
      if (micros[k] && rawVal != null && Number.isFinite(Number(rawVal))) {
        const nv = Number(rawVal) * mult;
        micros[k].fromSupplements += nv;
        if (nv > 0) {
          micros[k].sources.push({ name: sName, amount: Number(nv.toFixed(2)), kind: "supplement", dose: doseLabel });
        }
      }
    }
    // Supplements can also contain protein/kcal/omega3 (e.g. Orthomol Protein / Collagen / Omega-3)
    if (npd.kcal) {
      const nv = Number(npd.kcal) * mult;
      macros.kcal += nv;
      pushMacroSource("kcal", sName, nv, "supplement", { dose: doseLabel });
    }
    if (npd.protein_g) {
      const nv = Number(npd.protein_g) * mult;
      macros.protein_g += nv;
      pushMacroSource("protein_g", sName, nv, "supplement", { dose: doseLabel });
    }
    if (npd.carbs_g) {
      const nv = Number(npd.carbs_g) * mult;
      macros.carbs_g += nv;
      pushMacroSource("carbs_g", sName, nv, "supplement", { dose: doseLabel });
    }
    if (npd.sugar_g) {
      const nv = Number(npd.sugar_g) * mult;
      macros.sugar_g += nv;
      pushMacroSource("sugar_g", sName, nv, "supplement", { dose: doseLabel });
    }
    if (npd.omega3_epa_dha_mg) {
      const nvG = (Number(npd.omega3_epa_dha_mg) * mult) / 1000;
      macros.omega3_g += nvG;
      pushMacroSource("omega3_g", sName, nvG, "supplement", { dose: doseLabel });
    }
  }

  for (const k of Object.keys(macroSources)) {
    macroSources[k].sort((a, b) => b.amount - a.amount);
  }

  const alerts = [];
  for (const m of Object.values(micros)) {
    m.fromFood = Number(m.fromFood.toFixed(1));
    m.fromSupplements = Number(m.fromSupplements.toFixed(1));
    m.total = Number((m.fromFood + m.fromSupplements).toFixed(1));
    m.pctTarget = m.target > 0 ? Math.round((m.total / m.target) * 100) : 100;
    m.sources.sort((a, b) => b.amount - a.amount);

    if (m.upperLimit != null && m.total > m.upperLimit) {
      m.status = "upper_limit";
      alerts.push({
        level: "danger",
        key: m.key,
        message: `${m.name}: ${m.total} ${m.unit} überschreitet Upper Limit (${m.upperLimit} ${m.unit})`,
      });
    } else if (m.target > 0 && m.pctTarget < 70) {
      m.status = "deficit";
    } else {
      m.status = "optimal";
    }
  }

  return {
    macros: Object.fromEntries(
      Object.entries(macros).map(([k, v]) => [k, typeof v === "number" ? Number(v.toFixed(1)) : v])
    ),
    macroSources,
    micros,
    alerts,
  };
}
