-- ============================================================================
-- Migration 002: Strength Sets (Synced from 2nd Notion DB "Krafttraining")
-- Feeds the 28-Day Strength Body-Map & e1RM Trends (Trapbar, Hip-Thrust, Umsetzen, etc.)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.strength_sets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  notion_page_id TEXT NOT NULL,
  log_date DATE NOT NULL,
  exercise TEXT NOT NULL,               -- e.g. 'Trapbar', 'Hip-Thrust', 'Umsetzen', 'Wade', 'Splitsquat'
  weight_kg NUMERIC(6,2),
  sets_count NUMERIC(4,1),
  reps_count NUMERIC(5,1),
  e1rm_kg NUMERIC(6,2),                 -- Epley: weight * (1 + reps/30)
  muscle_group TEXT,                    -- 'quads' | 'glutes' | 'hamstrings' | 'calves' | 'tibialis' | 'core' | 'adductors' | 'upper_back' | 'chest_shoulders'
  notes TEXT,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, notion_page_id)
);

CREATE INDEX IF NOT EXISTS idx_strength_sets_user_date ON public.strength_sets (user_id, log_date DESC);

ALTER TABLE public.strength_sets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "owner_all" ON public.strength_sets;
CREATE POLICY "owner_all" ON public.strength_sets
  FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
