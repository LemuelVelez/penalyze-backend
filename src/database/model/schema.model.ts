export const TABLES = {
  users: "users",
  authLoginThrottles: "auth_login_throttles",
  students: "students",
  studentMasterlist: "student_masterlist",
  studentMasterlistImports: "student_masterlist_imports",
  schoolYears: "school_years",
  attendanceEvents: "attendance_events",
  attendanceEventCollegeVerifications: "attendance_event_college_verifications",
  attendanceImports: "attendance_imports",
  attendanceDiscrepancyReviews: "attendance_discrepancy_reviews",
  attendanceRecords: "attendance_records",
  attendanceFinalResults: "attendance_final_results",
  calculationResults: "calculation_results",
  manualAttendanceRecords: "manual_attendance_records",
  attendanceRequests: "attendance_requests",
  attendanceRequestEvents: "attendance_request_events",
  attendanceEventMerges: "attendance_event_merges",
  penalties: "penalties",
  penaltyResults: "penalty_results",
  fines: "fines",
} as const;

export type UserRole = "admin" | "officer";
export type ImportStatus = "previewed" | "saved" | "failed";
export type AttendanceImportProgressStage =
  | "preparing"
  | "parsing"
  | "validating"
  | "saving"
  | "syncing"
  | "completed"
  | "cancelled";
export type FineStatus = "unpaid" | "paid" | "waived";
export type AttendanceRequestStatus = "pending" | "approved" | "rejected";
export type AttendanceRequestType = "event_review" | "details_correction" | "zero_attendance";
export type SchoolSemester = "first_semester" | "second_semester";

export type SchoolYearRecord = {
  id: string;
  name: string;
  semester: SchoolSemester;
  starts_at: Date | string;
  ends_at: Date | string;
  is_active: boolean;
  created_at: Date;
  updated_at: Date;
};

export type UserRecord = {
  id: string;
  name: string;
  email: string;
  password_hash: string;
  token_version: number;
  role: UserRole;
  created_at: Date;
  updated_at: Date;
};

export type StudentRecord = {
  id: string;
  student_id: string;
  name: string;
  year_level: string | null;
  college: string | null;
  program: string | null;
  institution: string | null;
  created_at: Date;
  updated_at: Date;
};

