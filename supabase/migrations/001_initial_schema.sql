-- ============================================================================
-- Athletics Intelligence • Nutrition, Micronutrients, Supplements, Adaptive TDEE,
-- 2-Way Notion Sync, Apple HealthKit & Meeting Triage Schema (PostgreSQL / Supabase)
-- Single-User with strict Row-Level Security (auth.uid() = user_id)
-- ============================================================================

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- ----------------------------------------------------------------------------
-- 1. USER PROFILE & ATHLETE SETTINGS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.user_profile_settings (
  user_id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL DEFAULT 'Luka Herden',
  dob DATE DEFAULT '2000-02-09',
  sex TEXT DEFAULT 'male' CHECK (sex IN ('male', 'female')),
  height_cm NUMERIC(5,1) DEFAULT 192.0,
  target_weight_min_kg NUMERIC(5,2) DEFAULT 79.00,
  target_weight_max_kg NUMERIC(5,2) DEFAULT 82.00,
  default_protein_g_per_kg NUMERIC(4,2) DEFAULT 2.10,
  min_fat_g_per_kg NUMERIC(4,2) DEFAULT 0.80,
  prior_tdee_kcal NUMERIC(6,1) DEFAULT 2504.0,
  checkin_weekday SMALLINT DEFAULT 1 CHECK (checkin_weekday BETWEEN 0 AND 6), -- 1 = Monday
  active_theme TEXT DEFAULT 'olympic-glass' CHECK (active_theme IN ('olympic-glass', 'night', 'calm')),
  non_negotiables JSONB NOT NULL DEFAULT '[
    {"id":"protein","label":"Protein ≥ 170 g","category":"nutrition"},
    {"id":"supplements","label":"Basis-Supplements komplett","category":"supplements"},
    {"id":"water","label":"Flüssigkeit ≥ 2,5 L","category":"hydration"},
    {"id":"blackroll","label":"Blackroll / Mobility","category":"recovery"},
    {"id":"sleep_mask","label":"Schlafmaske & Schlafhygiene","category":"sleep"}
  ]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ----------------------------------------------------------------------------
-- 2. INDIVIDUALIZED ATHLETE MICRONUTRIENT TARGETS & UPPER LIMITS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.nutrient_targets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  nutrient_key TEXT NOT NULL,           -- e.g. 'vit_d_mcg', 'magnesium_mg', 'iron_mg'
  display_name TEXT NOT NULL,
  category TEXT NOT NULL CHECK (category IN ('vitamin', 'mineral', 'electrolyte', 'fatty_acid', 'macro_detail', 'ergogenic')),
  unit TEXT NOT NULL,                   -- 'mcg', 'mg', 'g', 'ml'
  daily_target NUMERIC(10,2) NOT NULL,
  upper_limit NUMERIC(10,2),            -- NULL = no established UL
  athlete_note TEXT,
  UNIQUE (user_id, nutrient_key)
);

-- ----------------------------------------------------------------------------
-- 3. VERIFIED FOOD CACHE, CUSTOM FOODS & RECIPES
--    CRITICAL RULE: Missing micronutrients MUST be NULL (never 0!)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.food_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  source TEXT NOT NULL CHECK (source IN ('usda_foundation', 'usda_sr', 'open_food_facts', 'custom', 'recipe')),
  external_id TEXT,                     -- USDA FDC ID or EAN barcode
  name TEXT NOT NULL,
  brand TEXT,
  is_verified BOOLEAN NOT NULL DEFAULT FALSE,
  serving_default_g NUMERIC(7,1) NOT NULL DEFAULT 100.0,
  serving_label TEXT DEFAULT '100 g',
  kcal_per_100g NUMERIC(7,2) NOT NULL,
  protein_g NUMERIC(6,2) NOT NULL DEFAULT 0,
  carbs_g NUMERIC(6,2) NOT NULL DEFAULT 0,
  fiber_g NUMERIC(6,2),                 -- NULL = undeclared
  sugar_g NUMERIC(6,2),                 -- NULL = undeclared
  fat_g NUMERIC(6,2) NOT NULL DEFAULT 0,
  sat_fat_g NUMERIC(6,2),               -- NULL = undeclared
  unsat_fat_g NUMERIC(6,2),             -- NULL = undeclared
  omega3_g NUMERIC(6,3),                -- NULL = undeclared
  -- Standardized keys: vit_a_mcg, vit_b1_mg, vit_b2_mg, vit_b3_mg, vit_b6_mg,
  -- vit_b12_mcg, folate_mcg, vit_c_mg, vit_d_mcg, vit_e_mg, vit_k_mcg,
  -- magnesium_mg, iron_mg, zinc_mg, calcium_mg, potassium_mg, sodium_mg,
  -- iodine_mcg, selenium_mcg, omega3_epa_dha_mg
  micronutrients_per_100g JSONB NOT NULL DEFAULT '{}'::jsonb,
  micro_completeness TEXT NOT NULL DEFAULT 'macros_only' CHECK (micro_completeness IN ('full', 'partial', 'macros_only')),
  fallback_usda_food_id UUID REFERENCES public.food_items(id) ON DELETE SET NULL,
  is_favorite BOOLEAN NOT NULL DEFAULT FALSE,
  use_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, source, external_id)
);

