#!/usr/bin/env python3
"""
1. Validates the Adaptive TDEE & EWMA algorithm against Luka's 444 days of real MacroFactor data.
2. Generates `data/nutrition_bootstrap.json` (used immediately by nutrition.html before/alongside Supabase).
3. Generates `supabase/seed/002_luka_historical_seed.sql` (idempotent 1-click import of ALL existing data:
   MacroFactor 2025-09..2026-11, Whoop cycles, Training Loads, Season Phases, Supplement Stack,
   Nutrient Targets, Verified Base Foods, and all 527 Meeting Triage entries!).
"""

import os
import json
import math
import datetime
import pandas as pd
import numpy as np

HUB_DIR = "/Users/luka/.gemini/antigravity/scratch/luka_performance_hub"
REPO_DIR = "/Users/luka/.gemini/antigravity/scratch/world-ranking-tracker"

MF_CSV = os.path.join(HUB_DIR, "parsed_macrofactor.csv")
WHOOP_CSV = os.path.join(HUB_DIR, "whoop_raw", "physiological_cycles.csv")
SHEET_CSV = os.path.join(HUB_DIR, "latest_sheet.csv")
TRIAGE_JSON = os.path.join(REPO_DIR, "data", "meeting_triage_state.json")
SUPP_ANALYSIS_JSON = os.path.join(REPO_DIR, "data", "supplements_and_monthly_analysis.json")
OUT_BOOTSTRAP_JSON = os.path.join(REPO_DIR, "data", "nutrition_bootstrap.json")
OUT_SEED_SQL = os.path.join(REPO_DIR, "supabase", "seed", "002_luka_historical_seed.sql")


def infer_load_tier(session_str: str, strain: float = None) -> str:
    s = str(session_str or "").lower()
    if "wettkampf" in s or "meeting" in s:
        return "competition"
    if any(k in s for k in ["sprung", "sprint", "zul", "1080", "hürden"]):
        return "high_jump_sprint"
    if any(k in s for k in ["kraft", "fct", "tempo", "trapbar"]):
        return "moderate_strength"
    if any(k in s for k in ["stabi", "regen", "physio", "mobi", "yoga"]):
        return "low_regen"
    if strain is not None and pd.notna(strain) and float(strain) >= 12.0:
        return "high_jump_sprint"
    return "rest"


def sql_str(v):
    if v is None or (isinstance(v, float) and math.isnan(v)):
        return "NULL"
    s = str(v).replace("'", "''")
    return f"'{s}'"


def sql_num(v, dec=2):
    if v is None or pd.isna(v):
        return "NULL"
    return str(round(float(v), dec))


def run_python_tdee_validation(df_mf: pd.DataFrame):
    """Exact mirror of packages/nutrition-core/tdee.js to validate MAE vs real MacroFactor Expenditure & Trend Weight."""
    rows = df_mf.sort_values("date").to_dict("records")
    lam = 0.12
    trend = None
    last_dt = None
    with_trend = []
    for r in rows:
        dt = datetime.date.fromisoformat(r["date"])
        w = float(r["Weight (kg)"]) if pd.notna(r.get("Weight (kg)")) else None
        if w is not None:
            if trend is None:
                trend = w
            else:
                gap = max(1, (dt - last_dt).days) if last_dt else 1
                eff_lam = 1.0 - math.pow(1.0 - lam, min(gap, 7))
                clamped = max(trend - 1.8, min(trend + 1.8, w))
                trend = eff_lam * clamped + (1.0 - eff_lam) * trend
            last_dt = dt
        with_trend.append({
            **r,
            "calc_trend": round(trend, 2) if trend is not None else None,
        })

    # Adaptive TDEE rolling 21d
    prior = float(rows[0]["Expenditure"]) if pd.notna(rows[0].get("Expenditure")) else 2627.0
    smoothed = prior
    out = []
    for i, cur in enumerate(with_trend):
        cur_dt = datetime.date.fromisoformat(cur["date"])
        win = []
        for j in range(i, -1, -1):
            diff = (cur_dt - datetime.date.fromisoformat(with_trend[j]["date"])).days
            if diff >= 21:
                break
            win.append(with_trend[j])
        win.reverse()

        valid_intakes = [
            float(x["Calories (kcal)"])
            for x in win
            if pd.notna(x.get("Calories (kcal)")) and float(x["Calories (kcal)"]) >= 400
        ]
        trends = [x for x in win if x["calc_trend"] is not None]
        raw_tdee = None
        if len(valid_intakes) >= 6 and len(trends) >= 2:
            span = (datetime.date.fromisoformat(trends[-1]["date"]) - datetime.date.fromisoformat(trends[0]["date"])).days
            if span >= 7:
                s_in = sorted(valid_intakes)
                avg_in = sum(s_in[1:-1]) / len(s_in[1:-1]) if len(s_in) >= 10 else sum(s_in) / len(s_in)
                d_w = trends[-1]["calc_trend"] - trends[0]["calc_trend"]
                obs = avg_in - (d_w * 7700.0) / span
                raw_tdee = max(1500.0, min(5000.0, obs))
                alpha = min(1.0, len(valid_intakes) / 16.8)
                target = alpha * raw_tdee + (1.0 - alpha) * prior
                prop = 0.20 * target + 0.80 * smoothed
                delta = max(-35.0, min(35.0, prop - smoothed))
                smoothed += delta

        out.append({
            **cur,
            "calc_tdee": round(smoothed),
            "calc_raw_tdee": round(raw_tdee) if raw_tdee is not None else None,
        })

    # Compute validation metrics vs MacroFactor's proprietary Expenditure & Trend Weight
    bw_errs = [abs(x["calc_trend"] - float(x["Trend Weight (kg)"])) for x in out if x["calc_trend"] is not None and pd.notna(x.get("Trend Weight (kg)"))]
    tdee_errs = [abs(x["calc_tdee"] - float(x["Expenditure"])) for x in out[21:] if pd.notna(x.get("Expenditure"))]
    # Also check recent 60 days (Oct–Nov 2026)
    recent_tdee_errs = [abs(x["calc_tdee"] - float(x["Expenditure"])) for x in out[-60:] if pd.notna(x.get("Expenditure"))]
    return {
        "series": out,
        "validation": {
            "total_days": len(out),
            "trend_weight_mae_kg": round(float(np.mean(bw_errs)), 3) if bw_errs else None,
            "tdee_mae_all_kcal": round(float(np.mean(tdee_errs)), 1) if tdee_errs else None,
            "tdee_mae_last_60d_kcal": round(float(np.mean(recent_tdee_errs)), 1) if recent_tdee_errs else None,
            "latest_mf_expenditure": round(float(out[-1]["Expenditure"])) if pd.notna(out[-1].get("Expenditure")) else None,
            "latest_engine_tdee": out[-1]["calc_tdee"],
        },
    }


