BEGIN;

ALTER TABLE public.attendance_request_events
  ADD COLUMN IF NOT EXISTS evidence_type TEXT,
  ADD COLUMN IF NOT EXISTS evidence_photo_url TEXT,
  ADD COLUMN IF NOT EXISTS evidence_datetime_confirmed BOOLEAN NOT NULL DEFAULT FALSE;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'attendance_request_events_evidence_type_check'
      AND conrelid = 'public.attendance_request_events'::regclass
  ) THEN
    ALTER TABLE public.attendance_request_events
      ADD CONSTRAINT attendance_request_events_evidence_type_check
      CHECK (evidence_type IS NULL OR evidence_type IN ('rep_conversation', 'letter_with_rep_photo'));
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'attendance_request_events_evidence_photo_check'
      AND conrelid = 'public.attendance_request_events'::regclass
  ) THEN
    ALTER TABLE public.attendance_request_events
      ADD CONSTRAINT attendance_request_events_evidence_photo_check
      CHECK (evidence_type IS DISTINCT FROM 'letter_with_rep_photo'
        OR (evidence_photo_url IS NOT NULL AND TRIM(evidence_photo_url) <> ''));
  END IF;
END $$;

COMMIT;