CREATE INDEX IF NOT EXISTS idx_food_items_user_fav ON public.food_items (user_id, is_favorite, use_count DESC);
CREATE INDEX IF NOT EXISTS idx_food_items_external ON public.food_items (user_id, external_id);

CREATE TABLE IF NOT EXISTS public.recipe_ingredients (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  recipe_food_id UUID NOT NULL REFERENCES public.food_items(id) ON DELETE CASCADE,
  ingredient_food_id UUID NOT NULL REFERENCES public.food_items(id) ON DELETE RESTRICT,
  grams NUMERIC(7,1) NOT NULL CHECK (grams > 0)
);

-- ----------------------------------------------------------------------------
-- 4. MEAL LOGGING (HYBRID GEMINI VISION + QUICK REVIEW + HEALTHKIT UUID)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.meal_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  log_date DATE NOT NULL,
  logged_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  meal_slot TEXT NOT NULL DEFAULT 'lunch' CHECK (meal_slot IN ('breakfast', 'lunch', 'dinner', 'pre_workout', 'post_workout', 'snack')),
  title TEXT,
  photo_storage_path TEXT,
  user_note TEXT,
  ai_raw_response JSONB,
  ai_followup_answers JSONB,
  healthkit_uuid TEXT,
  healthkit_sync_status TEXT NOT NULL DEFAULT 'pending' CHECK (healthkit_sync_status IN ('pending', 'synced', 'skipped', 'error')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_meal_logs_user_date ON public.meal_logs (user_id, log_date DESC);

CREATE TABLE IF NOT EXISTS public.meal_log_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  meal_log_id UUID NOT NULL REFERENCES public.meal_logs(id) ON DELETE CASCADE,
  food_item_id UUID REFERENCES public.food_items(id) ON DELETE SET NULL,
  item_name TEXT NOT NULL,
  grams NUMERIC(7,1) NOT NULL CHECK (grams > 0),
  portion_label TEXT,
  confidence_score NUMERIC(3,2),        -- 0.00 - 1.00 from Gemini Vision
  micro_source TEXT NOT NULL DEFAULT 'direct' CHECK (micro_source IN ('direct', 'usda_fallback', 'undeclared')),
  -- Immutable snapshots so historical days never drift if recipes/foods change
  kcal NUMERIC(8,2) NOT NULL DEFAULT 0,
  protein_g NUMERIC(7,2) NOT NULL DEFAULT 0,
  carbs_g NUMERIC(7,2) NOT NULL DEFAULT 0,
  fiber_g NUMERIC(7,2),
  sugar_g NUMERIC(7,2),
  fat_g NUMERIC(7,2) NOT NULL DEFAULT 0,
  sat_fat_g NUMERIC(7,2),
  unsat_fat_g NUMERIC(7,2),
  omega3_g NUMERIC(7,3),
  micronutrients_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_meal_log_items_meal ON public.meal_log_items (meal_log_id);

-- ----------------------------------------------------------------------------
-- 5. DAILY NUTRITION STATUS, HYDRATION, NON-NEGOTIABLES & NOTION LINK
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.daily_nutrition_status (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  log_date DATE NOT NULL,
  tracking_status TEXT NOT NULL DEFAULT 'complete' CHECK (tracking_status IN ('complete', 'partial_exclude_tdee', 'fasted')),
  -- Optional daily historical override (used when importing MacroFactor day totals without meal-level rows)
  imported_kcal NUMERIC(7,1),
  imported_protein_g NUMERIC(6,1),
  imported_carbs_g NUMERIC(6,1),
  imported_fat_g NUMERIC(6,1),
  imported_fiber_g NUMERIC(6,1),
  imported_micros JSONB,
  water_ml INTEGER NOT NULL DEFAULT 0,
  caffeine_mg_total NUMERIC(6,1) DEFAULT 0,
  checklist_state JSONB NOT NULL DEFAULT '{}'::jsonb,
  notion_page_id TEXT,
  notion_synced_at TIMESTAMPTZ,
  notes TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, log_date)
);