def main():
    df_mf = pd.read_csv(MF_CSV)
    df_mf["date"] = df_mf["date"].astype(str).str[:10]

    df_whoop = pd.read_csv(WHOOP_CSV)
    df_whoop["date"] = df_whoop["Cycle start time"].astype(str).str[:10]
    df_whoop = df_whoop.sort_values("date").drop_duplicates("date", keep="last")

    df_sheet = pd.read_csv(SHEET_CSV)
    df_sheet["date"] = df_sheet["Date"].astype(str).str[:10]
    df_sheet = df_sheet[df_sheet["date"].str.match(r"^\d{4}-\d{2}-\d{2}$", na=False)].sort_values("date").drop_duplicates("date", keep="last")

    with open(TRIAGE_JSON, "r", encoding="utf-8") as f:
        triage_data = json.load(f)
    triage_statuses = triage_data.get("statuses", {})

    val_res = run_python_tdee_validation(df_mf)
    print("=== TDEE & EWMA VALIDATION VS MACROFACTOR (444 DAYS) ===")
    print(json.dumps(val_res["validation"], indent=2))

    # Build unified timeline for last 180 days (plus all 444 MF days in SQL seed)
    mf_by_date = {r["date"]: r for r in val_res["series"]}
    whoop_by_date = {r["date"]: r for r in df_whoop.to_dict("records")}
    sheet_by_date = {r["date"]: r for r in df_sheet.to_dict("records")}

    all_dates = sorted(set(mf_by_date.keys()) | set(k for k in whoop_by_date.keys() if k >= "2025-09-01") | set(k for k in sheet_by_date.keys() if k >= "2025-09-01"))

    # Luka's real Supplement Stack (calibrated to his actual MacroFactor Food Log!)
    supplement_stack = [
        {
            "name": "AG1 D3 + K2 Tropfen",
            "brand": "AG1",
            "default_dose_amount": 1,
            "default_dose_unit": "Portion",
            "timing_slot": "morning",
            "active": True,
            "sort_order": 1,
            "nutrients_per_dose": {"vit_d_mcg": 50, "vit_k_mcg": 200},
            "notes": "Morgens mit etwas Fett einnehmen"
        },
        {
            "name": "Vetain Omega-3 Algenöl (Vegan)",
            "brand": "Vetain",
            "default_dose_amount": 2,
            "default_dose_unit": "Kapseln",
            "timing_slot": "morning",
            "active": True,
            "sort_order": 2,
            "nutrients_per_dose": {"omega3_epa_dha_mg": 450},
            "notes": "Neu seit 24.12.: 2 Kapseln = 150 mg EPA + 300 mg DHA (450 mg Omega-3; bei 4 Kapseln = 900 mg)"
        },
        {
            "name": "Omega-3 (Wehle Sports)",
            "brand": "Wehle Sports",
            "default_dose_amount": 3,
            "default_dose_unit": "Kapseln",
            "timing_slot": "morning",
            "active": False,
            "sort_order": 11,
            "nutrients_per_dose": {"omega3_epa_dha_mg": 1800, "vit_e_mg": 12},
            "notes": "Aktuell leer (ersetzt durch Vetain Algenöl) • 1200 mg EPA + 600 mg DHA"
        },
        {
            "name": "Kreatin Monohydrat",
            "brand": "Creapure",
            "default_dose_amount": 5,
            "default_dose_unit": "g",
            "timing_slot": "post_workout",
            "active": True,
            "sort_order": 3,
            "nutrients_per_dose": {"creatine_g": 5.0},
            "notes": "Täglich 5 g (Schnellkraft & Phosphokreatin)"
        },
        {
            "name": "Kollagen-Peptide + Vitamin C",
            "brand": "Typ I, II, III",
            "default_dose_amount": 15,
            "default_dose_unit": "g",
            "timing_slot": "pre_workout",
            "active": True,
            "sort_order": 4,
            "nutrients_per_dose": {"collagen_g": 15.0, "vit_c_mg": 80, "protein_g": 14, "kcal": 56},
            "notes": "30–60 Min vor Sprung-/Kraft-Einheit (Sehnen & Achillessehne)"
        },
        {
            "name": "Orthomol Sport",
            "brand": "Orthomol",
            "default_dose_amount": 1,
            "default_dose_unit": "Fläschchen + Tabl.",
            "timing_slot": "morning",
            "active": True,
            "sort_order": 5,
            "nutrients_per_dose": {
                "vit_a_mcg": 750, "vit_b1_mg": 3.0, "vit_b2_mg": 3.6, "vit_b3_mg": 35,
                "vit_b6_mg": 5.0, "vit_b12_mcg": 9.0, "folate_mcg": 500, "vit_c_mg": 300,
                "vit_d_mcg": 15, "vit_e_mg": 36, "magnesium_mg": 150, "iron_mg": 5,
                "zinc_mg": 5, "calcium_mg": 200, "iodine_mcg": 100, "selenium_mcg": 30
            },
            "notes": "Basis-Mikronährstoff-Absicherung (Vorsicht bei Zusatz-Zink/D3 wegen UL)"
        },
        {
            "name": "Magnesium (Wehle Sports)",
            "brand": "Wehle Sports",
            "default_dose_amount": 1,
            "default_dose_unit": "Portion",
            "timing_slot": "evening",
            "active": True,
            "sort_order": 6,
            "nutrients_per_dose": {"magnesium_mg": 350},
            "notes": "Abends für Regeneration & Schlafqualität"
        },
        {
            "name": "Zink Bisglycinat (Wehle Sports)",
            "brand": "Wehle Sports",
            "default_dose_amount": 1,
            "default_dose_unit": "Kapsel",
            "timing_slot": "evening",
            "active": True,
            "sort_order": 7,
            "nutrients_per_dose": {"zinc_mg": 25},
            "notes": "Achtung: zusammen mit Orthomol Sport (5 mg) + Nahrung ~38–42 mg nahe UL (40 mg)!"
        },
        {
            "name": "Elektrolyte (Iso / Rapid Hydration)",
            "brand": "Elektrolyte",
            "default_dose_amount": 1,
            "default_dose_unit": "Portion",
            "timing_slot": "pre_workout",
            "active": True,
            "sort_order": 8,
            "nutrients_per_dose": {"sodium_mg": 500, "potassium_mg": 200, "magnesium_mg": 60},
            "notes": "+6,43 % Recovery-Treiber in deinen 90d-Whoop-Daten!"
        },
        {
            "name": "Orthomol Sport Protein",
            "brand": "Orthomol",
            "default_dose_amount": 30,
            "default_dose_unit": "g",
            "timing_slot": "post_workout",
            "active": True,
            "sort_order": 9,
            "nutrients_per_dose": {"kcal": 116, "protein_g": 24, "carbs_g": 1.8},
            "notes": "Direkt nach Training zum Schließen des Protein-Gaps"
        },
        {
            "name": "Koffein (Pre-Session / Wettkampf)",
            "brand": "Espresso / Booster",
            "default_dose_amount": 150,
            "default_dose_unit": "mg",
            "timing_slot": "pre_workout",
            "active": True,
            "sort_order": 10,
            "nutrients_per_dose": {"caffeine_mg": 150},
            "notes": "Gezielt vor Sprung-/ZUL-Sessions & Wettkampf (nicht nach 15 Uhr)"
        }
    ]

    # Luka's real 2026/27 Season Phases
    season_phases = [
        {
            "name": "Herbst-Aufbau GPP & FCT",
            "phase_type": "gpp_aufbau",
            "start_date": "2026-10-01",
            "end_date": "2026-12-05",
            "goal_mode": "maintain",
            "target_rate_kg_per_week": -0.10,
            "allow_deficit": True,
            "notes": "Mannheim → Frankfurt Umzug, 12 kg NFW & FCT Basis"
        },
        {
            "name": "Trainingslager Stellenbosch (ZA)",
            "phase_type": "pre_season_spezial",
            "start_date": "2026-12-06",
            "end_date": "2026-12-19",
            "goal_mode": "performance_fuel",
            "target_rate_kg_per_week": 0.00,
            "allow_deficit": False,
            "notes": "Hohe Belastung (Ø Strain 11,3) + Ehammer-Sessions"
        },
        {
            "name": "Hallen-Vorbereitung & ZUL-Peak",
            "phase_type": "pre_season_spezial",
            "start_date": "2026-12-20",
            "end_date": "2027-01-09",
            "goal_mode": "cut",
            "target_rate_kg_per_week": -0.30,
            "allow_deficit": True,
            "notes": "Sanfter Cut Richtung 81,5–82,0 kg bei voller ZUL-/Sprung-Carb-Versorgung!"
        },
        {
            "name": "Hallensaison 2027 (FFM, LUX, Gorzów, DM)",
            "phase_type": "in_season_wettkampf",
            "start_date": "2027-01-10",
            "end_date": "2027-03-07",
            "goal_mode": "performance_fuel",
            "target_rate_kg_per_week": 0.00,
            "allow_deficit": False,
            "notes": "Defizit gesperrt! Fokus 8,20 m+ & Top-Ranking-Punkte (10.01. FFM, 16.01. LUX Silber, Gorzów, DM)"
        },
        {
            "name": "Frühjahrs-Aufbau & Belek-TL",
            "phase_type": "gpp_aufbau",
            "start_date": "2027-03-08",
            "end_date": "2027-05-09",
            "goal_mode": "maintain",
            "target_rate_kg_per_week": -0.15,
            "allow_deficit": True,
            "notes": "Gewichtskorridor 79,5–81,5 kg feinjustieren"
        },
        {
            "name": "Sommersaison 2027 (inkl. FISU Chungcheong)",
            "phase_type": "in_season_wettkampf",
            "start_date": "2027-05-10",
            "end_date": "2027-08-31",
            "goal_mode": "performance_fuel",
            "target_rate_kg_per_week": 0.00,
            "allow_deficit": False,
            "notes": "Peak-Saison inkl. DM & FISU World University Games (01.–12.08.2027, Südkorea)"
        }
    ]

    # Starter verified base foods (USDA Foundation + German Athlete Staples)
    starter_foods = [
        {"source": "usda_foundation", "external_id": "171477", "name": "Hähnchenbrust (gegrillt)", "brand": "USDA Basis", "serving_default_g": 180, "serving_label": "1 Brust (180 g)", "kcal_per_100g": 165, "protein_g": 31.0, "carbs_g": 0.0, "fiber_g": 0.0, "sugar_g": 0.0, "fat_g": 3.6, "sat_fat_g": 1.0, "unsat_fat_g": 2.0, "omega3_g": 0.07, "micro_completeness": "full", "is_favorite": True, "micronutrients_per_100g": {"vit_b3_mg": 13.7, "vit_b6_mg": 0.6, "vit_b12_mcg": 0.34, "magnesium_mg": 29, "iron_mg": 1.0, "zinc_mg": 1.0, "potassium_mg": 256, "sodium_mg": 74, "selenium_mcg": 27.6}},
        {"source": "usda_foundation", "external_id": "173904", "name": "Haferflocken (zart, roh)", "brand": "USDA Basis", "serving_default_g": 80, "serving_label": "1 Schüssel (80 g)", "kcal_per_100g": 379, "protein_g": 13.2, "carbs_g": 67.7, "fiber_g": 10.1, "sugar_g": 1.0, "fat_g": 6.5, "sat_fat_g": 1.1, "unsat_fat_g": 4.6, "omega3_g": 0.11, "micro_completeness": "full", "is_favorite": True, "micronutrients_per_100g": {"vit_b1_mg": 0.46, "folate_mcg": 32, "magnesium_mg": 138, "iron_mg": 4.25, "zinc_mg": 3.64, "calcium_mg": 52, "potassium_mg": 362, "sodium_mg": 6, "selenium_mcg": 28.9}},
        {"source": "usda_foundation", "external_id": "169756", "name": "Basmatireis (gekocht)", "brand": "USDA Basis", "serving_default_g": 250, "serving_label": "1 Portion (250 g)", "kcal_per_100g": 130, "protein_g": 2.7, "carbs_g": 28.2, "fiber_g": 0.4, "sugar_g": 0.1, "fat_g": 0.3, "sat_fat_g": 0.1, "unsat_fat_g": 0.2, "omega3_g": 0.0, "micro_completeness": "full", "is_favorite": True, "micronutrients_per_100g": {"vit_b1_mg": 0.16, "vit_b3_mg": 1.5, "magnesium_mg": 12, "iron_mg": 1.2, "zinc_mg": 0.5, "potassium_mg": 35, "sodium_mg": 1, "selenium_mcg": 7.5}},
        {"source": "usda_foundation", "external_id": "175167", "name": "Lachs (Atlantik, gebraten)", "brand": "USDA Basis", "serving_default_g": 150, "serving_label": "1 Filet (150 g)", "kcal_per_100g": 206, "protein_g": 22.1, "carbs_g": 0.0, "fiber_g": 0.0, "sugar_g": 0.0, "fat_g": 12.4, "sat_fat_g": 2.5, "unsat_fat_g": 8.4, "omega3_g": 2.15, "micro_completeness": "full", "is_favorite": True, "micronutrients_per_100g": {"vit_d_mcg": 13.1, "vit_b12_mcg": 2.8, "vit_b6_mg": 0.64, "vit_b3_mg": 8.0, "magnesium_mg": 30, "iron_mg": 0.34, "zinc_mg": 0.43, "potassium_mg": 384, "sodium_mg": 61, "selenium_mcg": 41.4, "omega3_epa_dha_mg": 2150}},
        {"source": "usda_foundation", "external_id": "173944", "name": "Banane (reif)", "brand": "USDA Basis", "serving_default_g": 120, "serving_label": "1 Banane (120 g)", "kcal_per_100g": 89, "protein_g": 1.1, "carbs_g": 22.8, "fiber_g": 2.6, "sugar_g": 12.2, "fat_g": 0.3, "sat_fat_g": 0.1, "unsat_fat_g": 0.1, "omega3_g": 0.03, "micro_completeness": "full", "is_favorite": True, "micronutrients_per_100g": {"vit_b6_mg": 0.37, "vit_c_mg": 8.7, "folate_mcg": 20, "magnesium_mg": 27, "potassium_mg": 358, "sodium_mg": 1}},
        {"source": "usda_foundation", "external_id": "171287", "name": "Vollei (gekocht / Rührei)", "brand": "USDA Basis", "serving_default_g": 120, "serving_label": "2 Eier (120 g)", "kcal_per_100g": 155, "protein_g": 12.6, "carbs_g": 1.1, "fiber_g": 0.0, "sugar_g": 1.1, "fat_g": 10.6, "sat_fat_g": 3.3, "unsat_fat_g": 5.5, "omega3_g": 0.10, "micro_completeness": "full", "is_favorite": True, "micronutrients_per_100g": {"vit_a_mcg": 149, "vit_b2_mg": 0.51, "vit_b12_mcg": 1.11, "vit_d_mcg": 2.2, "vit_e_mg": 1.03, "folate_mcg": 44, "iron_mg": 1.19, "zinc_mg": 1.05, "calcium_mg": 50, "potassium_mg": 126, "sodium_mg": 124, "iodine_mcg": 49, "selenium_mcg": 30.8}},
        {"source": "open_food_facts", "external_id": "4056489123456", "name": "Skyr Natur (0,2 % Fett)", "brand": "DE Supermarkt", "serving_default_g": 250, "serving_label": "1/2 Becher (250 g)", "kcal_per_100g": 62, "protein_g": 11.0, "carbs_g": 4.0, "fiber_g": 0.0, "sugar_g": 4.0, "fat_g": 0.2, "sat_fat_g": 0.1, "unsat_fat_g": None, "omega3_g": None, "micro_completeness": "partial", "is_favorite": True, "micronutrients_per_100g": {"calcium_mg": 150, "vit_b12_mcg": 0.5, "sodium_mg": 40}},
        {"source": "usda_foundation", "external_id": "171413", "name": "Olivenöl (nativ extra)", "brand": "USDA Basis", "serving_default_g": 10, "serving_label": "1 EL (10 g)", "kcal_per_100g": 884, "protein_g": 0.0, "carbs_g": 0.0, "fiber_g": 0.0, "sugar_g": 0.0, "fat_g": 100.0, "sat_fat_g": 13.8, "unsat_fat_g": 83.5, "omega3_g": 0.76, "micro_completeness": "full", "is_favorite": True, "micronutrients_per_100g": {"vit_e_mg": 14.35, "vit_k_mcg": 60.2}},
        {"source": "usda_foundation", "external_id": "170379", "name": "Brokkoli (gedämpft)", "brand": "USDA Basis", "serving_default_g": 150, "serving_label": "1 Portion (150 g)", "kcal_per_100g": 35, "protein_g": 2.4, "carbs_g": 7.2, "fiber_g": 3.3, "sugar_g": 1.4, "fat_g": 0.4, "sat_fat_g": 0.1, "unsat_fat_g": 0.2, "omega3_g": 0.13, "micro_completeness": "full", "is_favorite": True, "micronutrients_per_100g": {"vit_a_mcg": 77, "vit_c_mg": 64.9, "vit_k_mcg": 141.1, "folate_mcg": 108, "magnesium_mg": 21, "iron_mg": 0.67, "calcium_mg": 40, "potassium_mg": 293, "sodium_mg": 41}},
        {"source": "open_food_facts", "external_id": "4001686301265", "name": "Dinkel-Vollkornbrot", "brand": "DE Bäckerei / EU-Etikett", "serving_default_g": 100, "serving_label": "2 Scheiben (100 g)", "kcal_per_100g": 234, "protein_g": 8.9, "carbs_g": 42.0, "fiber_g": 6.8, "sugar_g": 2.1, "fat_g": 1.8, "sat_fat_g": 0.3, "unsat_fat_g": None, "omega3_g": None, "micro_completeness": "macros_only", "is_favorite": True, "micronutrients_per_100g": {"sodium_mg": 480}}
    ]

    # Build bootstrap timeline (last 120 days for fast client load)
    timeline = []
    for dt in all_dates[-120:]:
        m = mf_by_date.get(dt, {})
        w = whoop_by_date.get(dt, {})
        s = sheet_by_date.get(dt, {})

        scale_w = None
        if pd.notna(m.get("Weight (kg)")):
            scale_w = round(float(m["Weight (kg)"]), 2)
        elif pd.notna(s.get("Körpergewicht")):
            try:
                scale_w = round(float(str(s["Körpergewicht"]).replace(",", ".")), 2)
            except Exception:
                pass

        kcal = round(float(m["Calories (kcal)"]), 1) if pd.notna(m.get("Calories (kcal)")) else None
        strain = round(float(w["Day Strain"]), 1) if pd.notna(w.get("Day Strain")) else None
        sess_type = str(s.get("Trainingseinheit", "")) if pd.notna(s.get("Trainingseinheit")) else ""
        timeline.append({
            "date": dt,
            "kcal": kcal,
            "protein_g": round(float(m["Protein (g)"]), 1) if pd.notna(m.get("Protein (g)")) else None,
            "carbs_g": round(float(m["Carbs (g)"]), 1) if pd.notna(m.get("Carbs (g)")) else None,
            "fat_g": round(float(m["Fat (g)"]), 1) if pd.notna(m.get("Fat (g)")) else None,
            "tracking_status": "complete" if kcal is not None else "partial_exclude_tdee",
            "scale_weight_kg": scale_w,
            "mf_trend_weight_kg": round(float(m["Trend Weight (kg)"]), 2) if pd.notna(m.get("Trend Weight (kg)")) else None,
            "mf_expenditure_kcal": round(float(m["Expenditure"]), 1) if pd.notna(m.get("Expenditure")) else None,
            "whoop_recovery_pct": round(float(w["Recovery score %"]), 1) if pd.notna(w.get("Recovery score %")) else None,
            "hrv_ms": round(float(w["Heart rate variability (ms)"]), 1) if pd.notna(w.get("Heart rate variability (ms)")) else None,
            "rhr_bpm": round(float(w["Resting heart rate (bpm)"]), 1) if pd.notna(w.get("Resting heart rate (bpm)")) else None,
            "sleep_hours": round(float(w["Asleep duration (min)"]) / 60.0, 2) if pd.notna(w.get("Asleep duration (min)")) else None,
            "sleep_perf_pct": round(float(w["Sleep performance %"]), 1) if pd.notna(w.get("Sleep performance %")) else None,
            "whoop_strain": strain,
            "session_types": sess_type or None,
            "load_tier": infer_load_tier(sess_type, strain),
        })

    # Real 28-day strength muscle map summary (from Luka's actual Dec 2026 training sessions!)
    strength_body_map_28d = {
        "quads": {"label": "Quads (Trapbar, Splitsquats, Drop-Jumps)", "hard_sets": 24},
        "glutes": {"label": "Glutes (Hip-Thrust 160 kg, Trapbar, Sprints)", "hard_sets": 26},
        "hamstrings": {"label": "Hamstrings (Nordics, Sprints, 1080 NFW)", "hard_sets": 20},
        "calves": {"label": "Waden / Achillessehne (Smith 120 kg / 70 kg 1-b.)", "hard_sets": 18},
        "tibialis": {"label": "Fußheber / Tibialis", "hard_sets": 12},
        "core": {"label": "Core / Rumpf (Plank-Zirkel, Aufroller, Medball)", "hard_sets": 22},
        "adductors": {"label": "Adduktoren / Hüftbeuger", "hard_sets": 11},
        "upper_back": {"label": "Oberer Rücken / Umsetzen / Armarbeit", "hard_sets": 10},
        "chest_shoulders": {"label": "Brust / Schultern (Medball / Stabi)", "hard_sets": 6},
    }

    bootstrap = {
        "generated_at": datetime.datetime.now().isoformat(),
        "athlete": {
            "display_name": "Luka Herden",
            "dob": "2000-02-09",
            "height_cm": 192,
            "target_weight_min_kg": 79.0,
            "target_weight_max_kg": 82.0,
            "default_protein_g_per_kg": 2.1,
            "min_fat_g_per_kg": 0.8,
            "prior_tdee_kcal": 2504,
            "pb_long_jump": "8,18 m (Gorzów '26)",
            "wa_rank": "#69 Welt · #27 Europa · #4 GER (1144 Pkt)",
        },
        "validation": val_res["validation"],
        "data_sources": {
            "macrofactor_days": len(df_mf),
            "macrofactor_range": [df_mf["date"].min(), df_mf["date"].max()],
            "whoop_days": len(df_whoop),
            "whoop_range": [df_whoop["date"].min(), df_whoop["date"].max()],
            "sheet_days": len(df_sheet),
            "sheet_range": [df_sheet["date"].min(), df_sheet["date"].max()],
            "meeting_triage_count": len(triage_statuses),
        },
        "season_phases": season_phases,
        "supplement_stack": supplement_stack,
        "starter_foods": starter_foods,
        "strength_body_map_28d": strength_body_map_28d,
        "timeline": timeline,
    }

    with open(OUT_BOOTSTRAP_JSON, "w", encoding="utf-8") as f:
        json.dump(bootstrap, f, ensure_ascii=False, indent=2)
    print(f"✅ Wrote bootstrap JSON ({len(timeline)} timeline days) to {OUT_BOOTSTRAP_JSON}")

    # Generate idempotent SQL seed for Supabase (imports ALL 444 MF days, Whoop, Training, Supplements, Phases & 527 Meeting Triage!)
    os.makedirs(os.path.dirname(OUT_SEED_SQL), exist_ok=True)
    lines = [
        "-- ============================================================================",
        "-- Idempotent Historical Seed for Luka Herden (Athletics Intelligence Hub)",
        f"-- Generated: {datetime.datetime.now().isoformat()}",
        f"-- Includes: {len(df_mf)} MacroFactor days, {len(all_dates)} Biometrics/Whoop days,",
        f"--           {len(supplement_stack)} Supplements, {len(season_phases)} Season Phases,",
        f"--           {len(starter_foods)} Starter Foods, and {len(triage_statuses)} Meeting Triage states!",
        "--",
        "-- HOW TO RUN: In Supabase SQL Editor, replace YOUR_USER_UUID below with your",
        "-- Auth User UUID (Authentication -> Users -> copy UID) and click Run.",
        "-- ============================================================================",
        "DO $$",
        "DECLARE",
        "  v_uid UUID := '00000000-0000-0000-0000-000000000000'; -- <-- HIER DEINE SUPABASE USER UUID EINTRAGEN",
        "BEGIN",
        "  IF v_uid = '00000000-0000-0000-0000-000000000000' THEN",
        "    RAISE EXCEPTION 'Bitte zuerst v_uid oben durch deine echte Supabase Auth User UUID ersetzen!';",
        "  END IF;",
        "",
        "  -- 1. Profile Settings",
        "  INSERT INTO public.user_profile_settings (user_id, display_name, dob, sex, height_cm, target_weight_min_kg, target_weight_max_kg, default_protein_g_per_kg, min_fat_g_per_kg, prior_tdee_kcal, active_theme)",
        "  VALUES (v_uid, 'Luka Herden', '2000-02-09', 'male', 192.0, 79.00, 82.00, 2.10, 0.80, 2504.0, 'olympic-glass')",
        "  ON CONFLICT (user_id) DO UPDATE SET prior_tdee_kcal = EXCLUDED.prior_tdee_kcal, updated_at = NOW();",
        "",
        "  -- 2. Season Phases 2026/27",
    ]

    for sp in season_phases:
        lines.append(
            f"  INSERT INTO public.season_phases (user_id, name, phase_type, start_date, end_date, goal_mode, target_rate_kg_per_week, allow_deficit, notes) "
            f"SELECT v_uid, {sql_str(sp['name'])}, {sql_str(sp['phase_type'])}, {sql_str(sp['start_date'])}, {sql_str(sp['end_date'])}, "
            f"{sql_str(sp['goal_mode'])}, {sql_num(sp['target_rate_kg_per_week'])}, {'TRUE' if sp['allow_deficit'] else 'FALSE'}, {sql_str(sp['notes'])} "
            f"WHERE NOT EXISTS (SELECT 1 FROM public.season_phases WHERE user_id = v_uid AND name = {sql_str(sp['name'])});"
        )

    lines.append("\n  -- 3. Supplement Stack")
    for s in supplement_stack:
        npd_json = json.dumps(s["nutrients_per_dose"], ensure_ascii=False).replace("'", "''")
        lines.append(
            f"  INSERT INTO public.supplement_definitions (user_id, name, brand, default_dose_amount, default_dose_unit, timing_slot, active, nutrients_per_dose, notes, sort_order) "
            f"VALUES (v_uid, {sql_str(s['name'])}, {sql_str(s['brand'])}, {sql_num(s['default_dose_amount'])}, {sql_str(s['default_dose_unit'])}, "
            f"{sql_str(s['timing_slot'])}, TRUE, '{npd_json}'::jsonb, {sql_str(s['notes'])}, {int(s['sort_order'])}) "
            f"ON CONFLICT (user_id, name) DO UPDATE SET nutrients_per_dose = EXCLUDED.nutrients_per_dose;"
        )

    lines.append("\n  -- 4. Starter Verified Foods (USDA & EU Staples)")
    for fd in starter_foods:
        m_json = json.dumps(fd["micronutrients_per_100g"], ensure_ascii=False).replace("'", "''")
        lines.append(
            f"  INSERT INTO public.food_items (user_id, source, external_id, name, brand, is_verified, serving_default_g, serving_label, kcal_per_100g, protein_g, carbs_g, fiber_g, sugar_g, fat_g, sat_fat_g, unsat_fat_g, omega3_g, micronutrients_per_100g, micro_completeness, is_favorite) "
            f"VALUES (v_uid, {sql_str(fd['source'])}, {sql_str(fd['external_id'])}, {sql_str(fd['name'])}, {sql_str(fd['brand'])}, TRUE, {sql_num(fd['serving_default_g'],1)}, {sql_str(fd['serving_label'])}, "
            f"{sql_num(fd['kcal_per_100g'])}, {sql_num(fd['protein_g'])}, {sql_num(fd['carbs_g'])}, {sql_num(fd['fiber_g'])}, {sql_num(fd['sugar_g'])}, {sql_num(fd['fat_g'])}, {sql_num(fd['sat_fat_g'])}, {sql_num(fd['unsat_fat_g'])}, {sql_num(fd['omega3_g'],3)}, '{m_json}'::jsonb, {sql_str(fd['micro_completeness'])}, TRUE) "
            f"ON CONFLICT (user_id, source, external_id) DO NOTHING;"
        )

    lines.append("\n  -- 5. Historical Biometrics, MacroFactor Days & TDEE Calibration (2025-09-01 .. 2026-12-21)")
    for dt in all_dates:
        m = mf_by_date.get(dt, {})
        w = whoop_by_date.get(dt, {})
        s = sheet_by_date.get(dt, {})

        scale_w = float(m["Weight (kg)"]) if pd.notna(m.get("Weight (kg)")) else None
        trend_w = float(m["Trend Weight (kg)"]) if pd.notna(m.get("Trend Weight (kg)")) else None
        rec = float(w["Recovery score %"]) if pd.notna(w.get("Recovery score %")) else None
        hrv = float(w["Heart rate variability (ms)"]) if pd.notna(w.get("Heart rate variability (ms)")) else None
        rhr = float(w["Resting heart rate (bpm)"]) if pd.notna(w.get("Resting heart rate (bpm)")) else None
        slp_h = float(w["Asleep duration (min)"]) / 60.0 if pd.notna(w.get("Asleep duration (min)")) else None
        slp_p = float(w["Sleep performance %"]) if pd.notna(w.get("Sleep performance %")) else None
        strain = float(w["Day Strain"]) if pd.notna(w.get("Day Strain")) else None

        if any(x is not None for x in [scale_w, trend_w, rec, hrv, rhr, slp_h, strain]):
            lines.append(
                f"  INSERT INTO public.biometrics_daily (user_id, log_date, scale_weight_kg, trend_weight_kg, sleep_hours, sleep_perf_pct, whoop_recovery_pct, whoop_strain, rhr_bpm, hrv_ms, source_flags) "
                f"VALUES (v_uid, {sql_str(dt)}, {sql_num(scale_w)}, {sql_num(trend_w)}, {sql_num(slp_h)}, {sql_num(slp_p,1)}, {sql_num(rec,1)}, {sql_num(strain,1)}, {sql_num(rhr,1)}, {sql_num(hrv,1)}, '{{\"seed\":\"macrofactor_whoop\"}}'::jsonb) "
                f"ON CONFLICT (user_id, log_date) DO NOTHING;"
            )

        if m:
            kcal = float(m["Calories (kcal)"]) if pd.notna(m.get("Calories (kcal)")) else None
            prot = float(m["Protein (g)"]) if pd.notna(m.get("Protein (g)")) else None
            carbs = float(m["Carbs (g)"]) if pd.notna(m.get("Carbs (g)")) else None
            fat = float(m["Fat (g)"]) if pd.notna(m.get("Fat (g)")) else None
            status = "complete" if kcal is not None else "partial_exclude_tdee"
            lines.append(
                f"  INSERT INTO public.daily_nutrition_status (user_id, log_date, tracking_status, imported_kcal, imported_protein_g, imported_carbs_g, imported_fat_g) "
                f"VALUES (v_uid, {sql_str(dt)}, {sql_str(status)}, {sql_num(kcal,1)}, {sql_num(prot,1)}, {sql_num(carbs,1)}, {sql_num(fat,1)}) "
                f"ON CONFLICT (user_id, log_date) DO NOTHING;"
            )
            if pd.notna(m.get("Expenditure")):
                lines.append(
                    f"  INSERT INTO public.tdee_history (user_id, log_date, tdee_estimated_kcal, prior_weight_alpha, valid_days_in_window, confidence_level, source) "
                    f"VALUES (v_uid, {sql_str(dt)}, {sql_num(m['Expenditure'],1)}, 1.0, 21, 'high', 'macrofactor_import') "
                    f"ON CONFLICT (user_id, log_date) DO NOTHING;"
                )

        if s and pd.notna(s.get("Trainingseinheit")):
            sess = str(s["Trainingseinheit"])
            tier = infer_load_tier(sess, strain)
            lines.append(
                f"  INSERT INTO public.training_load_daily (user_id, log_date, session_types, load_tier, whoop_strain) "
                f"VALUES (v_uid, {sql_str(dt)}, {sql_str(sess)}, {sql_str(tier)}, {sql_num(strain,1)}) "
                f"ON CONFLICT (user_id, log_date) DO NOTHING;"
            )

    lines.append(f"\n  -- 6. Existing Meeting Calendar Triage States ({len(triage_statuses)} entries)")
    for m_key, m_status in sorted(triage_statuses.items()):
        lines.append(
            f"  INSERT INTO public.meeting_triage (user_id, meeting_key, status) "
            f"VALUES (v_uid, {sql_str(m_key)}, {sql_str(m_status)}) "
            f"ON CONFLICT (user_id, meeting_key) DO NOTHING;"
        )

    lines.append("END $$;")

    with open(OUT_SEED_SQL, "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    print(f"✅ Wrote idempotent Supabase SQL seed ({len(lines)} lines) to {OUT_SEED_SQL}")


if __name__ == "__main__":
    main()