export type AttendanceEventYearLevelExemptionRecord = {
  id: string;
  school_year_id: string | null;
  event_id: string;
  year_level_key: string;
  year_level_label: string;
  college_key: string | null;
  college_label: string | null;
  reason: string | null;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

export type AttendanceEventRecord = {
  id: string;
  school_year_id: string | null;
  name: string;
  event_start_at: Date | string | null;
  event_end_at: Date | string | null;
  description: string | null;
  attendees_count: number;
  event_order: number;
  exempted_colleges?: Array<{ id: string; college_key: string; college_label: string }>;
  exempted_year_levels?: AttendanceEventYearLevelExemptionRecord[];
  created_at: Date;
  updated_at: Date;
};


export type AttendanceEventMergeLogRecord = {
  id: string;
  school_year_id: string | null;
  target_event_id: string | null;
  source_event_id: string;
  target_snapshot: Record<string, unknown>;
  source_snapshot: Record<string, unknown>;
  moved_counts: Record<string, number>;
  merged_by: string | null;
  created_at: Date | string;
};

export type AttendanceImportRecord = {
  id: string;
  school_year_id: string | null;
  event_id: string | null;
  event_name?: string | null;
  event_order?: number | null;
  event_start_at?: Date | string | null;
  event_end_at?: Date | string | null;
  file_name: string;
  file_type: string;
  rows_total: number;
  rows_valid: number;
  rows_invalid: number;
  status: ImportStatus;
  uploaded_by: string | null;
  deleted_at: Date | string | null;
  deleted_by: string | null;
  delete_reason: string | null;
  event_name_snapshot: string | null;
  college_key: string | null;
  college_label: string | null;
  needs_reattachment: boolean;
  deleted_by_name?: string | null;
  deleted_by_email?: string | null;
  uploader_name?: string | null;
  uploader_email?: string | null;
  purge_after?: Date | string | null;
  days_remaining?: number | null;
  created_at: Date;
};

export type AttendanceRecord = {
  id: string;
  school_year_id: string | null;
  import_id: string | null;
  event_id: string | null;
  event_name?: string | null;
  event_order?: number | null;
  event_start_at?: Date | string | null;
  event_end_at?: Date | string | null;
  student_id: string;
  name: string;
  year_level: string | null;
  college: string | null;
  program: string | null;
  institution: string | null;
  no_of_absences: number;
  remarks: string | null;
  scanned_at: Date | string | null;
  deleted_at: Date | string | null;
  deleted_by: string | null;
  delete_reason: string | null;
  created_at: Date;
  updated_at: Date;
  masterlist_status?: MasterlistStatus | null;
  masterlist_original?: ParsedAttendanceRow["masterlist_original"] | null;
};

export type AttendanceRequestEventRecord = {
  id: string;
  request_id: string;
  event_id: string | null;
  event_name: string;
  evidence_url: string;
  evidence_type: "rep_conversation" | "letter_with_rep_photo" | null;
  evidence_photo_url: string | null;
  evidence_datetime_confirmed: boolean;
  created_at: Date | string;
};

export type AttendanceRequestRecord = {
  id: string;
  school_year_id: string;
  request_type: AttendanceRequestType;
  student_id: string;
  name: string;
  year_level: string | null;
  college: string | null;
  program: string | null;
  institution: string | null;
  current_name: string | null;
  current_year_level: string | null;
  current_college: string | null;
  current_program: string | null;
  evidence_url: string | null;
  request_note: string | null;
  status: AttendanceRequestStatus;
  reviewed_by: string | null;
  review_note: string | null;
  reviewed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
};

export type ManualAttendanceType = "manual" | "zero_attendance";

export type ManualAttendanceRecord = {
  id: string;
  school_year_id: string | null;
  event_id: string | null;
  event_name?: string | null;
  event_order?: number | null;
  event_start_at?: Date | string | null;
  event_end_at?: Date | string | null;
  attendance_type: ManualAttendanceType;
  student_id: string;
  name: string;
  year_level: string | null;
  college: string | null;
  program: string | null;
  institution: string | null;
  no_of_absences: number;
  remarks: string | null;
  scanned_at: Date | string | null;
  created_at: Date;
  updated_at: Date;
  masterlist_status?: MasterlistStatus | null;
  masterlist_original?: ParsedAttendanceRow["masterlist_original"] | null;
};

export type AttendanceFinalResultRecord = {
  id: string;
  school_year_id: string | null;
  import_id: string | null;
  event_id?: string | null;
  event_name?: string | null;
  event_order?: number | null;
  event_start_at?: Date | string | null;
  event_end_at?: Date | string | null;
  student_id: string;
  name: string;
  year_level: string | null;
  college: string | null;
  program: string | null;
  institution: string | null;
  college_key: string | null;
  attended_events: number;
  expected_events: number;
  total_absences: number;
  absence_calculation_source: string;
  attendance_status: string;
  consistency_warning?: string | null;
  missed_events?: Array<{
    id: string;
    name: string;
    event_order: number | null;
    event_start_at: Date | string | null;
    event_end_at: Date | string | null;
  }>;
  event_details_page?: { nextCursor: string | null; scanned: number; total: number };
  event_details?: Array<{
    id: string;
    name: string;
    event_order: number | null;
    event_start_at: Date | string | null;
    event_end_at: Date | string | null;
    attended: boolean;
    source: "Uploaded" | "Manual" | null;
    record_id: string | null;
    scanned_at: Date | string | null;
    remarks: string | null;
  }>;
  latest_scanned_at: Date | string | null;
  source_updated_at: Date | string | null;
  created_at: Date;
  updated_at: Date;
};

export type CalculationResultRecord = {
  id: string;
  school_year_id: string | null;
  calculation_scope_key: string;
  import_ids: string[];
  student_id: string;
  name: string;
  year_level: string | null;
  college: string | null;
  program: string | null;
  institution: string | null;
  college_key: string | null;
  attended_events: number;
  expected_events: number;
  imported_absences: number;
  manual_absences: number;
  total_absences: number;
  absence_calculation_source: string;
  attendance_status: string;
  consistency_warning?: string | null;
  penalty_id: string | null;
  prescribed_penalty: string | null;
  source_record_count: number;
  latest_scanned_at: Date | string | null;
  source_updated_at: Date | string | null;
  event_order?: number | null;
  event_start_at?: Date | string | null;
  event_end_at?: Date | string | null;
  calculated_at: Date | string;
  created_at: Date;
  updated_at: Date;
};

export type PenaltyRecord = {
  id: string;
  no_of_absences: number;
  prescribed_penalty: string;
  created_at: Date;
  updated_at: Date;
};

export type FineRecord = {
  id: string;
  school_year_id: string | null;
  attendance_record_id: string | null;
  penalty_id: string | null;
  student_id: string;
  name: string;
  no_of_absences?: number;
  prescribed_penalty: string;
  status: FineStatus;
  attendance_event_id?: string | null;
  attendance_event_name?: string | null;
  attendance_event_order?: number | null;
  attendance_event_start_at?: Date | string | null;
  attendance_event_end_at?: Date | string | null;
  attendance_remarks?: string | null;
  created_at: Date;
  updated_at: Date;
};

export type PenaltyResultRecord = {
  adjustment_id?: string | null;
  adjustment_action?: "waive" | "override_penalty" | null;
  adjustment_reason?: string | null;
  id: string;
  school_year_id: string | null;
  student_id: string;
  name: string;
  no_of_absences: number;
  penalty_id: string | null;
  prescribed_penalty: string;
  status: FineStatus;
  source_table: string | null;
  source_record_id: string | null;
  college?: string | null;
  program?: string | null;
  event_order?: number | null;
  event_start_at?: Date | string | null;
  event_end_at?: Date | string | null;
  created_at: Date;
  updated_at: Date;
};

export type AttendanceImportInput = {
  schoolYearId?: string;
  eventId?: string;
  eventName?: string;
  eventStartAt?: string;
  eventEndAt?: string;
  scannedAt?: string | null;
  studentId: string;
  name: string;
  yearLevel?: string;
  college?: string;
  program?: string;
  institution?: string;
  noOfAbsences?: number;
  remarks?: string;
  attendanceType?: ManualAttendanceType;
};

export type MasterlistStatus = "matched_by_id" | "matched_by_partial_id" | "matched_by_name" | "id_name_mismatch" | "unmatched" | "no_masterlist";

export type StudentMasterlistRecord = {
  id: string; school_year_id: string; import_id: string | null; student_number: string; student_number_key: string;
  last_name: string; given_name: string; middle_initial: string | null; full_name: string; name_key: string;
  program: string | null; year_level: string | null; year_level_key: string | null; college: string | null;
  created_at: Date; updated_at: Date;
};
export type StudentMasterlistImportRecord = {
  id: string; school_year_id: string; file_name: string; rows_total: number; rows_valid: number; rows_invalid: number;
  summary: Record<string, unknown> | null; created_by: string | null; created_at: Date;
};

export type ParsedAttendanceRow = AttendanceImportInput & {
  masterlist_status?: MasterlistStatus;
  masterlist_original?: { studentId: string; name: string; college?: string; program?: string; yearLevel?: string; reconciledStudentNumber?: string; discrepancyReopened?: boolean };
  // Derived by the server from reviewed row assignments; never trusted from the source workbook.
  eventForceCreate?: boolean;
  rowNumber: number;
  errors: string[];
  warnings?: string[];
  raw: Record<string, unknown>;
};

export type AttendanceEventMergeCandidate = {
  source: "existing" | "batch";
  eventId: string | null;
  batchFileIndex: number | null;
  eventName: string;
  eventStartAt: Date | string | null;
  eventEndAt: Date | string | null;
  attendeesCount: number;
  score: number;
  confidence: "high" | "medium" | "low";
  reasons: string[];
};

export type AttendanceDetectedEventMetadata = {
  eventName: string | null;
  eventStartAt: string | null;
  eventEndAt: string | null;
  schoolYearLabel: string | null;
  mergeCandidates?: AttendanceEventMergeCandidate[];
};

export type AttendancePreviewResult = {
  previewError?: string;
  fileName: string;
  fileType: string;
  rowsTotal: number;
  rowsValid: number;
  rowsInvalid: number;
  rows: ParsedAttendanceRow[];
  detectedEvent: AttendanceDetectedEventMetadata;
};

export type AttendanceImportStageCounts = {
  parsed: number;
  normalized: number;
  valid: number;
  merged: number;
  saved: number;
  distinctFinalResults: number;
};

export type AttendanceImportInvalidRow = {
  rowNumber: number;
  studentId: string;
  name: string;
  errors: string[];
};

export type AttendanceImportMergedRow = {
  mergeKey: string;
  studentId: string;
  names: string[];
  sourceRowNumbers: number[];
};

export type AttendanceImportReconciliation = {
  rowsInSource: number;
  rowsInvalid: AttendanceImportInvalidRow[];
  rowsMerged: AttendanceImportMergedRow[];
  rowsExempted: Array<{
    rowNumber: number;
    studentId: string;
    name: string;
    eventName: string;
    reason: string;
  }>;
  rowsSaved: number;
  stageCounts: AttendanceImportStageCounts;
};

export type AttendanceImportProgress = {
  stage: AttendanceImportProgressStage;
  percent: number;
  message: string;
  processedRows: number;
  totalRows: number;
  savedRecords: number;
  createdFines: number;
  stageCounts?: AttendanceImportStageCounts;
};

export type SavedAttendanceImportResult = AttendancePreviewResult & {
  importId: string;
  event: AttendanceEventRecord | null;
  savedRecords: AttendanceRecord[];
  createdFines: FineRecord[];
  reconciliation: AttendanceImportReconciliation;
  syncWarnings?: string[];
  eventChanged?: boolean;
};

export const ACCEPTED_ATTENDANCE_EXTENSIONS = [
  ".xlsx",
  ".csv",
] as const;
export const REQUIRED_ATTENDANCE_FIELDS = ["studentId", "name"] as const;

export type MaintenanceJob = {
  id: string;
  kind: string;
  school_year_id: string | null;
  status: "pending" | "running" | "paused" | "failed" | "completed" | "cancelled";
  phase: string;
  cursor: object;
  state: object;
  input: unknown;
  result: unknown;
  processed: number;
  total: number;
  percent: string | number;
  message: string | null;
  last_error: string | null;
  attempts: number;
  runner_token: string | null;
  heartbeat_at: Date | null;
  created_by: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  created_at: Date;
  updated_at: Date;
};