-- ----------------------------------------------------------------------------
-- 6. SPORT SUPPLEMENTS (AUTO-ADDED ON TOP OF FOOD MICRONUTRIENTS)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.supplement_definitions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  brand TEXT,
  default_dose_amount NUMERIC(8,2) NOT NULL DEFAULT 1,
  default_dose_unit TEXT NOT NULL DEFAULT 'Portion',
  timing_slot TEXT NOT NULL DEFAULT 'morning' CHECK (timing_slot IN ('morning', 'pre_workout', 'post_workout', 'evening', 'anytime')),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  season_phases_active TEXT[] DEFAULT ARRAY['off_season', 'gpp_aufbau', 'pre_season_spezial', 'in_season_wettkampf', 'deload_tapering'],
  -- Uses EXACT SAME micronutrient keys as food_items.micronutrients_per_100g
  -- plus ergogenics: creatine_g, caffeine_mg, collagen_g, beta_alanine_g
  nutrients_per_dose JSONB NOT NULL DEFAULT '{}'::jsonb,
  notes TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  UNIQUE (user_id, name)
);

CREATE TABLE IF NOT EXISTS public.supplement_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  log_date DATE NOT NULL,
  supplement_id UUID NOT NULL REFERENCES public.supplement_definitions(id) ON DELETE CASCADE,
  taken BOOLEAN NOT NULL DEFAULT TRUE,
  dose_multiplier NUMERIC(4,2) NOT NULL DEFAULT 1.00,
  taken_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE (user_id, log_date, supplement_id)
);

CREATE INDEX IF NOT EXISTS idx_supp_logs_user_date ON public.supplement_logs (user_id, log_date DESC);

-- ----------------------------------------------------------------------------
-- 7. BIOMETRICS DAILY (APPLE HEALTH / WHOOP / SCALE / TREND WEIGHT)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.biometrics_daily (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  log_date DATE NOT NULL,
  scale_weight_kg NUMERIC(5,2),
  trend_weight_kg NUMERIC(5,2),         -- EWMA smoothed weight
  body_fat_pct NUMERIC(4,1),
  active_kcal NUMERIC(6,1),
  basal_kcal NUMERIC(6,1),
  steps INTEGER,
  sleep_hours NUMERIC(4,2),
  sleep_perf_pct NUMERIC(5,1),
  whoop_recovery_pct NUMERIC(5,1),
  whoop_strain NUMERIC(4,1),
  rhr_bpm NUMERIC(4,1),
  hrv_ms NUMERIC(5,1),
  source_flags JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, log_date)
);

-- ----------------------------------------------------------------------------
-- 8. SEASON PHASES & TRAINING LOAD (2-WAY NOTION BRIDGE)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.season_phases (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  phase_type TEXT NOT NULL CHECK (phase_type IN ('off_season', 'gpp_aufbau', 'pre_season_spezial', 'in_season_wettkampf', 'deload_tapering')),
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  goal_mode TEXT NOT NULL DEFAULT 'maintain' CHECK (goal_mode IN ('cut', 'maintain', 'lean_gain', 'performance_fuel')),
  target_rate_kg_per_week NUMERIC(4,2) NOT NULL DEFAULT 0.00,
  allow_deficit BOOLEAN NOT NULL DEFAULT TRUE,
  -- Carb targets in g/kg by load_tier: rest, low_regen, moderate_strength, high_jump_sprint, competition
  carb_periodization_profile JSONB NOT NULL DEFAULT '{
    "rest": 3.0,
    "low_regen": 3.5,
    "moderate_strength": 4.2,
    "high_jump_sprint": 5.2,
    "competition": 6.0
  }'::jsonb,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS public.training_load_daily (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  log_date DATE NOT NULL,
  session_types TEXT,                   -- e.g. 'Sprint, Sprung' or 'Kraft'
  load_tier TEXT NOT NULL DEFAULT 'rest' CHECK (load_tier IN ('rest', 'low_regen', 'moderate_strength', 'high_jump_sprint', 'competition')),
  protocol TEXT,
  pain_level SMALLINT,
  venue TEXT,
  srpe_load NUMERIC(6,1),
  whoop_strain NUMERIC(4,1),
  notion_page_id TEXT,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, log_date)
);

