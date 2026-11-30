BEGIN;
CREATE TABLE IF NOT EXISTS public.penalty_result_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_year_id UUID NOT NULL REFERENCES public.school_years(id) ON DELETE CASCADE,
  student_key TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('waive','override_penalty')),
  prescribed_penalty TEXT,
  reason TEXT NOT NULL CHECK (LENGTH(TRIM(reason)) >= 3),
  created_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  revoked_by UUID,
  CONSTRAINT penalty_adjust_override_text CHECK (action <> 'override_penalty' OR LENGTH(TRIM(COALESCE(prescribed_penalty,''))) > 0)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_penalty_adjust_active
  ON public.penalty_result_adjustments (school_year_id, student_key) WHERE revoked_at IS NULL;
ALTER TABLE public.penalty_results ADD COLUMN IF NOT EXISTS adjustment_id UUID;
COMMIT;
