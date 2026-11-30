BEGIN;

CREATE TABLE IF NOT EXISTS public.derived_result_state (
  school_year_id UUID PRIMARY KEY REFERENCES public.school_years(id) ON DELETE CASCADE,
  version BIGINT NOT NULL DEFAULT 0,
  refreshed_at TIMESTAMPTZ,
  needs_refresh BOOLEAN NOT NULL DEFAULT FALSE,
  last_error TEXT,
  last_error_at TIMESTAMPTZ
);

COMMENT ON TABLE public.calculation_results IS 'DEPRECATED: used only as the shape for on-demand custom-scope previews.';

DO $$
DECLARE
  tracked_trigger RECORD;
BEGIN
  FOR tracked_trigger IN
    SELECT t.tgname, n.nspname, c.relname
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid = t.tgfoid
    JOIN pg_namespace pn ON pn.oid = p.pronamespace
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE pn.nspname = 'public' AND p.proname = 'track_calculation_input_change'
      AND NOT t.tgisinternal
  LOOP
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON %I.%I', tracked_trigger.tgname, tracked_trigger.nspname, tracked_trigger.relname);
  END LOOP;
END $$;

COMMIT;
