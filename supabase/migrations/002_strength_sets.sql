-- ============================================================================
-- Migration 002 (100% strictly additive — ZERO DROP/DELETE/ALTER statements!)
-- Creates ONLY the new table public.strength_sets for Notion "Krafttraining"
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.strength_sets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  notion_page_id TEXT NOT NULL,
  log_date DATE NOT NULL,
  exercise TEXT NOT NULL,
  weight_kg NUMERIC(6,2),
  sets_count NUMERIC(4,1),
  reps_count NUMERIC(5,1),
  e1rm_kg NUMERIC(6,2),
  muscle_group TEXT,
  notes TEXT,
  synced_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (user_id, notion_page_id)
);

CREATE INDEX IF NOT EXISTS idx_strength_sets_user_date ON public.strength_sets (user_id, log_date DESC);

ALTER TABLE public.strength_sets ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'strength_sets' AND policyname = 'owner_all'
  ) THEN
    CREATE POLICY "owner_all" ON public.strength_sets
      FOR ALL USING (auth.uid() = user_id) WITH CHECK (auth.uid() = user_id);
  END IF;
END $$;
