BEGIN;
CREATE TABLE attendance_discrepancy_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  school_year_id uuid NOT NULL REFERENCES school_years(id) ON DELETE CASCADE,
  original_student_key text NOT NULL,
  original_name_key text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('confirmed','ignored')),
  target_student_number text,
  note text,
  reviewed_by uuid,
  reviewed_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX attendance_discrepancy_reviews_group_idx ON attendance_discrepancy_reviews(school_year_id,original_student_key,original_name_key);
COMMIT;