-- ----------------------------------------------------------------------------
-- 9. ADAPTIVE TDEE ENGINE LOG & WEEKLY GEMINI CHECK-INS
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.tdee_history (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  log_date DATE NOT NULL,
  tdee_estimated_kcal NUMERIC(6,1) NOT NULL,
  tdee_raw_window_kcal NUMERIC(6,1),
  prior_weight_alpha NUMERIC(4,3) NOT NULL DEFAULT 0, -- 0 = pure prior, 1 = pure observed
  valid_days_in_window SMALLINT NOT NULL DEFAULT 0,
  window_days SMALLINT NOT NULL DEFAULT 21,
  delta_trend_weight_kg NUMERIC(5,3),
  confidence_level TEXT NOT NULL DEFAULT 'medium' CHECK (confidence_level IN ('low', 'medium', 'high')),
  source TEXT NOT NULL DEFAULT 'engine' CHECK (source IN ('engine', 'macrofactor_import')),
  computed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, log_date)
);

CREATE TABLE IF NOT EXISTS public.weekly_checkins (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  checkin_date DATE NOT NULL,
  week_start DATE NOT NULL,
  week_end DATE NOT NULL,
  avg_tdee_kcal NUMERIC(6,1) NOT NULL,
  avg_intake_kcal NUMERIC(6,1),
  trend_weight_start_kg NUMERIC(5,2),
  trend_weight_end_kg NUMERIC(5,2),
  active_season_phase_id UUID REFERENCES public.season_phases(id) ON DELETE SET NULL,
  recommended_kcal NUMERIC(6,1) NOT NULL,
  recommended_protein_g NUMERIC(5,1) NOT NULL,
  recommended_fat_g NUMERIC(5,1) NOT NULL,
  recommended_carbs_g NUMERIC(5,1) NOT NULL,
  user_accepted BOOLEAN NOT NULL DEFAULT FALSE,
  micro_gaps_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  gemini_coach_report JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, checkin_date)
);

-- ----------------------------------------------------------------------------
-- 10. MIGRATION OF EXISTING HUB STATES (MEETING TRIAGE + VIDEO BIOMECHANICS)
-- ----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.meeting_triage (
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  meeting_key TEXT NOT NULL,            -- Exact key from data/meeting_triage_state.json
  status TEXT NOT NULL,                 -- 'interested' | 'planned' | 'rejected' | 'confirmed' | etc.
  notes TEXT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, meeting_key)
);

CREATE TABLE IF NOT EXISTS public.video_biomechanics_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  jump_key TEXT NOT NULL,
  jump_date DATE,
  competition TEXT,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, jump_key)
);

-- ----------------------------------------------------------------------------
-- 11. SQL VIEWS: LIVE DAILY MACROS & FOOD + SUPPLEMENT MICRONUTRIENT AGGREGATION
-- ----------------------------------------------------------------------------
CREATE OR REPLACE VIEW public.v_daily_macro_totals
WITH (security_invoker = true) AS
WITH meal_sums AS (
  SELECT
    ml.user_id,
    ml.log_date,
    SUM(mli.kcal) AS food_kcal,
    SUM(mli.protein_g) AS food_protein_g,
    SUM(mli.carbs_g) AS food_carbs_g,
    SUM(mli.fat_g) AS food_fat_g,
    SUM(mli.fiber_g) AS food_fiber_g,
    SUM(mli.sugar_g) AS food_sugar_g,
    SUM(mli.sat_fat_g) AS food_sat_fat_g,
    SUM(mli.unsat_fat_g) AS food_unsat_fat_g,
    SUM(mli.omega3_g) AS food_omega3_g,
    COUNT(*) FILTER (WHERE mli.micro_source = 'undeclared') AS undeclared_items_count,
    COUNT(*) AS meal_items_count
  FROM public.meal_logs ml
  JOIN public.meal_log_items mli ON mli.meal_log_id = ml.id
  GROUP BY ml.user_id, ml.log_date
),
all_dates AS (
  SELECT user_id, log_date FROM meal_sums
  UNION
  SELECT user_id, log_date FROM public.daily_nutrition_status
)
SELECT
  ad.user_id,
  ad.log_date,
  COALESCE(dns.tracking_status, 'complete') AS tracking_status,
  COALESCE(ms.food_kcal, dns.imported_kcal, 0) AS total_kcal,
  COALESCE(ms.food_protein_g, dns.imported_protein_g, 0) AS total_protein_g,
  COALESCE(ms.food_carbs_g, dns.imported_carbs_g, 0) AS total_carbs_g,
  COALESCE(ms.food_fat_g, dns.imported_fat_g, 0) AS total_fat_g,
  COALESCE(ms.food_fiber_g, dns.imported_fiber_g) AS total_fiber_g,
  ms.food_sugar_g AS total_sugar_g,
  ms.food_sat_fat_g AS total_sat_fat_g,
  ms.food_unsat_fat_g AS total_unsat_fat_g,
  ms.food_omega3_g AS total_omega3_g,
  COALESCE(dns.water_ml, 0) AS water_ml,
  COALESCE(ms.undeclared_items_count, 0) AS undeclared_items_count,
  COALESCE(ms.meal_items_count, 0) AS meal_items_count
