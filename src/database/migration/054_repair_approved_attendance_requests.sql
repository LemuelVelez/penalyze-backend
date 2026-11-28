SET LOCAL statement_timeout = '0';
SET LOCAL lock_timeout = '60000ms';
SELECT pg_advisory_xact_lock(hashtext('penalyze.attendance_absence_sync'));

CREATE TABLE IF NOT EXISTS public.approved_attendance_recovery (
  school_year_id uuid NOT NULL REFERENCES public.school_years(id) ON DELETE CASCADE,
  student_key text NOT NULL,
  event_id uuid NOT NULL REFERENCES public.attendance_events(id) ON DELETE CASCADE,
  processed_at timestamptz NOT NULL,
  PRIMARY KEY (school_year_id, student_key, event_id)
);

WITH approvals AS MATERIALIZED (
  SELECT DISTINCT ON (ar.school_year_id, k.student_key, re.event_id)
    ar.school_year_id, k.student_key, re.event_id, ar.reviewed_by,
    COALESCE(ar.reviewed_at, ar.updated_at) AS reviewed_at
  FROM public.attendance_requests ar
  JOIN public.attendance_request_events re ON re.request_id=ar.id
  JOIN public.attendance_events ae ON ae.id=re.event_id AND ae.school_year_id=ar.school_year_id
  LEFT JOIN public.student_masterlist ml ON ml.school_year_id=ar.school_year_id
    AND ml.student_number_key=public.masterlist_student_number_key(ar.student_id)
  CROSS JOIN LATERAL (SELECT CASE
    WHEN public.masterlist_student_number_key(COALESCE(ml.student_number,ar.student_id)) ~ '^TC-[0-9]{2}-[A-Z]-[0-9]{5}$'
    THEN LOWER(public.masterlist_student_number_key(COALESCE(ml.student_number,ar.student_id)))
    ELSE LOWER(TRIM(COALESCE(ml.student_number,ar.student_id))) END AS student_key) k
  WHERE ar.status='approved' AND ar.request_type='event_review' AND k.student_key<>''
  ORDER BY ar.school_year_id,k.student_key,re.event_id,COALESCE(ar.reviewed_at,ar.updated_at) DESC,ar.id DESC
), decisions AS (
  SELECT a.*, latest.attended AS latest_attended, latest.updated_at AS latest_at
  FROM approvals a LEFT JOIN LATERAL (
    SELECT o.attended,o.updated_at FROM public.attendance_student_event_overrides o
    WHERE o.school_year_id=a.school_year_id AND o.event_id=a.event_id
      AND (CASE WHEN public.masterlist_student_number_key(o.student_key) ~ '^TC-[0-9]{2}-[A-Z]-[0-9]{5}$'
        THEN LOWER(public.masterlist_student_number_key(o.student_key)) ELSE LOWER(TRIM(o.student_key)) END)=a.student_key
    ORDER BY o.updated_at DESC,o.id DESC LIMIT 1
  ) latest ON TRUE
)
INSERT INTO public.attendance_student_event_overrides AS existing
  (school_year_id,student_key,event_id,attended,updated_by)
SELECT school_year_id,student_key,event_id,TRUE,reviewed_by FROM decisions
WHERE latest_attended IS DISTINCT FROM FALSE OR latest_at <= reviewed_at
ON CONFLICT (school_year_id,student_key,event_id) DO UPDATE
SET attended=TRUE,updated_by=EXCLUDED.updated_by,updated_at=NOW();

CREATE TABLE IF NOT EXISTS public.masterlist_reconcile_checkpoint_entries (
  job_id uuid NOT NULL REFERENCES public.maintenance_jobs(id) ON DELETE CASCADE,
  field text NOT NULL,
  entry_key text NOT NULL,
  value jsonb NOT NULL,
  PRIMARY KEY (job_id, field, entry_key)
);