FROM all_dates ad
LEFT JOIN meal_sums ms ON ms.user_id = ad.user_id AND ms.log_date = ad.log_date
LEFT JOIN public.daily_nutrition_status dns ON dns.user_id = ad.user_id AND dns.log_date = ad.log_date;

CREATE OR REPLACE VIEW public.v_daily_nutrient_summary
WITH (security_invoker = true) AS
WITH food_micros AS (
  SELECT
    ml.user_id,
    ml.log_date,
    kv.key AS nutrient_key,
    SUM(CASE WHEN kv.value ~ '^-?[0-9]+(\.[0-9]+)?$' THEN kv.value::numeric ELSE 0 END) AS from_food,
    COUNT(*) FILTER (WHERE kv.value IS NULL OR kv.value = 'null') AS undeclared_count
  FROM public.meal_logs ml
  JOIN public.meal_log_items mli ON mli.meal_log_id = ml.id
  CROSS JOIN LATERAL jsonb_each_text(mli.micronutrients_snapshot) AS kv(key, value)
  GROUP BY ml.user_id, ml.log_date, kv.key
),
supp_micros AS (
  SELECT
    sl.user_id,
    sl.log_date,
    kv.key AS nutrient_key,
    SUM(CASE WHEN kv.value ~ '^-?[0-9]+(\.[0-9]+)?$' THEN (kv.value::numeric * sl.dose_multiplier) ELSE 0 END) AS from_supplements
  FROM public.supplement_logs sl
  JOIN public.supplement_definitions sd ON sd.id = sl.supplement_id
  CROSS JOIN LATERAL jsonb_each_text(sd.nutrients_per_dose) AS kv(key, value)
  WHERE sl.taken = TRUE
  GROUP BY sl.user_id, sl.log_date, kv.key
),
keys AS (
  SELECT user_id, log_date, nutrient_key FROM food_micros
  UNION
  SELECT user_id, log_date, nutrient_key FROM supp_micros
)
SELECT
  k.user_id,
  k.log_date,
  k.nutrient_key,
  COALESCE(fm.from_food, 0) AS from_food,
  COALESCE(sm.from_supplements, 0) AS from_supplements,
  COALESCE(fm.from_food, 0) + COALESCE(sm.from_supplements, 0) AS total_amount,
  COALESCE(fm.undeclared_count, 0) AS undeclared_count,
  nt.daily_target,
  nt.upper_limit,
  nt.unit,
  nt.display_name
FROM keys k
LEFT JOIN food_micros fm ON fm.user_id = k.user_id AND fm.log_date = k.log_date AND fm.nutrient_key = k.nutrient_key
LEFT JOIN supp_micros sm ON sm.user_id = k.user_id AND sm.log_date = k.log_date AND sm.nutrient_key = k.nutrient_key
LEFT JOIN public.nutrient_targets nt ON nt.user_id = k.user_id AND nt.nutrient_key = k.nutrient_key;

-- ----------------------------------------------------------------------------
-- 12. STRICT ROW-LEVEL SECURITY (SINGLE-USER ISOLATION)
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  tbl TEXT;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'user_profile_settings',
    'nutrient_targets',
    'food_items',
    'recipe_ingredients',
    'meal_logs',
    'meal_log_items',
    'daily_nutrition_status',
    'supplement_definitions',
    'supplement_logs',
    'biometrics_daily',
    'season_phases',
    'training_load_daily',
    'tdee_history',
    'weekly_checkins',
    'meeting_triage',
    'video_biomechanics_records'
  ]
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY;', tbl);
    EXECUTE format('DROP POLICY IF EXISTS "owner_all" ON public.%I;', tbl);
    EXECUTE format(
      'CREATE POLICY "owner_all" ON public.%I FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);',
      tbl
    );
  END LOOP;
END $$;
