import { isPlaceholderStudentNumber, normalizeNameKey, normalizeAttendanceStudentKey, normalizeStudentNumberKey } from "./masterlist-normalize";
import { applyMasterlistReconciliation, reconcileAttendanceRow, resolveStudentAgainstMasterlist, upsertMasterlistStudent, reconcileMasterlistForAttendanceUpload, loadMasterlist, syncMasterlistAbsences, type MasterlistCache, type MasterlistProgress } from "./masterlist.service";
import path from "path";
import { createHash } from "crypto";
import { TextDecoder } from "util";
import { PoolClient, type QueryResultRow } from "pg";

import {
  ACCEPTED_ATTENDANCE_EXTENSIONS,
  AttendanceDetectedEventMetadata,
  AttendanceEventRecord,
  AttendanceEventMergeCandidate,
  AttendanceFinalResultRecord,
  AttendanceImportProgress,
  AttendanceImportReconciliation,
  AttendanceImportRecord,
  AttendancePreviewResult,
  CalculationResultRecord,
  AttendanceRecord,
  FineRecord,
  ManualAttendanceRecord,
  ParsedAttendanceRow,
  PenaltyResultRecord,
  SavedAttendanceImportResult,
  SchoolYearRecord,
} from "../database/model/schema.model";
import { pool, query, withTransaction } from "../lib/db";
import {
  haveConflictingAttendanceEventDates,
  haveConflictingAttendanceEventSessions,
  normalizeAttendanceEventIdentityName,
  scoreAttendanceEventIdentity,
} from "./attendance-event-identity";
import {
  getAttendanceFinalResultVisibilitySql,
  getAttendanceRecordVisibilitySql,
} from "./attendance-result-visibility";

const ZERO_ATTENDANCE_REMARK =
  "Zero attendance registration from landing page.";

const PROTECTED_SOE_SESSION_EVENT_IDENTITIES = new Set(
  [
    "School of Engineering Opening Program Log In",
    "School of Engineering Opening Program Log Out",
    "School of Engineering Buwan ng Wika Morning Log In",
    "School of Engineering Buwan ng Wika Morning Log Out",
    "School of Engineering Buwan ng Wika Afternoon Log In",
    "School of Engineering Buwan ng Wika Afternoon Log Out",
  ].map((name) => normalizeAttendanceEventIdentityName(name)),
);

function isProtectedSoeSessionMergeConflict(
  leftName: unknown,
  rightName: unknown,
) {
  const left = normalizeAttendanceEventIdentityName(leftName);
  const right = normalizeAttendanceEventIdentityName(rightName);

  if (haveConflictingAttendanceEventSessions(leftName, rightName)) return true;
  if (!left || !right || left === right) return false;

  return (
    PROTECTED_SOE_SESSION_EVENT_IDENTITIES.has(left) ||
    PROTECTED_SOE_SESSION_EVENT_IDENTITIES.has(right)
  );
}

declare const require: any;

export type UploadedAttendanceFile = {
  originalname: string;
  mimetype?: string;
  buffer: Buffer;
  size?: number;
};

type RawImportRow = Record<string, unknown>;
export type MaintenanceRefreshScope = { schoolYearId: string | null; studentIds?: string[]; scopeFines?: boolean; skipRefresh?: boolean; studentKeysOnly?: boolean };
export type MaintenancePrimaryContext = { client: PoolClient; defer: (scope: MaintenanceRefreshScope) => void };
function primaryTransaction<T>(context: MaintenancePrimaryContext | undefined, work: (client: PoolClient) => Promise<T>) {
  return context ? work(context.client) : withTransaction(work);
}

type CalculationSourceType = "imported" | "manual" | "zero_attendance";

type AttendanceRowEventAssignment = {
  eventId?: string;
  eventName?: string;
  eventStartAt?: string;
  eventEndAt?: string;
  forceCreateEvent?: boolean;
};

type SaveRowsInput = {
  rowEventOverrides?: Record<string, AttendanceRowEventAssignment>;
  rowEventsReviewed?: boolean;
  college?: string;
  rowCollegeOverrides?: Record<string, string>;
  rowMasterlistOverrides?: Record<string, string>;
  schoolYearId?: string;
  uploadedBy?: string;
  eventId?: string;
  eventName?: string;
  eventStartAt?: string;
  eventEndAt?: string;
  eventDate?: string;
  eventDescription?: string;
  resumeImportId?: string;
  forceCreateEvent?: boolean;
  allowExemptedRows?: boolean;
  mergeIntoEventId?: string;
  mergeIntoBatchIndex?: number;
  keepEventName?: "existing" | "incoming";
  keepEventSchedule?: "existing" | "incoming";
  fileName?: string;
  fileType?: string;
  rows: RawImportRow[] | ParsedAttendanceRow[];
  onProgress?: AttendanceImportProgressCallback;
  isCancelled?: () => boolean;
  /** Commit imported rows before performing expensive derived recalculations. */
  deferDerivedRefresh?: boolean;
};

type AttendanceImportProgressCallback = (
  progress: AttendanceImportProgress,
) => void | Promise<void>;

export type DeletedAttendanceImportsResult = {
  deletedCount: number;
  deletedImports: AttendanceImportRecord[];
};

export type AttendanceImportDeleteImpact = {
  importId: string;
  fileName: string;
  uploadedAt: Date | string;
  uploader: {
    id: string | null;
    name: string | null;
    email: string | null;
  };
  recordCount: number;
  distinctStudentCount: number;
  affectedEvents: Array<{
    id: string | null;
    name: string;
    recordCount: number;
  }>;
  studentsGainingAbsence: number;
  finesCreated: number;
  finesChanged: number;
  finesCreatedOrChanged: number;
};

export type RestoredAttendanceImportResult = {
  import: AttendanceImportRecord;
  restored: boolean;
  reattachedEvent: AttendanceEventRecord | null;
  needsReattachment: boolean;
};

const configuredAttendanceImportRetentionDays = Number(
  process.env.ATTENDANCE_IMPORT_RETENTION_DAYS ?? 30,
);
const ATTENDANCE_IMPORT_RETENTION_DAYS =
  Number.isFinite(configuredAttendanceImportRetentionDays) &&
  configuredAttendanceImportRetentionDays > 0
    ? Math.max(1, Math.floor(configuredAttendanceImportRetentionDays))
    : 30;

export type DeletedAttendanceFinalResultsResult = {
  deletedCount: number;
  deletedRecords: AttendanceFinalResultRecord[];
};

export type AttendanceFinalResultProfileField =
  | "studentId"
  | "name"
  | "yearLevel"
  | "college"
  | "program"
  | "institution";

export type AttendanceFinalResultProfileUpdateResult = {
  finalResult: AttendanceFinalResultRecord;
  updatedFields: AttendanceFinalResultProfileField[];
  mergedIntoExistingStudent: boolean;
};

export type DeletedCalculationResultsResult = {
  deletedCount: number;
  deletedRecords: CalculationResultRecord[];
};

export type CalculationPendingImport = {
  id: string;
  name: string;
};

export type CalculationPendingSummary = {
  needsCalculation: boolean;
  lastCalculatedAt: Date | string | null;
  latestInputChangeAt: Date | string | null;
  uncalculatedImports: CalculationPendingImport[];
  changedSourceTypes: CalculationSourceType[];
  dependencyChanges: string[];
};

export type CalculationStatus = {
  calculationScopeKey: string;
  pending: boolean;
  hasSourceData: boolean;
  hasSavedResults: boolean;
  sourceRecordCount: number;
  savedSourceRecordCount: number;
  sourceStudentCount: number;
  savedResultCount: number;
  latestSourceUpdatedAt: Date | string | null;
  lastCalculatedAt: Date | string | null;
  revision: string;
  outsideSelection?: {
    pending: boolean;
    uncalculatedImports: CalculationPendingImport[];
    changedSourceTypes: CalculationSourceType[];
    dependencyChanges: string[];
  };
};

export type DeletedManualAttendanceRecordsResult = {
  deletedCount: number;
  deletedRecords: ManualAttendanceRecord[];
};

export type AttendanceEventInput = {
  schoolYearId?: string;
  school_year_id?: string;
  name?: string;
  eventName?: string;
  eventStartAt?: string;
  event_start_at?: string;
  eventEndAt?: string;
  event_end_at?: string;
  eventDate?: string;
  event_date?: string;
  description?: string;
  eventDescription?: string;
  eventOrder?: string | number;
  event_order?: string | number;
};

export type UpdatedAttendanceRecordsResult = {
  event: AttendanceEventRecord | null;
  records: AttendanceRecord[];
  updatedRecordIds: string[];
  fines: FineRecord[];
};

function clampAttendanceProgressPercent(value: number) {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(100, Math.round(value)));
}

function assertAttendanceImportNotCancelled(
  input: Pick<SaveRowsInput, "isCancelled">,
) {
  if (!input.isCancelled?.()) return;

  throw createValidationError("Attendance import was cancelled.", 499);
}

async function emitAttendanceImportProgress(
  onProgress: AttendanceImportProgressCallback | undefined,
  progress: Partial<AttendanceImportProgress> &
    Pick<AttendanceImportProgress, "stage" | "message">,
) {
  if (!onProgress) return;

  await onProgress({
    stage: progress.stage,
    percent: clampAttendanceProgressPercent(progress.percent ?? 0),
    message: progress.message,
    processedRows: Math.max(0, Math.round(progress.processedRows ?? 0)),
    totalRows: Math.max(0, Math.round(progress.totalRows ?? 0)),
    savedRecords: Math.max(0, Math.round(progress.savedRecords ?? 0)),
    createdFines: Math.max(0, Math.round(progress.createdFines ?? 0)),
    stageCounts: progress.stageCounts,
  });
}

function getAttendanceRowSaveProgressPercent(
  processedRows: number,
  totalRows: number,
) {
  if (totalRows <= 0) return 85;
  return 25 + (processedRows / totalRows) * 60;
}

const HEADER_ALIASES = {
  eventName: [
    "event name",
    "event",
    "event_name",
    "activity",
    "activity name",
    "occasion",
  ],
  eventStartAt: [
    "event start at",
    "event_start_at",
    "event start",
    "event_start",
    "start at",
    "start date",
    "start time",
    "started at",
  ],
  eventEndAt: [
    "event end at",
    "event_end_at",
    "event end",
    "event_end",
    "end at",
    "end date",
    "end time",
    "ended at",
  ],
  scannedAt: [
    "scanned at",
    "scanned_at",
    "scan time",
    "scan date",
    "date scanned",
    "time scanned",
    "timestamp",
    "first scan at",
    "first_scan_at",
    "last scan at",
    "last_scan_at",
  ],
  studentId: [
    "student id", "student number", "student no", "student no.", "studentid",
    "id number", "id no", "id no.", "tc number", "tc no", "tc no.", "school id", "id",
  ],
  name: ["student name", "full name", "learner name", "name"],
  yearLevel: [
    "yearlevel",
    "year level",
    "year_level",
    "grade",
    "grade level",
    "level",
  ],
  college: ["college", "department"],
  program: ["program", "course", "strand"],
  institution: ["institution", "school", "campus"],
  noOfAbsences: [
    "noofabsences",
    "no of absences",
    "no. of absences",
    "number of absences",
    "absences",
    "absence",
    "total absences",
  ],
  remarks: ["remarks", "remark", "notes", "note", "comment", "comments"],
} as const;

type AttendanceMetadataKey = Exclude<
  keyof AttendanceDetectedEventMetadata,
  "mergeCandidates"
>;

const ATTENDANCE_METADATA_ALIASES: Record<
  AttendanceMetadataKey,
  readonly string[]
> = {
  eventName: ["event", "event name", "activity", "activity name"],
  eventStartAt: [
    "start",
    "start date/time",
    "start datetime",
    "start date time",
    "event start",
    "event start at",
    "event start date",
    "event start date time",
    "start date",
    "date start",
  ],
  eventEndAt: [
    "end",
    "end date/time",
    "end datetime",
    "end date time",
    "event end",
    "event end at",
    "event end date",
    "event end date time",
    "end date",
    "date end",
  ],
  schoolYearLabel: [
    "s.y.",
    "s.y",
    "sy",
    "school year",
    "schoolyear",
    "academic year",
  ],
};

function normalizeHeader(value: unknown) {
  return String(value ?? "")
    .replace(/^\uFEFF/, "")
    .trim()
    .toLowerCase()
    .replace(/[\s\-_]+/g, " ")
    .replace(/[^a-z0-9. ]+/g, "")
    .trim();
}

function cleanText(value: unknown) {
  return String(value ?? "")
    .replace(/^\uFEFF/, "")
    .replace(/[\u00A0\u202F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isUuid(value: string) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );
}

export function normalizeCollegeKey(value: unknown) {
  const text = cleanText(value).toLowerCase().replace(/&/g, " and ");
  const normalized = text.replace(/[^a-z0-9]+/g, " ").replace(/\s+/g, " ").trim();
  return normalized || null;
}

// Keep this normalization in sync with getYearLevelKeySql() and the frontend helper.
export function normalizeYearLevelKey(value: unknown): string | null {
  const normalized = cleanText(value).toLowerCase().replace(/[^a-z0-9]+/g, "");
  const aliases: Record<string, string> = {
    "1": "1", "1styear": "1", "1styr": "1", "firstyear": "1", "firstyr": "1", "year1": "1", i: "1",
    "2": "2", "2ndyear": "2", "2ndyr": "2", "secondyear": "2", "secondyr": "2", "year2": "2", ii: "2",
    "3": "3", "3rdyear": "3", "3rdyr": "3", "thirdyear": "3", "thirdyr": "3", "year3": "3", iii: "3",
    "4": "4", "4thyear": "4", "4thyr": "4", "fourthyear": "4", "fourthyr": "4", "year4": "4", iv: "4",
    "5": "5", "5thyear": "5", "5thyr": "5", "fifthyear": "5", "fifthyr": "5", "year5": "5", v: "5",
  };
  return aliases[normalized] ?? null;
}

export function getYearLevelKeySql(valueExpr: string) {
  const normalized = `REGEXP_REPLACE(LOWER(TRIM(COALESCE(${valueExpr}, ''))), '[^a-z0-9]+', '', 'g')`;
  return `(CASE
    WHEN ${normalized} IN ('1', '1styear', '1styr', 'firstyear', 'firstyr', 'year1', 'i') THEN '1'
    WHEN ${normalized} IN ('2', '2ndyear', '2ndyr', 'secondyear', 'secondyr', 'year2', 'ii') THEN '2'
    WHEN ${normalized} IN ('3', '3rdyear', '3rdyr', 'thirdyear', 'thirdyr', 'year3', 'iii') THEN '3'
    WHEN ${normalized} IN ('4', '4thyear', '4thyr', 'fourthyear', 'fourthyr', 'year4', 'iv') THEN '4'
    WHEN ${normalized} IN ('5', '5thyear', '5thyr', 'fifthyear', 'fifthyr', 'year5', 'v') THEN '5'
    ELSE NULL
  END)`;
}

export function getEventCollegeExemptionFilterSql(
  eventExpr: string,
  collegeKeyExpr: string,
) {
  return `NOT EXISTS (
    SELECT 1
    FROM attendance_event_college_exemptions exemption
    WHERE exemption.event_id = ${eventExpr}
      AND exemption.college_key = ${collegeKeyExpr}
  )`;
}

export function getEventYearLevelExemptionFilterSql(
  eventExpr: string,
  yearLevelKeyExpr: string,
  collegeKeyExpr: string,
) {
  return `NOT EXISTS (
    SELECT 1
    FROM attendance_event_year_level_exemptions year_exemption
    WHERE year_exemption.event_id = ${eventExpr}
      AND year_exemption.year_level_key = ${yearLevelKeyExpr}
      AND (year_exemption.college_key IS NULL OR year_exemption.college_key = ${collegeKeyExpr})
  )`;
}

export function getEventStudentExemptionFilterSql(
  eventExpr: string,
  yearLevelKeyExpr: string,
  collegeKeyExpr: string,
) {
  return `(${getEventCollegeExemptionFilterSql(eventExpr, collegeKeyExpr)}
    AND ${getEventYearLevelExemptionFilterSql(eventExpr, yearLevelKeyExpr, collegeKeyExpr)})`;
}

function cleanOptionalText(value: unknown) {
  const text = cleanText(value);
  return text || null;
}

function normalizeAttendanceEventName(value: unknown) {
  return cleanText(value)
    .replace(/\s*\([^()]*\)\s*$/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const ATTENDANCE_RECORD_SELECT = `
  ar.id,
  ar.school_year_id,
  ar.import_id,
  ar.event_id,
  ae.name AS event_name,
  ae.event_order,
  ae.event_start_at,
  ae.event_end_at,
  CASE WHEN ar.masterlist_status = 'unmatched' THEN ar.student_id ELSE ${masterlistProfileSql("ar.student_id", "ar.school_year_id", "student_number", "COALESCE(NULLIF(TRIM(s.student_id), ''), ar.student_id)")} END AS student_id,
  CASE WHEN ar.masterlist_status = 'unmatched' THEN ar.name ELSE ${masterlistProfileSql("ar.student_id", "ar.school_year_id", "full_name", "COALESCE(NULLIF(TRIM(s.name), ''), ar.name)")} END AS name,
  CASE WHEN ar.masterlist_status = 'unmatched' THEN ar.year_level ELSE ${masterlistProfileSql("ar.student_id", "ar.school_year_id", "year_level", "COALESCE(NULLIF(TRIM(s.year_level), ''), ar.year_level)")} END AS year_level,
  CASE WHEN ar.masterlist_status = 'unmatched' THEN ar.college ELSE ${masterlistProfileSql("ar.student_id", "ar.school_year_id", "college", "COALESCE(NULLIF(TRIM(s.college), ''), ar.college)")} END AS college,
  CASE WHEN ar.masterlist_status = 'unmatched' THEN ar.program ELSE ${masterlistProfileSql("ar.student_id", "ar.school_year_id", "program", "COALESCE(NULLIF(TRIM(s.program), ''), ar.program)")} END AS program,
  COALESCE(NULLIF(TRIM(s.institution), ''), ar.institution) AS institution,
  ar.no_of_absences,
  ar.remarks,
  ar.scanned_at,
  ar.deleted_at,
  ar.deleted_by,
  ar.delete_reason,
  ar.created_at,
  ar.masterlist_original,
  ar.masterlist_status,
  ar.updated_at
`;

const ATTENDANCE_IMPORT_SELECT = `
  ai.*,
  COALESCE(ae.name, ai.event_name_snapshot) AS event_name,
  ae.event_order,
  ae.event_start_at,
  ae.event_end_at,
  uploader.name AS uploader_name,
  uploader.email AS uploader_email,
  deleter.name AS deleted_by_name,
  deleter.email AS deleted_by_email
`;

function withAttendanceImportRetention(record: AttendanceImportRecord) {
  if (!record.deleted_at) {
    return {
      ...record,
      purge_after: null,
      days_remaining: null,
    };
  }

  const deletedAt = new Date(record.deleted_at);
  const purgeAt = new Date(
    deletedAt.getTime() + ATTENDANCE_IMPORT_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  );
  const remainingMs = purgeAt.getTime() - Date.now();

  return {
    ...record,
    purge_after: purgeAt.toISOString(),
    days_remaining: Math.max(
      0,
      Math.ceil(remainingMs / (24 * 60 * 60 * 1000)),
    ),
  };
}

function isNumericDateCandidate(value: string) {
  return /^\d+(?:\.\d+)?$/.test(value.trim());
}

const PHILIPPINE_UTC_OFFSET_MS = 8 * 60 * 60 * 1000;

function parseExcelSerialDate(value: string) {
  const serial = Number(value);
  if (!Number.isFinite(serial) || serial <= 0 || serial > 100000) return null;

  const wholeDays = Math.floor(serial);
  const timeFraction = serial - wholeDays;
  const milliseconds = Math.round(
    (wholeDays - 25569) * 86400000 + timeFraction * 86400000,
  );
  // Excel serial dates are local wall-clock values, not UTC timestamps.
  const date = new Date(milliseconds - PHILIPPINE_UTC_OFFSET_MS);

  return Number.isNaN(date.getTime()) ? null : date;
}

function createEmptyDetectedAttendanceEvent(): AttendanceDetectedEventMetadata {
  return {
    eventName: null,
    eventStartAt: null,
    eventEndAt: null,
    schoolYearLabel: null,
    mergeCandidates: [],
  };
}

function getAttendanceMetadataKey(value: unknown): AttendanceMetadataKey | "" {
  const normalizedValue = normalizeHeader(value).replace(/[.:]+$/, "");

  for (const [key, aliases] of Object.entries(
    ATTENDANCE_METADATA_ALIASES,
  ) as [AttendanceMetadataKey, readonly string[]][]) {
    if (
      aliases.some(
        (alias) => normalizeHeader(alias).replace(/[.:]+$/, "") === normalizedValue,
      )
    ) {
      return key;
    }
  }

  return "";
}

function setDetectedAttendanceEventValue(
  metadata: AttendanceDetectedEventMetadata,
  key: AttendanceMetadataKey,
  value: unknown,
) {
  if (metadata[key] || !cleanText(value)) return;

  if (key === "eventStartAt" || key === "eventEndAt") {
    const normalized = normalizeOptionalTimestamp(
      value,
      key === "eventStartAt" ? "Event start at" : "Event end at",
    );

    if (!normalized.error && normalized.value) {
      metadata[key] = normalized.value;
    }
    return;
  }

  metadata[key] = cleanText(value);
}

function mergeDetectedAttendanceEvents(
  primary: AttendanceDetectedEventMetadata,
  fallback: AttendanceDetectedEventMetadata,
): AttendanceDetectedEventMetadata {
  return {
    eventName: primary.eventName || fallback.eventName,
    eventStartAt: primary.eventStartAt || fallback.eventStartAt,
    eventEndAt: primary.eventEndAt || fallback.eventEndAt,
    schoolYearLabel: primary.schoolYearLabel || fallback.schoolYearLabel,
    mergeCandidates: primary.mergeCandidates?.length
      ? primary.mergeCandidates
      : fallback.mergeCandidates ?? [],
  };
}

function getDetectedAttendanceEventFromRows(
  rows: ParsedAttendanceRow[],
): AttendanceDetectedEventMetadata {
  const metadata = createEmptyDetectedAttendanceEvent();
  const metadataRow =
    rows.find(
      (row) =>
        row.errors.length === 0 &&
        (row.eventName || row.eventStartAt || row.eventEndAt),
    ) ?? rows.find((row) => row.eventName || row.eventStartAt || row.eventEndAt);

  if (!metadataRow) return metadata;

  metadata.eventName = cleanOptionalText(metadataRow.eventName);
  metadata.eventStartAt = cleanOptionalText(metadataRow.eventStartAt);
  metadata.eventEndAt = cleanOptionalText(metadataRow.eventEndAt);
  return metadata;
}

function findAttendanceStudentHeaderRowIndex(rows: unknown[][]) {
  return rows.findIndex((row) => {
    const headers = row.map(normalizeHeader).filter(Boolean);
    return hasAttendanceStudentHeaders(headers);
  });
}

function detectAttendanceWorksheetMetadata(
  rows: unknown[][],
  studentHeaderRowIndex: number,
) {
  const metadata = createEmptyDetectedAttendanceEvent();
  const metadataRowCount =
    studentHeaderRowIndex >= 0
      ? studentHeaderRowIndex
      : Math.min(rows.length, 80);

  for (let rowIndex = 0; rowIndex < metadataRowCount; rowIndex += 1) {
    const row = rows[rowIndex] ?? [];
    const nextRow = rows[rowIndex + 1] ?? [];
    const rowKeys = row.map(getAttendanceMetadataKey);

    row.forEach((cell, cellIndex) => {
      const cellText = cleanText(cell);
      const keyValueMatch = cellText.match(/^([^:=]+?)\s*[:=]\s*(.+)$/);

      if (keyValueMatch) {
        const inlineKey = getAttendanceMetadataKey(keyValueMatch[1]);
        if (inlineKey) {
          setDetectedAttendanceEventValue(
            metadata,
            inlineKey,
            keyValueMatch[2],
          );
          return;
        }
      }

      const key = rowKeys[cellIndex];
      if (!key) return;

      const adjacentValue = row[cellIndex + 1];
      if (
        cleanText(adjacentValue) &&
        !getAttendanceMetadataKey(adjacentValue)
      ) {
        setDetectedAttendanceEventValue(metadata, key, adjacentValue);
      }
    });

    rowKeys.forEach((key, cellIndex) => {
      if (!key) return;

      const valueBelow = nextRow[cellIndex];
      if (cleanText(valueBelow) && !getAttendanceMetadataKey(valueBelow)) {
        setDetectedAttendanceEventValue(metadata, key, valueBelow);
      }
    });
  }

  return metadata;
}

function getFileNameWithoutExtension(fileName: string) {
  const extension = path.extname(fileName || "");
  return path.basename(fileName || "", extension).trim();
}

function getFileExtension(fileName: string) {
  return path.extname(fileName || "").toLowerCase();
}

function ensureSupportedFile(fileName: string) {
  const extension = getFileExtension(fileName);

  if (!ACCEPTED_ATTENDANCE_EXTENSIONS.includes(extension as any)) {
    throw new Error("Unsupported file. Please upload an .xlsx or .csv file.");
  }

  return extension;
}

function loadRequiredModule<T = any>(packageName: string): T {
  try {
    return require(packageName) as T;
  } catch {
    throw new Error(
      `Missing dependency "${packageName}". Please install it before using this file reader.`,
    );
  }
}

function hasAttendanceStudentHeaders(headers: string[]) {
  const hasId = headers.some(header => HEADER_ALIASES.studentId.some(alias => normalizeHeader(alias) === header));
  const hasName = headers.some(header => HEADER_ALIASES.name.some(alias => normalizeHeader(alias) === header));
  return hasId || hasName || headers.includes("barcode");
}

function getByAliases(row: RawImportRow, aliases: readonly string[]) {
  const entries = Object.entries(row ?? {}).map(([key, value]) => [normalizeHeader(key), value] as const);
  for (const alias of aliases) {
    const normalizedAlias = normalizeHeader(alias);
    for (const [key, value] of entries) {
      if (key === normalizedAlias && cleanText(value) !== "") return value;
    }
  }
  return "";
}

function parseOptionalAbsences(value: unknown) {
  const text = cleanText(value).toLowerCase();
  if (!text) return 0;

  const normalizedText = text.replace(/,/g, "").replace(/\s+/g, " ").trim();
  const rangedAbsenceMatch = normalizedText.match(
    /^(\d+)\s*(?:absences?\s*)?(?:\+|plus|or more(?: absences?)?|and above(?: absences?)?|or above(?: absences?)?|and up(?: absences?)?|or higher(?: absences?)?|and higher(?: absences?)?)$/,
  );

  if (rangedAbsenceMatch) {
    const rangedValue = Number(rangedAbsenceMatch[1]);
    return Number.isInteger(rangedValue) && rangedValue >= 0
      ? rangedValue
      : null;
  }

  const parsed = Number(normalizedText);
  if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed))
    return null;

  return parsed;
}

function normalizeImportRows(
  rows: RawImportRow[] | ParsedAttendanceRow[],
): ParsedAttendanceRow[] {
  return rows.map((inputRow, index) => {
    const source = (inputRow as ParsedAttendanceRow).raw ?? inputRow;
    const payload = parseScannerBarcodePayload(getByAliases(source, ["barcode", "name"]));
    const payloadFields = Object.entries(payload ?? {}).filter(([, value]) => cleanText(value));
    const payloadHeaders = new Set(payloadFields.map(([key]) => normalizeHeader(key)));
    const raw = payload ? { ...Object.fromEntries(Object.entries(source).filter(([key]) => !payloadHeaders.has(normalizeHeader(key)))), ...Object.fromEntries(payloadFields) } : source;
    const rowNumber = Number(
      (inputRow as ParsedAttendanceRow).rowNumber ??
        (raw as Record<string, unknown>).__rowNumber ??
        index + 2,
    );

    const eventName = cleanText(
      (inputRow as ParsedAttendanceRow).eventName ??
        getByAliases(raw, HEADER_ALIASES.eventName),
    );
    const eventStartAtInput =
      (inputRow as ParsedAttendanceRow).eventStartAt ??
      getByAliases(raw, HEADER_ALIASES.eventStartAt);
    const eventEndAtInput =
      (inputRow as ParsedAttendanceRow).eventEndAt ??
      getByAliases(raw, HEADER_ALIASES.eventEndAt);
    const scannedAtInput =
      (inputRow as ParsedAttendanceRow).scannedAt ??
      getByAliases(raw, HEADER_ALIASES.scannedAt);
    const studentId = cleanText(
      (inputRow as ParsedAttendanceRow).masterlist_original?.studentId ?? (inputRow as ParsedAttendanceRow).studentId ??
        getByAliases(raw, HEADER_ALIASES.studentId),
    );
    const name = cleanText(
      (inputRow as ParsedAttendanceRow).masterlist_original?.name ?? (inputRow as ParsedAttendanceRow).name ??
        getByAliases(raw, HEADER_ALIASES.name),
    );
    const yearLevel = cleanText(
      (inputRow as ParsedAttendanceRow).yearLevel ??
        getByAliases(raw, HEADER_ALIASES.yearLevel),
    );
    const college = cleanText(
      (inputRow as ParsedAttendanceRow).college ??
        getByAliases(raw, HEADER_ALIASES.college),
    );
    const program = cleanText(
      (inputRow as ParsedAttendanceRow).program ??
        getByAliases(raw, HEADER_ALIASES.program),
    );
    const institution = cleanText(
      (inputRow as ParsedAttendanceRow).institution ??
        getByAliases(raw, HEADER_ALIASES.institution),
    );
    const remarks = cleanText(
      (inputRow as ParsedAttendanceRow).remarks ??
        getByAliases(raw, HEADER_ALIASES.remarks),
    );
    const absencesInput =
      (inputRow as ParsedAttendanceRow).noOfAbsences ??
      getByAliases(raw, HEADER_ALIASES.noOfAbsences);
    const noOfAbsences = parseOptionalAbsences(absencesInput);
    const eventStartAt = normalizeOptionalTimestamp(
      eventStartAtInput,
      "Event start at",
    );
    const eventEndAt = normalizeOptionalTimestamp(
      eventEndAtInput,
      "Event end at",
    );
    const scannedAt = normalizeOptionalTimestamp(scannedAtInput, "Scanned at");

    const errors: string[] = [];
    const previousWarnings = (inputRow as ParsedAttendanceRow).warnings;
    const warnings: string[] = Array.isArray(previousWarnings) ? previousWarnings.filter((warning): warning is string => typeof warning === "string") : [];
    if ((!normalizeStudentNumberKey(studentId) || isPlaceholderStudentNumber(studentId)) && !name)
      errors.push("A usable Student ID or Name is required.");
    const hasAbsencesColumn = Object.keys(raw).some(key => HEADER_ALIASES.noOfAbsences.some(alias => normalizeHeader(alias) === normalizeHeader(key)));
    if (noOfAbsences === null || (hasAbsencesColumn && !cleanText(absencesInput)))
      warnings.push("No. of Absences was not a whole number; using 0.");
    if (eventStartAt.error) errors.push(eventStartAt.error);
    if (eventEndAt.error) errors.push(eventEndAt.error);
    if (scannedAt.error) warnings.push(`${scannedAt.error} Attendance retained without a scan timestamp.`);
    if (
      eventStartAt.value &&
      eventEndAt.value &&
      new Date(eventEndAt.value).getTime() <
        new Date(eventStartAt.value).getTime()
    ) {
      errors.push("Event end at must be after event start at.");
    }

    return {
      rowNumber,
      eventName,
      eventStartAt: eventStartAt.value ?? undefined,
      eventEndAt: eventEndAt.value ?? undefined,
      scannedAt: scannedAt.value,
      studentId,
      name,
      yearLevel,
      college,
      program,
      institution,
      noOfAbsences: noOfAbsences ?? 0,
      remarks,
      errors,
      warnings: [...new Set(warnings)],
      raw,
      ...((inputRow as ParsedAttendanceRow).masterlist_original ? { masterlist_original: (inputRow as ParsedAttendanceRow).masterlist_original } : {}),
    };
  });
}

function buildPreview(
  fileName: string,
  fileType: string,
  rawRows: RawImportRow[] | ParsedAttendanceRow[],
  detectedEvent: AttendanceDetectedEventMetadata =
    createEmptyDetectedAttendanceEvent(),
): AttendancePreviewResult {
  const rows = normalizeImportRows(rawRows);
  const rowsValid = rows.filter((row) => row.errors.length === 0).length;
  const rowsInvalid = rows.length - rowsValid;
  const rowDetectedEvent = getDetectedAttendanceEventFromRows(rows);

  return {
    fileName,
    fileType,
    rowsTotal: rows.length,
    rowsValid,
    rowsInvalid,
    rows,
    detectedEvent: mergeDetectedAttendanceEvents(
      detectedEvent,
      rowDetectedEvent,
    ),
  };
}

function getRawImportRowHeaders(rows: RawImportRow[]) {
  const headers = new Set<string>();

  rows.forEach((row) => {
    Object.keys(row ?? {}).forEach((key) => {
      const header = normalizeHeader(key);
      if (header) headers.add(header);
    });
  });

  return Array.from(headers);
}

function getAttendanceSheetPriority(sheetName: string) {
  const normalizedName = normalizeHeader(sheetName);

  if (/^raw\s*scans?$/.test(normalizedName)) return 1;
  if (/^student\s*totals?$/.test(normalizedName)) return 2;
  if (normalizedName.includes("raw") && normalizedName.includes("scan"))
    return 1;
  if (normalizedName.includes("student") && normalizedName.includes("total")) {
    return 2;
  }

  return 3;
}

function scoreAttendanceSheetRows(sheetName: string, rows: RawImportRow[]) {
  const headers = getRawImportRowHeaders(rows);

  if (!hasAttendanceStudentHeaders(headers)) return 0;

  const hasScannedAt = headers.some((header) =>
    HEADER_ALIASES.scannedAt.includes(header as any),
  );
  const hasEventName = headers.some((header) =>
    HEADER_ALIASES.eventName.includes(header as any),
  );
  const priority = getAttendanceSheetPriority(sheetName);
  const priorityScore = priority === 1 ? 30000 : priority === 2 ? 20000 : 10000;

  return (
    priorityScore +
    (hasScannedAt ? 5000 : 0) +
    (hasEventName ? 1000 : 0) +
    rows.length
  );
}

function decodeCsvBuffer(buffer: Buffer) {
  const csvBuffer =
    buffer.length >= 3 &&
    buffer[0] === 0xef &&
    buffer[1] === 0xbb &&
    buffer[2] === 0xbf
      ? buffer.subarray(3)
      : buffer;

  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(csvBuffer);
  } catch {
    return new TextDecoder("windows-1252").decode(csvBuffer);
  }
}

// Inspect ZIP central-directory metadata BEFORE passing XLSX bytes to SheetJS.
// Parser-level row limits are not enough to prevent a tiny compressed ZIP bomb
// from allocating excessive memory when decompressed.
export function validateXlsxContainer(buffer: Buffer): void {
  const invalid = () => new Error("Invalid or oversized XLSX workbook archive.");
  const minimumEnd = Math.max(0, buffer.length - 22 - 65535);
  let eocd = -1;
  for (let offset = buffer.length - 22; offset >= minimumEnd; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50 &&
        offset + 22 + buffer.readUInt16LE(offset + 20) === buffer.length) {
      eocd = offset;
      break;
    }
  }
  if (eocd < 0) throw invalid();
  const fileCount = buffer.readUInt16LE(eocd + 10);
  const directorySize = buffer.readUInt32LE(eocd + 12);
  const directoryOffset = buffer.readUInt32LE(eocd + 16);
  if (!fileCount || fileCount > 500 || directorySize === 0xffffffff ||
      directoryOffset === 0xffffffff || directoryOffset + directorySize > eocd ||
      buffer.readUInt16LE(eocd + 4) !== 0 || buffer.readUInt16LE(eocd + 6) !== 0 ||
      buffer.readUInt16LE(eocd + 8) !== fileCount) throw invalid();
  let offset = directoryOffset;
  let totalUncompressed = 0;
  for (let i = 0; i < fileCount; i += 1) {
    if (offset + 46 > eocd || buffer.readUInt32LE(offset) !== 0x02014b50) throw invalid();
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const compressed = buffer.readUInt32LE(offset + 20);
    const expanded = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    if ((flags & 1) || (method !== 0 && method !== 8) ||
        compressed === 0xffffffff || expanded === 0xffffffff ||
        expanded > 32 * 1024 * 1024 ||
        (compressed > 0 && expanded / compressed > 1000) ||
        offset + 46 + nameLength + extraLength + commentLength > eocd) throw invalid();
    const name = buffer.toString("utf8", offset + 46, offset + 46 + nameLength);
    if (!name || name.startsWith("/") || name.split("/").includes("..") || name.includes("\\")) throw invalid();
    totalUncompressed += expanded;
    if (totalUncompressed > 64 * 1024 * 1024) throw invalid();
    offset += 46 + nameLength + extraLength + commentLength;
  }
  if (offset !== directoryOffset + directorySize) throw invalid();
}

async function parseExcelFile(file: UploadedAttendanceFile) {
  const extension = getFileExtension(file.originalname);
  if (file.buffer.length > 5 * 1024 * 1024 || file.buffer.length === 0) {
    throw new Error("Uploaded files must be 5 MB or smaller.");
  }
  if (extension === ".xlsx") {
    if (!file.buffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
      throw new Error("Invalid XLSX file signature.");
    }
    validateXlsxContainer(file.buffer);
  }
  if (extension === ".csv" && (file.buffer.includes(0) || file.buffer.some((byte) => byte < 0x09 || (byte > 0x0d && byte < 0x20)))) {
    throw new Error("Invalid CSV text data.");
  }
  if (extension !== ".csv" && extension !== ".xlsx") throw new Error("Unsupported file type.");
  const XLSX = loadRequiredModule<any>("xlsx");
  const workbook =
    extension === ".csv"
      ? XLSX.read(decodeCsvBuffer(file.buffer), {
          type: "string",
          cellDates: false, cellFormula: false, cellHTML: false, sheetRows: 20001,
        })
      : XLSX.read(file.buffer, {
          type: "buffer", cellDates: false, cellFormula: false, cellHTML: false, sheetRows: 20001,
        });
  const sheetNames = workbook.SheetNames ?? [];
  if (sheetNames.length > 8) throw new Error("A workbook can contain at most 8 sheets.");
  for (const sheetName of sheetNames) {
    const sheet = workbook.Sheets[sheetName];
    if (!sheet || !sheet["!ref"]) continue;
    const reference = XLSX.utils.decode_range(sheet["!ref"]);
    if (reference.e.r - reference.s.r >= 20000 || reference.e.c - reference.s.c > 255) {
      throw new Error("A sheet can contain at most 20,000 rows and 256 columns.");
    }
  }

  if (!sheetNames.length) {
    return {
      rawRows: [] as RawImportRow[],
      detectedEvent: createEmptyDetectedAttendanceEvent(),
    };
  }

  const parsedSheets = sheetNames
    .map((sheetName: string) => {
      const worksheet = workbook.Sheets[sheetName];
      const worksheetRows = XLSX.utils.sheet_to_json(worksheet, {
        header: 1,
        defval: "",
        raw: true,
        blankrows: false,
      }) as unknown[][];
      const studentHeaderRowIndex =
        findAttendanceStudentHeaderRowIndex(worksheetRows);
      const rows = (XLSX.utils.sheet_to_json(worksheet, {
        defval: "",
        raw: false,
        blankrows: false,
        ...(studentHeaderRowIndex >= 0
          ? { range: studentHeaderRowIndex }
          : {}),
      }) as RawImportRow[]).map((row, index) => ({
        ...Object.fromEntries(Object.entries(row).filter(([key]) => !["__proto__", "constructor", "prototype"].includes(key.toLowerCase()))),
        __rowNumber: (studentHeaderRowIndex >= 0 ? studentHeaderRowIndex : 0) + index + 2,
      }));

      return {
        sheetName,
        priority: getAttendanceSheetPriority(sheetName),
        score: scoreAttendanceSheetRows(sheetName, rows),
        rows,
        detectedEvent: detectAttendanceWorksheetMetadata(
          worksheetRows,
          studentHeaderRowIndex,
        ),
      };
    })
    .filter(
      (sheet: { score: number; rows: RawImportRow[] }) =>
        sheet.score > 0 && sheet.rows.length > 0,
    )
    .sort(
      (
        left: { priority: number; score: number },
        right: { priority: number; score: number },
      ) => left.priority - right.priority || right.score - left.score,
    );

  if (!parsedSheets.length) {
    const firstSheetName = sheetNames[0];
    const worksheet = workbook.Sheets[firstSheetName];
    const worksheetRows = XLSX.utils.sheet_to_json(worksheet, {
      header: 1,
      defval: "",
      raw: true,
      blankrows: false,
    }) as unknown[][];
    const studentHeaderRowIndex =
      findAttendanceStudentHeaderRowIndex(worksheetRows);

    return {
      rawRows: (XLSX.utils.sheet_to_json(worksheet, {
        defval: "",
        raw: false,
        blankrows: false,
        ...(studentHeaderRowIndex >= 0
          ? { range: studentHeaderRowIndex }
          : {}),
      }) as RawImportRow[]).map((row, index) => ({
        ...Object.fromEntries(Object.entries(row).filter(([key]) => !["__proto__", "constructor", "prototype"].includes(key.toLowerCase()))),
        __rowNumber: (studentHeaderRowIndex >= 0 ? studentHeaderRowIndex : 0) + index + 2,
      })),
      detectedEvent: detectAttendanceWorksheetMetadata(
        worksheetRows,
        studentHeaderRowIndex,
      ),
    };
  }

  const bestPriority = parsedSheets[0].priority;
  const selectedSheets = parsedSheets.filter(
    (sheet: { priority: number }) => sheet.priority === bestPriority,
  );
  const selectedRows = selectedSheets.flatMap(
    (sheet: { rows: RawImportRow[] }) => sheet.rows,
  );
  const supplementalStudentKey = (row: ParsedAttendanceRow) => JSON.stringify([
    row.studentId.trim(), row.name.trim(), row.program ?? "", row.yearLevel ?? "", row.college ?? "",
    normalizeAttendanceEventIdentityName(row.eventName), row.eventStartAt ?? "", row.eventEndAt ?? "",
  ]);
  const normalizeSupplementalRows = (rows: RawImportRow[]) => normalizeImportRows(rows.map(row => {
    const payload = parseScannerBarcodePayload(getByAliases(row, ["barcode", "name"]));
    return payload ? { ...row, ...payload } : row;
  }));
  const selectedNormalized = normalizeSupplementalRows(selectedRows);
  const represented = new Set(selectedNormalized.map(supplementalStudentKey));
  const selectedEvents = new Map(selectedNormalized.filter(row => row.eventName).map(row => [
    JSON.stringify([row.eventName, row.eventStartAt, row.eventEndAt]), row,
  ]));
  const supplementalRows: RawImportRow[] = [];
  parsedSheets.filter((sheet: { priority: number }) => sheet.priority !== bestPriority)
    .forEach((sheet: { rows: RawImportRow[]; priority: number }) => {
      // Summary is metadata, not a scan. A StudentTotals row without an event
      // cannot add attendance to a multi-event workbook.
      if (sheet.priority !== 1 && sheet.priority !== 2) return;
      const normalizedRows = normalizeSupplementalRows(sheet.rows);
      sheet.rows.forEach((row, index) => {
        const normalized = normalizedRows[index];
        
        if (!normalized.eventName && selectedEvents.size === 1) {
          const event = [...selectedEvents.values()][0];
          normalized.eventName = event.eventName;
          normalized.eventStartAt = event.eventStartAt;
          normalized.eventEndAt = event.eventEndAt;
          row = { ...row, Event: event.eventName, "Event Start At": event.eventStartAt, "Event End At": event.eventEndAt };
        }
        const key = supplementalStudentKey(normalized);
        if (represented.has(key) && normalized.studentId && normalized.name && normalized.eventName) return;
        supplementalRows.push(row);
        represented.add(key);
      });
    });

  const combinedRows = [...selectedRows, ...supplementalRows];
  const usedRowNumbers = new Set<number>();
  let nextRowNumber = combinedRows.reduce((max, row) => Math.max(max, Number(row.__rowNumber) || 0), 1) + 1;
  for (const row of combinedRows) {
    const number = Number(row.__rowNumber);
    if (!Number.isInteger(number) || usedRowNumbers.has(number)) row.__rowNumber = nextRowNumber++;
    usedRowNumbers.add(Number(row.__rowNumber));
  }
  return {
    rawRows: combinedRows,
    detectedEvent: parsedSheets.reduce(
      (
        metadata: AttendanceDetectedEventMetadata,
        sheet: { detectedEvent: AttendanceDetectedEventMetadata },
      ) => mergeDetectedAttendanceEvents(metadata, sheet.detectedEvent),
      createEmptyDetectedAttendanceEvent(),
    ),
  };
}

function parseScannerBarcodePayload(value: unknown) {
  const text = String(value ?? "").replace(/\r/g, "").trim();
  if (!text) return null;

  const fields = new Map<string, string>();
  text.split("\n").forEach((line) => {
    const match = line.match(/^\s*([^:]+?)\s*:\s*(.*?)\s*$/);
    if (!match) return;
    fields.set(normalizeHeader(match[1]), cleanText(match[2]));
  });

  const studentId = cleanText(getByAliases(Object.fromEntries(fields), HEADER_ALIASES.studentId));
  const name = cleanText(getByAliases(Object.fromEntries(fields), HEADER_ALIASES.name));
  if (!studentId && !name) return null;

  return {
    "Student ID": studentId,
    Name: name,
    "Year Level": fields.get("year level") ?? "",
    College: fields.get("college") ?? "",
    Program: fields.get("program") ?? "",
    Institution: fields.get("institution") ?? "",
  } as RawImportRow;
}

function getScannerEventNameFromFileName(fileName: string) {
  const baseName = getFileNameWithoutExtension(fileName)
    .replace(/\(([^)]*)\)/g, (_match, contents: string) => {
      const label = contents.trim();
      if (/^(?:in|out|log[ _-]*in|log[ _-]*out|time[ _-]*in|time[ _-]*out|morning|afternoon|am|pm)$/i.test(label)) return ` ${label} `;
      return /^[A-Z]{2,6}$/.test(label) ? " " : ` ${label} `;
    })
    .replace(/\battendance\b/gi, " ")
    .replace(/\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\b/gi, " ")
    .replace(/\b20\d{2}\b/g, " ")
    .replace(/\b\d{1,2}\b/g, " ")
    .replace(/[,._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  return baseName || getFileNameWithoutExtension(fileName);
}

function transformScannerExportRows(fileName: string, rows: RawImportRow[]) {
  const headers = getRawImportRowHeaders(rows);
  const isBarcodeScannerExport =
    headers.includes("barcode");
  const isCheckInScannerExport =
    headers.includes("name") &&
    (headers.includes("check in time") || headers.includes("arrival time"));

  if (!isBarcodeScannerExport && !isCheckInScannerExport) return null;

  const transformedRows: RawImportRow[] = [];
  const scanTimes: string[] = [];

  rows.forEach((row) => {
    let payload: unknown;
    let scannedAtInput: unknown;

    if (isBarcodeScannerExport) {
      payload = getByAliases(row, ["barcode"]);
      scannedAtInput = getByAliases(row, HEADER_ALIASES.scannedAt);
    } else {
      payload = getByAliases(row, ["name"]);
      const scanDate = cleanText(
        getByAliases(row, ["check in date", "arrival date"]),
      );
      const scanTime = cleanText(
        getByAliases(row, ["check in time", "arrival time"]),
      );
      scannedAtInput = [scanDate, scanTime].filter(Boolean).join(" ");
    }

    const parsedPayload = parseScannerBarcodePayload(payload) ?? (!isBarcodeScannerExport && (cleanText(payload) || cleanText(getByAliases(row, HEADER_ALIASES.studentId))) ? {
      "Student ID": getByAliases(row, HEADER_ALIASES.studentId),
      Name: payload,
      "Year Level": getByAliases(row, HEADER_ALIASES.yearLevel),
      College: getByAliases(row, HEADER_ALIASES.college),
      Program: getByAliases(row, HEADER_ALIASES.program),
      Institution: getByAliases(row, HEADER_ALIASES.institution),
    } : null);
    if (!parsedPayload) {
      transformedRows.push({ ...row, "Scanned At": scannedAtInput ?? "" });
      return;
    }

    const scannedAt = normalizeOptionalTimestamp(scannedAtInput, "Scanned at");
    if (!scannedAt.error && scannedAt.value) scanTimes.push(scannedAt.value);

    transformedRows.push({
      ...row,
      ...Object.fromEntries(Object.entries(parsedPayload).filter(([, value]) => cleanText(value))),
      "Student ID": cleanText(getByAliases(parsedPayload, HEADER_ALIASES.studentId)) || getByAliases(row, HEADER_ALIASES.studentId),
      Name: cleanText(getByAliases(parsedPayload, HEADER_ALIASES.name)) || (isBarcodeScannerExport ? getByAliases(row, HEADER_ALIASES.name) : ""),
      __rowNumber: row.__rowNumber,
      // Use the normalized scan time, including any future-date correction.
      "Scanned At": scannedAt.value ?? scannedAtInput ?? "",
    });
  });

  const orderedTimes = scanTimes
    .map((value) => new Date(value))
    .filter((value) => !Number.isNaN(value.getTime()))
    .sort((left, right) => left.getTime() - right.getTime());
  const firstScan = orderedTimes[0] ?? null;
  const lastScan = orderedTimes[orderedTimes.length - 1] ?? null;
  const schoolYear = firstScan ? getSchoolYearRangeFromDate(firstScan) : null;

  return {
    rawRows: transformedRows,
    detectedEvent: {
      eventName: getScannerEventNameFromFileName(fileName),
      eventStartAt: firstScan?.toISOString() ?? null,
      eventEndAt: lastScan?.toISOString() ?? null,
      schoolYearLabel: schoolYear?.name ?? null,
      mergeCandidates: [],
    } satisfies AttendanceDetectedEventMetadata,
  };
}

async function parseFileToRawRows(file: UploadedAttendanceFile) {
  ensureSupportedFile(file.originalname);
  const parsed = await parseExcelFile(file);
  const transformed = transformScannerExportRows(file.originalname, parsed.rawRows);
  return transformed ? { ...transformed, detectedEvent: mergeDetectedAttendanceEvents(parsed.detectedEvent, transformed.detectedEvent) } : parsed;
}

function getParsedAttendanceRowTime(row: ParsedAttendanceRow) {
  const value = row.scannedAt;
  const time = value ? new Date(value).getTime() : 0;

  return Number.isNaN(time) ? 0 : time;
}

function getAttendanceRowMergeKey(
  row: ParsedAttendanceRow,
  input: SaveRowsInput,
) {
  // A consciously selected event wins over a name inferred from the Excel
  // rows/filename. Per-row event assignments remain authoritative only when
  // the user explicitly reviewed a multi-event workbook.
  if (row.masterlist_status === "unmatched") return `unmatched:${row.rowNumber}`;
  const eventKey = [
    input.rowEventsReviewed
      ? cleanText(row.eventId) || cleanText(row.eventName) || "no-event"
      : cleanText(input.eventId) || cleanText(input.eventName) ||
          cleanText(row.eventId) || cleanText(row.eventName) || "no-event",
    input.rowEventsReviewed ? cleanText(row.eventStartAt) : "",
    input.rowEventsReviewed ? cleanText(row.eventEndAt) : "",
  ].join("::");
  const collegeKey = cleanText(row.college) || "no-college";

  const studentKey = normalizeStudentNumberKey(row.studentId).toLowerCase();
  const base = JSON.stringify([eventKey, normalizeHeader(collegeKey), studentKey]);
  if (row.masterlist_status && row.masterlist_status !== "no_masterlist") {
    return JSON.stringify([eventKey, studentKey, row.masterlist_original ?? null]);
  }
  return isPlaceholderStudentNumber(row.studentId) || (!row.masterlist_status && !/^tc-\d{2}-[a-z]-\d{5}$/.test(studentKey))
    ? `${base}:${normalizeNameKey(row.name)}` : base;
}

type AttendanceRowMergeResult = {
  rows: ParsedAttendanceRow[];
  mergedRows: AttendanceImportReconciliation["rowsMerged"];
};

export function mergeAttendanceImportRowsByStudentAndEvent(
  rows: ParsedAttendanceRow[],
  input: SaveRowsInput,
): AttendanceRowMergeResult {
  const groupedRows = new Map<string, ParsedAttendanceRow[]>();

  rows.forEach((row) => {
    const key = getAttendanceRowMergeKey(row, input);
    groupedRows.set(key, [...(groupedRows.get(key) ?? []), row]);
  });

  const outputRows: ParsedAttendanceRow[] = [];
  const mergedRows: AttendanceImportReconciliation["rowsMerged"] = [];

  groupedRows.forEach((group, key) => {
    const names = Array.from(
      new Set(group.map((row) => cleanText(row.name)).filter(Boolean)),
    );
    const sourceRowNumbers = group
      .map((row) => row.rowNumber)
      .sort((a, b) => a - b);

    if (group.length > 1) {
      mergedRows.push({
        mergeKey: key,
        studentId: cleanText(group[0]?.studentId),
        names,
        sourceRowNumbers,
      });
    }

    let merged = { ...group[0] };
    group.slice(1).forEach((row) => {
      const currentTime = getParsedAttendanceRowTime(merged);
      const rowTime = getParsedAttendanceRowTime(row);
      const latestRow = rowTime >= currentTime ? row : merged;
      const oldestRow = latestRow === row ? merged : row;
      const remarks = Array.from(
        new Set([merged.remarks, row.remarks].map(cleanText).filter(Boolean)),
      ).join("; ");

      merged = {
        ...merged,
        eventName: latestRow.eventName || oldestRow.eventName || merged.eventName,
        eventStartAt: latestRow.eventStartAt || oldestRow.eventStartAt,
        eventEndAt: latestRow.eventEndAt || oldestRow.eventEndAt,
        scannedAt: latestRow.scannedAt || oldestRow.scannedAt || null,
        studentId: latestRow.studentId || oldestRow.studentId,
        name: latestRow.name || oldestRow.name,
        yearLevel: latestRow.yearLevel || oldestRow.yearLevel,
        college: latestRow.college || oldestRow.college,
        program: latestRow.program || oldestRow.program,
        institution: latestRow.institution || oldestRow.institution,
        noOfAbsences: Math.max(merged.noOfAbsences ?? 0, row.noOfAbsences ?? 0),
        remarks,
        raw: { ...merged.raw, ...row.raw },
        masterlist_original: latestRow.masterlist_original,
        masterlist_status: latestRow.masterlist_status,
        errors: [],
        warnings: [...new Set([...(merged.warnings ?? []), ...(row.warnings ?? [])])],
      };
    });

    outputRows.push(merged);
  });

  return { rows: outputRows, mergedRows };
}

function createValidationError(message: string, statusCode = 400) {
  const error = new Error(message);
  (error as any).statusCode = statusCode;
  (error as any).expose = true;
  return error;
}

function parseAttendanceDateTime(text: string) {
  // ISO timestamps with Z/offsets and Unix epochs already represent an instant.
  // CSV, spreadsheet and datetime-local values without a timezone are Manila time.
  const isoLocal = text.match(
    /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?))?$/,
  );
  if (isoLocal) {
    return new Date(`${isoLocal[1]}T${isoLocal[2] ?? "00:00"}+08:00`);
  }

  const dayFirst = text.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})(.*)$/);
  if (dayFirst && Number(dayFirst[1]) > 12) {
    const day = Number(dayFirst[1]), month = Number(dayFirst[2]), year = Number(dayFirst[3]);
    const date = new Date(Date.UTC(year, month - 1, day));
    if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day || month < 1 || month > 12) return new Date(NaN);
    text = `${month}/${day}/${year}${dayFirst[4]}`;
  }
  const parsed = new Date(text);
  if (Number.isNaN(parsed.getTime())) return parsed;
  if (/(?:Z|[+-]\d{2}:?\d{2}|\bUTC|\bGMT)$/i.test(text)) return parsed;

  // Preserve the wall-clock fields for common CSV dates such as
  // "10/21/2026 2:30 PM", regardless of the server's configured timezone.
  return new Date(
    Date.UTC(
      parsed.getFullYear(), parsed.getMonth(), parsed.getDate(),
      parsed.getHours(), parsed.getMinutes(), parsed.getSeconds(),
      parsed.getMilliseconds(),
    ) - PHILIPPINE_UTC_OFFSET_MS,
  );
}

export function normalizeOptionalTimestamp(value: unknown, label = "Date and time") {
  const text = cleanText(value);
  if (!text) return { value: null as string | null, error: "" };

  const numericValue = isNumericDateCandidate(text) ? Number(text) : NaN;
  const unixDate = Number.isFinite(numericValue) && numericValue >= 1_000_000_000
    ? new Date(numericValue >= 100_000_000_000 ? numericValue : numericValue * 1000)
    : null;
  const serialDate = !unixDate && isNumericDateCandidate(text)
    ? parseExcelSerialDate(text)
    : null;
  const date = unixDate ?? serialDate ?? parseAttendanceDateTime(text);

  if (Number.isNaN(date.getTime())) {
    return {
      value: null as string | null,
      error: `${label} must be a valid date and time.`,
    };
  }

  // Future scan times should not invalidate attendance. Save them at the
  // current time instead, while leaving historical timestamps unchanged.
  const timestamp = label === "Scanned at" && date.getTime() > Date.now()
    ? new Date()
    : date;

  return { value: timestamp.toISOString(), error: "" };
}

function normalizeOptionalPositiveInteger(value: unknown, label = "Order") {
  const text = cleanText(value);
  if (!text) return { value: null as number | null, error: "" };

  const parsedValue = Number(text);
  if (!Number.isInteger(parsedValue) || parsedValue < 1) {
    return {
      value: null as number | null,
      error: `${label} must be a positive whole number.`,
    };
  }

  return { value: parsedValue, error: "" };
}

function getEventInput(
  input: AttendanceEventInput | SaveRowsInput | RawImportRow,
) {
  const eventStartAt = normalizeOptionalTimestamp(
    (input as AttendanceEventInput).eventStartAt ??
      (input as AttendanceEventInput).event_start_at ??
      (input as AttendanceEventInput).eventDate ??
      (input as AttendanceEventInput).event_date,
    "Event start at",
  );
  const eventEndAt = normalizeOptionalTimestamp(
    (input as AttendanceEventInput).eventEndAt ??
      (input as AttendanceEventInput).event_end_at,
    "Event end at",
  );
  const eventOrder = normalizeOptionalPositiveInteger(
    (input as AttendanceEventInput).eventOrder ??
      (input as AttendanceEventInput).event_order,
    "Event order",
  );

  if (eventStartAt.error) throw createValidationError(eventStartAt.error);
  if (eventEndAt.error) throw createValidationError(eventEndAt.error);
  if (eventOrder.error) throw createValidationError(eventOrder.error);
  if (
    eventStartAt.value &&
    eventEndAt.value &&
    new Date(eventEndAt.value).getTime() <
      new Date(eventStartAt.value).getTime()
  ) {
    throw createValidationError("Event end at must be after event start at.");
  }

  return {
    id: cleanText((input as SaveRowsInput).eventId),
    schoolYearId: cleanText(
      (input as AttendanceEventInput).schoolYearId ??
        (input as AttendanceEventInput).school_year_id,
    ),
    name: cleanText(
      (input as AttendanceEventInput).name ||
        (input as AttendanceEventInput).eventName,
    ),
    eventStartAt: eventStartAt.value,
    eventEndAt: eventEndAt.value,
    description: cleanOptionalText(
      (input as AttendanceEventInput).description ??
        (input as AttendanceEventInput).eventDescription,
    ),
    eventOrder: eventOrder.value,
  };
}

function getSchoolYearRangeFromDate(value: Date = new Date()) {
  const year = value.getFullYear();
  const month = value.getMonth() + 1;
  const startYear = month >= 6 ? year : year - 1;
  const endYear = startYear + 1;

  return {
    name: `${startYear}-${endYear}`,
    startsAt: `${startYear}-06-01`,
    endsAt: `${endYear}-05-31`,
  };
}

function getFirstValidSchoolYearDate(values: unknown[]) {
  for (const value of values) {
    const text = cleanText(value);
    if (!text) continue;

    const date = new Date(text);
    if (!Number.isNaN(date.getTime())) return date;
  }

  return new Date();
}

async function ensureSchoolYearForDate(
  client: PoolClient,
  values: unknown[] = [],
) {
  const range = getSchoolYearRangeFromDate(getFirstValidSchoolYearDate(values));
  const existing = await client.query<SchoolYearRecord>(
    `
      SELECT *
      FROM school_years
      WHERE name = $1
      ORDER BY is_active DESC, semester ASC
    `,
    [range.name],
  );

  if (existing.rows.length === 1) return existing.rows[0];
  if (existing.rows.length > 1) {
    const active = existing.rows.find((row) => row.is_active);
    if (active) return active;
    throw createValidationError(
      "Active school year / semester is required when multiple semesters exist.",
    );
  }

  const result = await client.query<SchoolYearRecord>(
    `
      INSERT INTO school_years (name, semester, starts_at, ends_at)
      VALUES ($1, 'first_semester', $2, $3)
      ON CONFLICT (name, semester)
      DO UPDATE SET
        starts_at = EXCLUDED.starts_at,
        ends_at = EXCLUDED.ends_at,
        updated_at = NOW()
      RETURNING *
    `,
    [range.name, range.startsAt, range.endsAt],
  );

  return result.rows[0];
}

async function resolveSchoolYearId(
  client: PoolClient,
  requestedSchoolYearId: unknown,
  dateValues: unknown[] = [],
) {
  const cleanSchoolYearId = cleanText(requestedSchoolYearId);

  if (cleanSchoolYearId) {
    const result = await client.query<SchoolYearRecord>(
      `
        SELECT *
        FROM school_years
        WHERE id = $1
        LIMIT 1
      `,
      [cleanSchoolYearId],
    );

    if (!result.rows[0]) {
      throw createValidationError("School year not found.", 404);
    }

    return result.rows[0].id;
  }

  return (await ensureSchoolYearForDate(client, dateValues)).id;
}

function normalizeAttendanceMetadataIdentity(value: unknown) {
  return cleanText(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function getSchoolYearMetadataLabels(schoolYear: SchoolYearRecord) {
  const semesterLabel =
    schoolYear.semester === "second_semester"
      ? "Second Semester"
      : "First Semester";

  return [
    schoolYear.id,
    schoolYear.name,
    `${schoolYear.name} / ${semesterLabel}`,
    `${schoolYear.name} ${semesterLabel}`,
  ];
}

async function findSchoolYearIdFromAttendanceMetadata(value: unknown) {
  const label = cleanText(value);
  if (!label) return "";

  const result = await query<SchoolYearRecord>(
    `
      SELECT *
      FROM school_years
      ORDER BY is_active DESC, starts_at DESC, semester ASC
    `,
  );
  const normalizedLabel = normalizeAttendanceMetadataIdentity(label);
  const exactMatch = result.rows.find((schoolYear) =>
    getSchoolYearMetadataLabels(schoolYear).some(
      (candidate) =>
        normalizeAttendanceMetadataIdentity(candidate) === normalizedLabel,
    ),
  );

  if (exactMatch) return exactMatch.id;

  const years = label.match(/\d{4}/g) ?? [];
  if (!years.length) return "";

  const requestedSemester = normalizedLabel.includes("second")
    ? "second_semester"
    : normalizedLabel.includes("first")
      ? "first_semester"
      : "";
  const yearMatches = result.rows.filter((schoolYear) => {
    const normalizedName = schoolYear.name.toLowerCase();
    return (
      years.every((year) => normalizedName.includes(year)) &&
      (!requestedSemester || schoolYear.semester === requestedSemester)
    );
  });

  return yearMatches.length === 1 ? yearMatches[0].id : "";
}

async function getNextAttendanceEventOrder(
  client: PoolClient,
  schoolYearId: string | null,
) {
  const result = await client.query<{ next_order: number }>(
    `
      SELECT COALESCE(MAX(event_order), 0) + 1 AS next_order
      FROM attendance_events
      WHERE school_year_id IS NOT DISTINCT FROM $1
    `,
    [schoolYearId],
  );

  return Number(result.rows[0]?.next_order ?? 1);
}

async function getAttendanceEventCount(
  client: PoolClient,
  schoolYearId: string | null,
) {
  const result = await client.query<{ total: string | number }>(
    `
      SELECT COUNT(*) AS total
      FROM attendance_events
      WHERE school_year_id IS NOT DISTINCT FROM $1
    `,
    [schoolYearId],
  );

  return Number(result.rows[0]?.total ?? 0);
}

async function shiftAttendanceEventOrderForInsert(
  client: PoolClient,
  schoolYearId: string | null,
  eventOrder: number,
) {
  await client.query(
    `
      UPDATE attendance_events
      SET event_order = COALESCE(event_order, 0) + 1,
          updated_at = NOW()
      WHERE school_year_id IS NOT DISTINCT FROM $1
        AND event_order >= $2
    `,
    [schoolYearId, eventOrder],
  );
}

async function moveAttendanceEventOrder(
  client: PoolClient,
  props: {
    eventId: string;
    schoolYearId: string | null;
    currentOrder: number | null;
    nextOrder: number;
  },
) {
  const currentOrder = Number(props.currentOrder ?? 0);

  if (currentOrder > 0 && props.nextOrder < currentOrder) {
    await client.query(
      `
        UPDATE attendance_events
        SET event_order = COALESCE(event_order, 0) + 1,
            updated_at = NOW()
        WHERE school_year_id IS NOT DISTINCT FROM $1
          AND id <> $2
          AND event_order >= $3
          AND event_order < $4
      `,
      [props.schoolYearId, props.eventId, props.nextOrder, currentOrder],
    );
    return;
  }

  if (currentOrder > 0 && props.nextOrder > currentOrder) {
    await client.query(
      `
        UPDATE attendance_events
        SET event_order = GREATEST(1, COALESCE(event_order, 1) - 1),
            updated_at = NOW()
        WHERE school_year_id IS NOT DISTINCT FROM $1
          AND id <> $2
          AND event_order > $3
          AND event_order <= $4
      `,
      [props.schoolYearId, props.eventId, currentOrder, props.nextOrder],
    );
  }
}

async function resequenceAttendanceEvents(
  client: PoolClient,
  schoolYearId: string | null,
) {
  await client.query(
    `
      WITH ordered_events AS (
        SELECT
          id,
          ROW_NUMBER() OVER (
            ORDER BY
              event_order ASC NULLS LAST,
              COALESCE(event_start_at, event_end_at, created_at) ASC,
              created_at ASC,
              id ASC
          ) AS next_order
        FROM attendance_events
        WHERE school_year_id IS NOT DISTINCT FROM $1
      )
      UPDATE attendance_events event
      SET event_order = ordered_events.next_order,
          updated_at = NOW()
      FROM ordered_events
      WHERE event.id = ordered_events.id
    `,
    [schoolYearId],
  );
}

function getManualAttendanceEventInput(input: RawImportRow) {
  const eventInput = input as Record<string, unknown>;

  return {
    schoolYearId: cleanText(
      eventInput.schoolYearId ?? eventInput.school_year_id,
    ),
    eventId: cleanText(eventInput.eventId ?? eventInput.event_id),
    eventName: cleanText(eventInput.eventName ?? eventInput.event_name),
    eventStartAt:
      eventInput.eventStartAt ??
      eventInput.event_start_at ??
      eventInput.eventDate ??
      eventInput.event_date,
    eventEndAt: eventInput.eventEndAt ?? eventInput.event_end_at,
    eventDescription:
      eventInput.eventDescription ??
      eventInput.event_description ??
      eventInput.description,
  };
}

async function getAttendanceEventById(client: PoolClient, id: string) {
  const result = await client.query<AttendanceEventRecord>(
    `
      SELECT
        e.*,
        COUNT(DISTINCT ar.student_id)::INT AS attendees_count,
        COALESCE(exemptions.items, '[]'::jsonb) AS exempted_colleges,
        COALESCE(year_exemptions.items, '[]'::jsonb) AS exempted_year_levels
      FROM attendance_events e
      LEFT JOIN attendance_records ar ON ar.event_id = e.id AND ar.deleted_at IS NULL
      LEFT JOIN LATERAL (
        SELECT JSONB_AGG(JSONB_BUILD_OBJECT(
          'id', x.id,
          'college_key', x.college_key,
          'college_label', x.college_label
        ) ORDER BY x.college_label) AS items
        FROM attendance_event_college_exemptions x
        WHERE x.event_id = e.id
      ) exemptions ON TRUE
      LEFT JOIN LATERAL (
        SELECT JSONB_AGG(JSONB_BUILD_OBJECT(
          'id', x.id,
          'year_level_key', x.year_level_key,
          'year_level_label', x.year_level_label,
          'college_key', x.college_key,
          'college_label', x.college_label
        ) ORDER BY x.year_level_key, x.college_label NULLS FIRST) AS items
        FROM attendance_event_year_level_exemptions x
        WHERE x.event_id = e.id
      ) year_exemptions ON TRUE
      WHERE e.id = $1
      GROUP BY e.id, exemptions.items, year_exemptions.items
      LIMIT 1
    `,
    [id],
  );

  return result.rows[0] ?? null;
}

function toAttendanceEventMergeCandidate(
  event: AttendanceEventRecord,
  match: ReturnType<typeof scoreAttendanceEventIdentity>,
): AttendanceEventMergeCandidate {
  return {
    source: "existing",
    eventId: event.id,
    batchFileIndex: null,
    eventName: event.name,
    eventStartAt: event.event_start_at,
    eventEndAt: event.event_end_at,
    attendeesCount: Number(event.attendees_count ?? 0),
    score: match.score,
    confidence: match.confidence,
    reasons: match.reasons,
  };
}

function haveConflictingMasterlistEventSchedules(
  incoming: { name?: string | null; startAt?: string | Date | null; endAt?: string | Date | null },
  existing: { name?: string | null; startAt?: string | Date | null; endAt?: string | Date | null },
) {
  if (haveConflictingAttendanceEventDates(incoming, existing) ||
      haveConflictingAttendanceEventSessions(incoming.name, existing.name)) return true;
  const time = (value: string | Date | null | undefined) => value instanceof Date ? value.getTime() : value ? new Date(value).getTime() : NaN;
  const a = time(incoming.startAt), b = time(existing.startAt);
  const ae = time(incoming.endAt), be = time(existing.endAt);
  const day = (value: number) => new Date(value + PHILIPPINE_UTC_OFFSET_MS).toISOString().slice(0, 10);
  if (Number.isFinite(a) && Number.isFinite(b)) {
    if (day(a) !== day(b)) return true;
    if (Number.isFinite(ae) && Number.isFinite(be) && (ae < b || be < a)) return true;
  }
  return false;
}

async function rankAttendanceEventCandidates(props: {
  metadata: AttendanceDetectedEventMetadata;
  schoolYearId?: string;
  client?: PoolClient;
}) {
  const incomingName = cleanText(props.metadata.eventName);
  if (!incomingName || !props.schoolYearId) {
    return [] as AttendanceEventMergeCandidate[];
  }

  const scopeResult = props.client
    ? await props.client.query<{ active: boolean }>(`SELECT ${hasMasterlistScopeSql("$1::uuid")} AS active`, [props.schoolYearId])
    : await query<{ active: boolean }>(`SELECT ${hasMasterlistScopeSql("$1::uuid")} AS active`, [props.schoolYearId]);
  const masterlistScoped = scopeResult.rows[0]?.active === true;
  const values: unknown[] = [props.schoolYearId];
  const conditions: string[] = ["e.school_year_id = $1"];

  const sql = `
    SELECT
      e.*,
      COUNT(DISTINCT ar.student_id)::INT AS attendees_count
    FROM attendance_events e
    LEFT JOIN attendance_records ar
      ON ar.event_id = e.id
     AND ar.deleted_at IS NULL
    ${conditions.length ? `WHERE ${conditions.join(" AND ")}` : ""}
    GROUP BY e.id
    ORDER BY e.event_order ASC NULLS LAST, e.created_at DESC
  `;
  const result = props.client
    ? await props.client.query<AttendanceEventRecord>(sql, values)
    : await query<AttendanceEventRecord>(sql, values);

  return result.rows
    .filter(
      (event) =>
        !isProtectedSoeSessionMergeConflict(
          props.metadata.eventName,
          event.name,
        ),
    )
    .map((event) => ({
      event,
      match: scoreAttendanceEventIdentity(
        {
          name: props.metadata.eventName,
          startAt: props.metadata.eventStartAt,
          endAt: props.metadata.eventEndAt,
        },
        {
          name: event.name,
          startAt: event.event_start_at,
          endAt: event.event_end_at,
        },
      ),
    }))
    .filter(({ event, match }) => match.score >= 0.58 && !(masterlistScoped ? haveConflictingMasterlistEventSchedules : haveConflictingAttendanceEventDates)(
      { name: incomingName, startAt: props.metadata.eventStartAt, endAt: props.metadata.eventEndAt },
      { name: event.name, startAt: event.event_start_at, endAt: event.event_end_at },
    ))
    .sort((left, right) => right.match.score - left.match.score)
    .slice(0, 5)
    .map(({ event, match }) => toAttendanceEventMergeCandidate(event, match));
}

async function findOrCreateAttendanceEvent(
  client: PoolClient,
  input: AttendanceEventInput | SaveRowsInput | RawImportRow,
  fallbackName = "",
) {
  const eventInput = getEventInput(input);

  if (eventInput.id) {
    const event = await getAttendanceEventById(client, eventInput.id);
    if (!event) throw createValidationError("Attendance event not found.", 404);
    if (eventInput.schoolYearId && event.school_year_id !== eventInput.schoolYearId) throw createValidationError("Attendance event belongs to a different school year.");
    return event;
  }

  const name = eventInput.name || cleanText(fallbackName);
  if (!name) return null;

  const schoolYearId = await resolveSchoolYearId(
    client,
    eventInput.schoolYearId,
    [eventInput.eventStartAt, eventInput.eventEndAt],
  );
  const forceCreateEvent = Boolean((input as SaveRowsInput).forceCreateEvent);

  const existingResult = await client.query<AttendanceEventRecord>(
    `
      SELECT
        e.*,
        COUNT(DISTINCT ar.student_id)::INT AS attendees_count
      FROM attendance_events e
      LEFT JOIN attendance_records ar ON ar.event_id = e.id AND ar.deleted_at IS NULL
      WHERE e.school_year_id = $1
      GROUP BY e.id
      ORDER BY e.created_at DESC
    `,
    [schoolYearId],
  );

  const incomingIdentityName = normalizeAttendanceEventIdentityName(name);
  const rankedExistingEvents = existingResult.rows
    .filter((event) => !isProtectedSoeSessionMergeConflict(name, event.name))
    .map((event) => ({
      event,
      match: scoreAttendanceEventIdentity(
        {
          name,
          startAt: eventInput.eventStartAt,
          endAt: eventInput.eventEndAt,
        },
        {
          name: event.name,
          startAt: event.event_start_at,
          endAt: event.event_end_at,
        },
      ),
    }))
    .sort((left, right) => right.match.score - left.match.score);
  const masterlistScoped = (await client.query<{ active: boolean }>(`SELECT ${hasMasterlistScopeSql("$1::uuid")} AS active`, [schoolYearId])).rows[0]?.active === true;
  const exactEvents = rankedExistingEvents.filter(({ event }) =>
    normalizeAttendanceEventIdentityName(event.name) === incomingIdentityName &&
    !haveConflictingMasterlistEventSchedules(
      { name, startAt: eventInput.eventStartAt, endAt: eventInput.eventEndAt },
      { name: event.name, startAt: event.event_start_at, endAt: event.event_end_at },
    ));
  if (masterlistScoped && exactEvents.length > 1) {
    throw createValidationError(`Multiple existing events match "${name}". Select the exact event before saving.`, 409);
  }
  if (masterlistScoped && exactEvents.length === 1) return exactEvents[0].event;
  const eligibleEvents = forceCreateEvent ? [] : rankedExistingEvents.filter(({ event, match }) =>
    !(masterlistScoped ? haveConflictingMasterlistEventSchedules : haveConflictingAttendanceEventDates)(
      { name, startAt: eventInput.eventStartAt, endAt: eventInput.eventEndAt },
      { name: event.name, startAt: event.event_start_at, endAt: event.event_end_at },
    ) && (normalizeAttendanceEventIdentityName(event.name) === incomingIdentityName || (!masterlistScoped && match.score >= 0.94)),
  );
  if (eligibleEvents.length > 1 && eligibleEvents[0].match.score - eligibleEvents[1].match.score < 0.05) {
    throw createValidationError(`Multiple existing events match "${name}". Select the exact event before saving.`, 409);
  }
  const existingEvent = eligibleEvents[0]?.event ?? null;

  if (existingEvent) return existingEvent;

  const createdResult = await client.query<AttendanceEventRecord>(
    `
      INSERT INTO attendance_events (
        school_year_id,
        name,
        event_start_at,
        event_end_at,
        description,
        event_order
      )
      VALUES ($1, $2, $3, $4, $5, $6)
      RETURNING *, 0::INT AS attendees_count
    `,
    [
      schoolYearId,
      name,
      eventInput.eventStartAt,
      eventInput.eventEndAt,
      eventInput.description,
      await getNextAttendanceEventOrder(client, schoolYearId),
    ],
  );

  return createdResult.rows[0];
}

async function upsertStudent(client: PoolClient, row: ParsedAttendanceRow) {
  const studentId = cleanText(row.studentId);
  if (isPlaceholderStudentNumber(studentId) || row.masterlist_status === "unmatched") return;

  if (!studentId) {
    throw createValidationError("Student ID is required.");
  }

  const updated = await client.query(
    `
      UPDATE students
      SET name = $2,
          year_level = COALESCE(NULLIF($3, ''), year_level),
          college = COALESCE(NULLIF($4, ''), college),
          program = COALESCE(NULLIF($5, ''), program),
          institution = COALESCE(NULLIF($6, ''), institution),
          updated_at = NOW()
      WHERE id = (
        SELECT id
        FROM students
        WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1))
        ORDER BY updated_at DESC, created_at DESC, id DESC
        LIMIT 1
      )
    `,
    [
      studentId,
      row.name,
      row.yearLevel ?? "",
      row.college ?? "",
      row.program ?? "",
      row.institution ?? "",
    ],
  );

  if (updated.rowCount) return;

  await client.query(
    `
      INSERT INTO students (student_id, name, year_level, college, program, institution)
      VALUES ($1, $2, NULLIF($3, ''), NULLIF($4, ''), NULLIF($5, ''), NULLIF($6, ''))
      ON CONFLICT ((LOWER(TRIM(student_id))))
      DO UPDATE SET
        name = EXCLUDED.name,
        year_level = COALESCE(EXCLUDED.year_level, students.year_level),
        college = COALESCE(EXCLUDED.college, students.college),
        program = COALESCE(EXCLUDED.program, students.program),
        institution = COALESCE(EXCLUDED.institution, students.institution),
        updated_at = NOW()
    `,
    [
      studentId,
      row.name,
      row.yearLevel ?? "",
      row.college ?? "",
      row.program ?? "",
      row.institution ?? "",
    ],
  );
}

async function insertAttendanceRecord(
  client: PoolClient,
  importId: string | null,
  eventId: string | null,
  schoolYearId: string | null,
  row: ParsedAttendanceRow,
) {
  const normalizedId = normalizeStudentNumberKey(row.studentId);
  const matched = row.masterlist_status === "matched_by_id" || row.masterlist_status === "matched_by_partial_id" ||
    row.masterlist_status === "matched_by_name" || row.masterlist_status === "id_name_mismatch";
  const studentId = matched || row.masterlist_status === "unmatched" ? row.studentId : /^TC-\d{2}-[A-Z]-\d{5}$/.test(normalizedId) ? normalizedId : row.studentId;
  const result = await client.query<AttendanceRecord>(
    `
      INSERT INTO attendance_records (
        school_year_id,
        import_id,
        event_id,
        student_id,
        name,
        year_level,
        college,
        program,
        institution,
        no_of_absences,
        scanned_at,
        remarks,
        masterlist_original,
        masterlist_status
      )
      VALUES ($1, $2, $3, $4, $5, NULLIF($6, ''), NULLIF($7, ''), NULLIF($8, ''), NULLIF($9, ''), $10, $11::TIMESTAMPTZ, NULLIF($12, ''), $13::jsonb, $14)
      RETURNING *
    `,
    [
      schoolYearId,
      importId,
      eventId,
      studentId,
      row.name,
      row.yearLevel ?? "",
      row.college ?? "",
      row.program ?? "",
      row.institution ?? "",
      row.noOfAbsences ?? 0,
      row.scannedAt ?? null,
      row.remarks ?? "",
      row.masterlist_original ? JSON.stringify(row.masterlist_original) : null,
      row.masterlist_status ?? null,
    ],
  );

  return result.rows[0];
}

function validateAttendanceInput(input: RawImportRow, reconciledRow?: ParsedAttendanceRow) {
  const row = reconciledRow ?? buildPreview("manual-attendance", "manual", [input]).rows[0];

  if (!row || row.errors.length > 0) {
    throw createValidationError(
      row?.errors.join(" ") || "Please provide a valid attendance record.",
    );
  }

  if (!row.studentId || !row.name) throw createValidationError("Student ID and Name are required.");
  const scannedAt = normalizeOptionalTimestamp(input.scannedAt ?? getByAliases(input, HEADER_ALIASES.scannedAt), "Scanned at");
  if (scannedAt.error) throw createValidationError(scannedAt.error);
  if (parseOptionalAbsences(input.noOfAbsences ?? getByAliases(input, HEADER_ALIASES.noOfAbsences)) === null)
    throw createValidationError("No. of Absences must be a whole number.");
  const canonical = normalizeStudentNumberKey(row.studentId);
  return /^TC-\d{2}-[A-Z]-\d{5}$/.test(canonical) ? { ...row, studentId: canonical } : row;
}

const FINE_RETURNING_COLUMNS_SQL = `
  id,
  school_year_id,
  attendance_record_id,
  penalty_id,
  student_id,
  name,
  prescribed_penalty,
  status,
  created_at,
  updated_at
`;

async function findMatchingPenalty(client: PoolClient, noOfAbsences: number) {
  const penaltyResult = await client.query(
    `
      SELECT *
      FROM penalties
      WHERE no_of_absences <= $1
      ORDER BY no_of_absences DESC, id DESC
      LIMIT 1
    `,
    [noOfAbsences],
  );

  return penaltyResult.rows[0] ?? null;
}

async function syncFineForAttendanceRecord(
  client: PoolClient,
  record: AttendanceRecord,
  scopeFines = false,
) {
  const fineScope = scopeFines ? " AND school_year_id = $2::uuid" : "";
  const fineParams = scopeFines ? [record.id, record.school_year_id] : [record.id];
  if (record.masterlist_status === "unmatched" || !record.no_of_absences || record.no_of_absences <= 0) {
    await client.query(`DELETE FROM fines WHERE attendance_record_id = $1${fineScope}`, fineParams);
    return null;
  }

  const penalty = await findMatchingPenalty(client, record.no_of_absences);
  const penaltyText =
    penalty?.prescribed_penalty ?? "No prescribed penalty configured.";

  const existingFineResult = await client.query<FineRecord>(
    `SELECT * FROM fines WHERE attendance_record_id = $1${fineScope} LIMIT 1`,
    fineParams,
  );
  const existingFine = existingFineResult.rows[0];

  if (existingFine) {
    const fineResult = await client.query<FineRecord>(
      `
        UPDATE fines
        SET
          school_year_id = $2,
          penalty_id = $3,
          student_id = $4,
          name = $5,
          prescribed_penalty = $6,
          updated_at = NOW()
        WHERE id = $1
        RETURNING ${FINE_RETURNING_COLUMNS_SQL}, $7::INT AS no_of_absences
      `,
      [
        existingFine.id,
        record.school_year_id,
        penalty?.id ?? null,
        record.student_id,
        record.name,
        penaltyText,
        record.no_of_absences,
      ],
    );

    return fineResult.rows[0];
  }

  const fineResult = await client.query<FineRecord>(
    `
      INSERT INTO fines (
        school_year_id,
        attendance_record_id,
        penalty_id,
        student_id,
        name,
        prescribed_penalty,
        status
      )
      VALUES ($1, $2, $3, $4, $5, $6, 'unpaid')
      RETURNING ${FINE_RETURNING_COLUMNS_SQL}, $7::INT AS no_of_absences
    `,
    [
      record.school_year_id,
      record.id,
      penalty?.id ?? null,
      record.student_id,
      record.name,
      penaltyText,
      record.no_of_absences,
    ],
  );

  return fineResult.rows[0];
}

// Reconciliation can contain thousands of students. Keep the same fine
// semantics but avoid a network round trip for every penalty lookup/write.
async function syncScopedFinesForAttendanceRecords(
  client: PoolClient,
  records: AttendanceRecord[],
  schoolYearId: string,
): Promise<FineRecord[]> {
  if (!records.length) return [];
  const data = JSON.stringify(records.map(record => ({
    id: record.id,
    student_id: record.student_id,
    name: record.name,
    no_of_absences: record.no_of_absences ?? 0,
  })));
  const inputSql = `SELECT * FROM jsonb_to_recordset($1::jsonb)
    AS x(id uuid, student_id text, name text, no_of_absences int)`;
  await client.query(`WITH input AS (${inputSql})
    DELETE FROM fines f USING input i
    WHERE f.school_year_id = $2::uuid AND f.attendance_record_id = i.id
      AND i.no_of_absences <= 0`, [data, schoolYearId]);
  const result = await client.query<FineRecord>(`
    WITH input AS MATERIALIZED (${inputSql}),
    targets AS MATERIALIZED (
      SELECT i.*, p.id AS penalty_id,
        COALESCE(p.prescribed_penalty, 'No prescribed penalty configured.') AS prescribed_penalty,
        existing.id AS fine_id
      FROM input i
      LEFT JOIN LATERAL (
        SELECT id, prescribed_penalty FROM penalties
        WHERE no_of_absences <= i.no_of_absences
        ORDER BY no_of_absences DESC, id DESC LIMIT 1
      ) p ON TRUE
      LEFT JOIN LATERAL (
        SELECT id FROM fines
        WHERE attendance_record_id = i.id AND school_year_id = $2::uuid
        ORDER BY CASE status WHEN 'paid' THEN 0 WHEN 'waived' THEN 1 ELSE 2 END,
          updated_at DESC, id DESC LIMIT 1
      ) existing ON TRUE
      WHERE i.no_of_absences > 0
    ), updated AS (
      UPDATE fines f SET penalty_id = t.penalty_id, student_id = t.student_id,
        name = t.name, prescribed_penalty = t.prescribed_penalty, updated_at = NOW()
      FROM targets t WHERE f.id = t.fine_id
      RETURNING f.*
    ), inserted AS (
      INSERT INTO fines (school_year_id, attendance_record_id, penalty_id,
        student_id, name, prescribed_penalty, status)
      SELECT $2::uuid, id, penalty_id, student_id, name, prescribed_penalty, 'unpaid'
      FROM targets WHERE fine_id IS NULL
      RETURNING *
    ), saved AS (SELECT * FROM updated UNION ALL SELECT * FROM inserted)
    SELECT saved.*, i.no_of_absences FROM saved
    JOIN input i ON i.id = saved.attendance_record_id
  `, [data, schoolYearId]);
  return result.rows;
}

async function insertFineIfNeeded(
  client: PoolClient,
  record: AttendanceRecord,
) {
  return syncFineForAttendanceRecord(client, record);
}

type AttendanceRecordWithEventRosterScope = AttendanceRecord & {
  attendance_event_roster_college_key: string | null;
  attendance_school_year_id: string | null;
};

function masterlistProfileSql(studentId: string, schoolYear: string, field: string, fallback: string) {
  const predicate = `ml.school_year_id = ${schoolYear} AND public.is_masterlist_school_year(ml.school_year_id) AND ml.student_number_key = public.masterlist_student_number_key(${studentId})`;
  // A one-element array distinguishes a missing row (NULL array) from an
  // existing masterlist row with a NULL field (array containing NULL). This
  // preserves masterlist authority without repeating the indexed lookup for
  // every profile field during the school-year rebuild.
  return `((COALESCE((SELECT ARRAY[ml.${field}] FROM student_masterlist ml WHERE ${predicate}), ARRAY[${fallback}]))[1])`;
}

export function getCanonicalCollegeKeySql(
  recordAlias: string,
  studentAlias?: string,
) {
  const studentCollegeSql = studentAlias
    ? `NULLIF(TRIM(${studentAlias}.college), '')`
    : `(
        SELECT NULLIF(TRIM(scope_student.college), '')
        FROM students scope_student
        WHERE LOWER(TRIM(scope_student.student_id)) = LOWER(TRIM(${recordAlias}.student_id))
        ORDER BY scope_student.updated_at DESC, scope_student.created_at DESC, scope_student.id DESC
        LIMIT 1
      )`;

  const fallbackCollege = `COALESCE(${studentCollegeSql}, NULLIF(TRIM(${recordAlias}.college), ''))`;
  const resolvedCollege = recordAlias === studentAlias ? fallbackCollege : masterlistProfileSql(`${recordAlias}.student_id`, `${recordAlias}.school_year_id`, "college", fallbackCollege);
  return `NULLIF(
    TRIM(
      REGEXP_REPLACE(
        REGEXP_REPLACE(
          LOWER(REPLACE(${resolvedCollege}, '&', ' and ')),
          '[^a-z0-9]+',
          ' ',
          'g'
        ),
        '[[:space:]]+',
        ' ',
        'g'
      )
    ),
    ''
  )`;
}

export function getCanonicalYearLevelKeySql(
  recordAlias: string,
  studentAlias?: string,
) {
  const studentYearLevelSql = studentAlias
    ? `NULLIF(TRIM(${studentAlias}.year_level), '')`
    : `NULL`;

  return getYearLevelKeySql(
    `COALESCE(NULLIF(TRIM(${recordAlias}.year_level), ''), ${studentYearLevelSql})`,
  );
}

export function getResolvedStudentYearLevelKeySql(
  studentIdExpr: string,
  schoolYearIdExpr: string,
) {
  const attendanceKey = getYearLevelKeySql('year_scope_ar.year_level');
  const manualKey = getYearLevelKeySql('year_scope_mar.year_level');
  const fallbackKey = getYearLevelKeySql('year_scope_student.year_level');
  const fallback = `COALESCE(
    (
      SELECT year_scope.year_level_key
      FROM (
        SELECT
          ${attendanceKey} AS year_level_key,
          COALESCE(year_scope_ar.scanned_at, year_scope_ar.updated_at, year_scope_ar.created_at) AS sort_at,
          year_scope_ar.updated_at,
          year_scope_ar.created_at,
          year_scope_ar.id
        FROM attendance_records year_scope_ar
        WHERE year_scope_ar.deleted_at IS NULL
          AND year_scope_ar.school_year_id IS NOT DISTINCT FROM ${schoolYearIdExpr}
          AND ${scopedAttendanceStudentKeySql("year_scope_ar.student_id", "year_scope_ar.school_year_id")} = ${scopedAttendanceStudentKeySql(studentIdExpr, schoolYearIdExpr)}
          AND ${resolvedAttendanceSourceSql("year_scope_ar")}
          AND ${getAttendanceRecordVisibilitySql("year_scope_ar")}

        UNION ALL

        SELECT
          ${manualKey} AS year_level_key,
          COALESCE(year_scope_mar.scanned_at, year_scope_mar.updated_at, year_scope_mar.created_at) AS sort_at,
          year_scope_mar.updated_at,
          year_scope_mar.created_at,
          year_scope_mar.id
        FROM manual_attendance_records year_scope_mar
        WHERE year_scope_mar.school_year_id IS NOT DISTINCT FROM ${schoolYearIdExpr}
          AND ${scopedAttendanceStudentKeySql("year_scope_mar.student_id", "year_scope_mar.school_year_id")} = ${scopedAttendanceStudentKeySql(studentIdExpr, schoolYearIdExpr)}
          AND ${resolvedAttendanceSourceSql("year_scope_mar")}
      ) year_scope
      WHERE year_scope.year_level_key IS NOT NULL
      ORDER BY year_scope.sort_at DESC NULLS LAST, year_scope.updated_at DESC, year_scope.created_at DESC, year_scope.id DESC
      LIMIT 1
    ),
    (
      SELECT ${fallbackKey}
      FROM students year_scope_student
      WHERE ${attendanceStudentIdsEqualSql("year_scope_student.student_id", studentIdExpr)}
      ORDER BY year_scope_student.updated_at DESC, year_scope_student.created_at DESC, year_scope_student.id DESC
      LIMIT 1
    ),
    (SELECT ${getYearLevelKeySql("approved.year_level")} FROM attendance_requests approved
      WHERE approved.school_year_id IS NOT DISTINCT FROM ${schoolYearIdExpr}
        AND approved.status = 'approved' AND approved.request_type = 'event_review'
        AND ${attendanceStudentIdsEqualSql("approved.student_id", studentIdExpr)}
        AND EXISTS (SELECT 1 FROM attendance_student_event_overrides o
          WHERE o.school_year_id = approved.school_year_id
            AND ${attendanceStudentIdsEqualSql("o.student_key", "approved.student_id")})
      ORDER BY approved.reviewed_at DESC NULLS LAST, approved.id DESC LIMIT 1)
  )`;
  return masterlistProfileSql(studentIdExpr, schoolYearIdExpr, "year_level_key", fallback);
}

export function getAttendanceRecordEventRosterCollegeSql(recordAlias: string) {
  return getCanonicalCollegeKeySql(recordAlias);
}

function getAttendanceRecordSortTime(record: AttendanceRecord) {
  const value = record.scanned_at ?? record.created_at;
  const time = value ? new Date(value).getTime() : 0;

  return Number.isNaN(time) ? 0 : time;
}

const ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL =
  getAttendanceRecordEventRosterCollegeSql("ar");
const MANUAL_ATTENDANCE_EVENT_ROSTER_COLLEGE_SQL =
  getCanonicalCollegeKeySql("mar");
// TC identifiers use the same expression as migration 044's functional indexes.
// Other identifiers keep their original case-insensitive, trimmed semantics.
export function attendanceStudentKeySql(value: string) {
  return `(CASE WHEN public.masterlist_student_number_key(${value}) ~ '^TC-[0-9]{2}-[A-Z]-[0-9]{5}$'
    THEN LOWER(public.masterlist_student_number_key(${value})) ELSE LOWER(TRIM(${value})) END)`;
}

function hasMasterlistScopeSql(schoolYear: string) {
  return `(public.is_masterlist_school_year(${schoolYear}) AND EXISTS (SELECT 1 FROM student_masterlist scope_ml WHERE scope_ml.school_year_id = ${schoolYear}))`;
}

function scopedAttendanceStudentKeySql(value: string, schoolYear: string) {
  return `(CASE WHEN ${hasMasterlistScopeSql(schoolYear)} THEN LOWER(public.masterlist_student_number_key(${value})) ELSE ${attendanceStudentKeySql(value)} END)`;
}

function canonicalStudentsCteSql(masterlistKeysParam?: string) {
  if (masterlistKeysParam) return `canonical_students AS MATERIALIZED (
    SELECT DISTINCT ON (student_key) s.*, TRUE AS masterlist_scope,
      LOWER(public.masterlist_student_number_key(s.student_id)) AS student_key
    FROM students s
    WHERE NULLIF(TRIM(s.student_id), '') IS NOT NULL
      AND public.masterlist_student_number_key(s.student_id) = ANY(${masterlistKeysParam}::text[])
    ORDER BY student_key, s.updated_at DESC, s.created_at DESC, s.id DESC
  )`;
  return `canonical_students AS (
    SELECT DISTINCT ON (scope.masterlist_scope, student_key)
      s.*, scope.masterlist_scope,
      CASE WHEN scope.masterlist_scope THEN LOWER(public.masterlist_student_number_key(s.student_id)) ELSE ${attendanceStudentKeySql("s.student_id")} END AS student_key
    FROM students s CROSS JOIN (VALUES (TRUE), (FALSE)) AS scope(masterlist_scope)
    WHERE NULLIF(TRIM(s.student_id), '') IS NOT NULL
    ORDER BY scope.masterlist_scope, student_key, s.updated_at DESC, s.created_at DESC, s.id DESC
  )`;
}

function canonicalStudentJoinSql(alias: string, studentId: string, schoolYear: string) {
  return `${alias}.masterlist_scope = ${hasMasterlistScopeSql(schoolYear)} AND ${alias}.student_key = ${scopedAttendanceStudentKeySql(studentId, schoolYear)}`;
}

// A record is visible for audit even when its identity is unresolved. It must
// never contribute to another student's attendance or fines.
export function resolvedAttendanceSourceSql(alias: string) {
  return `(${alias}.masterlist_status IS DISTINCT FROM 'unmatched' AND (
    NOT ${hasMasterlistScopeSql(`${alias}.school_year_id`)} OR (
      ${alias}.masterlist_status IN ('matched_by_id', 'matched_by_partial_id', 'matched_by_name', 'id_name_mismatch')
      AND EXISTS (SELECT 1 FROM student_masterlist resolved_ml
        WHERE resolved_ml.school_year_id = ${alias}.school_year_id
          AND resolved_ml.student_number_key = public.masterlist_student_number_key(${alias}.student_id))
    )
  ))`;
}

function attendanceStudentIdsEqualSql(left: string, right: string) {
  // A single equality lets PostgreSQL use hash/merge joins instead of
  // repeatedly evaluating an OR join across every student and attendance row.
  return `(${attendanceStudentKeySql(left)} = ${attendanceStudentKeySql(right)})`;
}

// Remove only this participant's presence; leave the original event roster intact.
export function getStudentEventOverrideExclusionSql(
  schoolYearSql: string,
  studentIdSql: string,
  eventIdSql: string,
) {
  return `NOT EXISTS (
    SELECT 1
    FROM attendance_student_event_overrides excluded_override
    WHERE excluded_override.school_year_id IS NOT DISTINCT FROM ${schoolYearSql}
      AND ${attendanceStudentIdsEqualSql("excluded_override.student_key", studentIdSql)}
      AND excluded_override.event_id = ${eventIdSql}
      AND excluded_override.attended = FALSE
      AND NOT EXISTS (
        SELECT 1 FROM attendance_student_event_overrides newer
        WHERE newer.school_year_id IS NOT DISTINCT FROM excluded_override.school_year_id
          AND newer.event_id = excluded_override.event_id
          AND ${attendanceStudentIdsEqualSql("newer.student_key", "excluded_override.student_key")}
          AND (newer.updated_at, newer.id) > (excluded_override.updated_at, excluded_override.id)
      )
  )`;
}

export function attendanceEventParticipationCteSql(scoped = false) {
  const scope = (alias: string, studentKey: string) => scoped
    ? `AND ${alias}.school_year_id = $2::uuid AND ${studentKey} = ANY($1::text[])`
    : "";
  return `
  event_participation AS ${scoped ? "MATERIALIZED " : ""}(
    SELECT DISTINCT
      ar.school_year_id,
      COALESCE(ar.event_id, ai.event_id) AS event_id,
      ${attendanceStudentKeySql("ar.student_id")} AS normalized_student_id
    FROM attendance_records ar
    LEFT JOIN attendance_imports ai
      ON ai.id = ar.import_id
     AND ai.deleted_at IS NULL
    LEFT JOIN students participation_student
      ON ${attendanceStudentIdsEqualSql("participation_student.student_id", "ar.student_id")}
    WHERE ${getAttendanceRecordVisibilitySql("ar")} AND ${resolvedAttendanceSourceSql("ar")}
      ${scope("ar", attendanceStudentKeySql("ar.student_id"))}
      AND COALESCE(ar.event_id, ai.event_id) IS NOT NULL
      AND NULLIF(TRIM(ar.student_id), '') IS NOT NULL
      AND ${getStudentEventOverrideExclusionSql(
        "ar.school_year_id", "ar.student_id", "COALESCE(ar.event_id, ai.event_id)",
      )}
      AND ${getEventStudentExemptionFilterSql(
        "COALESCE(ar.event_id, ai.event_id)",
        getResolvedStudentYearLevelKeySql("ar.student_id", "ar.school_year_id"),
        getCanonicalCollegeKeySql("ar", "participation_student"),
      )}

    UNION

    SELECT DISTINCT
      mar.school_year_id,
      mar.event_id,
      ${attendanceStudentKeySql("mar.student_id")} AS normalized_student_id
    FROM manual_attendance_records mar
    LEFT JOIN students participation_manual_student
      ON ${attendanceStudentIdsEqualSql("participation_manual_student.student_id", "mar.student_id")}
    WHERE ${resolvedAttendanceSourceSql("mar")} AND mar.event_id IS NOT NULL
      ${scope("mar", attendanceStudentKeySql("mar.student_id"))}
      AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
      AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER('${ZERO_ATTENDANCE_REMARK.replace("'", "''")}')
      AND NULLIF(TRIM(mar.student_id), '') IS NOT NULL
      AND ${getStudentEventOverrideExclusionSql(
        "mar.school_year_id", "mar.student_id", "mar.event_id",
      )}
      AND ${getEventStudentExemptionFilterSql(
        "mar.event_id",
        getResolvedStudentYearLevelKeySql("mar.student_id", "mar.school_year_id"),
        getCanonicalCollegeKeySql("mar", "participation_manual_student"),
      )}

    UNION

    SELECT DISTINCT
      correction.school_year_id,
      correction.event_id,
      ${attendanceStudentKeySql("correction.student_key")} AS normalized_student_id
    FROM attendance_student_event_overrides correction
    WHERE correction.attended = TRUE
      AND ${getStudentEventOverrideExclusionSql("correction.school_year_id", "correction.student_key", "correction.event_id")}
      AND (NOT ${hasMasterlistScopeSql("correction.school_year_id")} OR EXISTS (
        SELECT 1 FROM student_masterlist override_ml
        WHERE override_ml.school_year_id = correction.school_year_id
          AND override_ml.student_number_key = public.masterlist_student_number_key(correction.student_key)
          AND ${getEventStudentExemptionFilterSql("correction.event_id", "override_ml.year_level_key", getCanonicalCollegeKeySql("override_ml", "override_ml"))}
      ))
      ${scope("correction", attendanceStudentKeySql("correction.student_key"))}
  )
`;
}
const ATTENDANCE_EVENT_PARTICIPATION_CTE_SQL = attendanceEventParticipationCteSql();

export function attendanceEventRosterScopeCteSql(schoolYearParam?: string, eventIdsParam?: string) {
  const scope = (alias: string) => schoolYearParam ? `AND ${alias}.school_year_id = ${schoolYearParam}::uuid` : "";
  const eventScope = (eventSql: string) => eventIdsParam ? `AND ${eventSql} = ANY(${eventIdsParam}::uuid[])` : "";
  // A constant scope gate lets PostgreSQL skip the legacy correlated profile
  // lookups entirely for an authoritative masterlist school year.
  const active = "(SELECT active FROM roster_scope_mode)";
  const legacyGate = schoolYearParam ? `AND NOT ${active}` : "";
  const prefix = schoolYearParam ? `roster_scope_mode AS MATERIALIZED (
    SELECT ${hasMasterlistScopeSql(`${schoolYearParam}::uuid`)} AS active
  ), ${masterlistRosterSourcesSql(schoolYearParam, eventIdsParam, active)},` : "";
  const fastRoster = schoolYearParam ? `
    UNION SELECT school_year_id, event_id, college_key FROM masterlist_event_sources WHERE college_key IS NOT NULL
    UNION SELECT school_year_id, event_id, college_key FROM masterlist_override_events WHERE college_key IS NOT NULL` : "";
  return `
  ${prefix}
  event_roster_scope AS ${schoolYearParam ? "MATERIALIZED " : ""}(
    SELECT DISTINCT
      ar.school_year_id,
      COALESCE(ar.event_id, ai.event_id) AS event_id,
      ${ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL} AS college_key
    FROM attendance_records ar
    LEFT JOIN attendance_imports ai
      ON ai.id = ar.import_id
     AND ai.deleted_at IS NULL
    WHERE ${getAttendanceRecordVisibilitySql("ar")} AND ${resolvedAttendanceSourceSql("ar")}
      ${scope("ar")} ${legacyGate}
      ${eventScope("COALESCE(ar.event_id, ai.event_id)")}
      AND COALESCE(ar.event_id, ai.event_id) IS NOT NULL
      AND ${ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL} IS NOT NULL
      AND ${getEventStudentExemptionFilterSql(
        "COALESCE(ar.event_id, ai.event_id)",
        getResolvedStudentYearLevelKeySql("ar.student_id", "ar.school_year_id"),
        ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL,
      )}

    UNION

    SELECT DISTINCT
      mar.school_year_id,
      mar.event_id,
      ${MANUAL_ATTENDANCE_EVENT_ROSTER_COLLEGE_SQL} AS college_key
    FROM manual_attendance_records mar
    WHERE ${resolvedAttendanceSourceSql("mar")} AND mar.event_id IS NOT NULL
      ${scope("mar")} ${legacyGate}
      ${eventScope("mar.event_id")}
      AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
      AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER('${ZERO_ATTENDANCE_REMARK.replace("'", "''")}')
      AND ${MANUAL_ATTENDANCE_EVENT_ROSTER_COLLEGE_SQL} IS NOT NULL
      AND ${getEventStudentExemptionFilterSql(
        "mar.event_id",
        getResolvedStudentYearLevelKeySql("mar.student_id", "mar.school_year_id"),
        MANUAL_ATTENDANCE_EVENT_ROSTER_COLLEGE_SQL,
      )}

    UNION
    SELECT DISTINCT correction.school_year_id, correction.event_id,
      ${getCanonicalCollegeKeySql("override_ml", "override_ml")} AS college_key
    FROM attendance_student_event_overrides correction
    JOIN student_masterlist override_ml ON override_ml.school_year_id = correction.school_year_id
      AND override_ml.student_number_key = public.masterlist_student_number_key(correction.student_key)
    WHERE correction.attended = TRUE
      AND ${getStudentEventOverrideExclusionSql("correction.school_year_id", "correction.student_key", "correction.event_id")}
      AND ${hasMasterlistScopeSql("correction.school_year_id")}
      AND ${getCanonicalCollegeKeySql("override_ml", "override_ml")} IS NOT NULL
      AND ${getEventStudentExemptionFilterSql("correction.event_id", "override_ml.year_level_key", getCanonicalCollegeKeySql("override_ml", "override_ml"))}
      ${scope("correction")} ${legacyGate}
      ${eventScope("correction.event_id")}
    ${fastRoster}
  )
`;
}
export const ATTENDANCE_EVENT_ROSTER_SCOPE_CTE_SQL = attendanceEventRosterScopeCteSql();
const ATTENDANCE_ABSENCE_SYNC_LOCK_KEY_SQL = "hashtext('penalyze.attendance_absence_sync')::bigint";
const ATTENDANCE_ABSENCE_SYNC_LOCK_SQL =
  `SELECT pg_advisory_xact_lock(${ATTENDANCE_ABSENCE_SYNC_LOCK_KEY_SQL})`;

// Use the identical transaction-scoped lock for interactive approval waits.
// A failed try does not abort the transaction, unlike a lock_timeout.
export async function tryLockAttendanceAbsenceSync(client: PoolClient) {
  const result = await client.query<{ acquired: boolean }>(
    `SELECT pg_try_advisory_xact_lock(${ATTENDANCE_ABSENCE_SYNC_LOCK_KEY_SQL}) AS acquired`,
  );
  return result.rows[0]?.acquired === true;
}

export async function listAttendanceAbsenceSyncLockHolders(client: PoolClient) {
  const result = await client.query<{ pid: number | null; application_name: string | null; state: string | null; xact_start: string | null }>(
    `SELECT locks.pid, activity.application_name, activity.state, activity.xact_start
     FROM pg_locks locks
     LEFT JOIN pg_stat_activity activity ON activity.pid = locks.pid
     WHERE locks.locktype = 'advisory' AND locks.granted AND locks.objsubid = 1
       AND locks.database = (SELECT oid FROM pg_database WHERE datname = current_database())
       AND ((locks.classid::bigint << 32) | locks.objid::bigint) = ${ATTENDANCE_ABSENCE_SYNC_LOCK_KEY_SQL}`,
  );
  return result.rows;
}

function uniqueAttendanceRecords(records: AttendanceRecord[]) {
  const recordsById = new Map<string, AttendanceRecord>();

  records.forEach((record) => {
    if (record.id) recordsById.set(record.id, record);
  });

  return Array.from(recordsById.values());
}

function uniqueFineRecords(fines: Array<FineRecord | null>) {
  const finesById = new Map<string, FineRecord>();

  fines.forEach((fine) => {
    if (fine?.id) finesById.set(fine.id, fine);
  });

  return Array.from(finesById.values());
}

function uniqueCleanTextValues(values: Array<string | null | undefined>) {
  return Array.from(
    new Set(values.map((value) => cleanText(value)).filter(Boolean)),
  );
}

export type DerivedAttendanceRefreshProgress = {
  stage: "refreshing_final_results" | "refreshing_calculations" | "refreshing_penalties";
  schoolYearId?: string;
  scopeIndex: number;
  scopeTotal: number;
};

export async function refreshDerivedAttendanceResultsForSchoolYearsWithClient(
  client: PoolClient,
  schoolYearIds: Array<string | null | undefined>,
  onProgress?: (progress: DerivedAttendanceRefreshProgress) => void,
) {
  const hasUnscopedSchoolYear = schoolYearIds.some(
    (schoolYearId) => !cleanText(schoolYearId),
  );
  const scopes: Array<string | undefined> = hasUnscopedSchoolYear
    ? [undefined]
    : uniqueCleanTextValues(schoolYearIds).map((schoolYearId) => schoolYearId);

  for (let scopeIndex = 0; scopeIndex < scopes.length; scopeIndex += 1) {
    const schoolYearId = scopes[scopeIndex];
    const progressBase = {
      schoolYearId,
      scopeIndex: scopeIndex + 1,
      scopeTotal: scopes.length,
    };

    onProgress?.({ ...progressBase, stage: "refreshing_final_results" });
    await refreshAttendanceFinalResultsWithClient(client, { schoolYearId });

    onProgress?.({ ...progressBase, stage: "refreshing_calculations" });
    await refreshCalculationResultsWithClient(client, { schoolYearId });

    onProgress?.({ ...progressBase, stage: "refreshing_penalties" });
    await refreshPenaltyResultsForSchoolYearWithClient(client, schoolYearId);
  }
}

export async function refreshDerivedAttendanceResultsForStudentsWithClient(
  client: PoolClient,
  schoolYearIds: Array<string | null | undefined>,
  studentIds: string[],
  onProgress?: (progress: DerivedAttendanceRefreshProgress) => void,
) {
  const hasUnscopedSchoolYear = schoolYearIds.some(
    (schoolYearId) => !cleanText(schoolYearId),
  );
  const scopes: Array<string | undefined> = hasUnscopedSchoolYear
    ? [undefined]
    : uniqueCleanTextValues(schoolYearIds).map((schoolYearId) => schoolYearId);

  for (let scopeIndex = 0; scopeIndex < scopes.length; scopeIndex += 1) {
    const schoolYearId = scopes[scopeIndex];
    const progressBase = {
      schoolYearId,
      scopeIndex: scopeIndex + 1,
      scopeTotal: scopes.length,
    };
    const keys = schoolYearId
      ? await planScopedStudentRefreshKeys(client, schoolYearId, studentIds)
      : null;

    if (!schoolYearId || keys === null) {
      await refreshDerivedAttendanceResultsForSchoolYearsWithClient(
        client,
        [schoolYearId],
        (progress) => onProgress?.({ ...progress, ...progressBase }),
      );
      continue;
    }

    const opts = { schoolYearId, masterlistStudentKeys: keys, resolveUnattachedEvents: false, logConsistencyViolation: false };

    onProgress?.({ ...progressBase, stage: "refreshing_final_results" });
    await refreshAttendanceFinalResultsWithClient(client, opts);
    await finishMasterlistDerivedRefresh(client, schoolYearId, "attendance_final_results");

    onProgress?.({ ...progressBase, stage: "refreshing_calculations" });
    await refreshCalculationResultsWithClient(client, opts);
    await finishMasterlistDerivedRefresh(client, schoolYearId, "calculation_results");

    onProgress?.({ ...progressBase, stage: "refreshing_penalties" });
    await refreshPenaltyResultsForSchoolYearWithClient(client, schoolYearId, undefined, keys);
  }
}

function uniqueAttendanceEventRosterCollegeKeys(
  values: Array<string | null | undefined>,
) {
  return Array.from(new Set(values.map((value) => cleanText(value))));
}

function filterAttendanceFinesByRecordIds(
  fines: Array<FineRecord | null>,
  recordIds: string[],
) {
  const recordIdSet = new Set(recordIds);

  return fines.filter((fine): fine is FineRecord => {
    return Boolean(
      fine?.attendance_record_id &&
      recordIdSet.has(String(fine.attendance_record_id)),
    );
  });
}

export async function lockAttendanceAbsenceSync(client: PoolClient) {
  await client.query(ATTENDANCE_ABSENCE_SYNC_LOCK_SQL);
}

async function getAttendanceRecordEventRosterCollegeKeys(
  client: PoolClient,
  recordIds: string[],
) {
  const uniqueRecordIds = uniqueCleanTextValues(recordIds);
  if (!uniqueRecordIds.length) return [];

  const result = await client.query<{ college_key: string }>(
    `
      SELECT DISTINCT
        ${ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL} AS college_key
      FROM attendance_records ar
      WHERE ar.id = ANY($1::uuid[])
        AND ar.deleted_at IS NULL
        AND ar.event_id IS NOT NULL
    `,
    [uniqueRecordIds],
  );

  return uniqueAttendanceEventRosterCollegeKeys(
    result.rows.map((row) => row.college_key),
  );
}

async function getAttendanceImportEventRosterCollegeKeys(
  client: PoolClient,
  importIds: string[],
) {
  const uniqueImportIds = uniqueCleanTextValues(importIds);
  if (!uniqueImportIds.length) return [];

  const result = await client.query<{ college_key: string }>(
    `
      SELECT DISTINCT
        ${ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL} AS college_key
      FROM attendance_records ar
      WHERE ar.import_id = ANY($1::uuid[])
        AND ar.deleted_at IS NULL
        AND ar.event_id IS NOT NULL
    `,
    [uniqueImportIds],
  );

  return uniqueAttendanceEventRosterCollegeKeys(
    result.rows.map((row) => row.college_key),
  );
}

async function getAttendanceEventRosterCollegeKeys(
  client: PoolClient,
  eventIds: string[],
) {
  const uniqueEventIds = uniqueCleanTextValues(eventIds);
  if (!uniqueEventIds.length) return [];

  const result = await client.query<{ college_key: string }>(
    `
      SELECT DISTINCT
        ${ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL} AS college_key
      FROM attendance_records ar
      WHERE ar.event_id = ANY($1::uuid[])
        AND ar.deleted_at IS NULL
        AND (
          ${ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL} IS NULL
          OR ${getEventStudentExemptionFilterSql(
            "ar.event_id",
            getResolvedStudentYearLevelKeySql("ar.student_id", "ar.school_year_id"),
            ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL,
          )}
        )
    `,
    [uniqueEventIds],
  );

  return uniqueAttendanceEventRosterCollegeKeys(
    result.rows.map((row) => row.college_key),
  );
}

async function getAttendanceStudentIdsByEventRosterCollegeKeys(
  client: PoolClient,
  eventRosterCollegeKeys: string[],
) {
  const uniqueEventRosterCollegeKeys =
    uniqueAttendanceEventRosterCollegeKeys(eventRosterCollegeKeys);
  if (!uniqueEventRosterCollegeKeys.length) return [];

  const result = await client.query<{ student_id: string }>(
    `
      SELECT DISTINCT ar.student_id
      FROM attendance_records ar
      WHERE ar.deleted_at IS NULL
        AND ar.event_id IS NOT NULL
        AND ${ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL} = ANY($1::TEXT[])
    `,
    [uniqueEventRosterCollegeKeys],
  );

  return uniqueCleanTextValues(result.rows.map((row) => row.student_id));
}

async function syncAbsencesForAttendanceEventRosterColleges(
  client: PoolClient,
  eventRosterCollegeKeys: string[],
) {
  const uniqueEventRosterCollegeKeys =
    uniqueAttendanceEventRosterCollegeKeys(eventRosterCollegeKeys);
  const studentIds = await getAttendanceStudentIdsByEventRosterCollegeKeys(
    client,
    uniqueEventRosterCollegeKeys,
  );

  return syncAbsencesForStudents(client, studentIds);
}

export async function syncAbsencesForAttendanceRecordIds(
  client: PoolClient,
  recordIds: string[],
) {
  const eventRosterCollegeKeys = await getAttendanceRecordEventRosterCollegeKeys(
    client,
    recordIds,
  );

  return syncAbsencesForAttendanceEventRosterColleges(
    client,
    eventRosterCollegeKeys,
  );
}

async function syncZeroAttendanceFineRecordsForStudents(
  client: PoolClient,
  studentIds: string[],
  schoolYearId: string | null,
  scopeFines = false,
) {
  if (scopeFines && schoolYearId) {
    const candidates = await client.query<{ present: boolean }>(
      `SELECT EXISTS (
        SELECT 1 FROM attendance_records ar
        WHERE ${getAttendanceRecordVisibilitySql("ar")} AND ${resolvedAttendanceSourceSql("ar")} AND ar.event_id IS NULL
          AND ar.school_year_id = $2::uuid
          AND ${attendanceStudentKeySql("ar.student_id")} = ANY($1::text[])
          AND LOWER(TRIM(COALESCE(ar.remarks, ''))) = LOWER($3::text)
      ) AS present`,
      [studentIds, schoolYearId, ZERO_ATTENDANCE_REMARK],
    );
    if (!candidates.rows[0]?.present) return { records: [], fines: [] };
  }
  const rosterCte = scopeFines && schoolYearId
    ? attendanceEventRosterScopeCteSql("$2")
    : ATTENDANCE_EVENT_ROSTER_SCOPE_CTE_SQL;
  const result = await client.query<AttendanceRecord>(
    `
      WITH ${rosterCte},
      target_records AS (
        SELECT
          ar.id,
          COALESCE((
            SELECT COUNT(DISTINCT roster.event_id)::INT
            FROM event_roster_scope roster
            WHERE roster.school_year_id IS NOT DISTINCT FROM ar.school_year_id
              AND roster.college_key = ${getCanonicalCollegeKeySql("ar")}
              AND ${getEventYearLevelExemptionFilterSql(
                "roster.event_id",
                getResolvedStudentYearLevelKeySql("ar.student_id", "ar.school_year_id"),
                getCanonicalCollegeKeySql("ar"),
              )}
          ), 0)::INT AS no_of_absences
        FROM attendance_records ar
        WHERE ${getAttendanceRecordVisibilitySql("ar")} AND ${resolvedAttendanceSourceSql("ar")}
          AND ar.event_id IS NULL
          AND LOWER(TRIM(COALESCE(ar.remarks, ''))) = LOWER($3::TEXT)
          AND ${attendanceStudentKeySql("ar.student_id")} = ANY($1::TEXT[])
          AND ($2::uuid IS NULL OR ar.school_year_id = $2::uuid)
        ORDER BY ar.id
        FOR UPDATE OF ar
      ), updated_records AS (
        UPDATE attendance_records ar
        SET no_of_absences = target.no_of_absences, updated_at = NOW()
        FROM target_records target
        WHERE ar.id = target.id
          AND ar.no_of_absences IS DISTINCT FROM target.no_of_absences
        RETURNING ar.*
      )
      SELECT updated.* FROM updated_records updated
      UNION ALL
      SELECT ar.* FROM target_records target
      JOIN attendance_records ar ON ar.id = target.id
      WHERE NOT EXISTS (SELECT 1 FROM updated_records updated WHERE updated.id = ar.id)
    `,
    [studentIds, schoolYearId, ZERO_ATTENDANCE_REMARK],
  );

  const fines: FineRecord[] = [];
  if (scopeFines && schoolYearId) {
    fines.push(...await syncScopedFinesForAttendanceRecords(client, result.rows, schoolYearId));
  } else {
    for (const record of result.rows) {
      const fine = await syncFineForAttendanceRecord(client, record, scopeFines);
      if (fine) fines.push(fine);
    }
  }

  return { records: result.rows, fines };
}

export async function syncAbsencesForStudents(
  client: PoolClient,
  studentIds: string[],
  schoolYearIdValue?: unknown,
  scopeFines = false,
  alreadyLocked = false,
) {
  const uniqueStudentIds = Array.from(
    new Set(
      studentIds
        .map(normalizeAttendanceStudentKey)
        .filter(Boolean),
    ),
  );

  if (!uniqueStudentIds.length) {
    return { records: [], fines: [] };
  }

  const schoolYearId = cleanText(schoolYearIdValue) || null;
  if(!alreadyLocked)await lockAttendanceAbsenceSync(client);

  const zeroAttendanceSync = await syncZeroAttendanceFineRecordsForStudents(
    client,
    uniqueStudentIds,
    schoolYearId,
    scopeFines,
  );

  const scoped = scopeFines && schoolYearId !== null;
  const rosterCte = scoped
    ? attendanceEventRosterScopeCteSql("$2")
    : ATTENDANCE_EVENT_ROSTER_SCOPE_CTE_SQL;
  const participationCte = scoped
    ? attendanceEventParticipationCteSql(true)
    : ATTENDANCE_EVENT_PARTICIPATION_CTE_SQL;
  const updatedResult = await client.query<AttendanceRecordWithEventRosterScope>(
    `
      WITH ${participationCte},
      ${rosterCte},
      selected_records AS MATERIALIZED (
        SELECT
          ar.id,
          ${attendanceStudentKeySql("ar.student_id")} AS student_key,
          ar.school_year_id,
          ${ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL} AS college_key,
          ${getResolvedStudentYearLevelKeySql("ar.student_id", "ar.school_year_id")} AS year_level_key
        FROM attendance_records ar
        WHERE ${resolvedAttendanceSourceSql("ar")} AND ${getAttendanceRecordVisibilitySql("ar")}
          AND COALESCE(ar.event_id, (SELECT ai.event_id FROM attendance_imports ai WHERE ai.id=ar.import_id AND ai.deleted_at IS NULL)) IS NOT NULL
          AND ${attendanceStudentKeySql("ar.student_id")} = ANY($1::TEXT[])
          AND ${scoped ? "ar.school_year_id = $2::uuid" : "($2::uuid IS NULL OR ar.school_year_id = $2::uuid)"}
      ),
      student_scope AS ${scoped ? "MATERIALIZED " : ""}(
        SELECT DISTINCT student_key, school_year_id, college_key, year_level_key
        FROM selected_records
      ),
      student_absences AS ${scoped ? "MATERIALIZED " : ""}(
        SELECT
          ss.student_key,
          ss.college_key,
          ss.year_level_key,
          ss.school_year_id,
          GREATEST(
            COUNT(DISTINCT roster.event_id)::INT -
              COUNT(DISTINCT attended.event_id)::INT,
            0
          ) AS no_of_absences
        FROM student_scope ss
        LEFT JOIN event_roster_scope roster
          ON roster.college_key = ss.college_key
         AND roster.school_year_id ${scoped ? "=" : "IS NOT DISTINCT FROM"} ss.school_year_id
         AND ${getEventYearLevelExemptionFilterSql(
           "roster.event_id",
           "ss.year_level_key",
           "ss.college_key",
         )}
        LEFT JOIN event_participation attended
          ON attended.normalized_student_id = ss.student_key
          AND attended.event_id = roster.event_id
          AND attended.school_year_id ${scoped ? "=" : "IS NOT DISTINCT FROM"} ss.school_year_id
        GROUP BY ss.student_key, ss.college_key, ss.year_level_key, ss.school_year_id
      ),
      target_records AS (
        SELECT
          ar.id,
          sa.college_key,
          sa.no_of_absences,
          sa.school_year_id
        FROM selected_records selected
        JOIN student_absences sa
          ON selected.student_key = sa.student_key
         AND selected.college_key = sa.college_key
         AND selected.school_year_id ${scoped ? "=" : "IS NOT DISTINCT FROM"} sa.school_year_id
         AND selected.year_level_key IS NOT DISTINCT FROM sa.year_level_key
        JOIN attendance_records ar ON ar.id = selected.id
        WHERE ${resolvedAttendanceSourceSql("ar")} AND ${getAttendanceRecordVisibilitySql("ar")}
        ORDER BY ar.id
        FOR UPDATE OF ar
      ), updated_records AS (
        -- Do not write unchanged rows: each UPDATE fires the calculation-input
        -- tracking trigger, even when the absence count has not changed.
        UPDATE attendance_records ar
        SET no_of_absences = target.no_of_absences, updated_at = NOW()
        FROM target_records target
        WHERE ar.id = target.id
          AND ar.no_of_absences IS DISTINCT FROM target.no_of_absences
        RETURNING ar.*
      ), current_records AS (
        SELECT updated.* FROM updated_records updated
        UNION ALL
        SELECT ar.* FROM target_records target
        JOIN attendance_records ar ON ar.id = target.id
        WHERE NOT EXISTS (SELECT 1 FROM updated_records updated WHERE updated.id = ar.id)
      )
      SELECT ar.*, target.college_key AS attendance_event_roster_college_key,
        target.school_year_id AS attendance_school_year_id
      FROM current_records ar
      JOIN target_records target ON target.id = ar.id
    `,
    [uniqueStudentIds, schoolYearId],
  );

  const records = updatedResult.rows;
  const fines: FineRecord[] = [];

  if (!records.length) {
    return zeroAttendanceSync;
  }

  const existingFineResult = await client.query<{
    attendance_record_id: string;
  }>(
    `
      SELECT attendance_record_id
      FROM fines
      WHERE attendance_record_id = ANY($1::uuid[])
      ${scopeFines ? "AND school_year_id = $2::uuid" : ""}
    `,
    scopeFines ? [records.map((record) => record.id), schoolYearId] : [records.map((record) => record.id)],
  );
  const recordsWithExistingFine = new Set(
    existingFineResult.rows
      .map((row) => row.attendance_record_id)
      .filter(Boolean),
  );
  const recordsByStudentScope = new Map<
    string,
    AttendanceRecordWithEventRosterScope[]
  >();

  records.forEach((record) => {
    const scopeKey = [
      normalizeAttendanceStudentKey(record.student_id),
      cleanText(record.attendance_event_roster_college_key),
      cleanText(record.attendance_school_year_id),
    ].join(":");
    const scopeRecords = recordsByStudentScope.get(scopeKey) ?? [];

    scopeRecords.push(record);
    recordsByStudentScope.set(scopeKey, scopeRecords);
  });

  const recordIdsToRemoveFinesFrom: string[] = [];
  const recordsToSyncFine: AttendanceRecordWithEventRosterScope[] = [];

  recordsByStudentScope.forEach((scopeRecords) => {
    const existingFineRecords = scopeRecords.filter((record) =>
      recordsWithExistingFine.has(record.id),
    );
    const anchorCandidates = existingFineRecords.length
      ? existingFineRecords
      : scopeRecords;
    const anchorRecord = [...anchorCandidates].sort(
      (leftRecord, rightRecord) =>
        getAttendanceRecordSortTime(rightRecord) -
        getAttendanceRecordSortTime(leftRecord),
    )[0];

    if (!anchorRecord) return;

    recordsToSyncFine.push(anchorRecord);

    scopeRecords.forEach((record) => {
      if (record.id !== anchorRecord.id) {
        recordIdsToRemoveFinesFrom.push(record.id);
      }
    });
  });

  if (recordIdsToRemoveFinesFrom.length) {
    await client.query(
      `
        DELETE FROM fines
        WHERE attendance_record_id = ANY($1::uuid[])
        ${scopeFines ? "AND school_year_id = $2::uuid" : ""}
      `,
      scopeFines ? [recordIdsToRemoveFinesFrom, schoolYearId] : [recordIdsToRemoveFinesFrom],
    );
  }

  if (scoped) {
    fines.push(...await syncScopedFinesForAttendanceRecords(client, recordsToSyncFine, schoolYearId));
  } else {
    for (const record of recordsToSyncFine) {
      const fine = await syncFineForAttendanceRecord(client, record, scopeFines);
      if (fine) fines.push(fine);
    }
  }

  return {
    records: uniqueAttendanceRecords([...records, ...zeroAttendanceSync.records]),
    fines: uniqueFineRecords([...fines, ...zeroAttendanceSync.fines]),
  };
}

async function listRecordsByIds(client: PoolClient, ids: string[]) {
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  if (!uniqueIds.length) return [];

  const result = await client.query<AttendanceRecord>(
    `
      SELECT ${ATTENDANCE_RECORD_SELECT}
      FROM attendance_records ar
      LEFT JOIN attendance_events ae ON ae.id = ar.event_id
      LEFT JOIN students s ON LOWER(TRIM(s.student_id)) = LOWER(TRIM(ar.student_id))
      WHERE ar.id = ANY($1::uuid[])
        AND ar.deleted_at IS NULL
      ORDER BY ar.created_at DESC
    `,
    [uniqueIds],
  );

  return result.rows;
}

async function getAttendanceImportById(
  client: PoolClient,
  importId: string,
  includeDeleted = false,
) {
  const result = await client.query<AttendanceImportRecord>(
    `
      SELECT
        ${ATTENDANCE_IMPORT_SELECT}
      FROM attendance_imports ai
      LEFT JOIN attendance_events ae ON ae.id = ai.event_id
      LEFT JOIN users uploader ON uploader.id = ai.uploaded_by
      LEFT JOIN users deleter ON deleter.id = ai.deleted_by
      WHERE ai.id = $1
        AND ($2::BOOLEAN OR ai.deleted_at IS NULL)
      LIMIT 1
    `,
    [importId, includeDeleted],
  );

  return result.rows[0] ? withAttendanceImportRetention(result.rows[0]) : null;
}

async function findDuplicateAttendanceImport(
  client: PoolClient,
  input: {
    fileName: string;
    schoolYearId?: string | null;
    eventId?: string | null;
    eventName?: string | null;
  },
) {
  const fileName = cleanText(input.fileName);
  const schoolYearId = cleanText(input.schoolYearId) || null;
  const eventId = cleanText(input.eventId) || null;
  const eventName = cleanText(input.eventName);

  if (!fileName) return null;

  const result = await client.query<AttendanceImportRecord>(
    `
      SELECT
        ai.*,
        ae.name AS event_name,
        ae.event_order,
        ae.event_start_at,
        ae.event_end_at
      FROM attendance_imports ai
      LEFT JOIN attendance_events ae ON ae.id = ai.event_id
      WHERE LOWER(TRIM(ai.file_name)) = LOWER(TRIM($1))
        AND ($2::uuid IS NULL OR ai.school_year_id = $2::uuid)
        AND (
          ($3::uuid IS NOT NULL AND ai.event_id = $3::uuid)
          OR (
            $3::uuid IS NULL
            AND $4::TEXT <> ''
            AND LOWER(TRIM(COALESCE(ae.name, ''))) = LOWER(TRIM($4::TEXT))
          )
          OR ($3::uuid IS NULL AND $4::TEXT = '')
        )
        AND ai.status = 'saved'
        AND ai.deleted_at IS NULL
      ORDER BY ai.created_at DESC
      LIMIT 1
    `,
    [fileName, schoolYearId, eventId, eventName],
  );

  return result.rows[0] ?? null;
}

async function deleteAttendanceImportRecords(
  client: PoolClient,
  importIds: string[],
) {
  const uniqueImportIds = uniqueCleanTextValues(importIds);
  if (!uniqueImportIds.length) return;

  await lockAttendanceAbsenceSync(client);

  const context = await getAttendanceImportVisibilityContext(
    client,
    uniqueImportIds,
    true,
  );

  await client.query(
    `
      DELETE FROM attendance_final_results
      WHERE import_id = ANY($1::uuid[])
    `,
    [uniqueImportIds],
  );

  await client.query(
    `
      DELETE FROM calculation_results
      WHERE import_ids && $1::uuid[]
    `,
    [uniqueImportIds],
  );

  await client.query(
    `
      DELETE FROM fines
      WHERE attendance_record_id IN (
        SELECT id FROM attendance_records WHERE import_id = ANY($1::uuid[])
      )
    `,
    [uniqueImportIds],
  );

  await client.query(
    "DELETE FROM attendance_records WHERE import_id = ANY($1::uuid[])",
    [uniqueImportIds],
  );
  await client.query(
    "DELETE FROM attendance_imports WHERE id = ANY($1::uuid[])",
    [uniqueImportIds],
  );

  await recomputeAttendanceAfterImportVisibilityChange(client, context);
}

export async function previewAttendanceFileBase(
  file: UploadedAttendanceFile,
): Promise<AttendancePreviewResult> {
  if (!file?.buffer?.length) {
    throw createValidationError("Please upload a valid .xlsx or .csv file.");
  }

  const extension = getFileExtension(file.originalname);
  const parsedFile = await parseFileToRawRows(file);
  const preview = buildPreview(
    file.originalname,
    extension.replace(".", "") || file.mimetype || "unknown",
    parsedFile.rawRows,
    parsedFile.detectedEvent,
  );

  if (!preview.rows.length) {
    throw createValidationError(
      `No valid attendance rows found in "${file.originalname}". Check that the workbook has student IDs and attendance columns.`,
    );
  }

  return preview;
}

async function findSchoolYearIdForAttendancePreview(
  preview: AttendancePreviewResult,
) {
  const metadataSchoolYearId = await findSchoolYearIdFromAttendanceMetadata(
    preview.detectedEvent.schoolYearLabel,
  );
  if (metadataSchoolYearId) return metadataSchoolYearId;

  const timestamp =
    preview.detectedEvent.eventStartAt ||
    preview.detectedEvent.eventEndAt ||
    preview.rows.find((row) => row.scannedAt)?.scannedAt;
  if (!timestamp) return "";

  const normalized = normalizeOptionalTimestamp(timestamp);
  if (normalized.error || !normalized.value) return "";

  const result = await query<SchoolYearRecord>(
    `
      SELECT *
      FROM school_years
      WHERE $1::date BETWEEN starts_at AND ends_at
      ORDER BY is_active DESC, semester ASC
      LIMIT 1
    `,
    [normalized.value],
  );
  return result.rows[0]?.id ?? "";
}

function getBatchAttendanceCandidate(
  preview: AttendancePreviewResult,
  candidatePreview: AttendancePreviewResult,
  candidateIndex: number,
): AttendanceEventMergeCandidate | null {
  if (
    isProtectedSoeSessionMergeConflict(
      preview.detectedEvent.eventName,
      candidatePreview.detectedEvent.eventName,
    )
  ) {
    return null;
  }

  const match = scoreAttendanceEventIdentity(
    {
      name: preview.detectedEvent.eventName,
      startAt: preview.detectedEvent.eventStartAt,
      endAt: preview.detectedEvent.eventEndAt,
    },
    {
      name: candidatePreview.detectedEvent.eventName,
      startAt: candidatePreview.detectedEvent.eventStartAt,
      endAt: candidatePreview.detectedEvent.eventEndAt,
    },
  );
  if (match.score < 0.58 || haveConflictingAttendanceEventDates(
    { name: preview.detectedEvent.eventName, startAt: preview.detectedEvent.eventStartAt, endAt: preview.detectedEvent.eventEndAt },
    { name: candidatePreview.detectedEvent.eventName, startAt: candidatePreview.detectedEvent.eventStartAt, endAt: candidatePreview.detectedEvent.eventEndAt },
  )) return null;

  const attendeesCount = new Set(
    candidatePreview.rows
      .filter((row) => !row.errors.length)
      .map((row) => cleanText(row.studentId).toLowerCase())
      .filter(Boolean),
  ).size;

  return {
    source: "batch",
    eventId: null,
    batchFileIndex: candidateIndex,
    eventName:
      cleanText(candidatePreview.detectedEvent.eventName) ||
      getFileNameWithoutExtension(candidatePreview.fileName),
    eventStartAt: candidatePreview.detectedEvent.eventStartAt,
    eventEndAt: candidatePreview.detectedEvent.eventEndAt,
    attendeesCount,
    score: match.score,
    confidence: match.confidence,
    reasons: match.reasons,
  };
}

// The upload college is an import-level scope, never an event identity.
const ATTENDANCE_UPLOAD_COLLEGES = [
  "College of Business Administration",
  "College of Teacher Education",
  "College of Computing Studies",
  "College of Agriculture and Forestry",
  "College of Liberal Arts, Mathematics and Sciences",
  "School of Engineering",
  "School of Criminal Justice Education",
] as const;

export function isValidAttendanceUploadCollege(value: unknown): boolean {
  const key = normalizeCollegeKey(value);
  return Boolean(key && ATTENDANCE_UPLOAD_COLLEGES.some(
    (college) => normalizeCollegeKey(college) === key,
  ));
}

function requireAttendanceUploadCollege(value: unknown): { key: string; label: string } {
  const key = normalizeCollegeKey(value);
  const label = ATTENDANCE_UPLOAD_COLLEGES.find(
    (college) => normalizeCollegeKey(college) === key,
  );
  if (!key || !label) {
    throw createValidationError("Select a college before uploading.", 400);
  }
  return { key, label };
}

// A selected college is the fallback for blank file cells, not a restriction on
// other recognised colleges in the same attendance file. Overrides are keyed by
// the original spreadsheet row number and are verified on the server.
function scopeAttendancePreviewToCollege(
  preview: AttendancePreviewResult,
  selectedCollege: string | undefined,
  overrides: Record<string, string> = {},
): AttendancePreviewResult {
  if (!selectedCollege) return preview;
  const fallback = requireAttendanceUploadCollege(selectedCollege);
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
    throw createValidationError("Invalid row college assignments.", 400);
  }
  const knownRowNumbers = new Set(preview.rows.map((row) => String(row.rowNumber)));
  const normalizedOverrides = new Map<string, string>();
  for (const [rowNumber, college] of Object.entries(overrides)) {
    if (!knownRowNumbers.has(rowNumber)) {
      throw createValidationError(`Row ${rowNumber} was not found in ${preview.fileName}.`, 400);
    }
    const valid = requireAttendanceUploadCollege(college);
    normalizedOverrides.set(rowNumber, valid.label);
  }
  const rows = preview.rows.map((row) => {
    const original = row.masterlist_original ?? { studentId: row.studentId, name: row.name, college: row.college, program: row.program, yearLevel: row.yearLevel };
    if (row.masterlist_status && row.masterlist_status !== "unmatched" && row.masterlist_status !== "no_masterlist") return row;
    const incomingCollege = cleanText(row.college);
    const assignedCollege = normalizedOverrides.get(String(row.rowNumber));
    const candidateCollege = assignedCollege || incomingCollege || fallback.label;
    const canonicalCollege = ATTENDANCE_UPLOAD_COLLEGES.find(
      (college) => normalizeCollegeKey(college) === normalizeCollegeKey(candidateCollege),
    );
    const collegeError = !canonicalCollege
      ? `Row ${row.rowNumber}, student ${row.studentId || "unknown"} (${row.name || "unnamed"}): unrecognised college "${candidateCollege}". Assign a college from the list before uploading.`
      : "";
    return {
      ...row,
      college: canonicalCollege || candidateCollege,
      masterlist_original: original,
      errors: [
        ...row.errors.filter((error) => !error.includes(": unrecognised college ")),
        ...(collegeError ? [collegeError] : []),
      ],
    };
  });
  const rowsValid = rows.filter((row) => row.errors.length === 0).length;
  return { ...preview, rows, rowsValid, rowsInvalid: rows.length - rowsValid };
}

// Multi-event workbooks must be reviewed row by row. Never infer that the
// first detected event applies to every row of an all-events export.
function applyReviewedRowEvents(
  preview: AttendancePreviewResult,
  option: Pick<SaveRowsInput, "rowEventOverrides" | "rowEventsReviewed">,
): AttendancePreviewResult {
  const rowEventIdentities = new Set(preview.rows
    .map((row) => JSON.stringify([
      normalizeAttendanceEventIdentityName(row.eventName),
      cleanText(row.eventStartAt), cleanText(row.eventEndAt),
    ])));
  const isMultipleEventFile = rowEventIdentities.size > 1;
  if (!isMultipleEventFile && !option.rowEventsReviewed) return preview;
  if (!option.rowEventsReviewed) {
    throw createValidationError(
      `"${preview.fileName}" contains ${rowEventIdentities.size} different row events. Review every row event and confirm the assignments before saving.`, 409,
    );
  }
  const overrides = option.rowEventOverrides;
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
    throw createValidationError(`Review row events in "${preview.fileName}" before saving.`, 400);
  }
  const validNumbers = new Set(preview.rows.map((row) => String(row.rowNumber)));
  for (const key of Object.keys(overrides)) {
    if (!validNumbers.has(key)) throw createValidationError(`Unknown event assignment for row ${key}.`, 400);
  }
  const rows = preview.rows.map((row) => {
    const assignment = overrides[String(row.rowNumber)];
    if (!assignment || typeof assignment !== "object" || Array.isArray(assignment)) {
      throw createValidationError(`Row ${row.rowNumber} in "${preview.fileName}" needs an event assignment.`, 400);
    }
    const eventId = cleanText(assignment.eventId);
    const eventName = cleanText(assignment.eventName);
    if ((!eventId && !eventName) || (eventId && eventName)) {
      throw createValidationError(`Choose an existing event or a new event name for row ${row.rowNumber}.`, 400);
    }
    const startAt = normalizeOptionalTimestamp(assignment.eventStartAt, "Event start at");
    const endAt = normalizeOptionalTimestamp(assignment.eventEndAt, "Event end at");
    if (startAt.error || endAt.error || (startAt.value && endAt.value &&
        new Date(endAt.value).getTime() < new Date(startAt.value).getTime())) {
      throw createValidationError(`Invalid event date range for row ${row.rowNumber}.`, 400);
    }
    return {
      ...row,
      eventId: eventId || undefined,
      eventName: eventName,
      eventStartAt: startAt.value ?? undefined,
      eventEndAt: endAt.value ?? undefined,
      // Only explicit create decisions may create a new independent event.
      eventForceCreate: !eventId && Boolean(assignment.forceCreateEvent),
    };
  });
  return { ...preview, rows };
}

function assertNoInvalidAttendanceColleges(preview: AttendancePreviewResult) {
  const errors = preview.rows.flatMap((row) =>
    row.errors.filter((error) => error.includes(": unrecognised college ")),
  );
  if (errors.length) {
    throw createValidationError(
      `Invalid college in ${preview.fileName}: ${errors.join(" ")}`,
      400,
    );
  }
}

export async function previewAttendanceFiles(
  files: UploadedAttendanceFile[],
  college?: string | (string | undefined)[],
  rowCollegeOverrides?: Record<string, string>[],
  tolerateInvalidFiles = false,
  requestedSchoolYearId?: string,
  reconcilePreview = true,
): Promise<AttendancePreviewResult[]> {
  const selectedColleges = Array.isArray(college) ? college : files.map(() => college);
  const previews = await Promise.all(files.map(async (file, index) => {
    try {
      const preview = await previewAttendanceFileBase(file);
      return scopeAttendancePreviewToCollege(
        preview, selectedColleges[index], rowCollegeOverrides?.[index] ?? {},
      );
    } catch (error) {
      // The review screen must show which workbook is unusable while keeping
      // valid previews visible. Saving still uses strict, fail-fast validation.
      if (!tolerateInvalidFiles || !(error instanceof Error) ||
          (error as Error & { statusCode?: number }).statusCode !== 400) throw error;
      return {
        ...buildPreview(file.originalname, file.originalname.split('.').pop() || 'unknown', []),
        previewError: error.message,
      };
    }
  }));
  const schoolYearIds = await Promise.all(
    previews.map((preview) => preview.previewError ? Promise.resolve("") : (requestedSchoolYearId ? Promise.resolve(requestedSchoolYearId) : findSchoolYearIdForAttendancePreview(preview))),
  );

  if (reconcilePreview) {
    const client = await pool.connect();
    try {
      const cache: MasterlistCache = new Map();
      for (const [index, preview] of previews.entries()) {
        if (preview.previewError) continue;
        // Workbook metadata identifies the term; the selected year is a fallback.
        let yearId = schoolYearIds[index] || requestedSchoolYearId;
        if (!yearId) {
          const range = getSchoolYearRangeFromDate(getFirstValidSchoolYearDate([
            preview.detectedEvent.eventStartAt, preview.detectedEvent.eventEndAt,
            preview.rows.find(row => row.scannedAt)?.scannedAt,
          ]));
          const existing = await client.query<SchoolYearRecord>(
            "SELECT * FROM school_years WHERE name=$1 ORDER BY is_active DESC, semester ASC", [range.name],
          );
          yearId = existing.rows.length === 1 ? existing.rows[0].id : existing.rows.find(year => year.is_active)?.id ?? "";
        }
        if (!yearId) continue;
        const rows: ParsedAttendanceRow[] = [];
        for (const row of preview.rows) rows.push(await reconcileAttendanceRow(client, yearId, row, cache));
        preview.rows = rows;
        preview.rowsValid = preview.rows.filter(row => !row.errors.length).length;
        preview.rowsInvalid = preview.rows.length - preview.rowsValid;
      }
    } finally { client.release(); }
  }

  await Promise.all(
    previews.map(async (preview, index) => {
      if (preview.previewError) return;
      const existingCandidates = await rankAttendanceEventCandidates({
        metadata: preview.detectedEvent,
        schoolYearId: schoolYearIds[index] || undefined,
      });
      const batchCandidates = previews
        .map((candidatePreview, candidateIndex) => {
          if (candidateIndex === index || candidatePreview.previewError) return null;
          const currentSchoolYearId = schoolYearIds[index];
          const candidateSchoolYearId = schoolYearIds[candidateIndex];
          if (
            currentSchoolYearId &&
            candidateSchoolYearId &&
            currentSchoolYearId !== candidateSchoolYearId
          ) {
            return null;
          }
          return getBatchAttendanceCandidate(
            preview,
            candidatePreview,
            candidateIndex,
          );
        })
        .filter(
          (candidate): candidate is AttendanceEventMergeCandidate =>
            Boolean(candidate),
        );

      preview.detectedEvent.mergeCandidates = [
        ...existingCandidates,
        ...batchCandidates,
      ]
        .sort((left, right) => right.score - left.score)
        .slice(0, 8);
    }),
  );

  return previews;
}

export async function previewAttendanceFile(
  file: UploadedAttendanceFile,
): Promise<AttendancePreviewResult> {
  return (await previewAttendanceFiles([file]))[0];
}

export function prepareAttendanceRowsForSave(input: SaveRowsInput) {
  const selected = requireAttendanceUploadCollege(input.college);
  const preview = scopeAttendancePreviewToCollege(buildPreview(
    input.fileName ?? "manual-import",
    input.fileType ?? "json",
    input.rows,
  ), selected.label, input.rowCollegeOverrides);
  const validRows = preview.rows.filter((row) => !row.errors.filter(e => !e.includes(": unrecognised college ")).length);

  if (!validRows.length) {
    throw createValidationError(
      "No parseable attendance rows were found in the uploaded attendance file.",
    );
  }

  const fallbackEventName = getFileNameWithoutExtension(input.fileName ?? "");
  const hasExplicitOrRowEventContext = Boolean(
    cleanText(input.eventId) ||
    cleanText(input.eventName) ||
    cleanText(input.resumeImportId) ||
    validRows.some((row) => row.eventName),
  );
  const resolvedInput =
    !hasExplicitOrRowEventContext && fallbackEventName
      ? { ...input, eventName: fallbackEventName }
      : input;
  const hasEventContext = Boolean(
    cleanText(resolvedInput.eventId) ||
    cleanText(resolvedInput.eventName) ||
    cleanText(resolvedInput.resumeImportId) ||
    validRows.some((row) => row.eventName),
  );

  if (!hasEventContext) {
    throw createValidationError(
      "Unable to determine an event for this attendance import.",
    );
  }

  return { input: resolvedInput, preview, validRows };
}

export async function saveAttendanceRowsWithClient(
  client: PoolClient,
  originalInput: SaveRowsInput,
  suppliedPreview?: AttendancePreviewResult,
  masterlistCache: MasterlistCache = new Map(),
  maintenance = false,
): Promise<SavedAttendanceImportResult> {
  if(!maintenance) await lockAttendanceAbsenceSync(client);
  assertAttendanceImportNotCancelled(originalInput);
  const prepared = suppliedPreview
    ? {
        input: originalInput,
        preview: suppliedPreview,
        validRows: suppliedPreview.rows.filter((row) => !row.errors.length),
      }
    : prepareAttendanceRowsForSave(originalInput);
  let input = prepared.input;
  const selectedCollege = requireAttendanceUploadCollege(input.college);
  let preview = scopeAttendancePreviewToCollege(
    prepared.preview, selectedCollege.label, input.rowCollegeOverrides,
  );
  preview = applyReviewedRowEvents(preview, input);
  let validRows = preview.rows.filter((row) => !row.errors.filter(e => !e.includes(": unrecognised college ")).length);

  if (!validRows.length) {
    throw createValidationError(
      "No parseable attendance rows were found in the uploaded attendance file.",
    );
  }

  const fallbackEventName = getFileNameWithoutExtension(input.fileName ?? "");
  if (
    !cleanText(input.eventId) &&
    !cleanText(input.eventName) &&
    !validRows.some((row) => row.eventName) &&
    fallbackEventName
  ) {
    input = { ...input, eventName: fallbackEventName };
  }

  const existingImport = input.resumeImportId
    ? await getAttendanceImportById(client, input.resumeImportId)
    : null;

  if (input.resumeImportId && !existingImport) {
    throw createValidationError(
      "The resumable attendance import could not be found. Please start the import again.",
      404,
    );
  }

  const defaultEvent =
    !input.rowEventsReviewed && (cleanText(input.eventId) || cleanText(input.eventName))
      ? await findOrCreateAttendanceEvent(client, input)
      : existingImport?.event_id
        ? await getAttendanceEventById(client, existingImport.event_id)
        : null;
  const resolvedSchoolYearId =
    defaultEvent?.school_year_id ?? existingImport?.school_year_id ??
    (await resolveSchoolYearId(client, input.schoolYearId, [
      input.eventStartAt,
      input.eventEndAt,
      validRows.find((row) => row.scannedAt)?.scannedAt,
    ]));

  const knownRowNumbers = new Set(preview.rows.map(row => String(row.rowNumber)));
  for (const n of Object.keys(input.rowMasterlistOverrides ?? {})) {
    if (!knownRowNumbers.has(n)) throw createValidationError(`Row ${n} was not found in ${preview.fileName}.`, 400);
  }
  await emitAttendanceImportProgress(input.onProgress, {
    stage: "saving", percent: 15, message: "Matching attendance rows against the masterlist...",
    totalRows: preview.rows.length,
  });
  const correctedRows: ParsedAttendanceRow[] = [];
  for (const row of preview.rows) {
    const studentNumber = input.rowMasterlistOverrides?.[String(row.rowNumber)];
    correctedRows.push(studentNumber
      ? await applyMasterlistReconciliation(client, resolvedSchoolYearId, row, studentNumber, masterlistCache)
      : await reconcileAttendanceRow(client, resolvedSchoolYearId, row, masterlistCache));
  }
  preview = { ...preview, rows: correctedRows, rowsValid: correctedRows.filter(row => !row.errors.length).length, rowsInvalid: correctedRows.filter(row => row.errors.length).length };
  assertNoInvalidAttendanceColleges(preview);
  validRows = preview.rows.filter(row => !row.errors.length);
  if (!validRows.length) throw createValidationError("No parseable attendance rows were found in the uploaded attendance file.");

  if (!existingImport && !(await loadMasterlist(client, resolvedSchoolYearId, masterlistCache)).rows.length) {
    const duplicateImport = await findDuplicateAttendanceImport(client, {
      fileName: preview.fileName,
      schoolYearId: resolvedSchoolYearId,
      eventId: defaultEvent?.id ?? input.eventId,
      eventName: defaultEvent?.name ?? input.eventName,
    });

    if (duplicateImport) {
      throw createValidationError(
        `The attendance file "${preview.fileName}" has already been uploaded for this event. Delete the existing uploaded file before uploading it again.`,
        409,
      );
    }
  }

  const importRecord = existingImport
    ? (
        await client.query<AttendanceImportRecord>(
          `
            UPDATE attendance_imports
            SET
              school_year_id = COALESCE(school_year_id, $6),
              event_id = COALESCE(event_id, $2),
              event_name_snapshot = COALESCE(NULLIF(event_name_snapshot, ''), NULLIF($7, '')),
              uploaded_by = COALESCE(uploaded_by, $8::uuid),
              college_key = $9,
              college_label = $10,
              rows_total = rows_total + $3,
              rows_valid = rows_valid + $4,
              rows_invalid = rows_invalid + $5,
              status = 'saved'
            WHERE id = $1
              AND deleted_at IS NULL
            RETURNING *
          `,
          [
            existingImport.id,
            defaultEvent?.id ?? null,
            preview.rowsTotal,
            preview.rowsValid,
            preview.rowsInvalid,
            resolvedSchoolYearId,
            defaultEvent?.name ?? input.eventName ?? null,
            cleanText(input.uploadedBy) || null,
            selectedCollege.key,
            selectedCollege.label,
          ],
        )
      ).rows[0]
    : (
        await client.query<AttendanceImportRecord>(
          `
            INSERT INTO attendance_imports (
              school_year_id,
              event_id,
              event_name_snapshot,
              uploaded_by,
              file_name,
              file_type,
              rows_total,
              rows_valid,
              rows_invalid,
              status,
              college_key,
              college_label
            )
            VALUES ($1, $2, $3, $4::uuid, $5, $6, $7, $8, $9, 'saved', $10, $11)
            RETURNING *
          `,
          [
            resolvedSchoolYearId,
            defaultEvent?.id ?? null,
            defaultEvent?.name ?? input.eventName ?? null,
            cleanText(input.uploadedBy) || null,
            preview.fileName,
            preview.fileType,
            preview.rowsTotal,
            preview.rowsValid,
            preview.rowsInvalid,
            selectedCollege.key,
            selectedCollege.label,
          ],
        )
      ).rows[0];

  const importId = importRecord.id;
  const savedRecordIds: string[] = [];
  const validationInvalidRows: AttendanceImportReconciliation["rowsInvalid"] = preview.rows
    .filter((row) => row.errors.length > 0)
    .map((row) => ({
      rowNumber: row.rowNumber,
      studentId: row.studentId,
      name: row.name,
      errors: row.errors,
    }));
  const mergeResult = mergeAttendanceImportRowsByStudentAndEvent(validRows, input);
  const reviewedEventCache = new Map<string, AttendanceEventRecord>();
  const rowsToSave = mergeResult.rows;
  const exemptionCache = new Map<string, string | null>();
  const rowsExempted: AttendanceImportReconciliation["rowsExempted"] = [];
  const stageCounts = {
    parsed: preview.rowsTotal,
    normalized: preview.rows.length,
    valid: validRows.length,
    merged: rowsToSave.length,
    saved: 0,
    distinctFinalResults: 0,
  };

  await emitAttendanceImportProgress(input.onProgress, {
    stage: "saving",
    percent: 25,
    message: input.resumeImportId
      ? "Saving remaining attendance records..."
      : "Saving attendance records...",
    processedRows: 0,
    totalRows: rowsToSave.length,
    savedRecords: 0,
    stageCounts,
  });

  for (const [index, row] of rowsToSave.entries()) {
    assertAttendanceImportNotCancelled(input);

    const rowEventId = input.rowEventsReviewed ? cleanText(row.eventId) : "";
    const rowEventName = input.rowEventsReviewed ? cleanText(row.eventName) : "";
    const rowEventKey = JSON.stringify([
      rowEventId, rowEventName, cleanText(row.eventStartAt),
      cleanText(row.eventEndAt), Boolean(row.eventForceCreate),
    ]);
    let event = input.rowEventsReviewed ? reviewedEventCache.get(rowEventKey) ?? null : defaultEvent;
    if (!event && input.rowEventsReviewed) {
      event = await findOrCreateAttendanceEvent(client, {
        schoolYearId: resolvedSchoolYearId,
        eventId: rowEventId || undefined,
        eventName: rowEventName || undefined,
        eventStartAt: row.eventStartAt,
        eventEndAt: row.eventEndAt,
        forceCreateEvent: Boolean(row.eventForceCreate),
      });
      if (event && event.school_year_id !== resolvedSchoolYearId) {
        throw createValidationError(`Row ${row.rowNumber} references an event in a different school year.`, 400);
      }
      if (event) reviewedEventCache.set(rowEventKey, event);
    }
    if (!event && row.eventName && !defaultEvent) {
      event = await findOrCreateAttendanceEvent(client, {
        ...input,
        ...(row.masterlist_status ? { schoolYearId: resolvedSchoolYearId } : {}),
        eventName: row.eventName,
        eventStartAt: row.eventStartAt ?? input.eventStartAt,
        eventEndAt: row.eventEndAt ?? input.eventEndAt,
      }, row.eventName);
    }

    if (!event) {
      throw createValidationError(
        "Event name is required when saving an uploaded attendance file.",
      );
    }

    if (row.masterlist_status && event.school_year_id && event.school_year_id !== resolvedSchoolYearId) throw createValidationError("Masterlist attendance cannot be saved into another school year.", 400);
    const recordCollege = row.masterlist_status && row.masterlist_status !== "no_masterlist" ? row.college ?? "" : await getEffectiveAttendanceCollege(
      client,
      row.studentId,
      row.college,
    );
    const exemptionReason = row.masterlist_status === "unmatched" ? null : await getImportRowExemptionReason(
      client, event, recordCollege, row.yearLevel, exemptionCache,
    );
    if (exemptionReason) {
      rowsExempted.push({
        rowNumber: row.rowNumber,
        studentId: row.studentId,
        name: row.name,
        eventName: event.name,
        reason: exemptionReason,
      });
      await emitAttendanceImportProgress(input.onProgress, {
        stage: "saving",
        percent: getAttendanceRowSaveProgressPercent(index + 1, rowsToSave.length),
        message: `${rowsExempted.length} event-exempted attendee row(s) excluded.`,
        processedRows: index + 1,
        totalRows: rowsToSave.length,
        savedRecords: savedRecordIds.length,
        stageCounts: { ...stageCounts, saved: savedRecordIds.length },
      });
      continue;
    }

    if (row.studentId && row.name && (!row.masterlist_status || row.masterlist_status === "no_masterlist")) {
      await upsertStudent(client, row);
    }
    const record = await insertAttendanceRecord(
      client,
      importId,
      event.id,
      event.school_year_id ?? importRecord.school_year_id,
      row,
    );
    savedRecordIds.push(record.id);

    await emitAttendanceImportProgress(input.onProgress, {
      stage: "saving",
      percent: getAttendanceRowSaveProgressPercent(index + 1, rowsToSave.length),
      message: input.resumeImportId
        ? "Saving remaining attendance records..."
        : "Saving attendance records...",
      processedRows: index + 1,
      totalRows: rowsToSave.length,
      savedRecords: savedRecordIds.length,
      stageCounts: { ...stageCounts, saved: savedRecordIds.length },
    });
  }

  // A fully exempt workbook is still a successfully imported workbook. Keep its
  // saved attendance_imports row (and import ID) for auditing and Repository Sync,
  // but never create attendance or fine records for exempt students. The event's
  // college/year-level exemptions are neither changed nor removed.
  const fullyExempt = savedRecordIds.length === 0 && rowsExempted.length > 0;

  assertAttendanceImportNotCancelled(input);
  await emitAttendanceImportProgress(input.onProgress, {
    stage: "syncing",
    percent: 90,
    message: fullyExempt
      ? `Workbook accepted: ${rowsExempted.length} exempt attendance row(s) excluded; no attendance created.`
      : "Syncing absences and fines...",
    processedRows: rowsToSave.length,
    totalRows: rowsToSave.length,
    savedRecords: savedRecordIds.length,
    stageCounts: { ...stageCounts, saved: savedRecordIds.length },
  });

  const schoolYearId = importRecord.school_year_id ?? undefined;
  // Maintenance batches reconcile once per school year after every workbook is written.
  const hasMasterlist = schoolYearId && !maintenance
    ? await reconcileMasterlistForAttendanceUpload(client, schoolYearId, masterlistCache)
    : false;
  // Exempt-only imports do not enter the existing post-commit refresh. A masterlist
  // import still reconciles existing students and rebuilds this term in that case.
  const scopedSync = hasMasterlist && schoolYearId && (!input.deferDerivedRefresh || (fullyExempt && !maintenance))
    ? await syncMasterlistAbsences(client, schoolYearId)
    : null;
  const synced = scopedSync ?? (input.deferDerivedRefresh || fullyExempt
    ? { fines: [] as FineRecord[] }
    : await syncAbsencesForAttendanceRecordIds(client, savedRecordIds));
  const savedRecords = await listRecordsByIds(client, savedRecordIds);

  if (hasMasterlist && schoolYearId && (!input.deferDerivedRefresh || (fullyExempt && !maintenance))) {
    await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, [schoolYearId]);
  } else if (!input.deferDerivedRefresh && !fullyExempt) {
    await refreshAttendanceFinalResultsWithClient(client, { schoolYearId, importId });
    await refreshCalculationResultsWithClient(client, { schoolYearId });
    await refreshPenaltyResultsForSchoolYearWithClient(client, schoolYearId);
  }

  const normalizedStudentIds = Array.from(
    new Set(rowsToSave.map((row) => cleanText(row.studentId).toLowerCase()).filter(Boolean)),
  );
  const distinctFinalResults = !input.deferDerivedRefresh && normalizedStudentIds.length
    ? Number(
        (
          await client.query<{ count: string }>(
            `
              SELECT COUNT(*)::TEXT AS count
              FROM attendance_final_results afr
              WHERE afr.school_year_id IS NOT DISTINCT FROM $1::uuid
                AND LOWER(TRIM(afr.student_id)) = ANY($2::text[])
                AND ${getAttendanceFinalResultVisibilitySql("afr")}
            `,
            [schoolYearId ?? null, normalizedStudentIds],
          )
        ).rows[0]?.count ?? 0,
      )
    : 0;
  const finalStageCounts = {
    ...stageCounts,
    saved: savedRecords.length,
    distinctFinalResults,
  };
  const reconciliation: AttendanceImportReconciliation = {
    rowsInSource: preview.rowsTotal,
    rowsInvalid: validationInvalidRows.sort(
      (left, right) => left.rowNumber - right.rowNumber,
    ),
    rowsMerged: mergeResult.mergedRows,
    rowsExempted,
    rowsSaved: savedRecords.length,
    stageCounts: finalStageCounts,
  };

  await emitAttendanceImportProgress(input.onProgress, {
    stage: "syncing",
    percent: 96,
    message: fullyExempt
      ? "Workbook imported with zero attendance records; event exemptions remain in effect."
      : "Finalizing attendance import...",
    processedRows: rowsToSave.length,
    totalRows: rowsToSave.length,
    savedRecords: savedRecords.length,
    createdFines: synced.fines.length,
    stageCounts: finalStageCounts,
  });

  return {
    ...preview,
    importId,
    event: defaultEvent,
    savedRecords,
    createdFines: synced.fines,
    reconciliation,
  };
}

export async function planCommittedImportMaintenance(client:PoolClient,imports:SavedAttendanceImportResult[],onProgress?: (progress: MasterlistProgress) => void) {
  const masterlistCache: MasterlistCache = new Map();
  const scopes:MaintenanceRefreshScope[]=[];
  const schoolYears=new Set<string|null>();
  const masterlistYears=new Map<string,AttendanceRecord[]>();
  const legacyStudents=new Set<string>();
  for(const imported of imports){
    const record=(await client.query<{school_year_id:string|null}>("SELECT school_year_id FROM attendance_imports WHERE id=$1 AND deleted_at IS NULL",[imported.importId])).rows[0];
    if(!record)throw createValidationError("Saved attendance import no longer exists.",404);
    const schoolYearId=record.school_year_id;
    if(schoolYearId && (await loadMasterlist(client,schoolYearId,masterlistCache)).rows.length){
      let savedRecords=masterlistYears.get(schoolYearId);
      if(!savedRecords){
        savedRecords=[];
        masterlistYears.set(schoolYearId,savedRecords);
        onProgress?.({ stage: "reconciling_records", percent: 0, message: "Reconciling saved workbooks with the school-year masterlist..." });
        await reconcileMasterlistForAttendanceUpload(client,schoolYearId,masterlistCache,onProgress);
      }
      // The global reconciliation may update the source record snapshots.
      imported.savedRecords = await listRecordsByIds(client, imported.savedRecords.map(row => row.id));
      for(const saved of imported.savedRecords)savedRecords.push(saved);
    } else if(imported.savedRecords.length){
      const keys=await getAttendanceRecordEventRosterCollegeKeys(client,imported.savedRecords.map(row=>row.id));
      for(const id of await getAttendanceStudentIdsByEventRosterCollegeKeys(client,keys))legacyStudents.add(id);
      schoolYears.add(schoolYearId);
    }
  }
  for(const [schoolYearId,savedRecords] of masterlistYears){
    const keys=await getAttendanceRecordEventRosterCollegeKeys(client,savedRecords.map(row=>row.id));
    // The helper retains null college keys as empty strings and excludes
    // unattached records; neither can safely define a complete event roster.
    if(savedRecords.length && (!keys.length || keys.some(key=>!key) || savedRecords.some(row=>!row.event_id))){
      const ids=(await client.query<{student_id:string}>(`SELECT student_number AS student_id FROM student_masterlist WHERE school_year_id=$1 UNION SELECT DISTINCT ar.student_id FROM attendance_records ar WHERE school_year_id=$1 AND ${getAttendanceRecordVisibilitySql("ar")} AND ar.masterlist_status IS DISTINCT FROM 'unmatched'`,[schoolYearId])).rows.map(r=>r.student_id);
      scopes.push({schoolYearId,studentIds:uniqueCleanTextValues(ids),scopeFines:true});
    } else {
      const affected=savedRecords.map(row=>row.student_id);
      if(keys.length){
        const ids=(await client.query<{student_number:string}>(`SELECT ml.student_number FROM student_masterlist ml WHERE ml.school_year_id=$1 AND ${getCanonicalCollegeKeySql("ml","ml")} = ANY($2::text[])`,[schoolYearId,keys])).rows;
        for(const row of ids)affected.push(row.student_number);
      }
      scopes.push({schoolYearId,studentIds:uniqueCleanTextValues(affected),scopeFines:true,studentKeysOnly:true});
    }
  }
  if(legacyStudents.size)scopes.unshift({schoolYearId:null,studentIds:[...legacyStudents],skipRefresh:true});
  for(const schoolYearId of schoolYears)scopes.push({schoolYearId});
  return scopes;
}
export async function finishCommittedImportMaintenance(client:PoolClient,imports:SavedAttendanceImportResult[],fines:FineRecord[]) {
  for(const imported of imports){
    const ids=imported.savedRecords.map(row=>row.id);
    imported.createdFines=filterAttendanceFinesByRecordIds(fines,ids);
    const keys=[...new Set(imported.savedRecords.map(row=>cleanText(row.student_id).toLowerCase()).filter(Boolean))];
    if(keys.length){
      const counts=await client.query<{count:string}>(`SELECT COUNT(*)::TEXT AS count FROM attendance_final_results afr WHERE afr.school_year_id IS NOT DISTINCT FROM (SELECT school_year_id FROM attendance_imports WHERE id=$1) AND LOWER(TRIM(afr.student_id))=ANY($2::text[]) AND ${getAttendanceFinalResultVisibilitySql("afr")}`,[imported.importId,keys]);
      imported.reconciliation.stageCounts.distinctFinalResults=Number(counts.rows[0]?.count??0);
    }
  }
}
/**
 * Post-commit reconciliation. The uploaded source rows must not disappear if an
 * expensive whole-year calculation times out. Reconciliation itself remains
 * atomic, so a failed refresh cannot leave a half-updated fines snapshot.
 */
async function finalizeCommittedAttendanceImports(
  imports: SavedAttendanceImportResult[],
  onProgress?: AttendanceImportProgressCallback,
): Promise<string[]> {
  // A zero-record import is complete as soon as its import metadata commits.
  // Rebuilding an entire school year for exempt-only workbooks is unnecessary
  // and may keep Repository Sync waiting even though no attendance was changed.
  const importsWithAttendance = imports.filter((item) => item.savedRecords.length > 0);
  if (!importsWithAttendance.length) return [];
  // The imported rows have already committed. Report recalculation separately:
  // reaching the last file is not the same as completing the whole import.
  const savedRecords = imports.reduce((count, item) => count + item.savedRecords.length, 0);
  const reportSync = (percent: number, message: string) => emitAttendanceImportProgress(onProgress, {
    stage: "syncing", percent, message,
    processedRows: savedRecords, totalRows: savedRecords, savedRecords,
    createdFines: imports.reduce((count, item) => count + item.createdFines.length, 0),
  });
  try {
    await withTransaction(async (client) => {
      // Full-year recalculation can be significantly slower than row inserts.
      // Scope this timeout to this transaction rather than relaxing global DB limits.
      const timeout = Number(process.env.ATTENDANCE_IMPORT_REFRESH_TIMEOUT_MS ?? 180000);
      const durationMs = Number.isFinite(timeout)
        ? Math.min(600000, Math.max(60000, Math.round(timeout))) : 180000;
      await client.query("SELECT set_config('statement_timeout', $1, true)", [`${durationMs}ms`]);
      await lockAttendanceAbsenceSync(client);

      const schoolYears = new Set<string | null>();
      const importSchoolYears = new Map<string, string | null>();
      const masterlistCache: MasterlistCache = new Map();
      const masterlistSynced = new Map<string, FineRecord[]>();
      for (const [index, imported] of importsWithAttendance.entries()) {
        await reportSync(94, `Synchronizing absences and fines (${index + 1} of ${importsWithAttendance.length} imports)...`);
        const result = await client.query<{ school_year_id: string | null }>(
          "SELECT school_year_id FROM attendance_imports WHERE id = $1 AND deleted_at IS NULL",
          [imported.importId],
        );
        const schoolYearId = result.rows[0]?.school_year_id ?? null;
        schoolYears.add(schoolYearId);
        importSchoolYears.set(imported.importId, schoolYearId);
        if (schoolYearId && (await loadMasterlist(client, schoolYearId, masterlistCache)).rows.length) {
          let fines = masterlistSynced.get(schoolYearId);
          if (!fines) {
            fines = (await syncMasterlistAbsences(client, schoolYearId)).fines;
            masterlistSynced.set(schoolYearId, fines);
          }
          imported.createdFines = filterAttendanceFinesByRecordIds(fines, imported.savedRecords.map(record => record.id));
        } else {
          const synced = await syncAbsencesForAttendanceRecordIds(
            client, imported.savedRecords.map((record) => record.id),
          );
          imported.createdFines = synced.fines;
        }
      }

      // Refresh each affected school year once, even with multiple files.
      for (const schoolYearId of schoolYears) {
        const scope = schoolYearId ?? undefined;
        await reportSync(95, "Rebuilding final attendance results for the affected school year...");
        await refreshAttendanceFinalResultsWithClient(client, { schoolYearId: scope });
        await reportSync(96, "Updating attendance calculations...");
        await refreshCalculationResultsWithClient(client, { schoolYearId: scope });
        await reportSync(97, "Updating penalty and fine results...");
        await refreshPenaltyResultsForSchoolYearWithClient(client, scope);
      }

      await reportSync(98, "Verifying saved attendance and calculation results...");
      for (const imported of importsWithAttendance) {
        const studentKeys = Array.from(new Set(imported.savedRecords
          .map((record) => cleanText(record.student_id).toLowerCase()).filter(Boolean)));
        if (!studentKeys.length) continue;
        const counts = await client.query<{ count: string }>(`
          SELECT COUNT(*)::TEXT AS count FROM attendance_final_results afr
          WHERE afr.school_year_id IS NOT DISTINCT FROM $1::uuid
            AND LOWER(TRIM(afr.student_id)) = ANY($2::text[])
            AND ${getAttendanceFinalResultVisibilitySql("afr")}
        `, [importSchoolYears.get(imported.importId) ?? null, studentKeys]);
        imported.reconciliation.stageCounts.distinctFinalResults = Number(counts.rows[0]?.count ?? 0);
      }
    });
    await reportSync(99, "Attendance and final results synchronized. Finishing import...");
    return [];
  } catch (error) {
    console.error("Attendance rows committed, but derived attendance refresh failed:", error);
    // Do not misreport a committed file as failed; reuploading would duplicate it.
    for (const imported of imports) imported.createdFines = [];
    return ["Attendance files were saved, but final results and fines could not be refreshed. Use Refresh Final Results or contact an administrator. Do not upload the same files again."];
  }
}

export async function saveAttendanceRows(
  input: SaveRowsInput,
): Promise<SavedAttendanceImportResult> {
  assertAttendanceImportNotCancelled(input);
  await emitAttendanceImportProgress(input.onProgress, {
    stage: "validating",
    percent: 10,
    message: input.resumeImportId
      ? "Validating remaining attendance rows..."
      : "Validating attendance rows...",
    processedRows: 0,
    totalRows: Array.isArray(input.rows) ? input.rows.length : 0,
  });

  const prepared = prepareAttendanceRowsForSave(input);
  const result = await withTransaction((client) =>
    saveAttendanceRowsWithClient(client, { ...prepared.input, deferDerivedRefresh: true }, prepared.preview),
  );
  const syncWarnings = await finalizeCommittedAttendanceImports([result], input.onProgress);

  await emitAttendanceImportProgress(input.onProgress, {
    stage: "completed",
    percent: 100,
    message: input.resumeImportId
      ? "Attendance import resumed and completed."
      : "Attendance import completed.",
    processedRows: result.savedRecords.length,
    totalRows: result.savedRecords.length,
    savedRecords: result.savedRecords.length,
    createdFines: result.createdFines.length,
    stageCounts: result.reconciliation.stageCounts,
  });
  return { ...result, syncWarnings };
}

export type AttendanceFileSaveOption = Omit<
  SaveRowsInput,
  "rows" | "fileName" | "fileType" | "onProgress"
> & {
  index?: number;
  fileName?: string;
};

export type AttendanceBatchSaveResult = {
  files: Array<{
    fileName: string;
    status: "saved" | "skipped_exempt";
    error: string | null;
    result: SavedAttendanceImportResult | null;
    exemptedRows: number;
  }>;
  filesSaved: number;
  filesSkipped: number;
  filesFailed: number;
  recordsSaved: number;
  finesCreated: number;
  syncWarnings?: string[];
  repositorySyncCompleted?: boolean;
};

function hasUnresolvedAttendanceMergeCandidate(
  preview: AttendancePreviewResult,
  index: number,
  option: AttendanceFileSaveOption,
) {
  if (
    option.forceCreateEvent ||
    cleanText(option.eventId) ||
    cleanText(option.mergeIntoEventId) ||
    Number.isInteger(option.mergeIntoBatchIndex)
  ) {
    return false;
  }

  return Boolean(
    preview.detectedEvent.mergeCandidates?.some(
      (candidate) =>
        candidate.confidence !== "low" &&
        (candidate.source === "existing" ||
          (candidate.source === "batch" &&
            candidate.batchFileIndex !== null &&
            candidate.batchFileIndex < index)),
    ),
  );
}

async function applyAttendanceMergeMetadataChoice(
  client: PoolClient,
  event: AttendanceEventRecord,
  preview: AttendancePreviewResult,
  option: AttendanceFileSaveOption,
) {
  const incomingName = cleanText(preview.detectedEvent.eventName);
  const incomingStartAt = preview.detectedEvent.eventStartAt;
  const incomingEndAt = preview.detectedEvent.eventEndAt;
  const keepIncomingName = option.keepEventName === "incoming" && incomingName;
  const keepIncomingSchedule = option.keepEventSchedule === "incoming";

  if (!keepIncomingName && !keepIncomingSchedule) return event;

  const result = await client.query<AttendanceEventRecord>(
    `
      UPDATE attendance_events
      SET name = CASE WHEN $2::BOOLEAN THEN $3 ELSE name END,
          event_start_at = CASE WHEN $4::BOOLEAN THEN $5::timestamptz ELSE event_start_at END,
          event_end_at = CASE WHEN $4::BOOLEAN THEN $6::timestamptz ELSE event_end_at END,
          updated_at = NOW()
      WHERE id = $1
      RETURNING *, 0::INT AS attendees_count
    `,
    [
      event.id,
      Boolean(keepIncomingName),
      incomingName || event.name,
      keepIncomingSchedule,
      incomingStartAt,
      incomingEndAt,
    ],
  );
  return result.rows[0] ?? event;
}

export async function prepareAttendanceFilesForSave(
  files: UploadedAttendanceFile[],
  fileOptions: AttendanceFileSaveOption[] = [],
  onProgress?: AttendanceImportProgressCallback,
) {
  if (!files.length) {
    throw createValidationError("Please upload at least one attendance file.");
  }

  // Report progress before the potentially slow or failing preview/validation
  // work; the user should not see a 1% hang with no indication of the stage.
  await emitAttendanceImportProgress(onProgress, {
    stage: "preparing", percent: 2,
    message: "Checking attendance workbook metadata...",
  });
  const options = files.map((file, index) => {
    const matching = fileOptions.find(
      (option) =>
        option.index === index ||
        (cleanText(option.fileName) && cleanText(option.fileName) === file.originalname),
    );
    return matching ?? {};
  });
  const selectedColleges = options.map((option) => requireAttendanceUploadCollege(option.college).label);
  await emitAttendanceImportProgress(onProgress, {
    stage: "parsing", percent: 5,
    message: "Parsing and checking workbook rows...",
  });
  const previews = await previewAttendanceFiles(
    files,
    selectedColleges,
    options.map((option) => option.rowCollegeOverrides ?? {}),
    false, undefined, false,
  );
  await emitAttendanceImportProgress(onProgress, {
    stage: "validating", percent: 12,
    message: "Checking college and event assignments...",
    processedRows: previews.reduce((sum, preview) => sum + preview.rowsTotal, 0),
    totalRows: previews.reduce((sum, preview) => sum + preview.rowsTotal, 0),
  });
  previews.forEach((preview, index) => {
    applyReviewedRowEvents(preview, options[index]);
  });

  previews.forEach((preview, index) => {
    if (!options[index].rowEventsReviewed && hasUnresolvedAttendanceMergeCandidate(preview, index, options[index])) {
      throw createValidationError(
        `The event detected in "${preview.fileName}" looks like an existing or earlier batch event. Confirm whether to merge it or create a separate event before saving.`,
        409,
      );
    }
  });

  const preparedOptions = await Promise.all(options.map(async(option,index)=>({...option,schoolYearId:cleanText(option.schoolYearId) || await findSchoolYearIdForAttendancePreview(previews[index]) || undefined})));
  return {files:files.map(file=>({originalname:file.originalname})),options:preparedOptions,previews};
}
export type PreparedAttendanceFiles = Awaited<ReturnType<typeof prepareAttendanceFilesForSave>>;
export async function savePreparedAttendanceFilesWithClient(client:PoolClient,prepared:PreparedAttendanceFiles,onProgress?:AttendanceImportProgressCallback,maintenance=false):Promise<AttendanceBatchSaveResult> {
  const {files,options,previews}=prepared;
    if(!maintenance)await lockAttendanceAbsenceSync(client);
    const savedEvents = new Map<number, AttendanceEventRecord>();
    const masterlistCache: MasterlistCache = new Map();
    const savedFiles: AttendanceBatchSaveResult["files"] = [];

    for (const [index, file] of files.entries()) {
      // Keep a saved import ID for fully exempt workbooks, too. Savepoints only
      // protect against genuine failures, never against valid event exemptions.
      const savepoint = `attendance_file_${index}`;
      await client.query(`SAVEPOINT ${savepoint}`);
      try {
        const preview = previews[index];
        const option = options[index];
        const detectedSchoolYearId =
          cleanText(option.schoolYearId);
        const earlierBatchEvent = Number.isInteger(option.mergeIntoBatchIndex)
          ? savedEvents.get(Number(option.mergeIntoBatchIndex)) ?? null
          : null;

        if (Number.isInteger(option.mergeIntoBatchIndex) && !earlierBatchEvent) {
          throw createValidationError(
            `The merge target for "${file.originalname}" must be an earlier file in the same batch.`,
          );
        }

        let selectedEvent: AttendanceEventRecord | null = null;
        if (option.rowEventsReviewed) {
          // Each row has an explicit, reviewed event assignment instead.
        } else if (cleanText(option.mergeIntoEventId)) {
          selectedEvent = await getAttendanceEventById(
            client,
            cleanText(option.mergeIntoEventId),
          );
          if (!selectedEvent) {
            throw createValidationError("Selected merge event was not found.", 404);
          }
        } else if (earlierBatchEvent) {
          selectedEvent = earlierBatchEvent;
        } else if (cleanText(option.eventId)) {
          selectedEvent = await getAttendanceEventById(client, cleanText(option.eventId));
          if (!selectedEvent) {
            throw createValidationError("Selected attendance event was not found.", 404);
          }
        }

        if (selectedEvent) {
          selectedEvent = await applyAttendanceMergeMetadataChoice(
            client,
            selectedEvent,
            preview,
            option,
          );
        }

        const input: SaveRowsInput = {
          ...option,
          uploadedBy: option.uploadedBy,
          schoolYearId:
            (selectedEvent?.school_year_id ?? detectedSchoolYearId) || undefined,
          eventId: option.rowEventsReviewed ? undefined : selectedEvent?.id || undefined,
          eventName: option.rowEventsReviewed ? undefined :
            selectedEvent?.name ||
            cleanText(option.eventName) ||
            cleanText(preview.detectedEvent.eventName) ||
            getFileNameWithoutExtension(file.originalname),
          eventStartAt:
            selectedEvent?.event_start_at
              ? cleanText(selectedEvent.event_start_at)
              : option.eventStartAt || preview.detectedEvent.eventStartAt || undefined,
          eventEndAt:
            selectedEvent?.event_end_at
              ? cleanText(selectedEvent.event_end_at)
              : option.eventEndAt || preview.detectedEvent.eventEndAt || undefined,
          forceCreateEvent: Boolean(option.forceCreateEvent && !selectedEvent && !option.rowEventsReviewed),
          fileName: preview.fileName,
          fileType: preview.fileType,
          rows: preview.rows,
          isCancelled: option.isCancelled,
          onProgress: onProgress
            ? async (progress) => {
                // Each file may finish its rows before the transaction commits
                // and before the expensive final-results rebuild begins.
                // Reserve 90-100% for commit, derived sync and confirmation.
                const percent = Math.min(89, Math.round(
                  12 + ((index + progress.percent / 100) / files.length) * 77,
                ));
                await onProgress({
                  ...progress,
                  stage: "saving",
                  percent,
                  processedRows: savedFiles.reduce((total, item) => total + (item.result?.rowsTotal ?? 0), 0) + progress.processedRows,
                  totalRows: previews.reduce((total, item) => total + item.rowsTotal, 0),
                  savedRecords: savedFiles.reduce((total, item) => total + (item.result?.savedRecords.length ?? 0), 0) + progress.savedRecords,
                  message: `${file.originalname}: ${progress.message}`,
                });
              }
            : undefined,
        };

        const result = await saveAttendanceRowsWithClient(
          client, { ...input, deferDerivedRefresh: true }, preview, masterlistCache, maintenance,
        );
        if (result.event) savedEvents.set(index, result.event);
        savedFiles.push({
          fileName: file.originalname,
          status: "saved",
          error: null,
          result,
          exemptedRows: result.reconciliation.rowsExempted.length,
        });
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
      } catch (error) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        throw error;
      }
    }

    await emitAttendanceImportProgress(onProgress, {
      stage: "saving", percent: 90,
      message: "All workbooks processed. Committing saved attendance records...",
      savedRecords: savedFiles.reduce((total, item) => total + (item.result?.savedRecords.length ?? 0), 0),
    });
    return {
      files: savedFiles,
      filesSaved: savedFiles.filter((item) => item.status === "saved").length,
      filesSkipped: savedFiles.filter((item) => item.status === "skipped_exempt").length,
      filesFailed: 0,
      recordsSaved: savedFiles.reduce(
        (total, item) => total + (item.result?.savedRecords.length ?? 0),
        0,
      ),
      finesCreated: savedFiles.reduce(
        (total, item) => total + (item.result?.createdFines.length ?? 0),
        0,
      ),
    };
}

export async function saveAttendanceFiles(files:UploadedAttendanceFile[],fileOptions:AttendanceFileSaveOption[]=[],onProgress?:AttendanceImportProgressCallback):Promise<AttendanceBatchSaveResult> {
  const prepared=await prepareAttendanceFilesForSave(files,fileOptions,onProgress);
  const batch=await withTransaction(client=>savePreparedAttendanceFilesWithClient(client,prepared,onProgress));
  await emitAttendanceImportProgress(onProgress, {
    stage: "syncing", percent: 92,
    message: "Attendance records committed. Updating final results and fines...",
    savedRecords: batch.recordsSaved,
  });
  const syncWarnings = await finalizeCommittedAttendanceImports(
    batch.files.flatMap((file) => file.result ? [file.result] : []), onProgress,
  );
  await emitAttendanceImportProgress(onProgress, {
    stage: "completed", percent: 100,
    message: syncWarnings.length
      ? "Attendance saved, but final results require a manual refresh."
      : "Attendance files, final results and fines saved successfully.",
    processedRows: batch.recordsSaved,
    totalRows: batch.recordsSaved,
    savedRecords: batch.recordsSaved,
    createdFines: batch.files.reduce((total, file) => total + (file.result?.createdFines.length ?? 0), 0),
  });
  return {
    ...batch,
    finesCreated: batch.files.reduce((total, file) => total + (file.result?.createdFines.length ?? 0), 0),
    syncWarnings,
  };
}

export async function saveAttendanceFile(
  file: UploadedAttendanceFile,
  options: Omit<SaveRowsInput, "rows" | "fileName" | "fileType"> = {},
  onProgress?: AttendanceImportProgressCallback,
): Promise<SavedAttendanceImportResult> {
  const batch = await saveAttendanceFiles(
    [file],
    [{ ...options, index: 0, fileName: file.originalname }],
    onProgress ?? options.onProgress,
  );
  const first = batch.files[0];
  if (first.status !== "saved" || !first.result) {
    throw createValidationError(first.error || "No attendance records were imported.", 409);
  }
  return first.result;
}

function getManualAttendanceType(input: RawImportRow) {
  const value = cleanText(
    (input as Record<string, unknown>).attendanceType ??
      (input as Record<string, unknown>).attendance_type,
  );

  if (value === "zero_attendance") return "zero_attendance";

  if (
    !cleanText(
      (input as Record<string, unknown>).eventId ??
        (input as Record<string, unknown>).event_id,
    ) &&
    cleanText((input as Record<string, unknown>).remarks)
      .toLowerCase()
      .includes("zero attendance")
  ) {
    return "zero_attendance";
  }

  return "manual";
}

function getManualRecordSelectSql() {
  return `
    mar.id,
    mar.school_year_id,
    mar.event_id,
    ae.name AS event_name,
    ae.event_order,
    ae.event_start_at,
    ae.event_end_at,
    mar.attendance_type,
    mar.student_id,
    mar.name,
    mar.year_level,
    mar.college,
    mar.program,
    mar.institution,
    mar.no_of_absences,
    mar.remarks,
    mar.masterlist_status,
    mar.masterlist_original,
    mar.scanned_at,
    mar.created_at,
    mar.updated_at
  `;
}

function manualRecordToAttendanceRecord(
  record: ManualAttendanceRecord,
): AttendanceRecord {
  return {
    id: record.id,
    school_year_id: record.school_year_id,
    import_id: null,
    event_id: record.event_id,
    event_name: record.event_name ?? null,
    event_order: record.event_order ?? null,
    event_start_at: record.event_start_at ?? null,
    event_end_at: record.event_end_at ?? null,
    student_id: record.student_id,
    name: record.name,
    year_level: record.year_level,
    college: record.college,
    program: record.program,
    institution: record.institution,
    no_of_absences: record.no_of_absences,
    remarks: record.remarks,
    scanned_at: record.scanned_at,
    deleted_at: null,
    deleted_by: null,
    delete_reason: null,
    created_at: record.created_at as Date,
    updated_at: record.updated_at as Date,
  };
}

async function getEffectiveAttendanceCollege(
  client: PoolClient,
  studentIdValue: unknown,
  collegeValue: unknown,
) {
  const explicitCollege = cleanText(collegeValue);
  if (explicitCollege) return explicitCollege;

  const studentId = cleanText(studentIdValue);
  if (!studentId) return "";

  const result = await client.query<{ college: string | null }>(
    `
      SELECT college
      FROM students
      WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1))
      ORDER BY updated_at DESC, created_at DESC, id DESC
      LIMIT 1
    `,
    [studentId],
  );

  return cleanText(result.rows[0]?.college);
}

/** Import filtering is per event and per attendee: an exempt student must never
 * create an attendance record for that event, but may attend other events in
 * the same workbook. The database is authoritative even if the UI is stale. */
async function getImportRowExemptionReason(
  client: PoolClient,
  event: AttendanceEventRecord,
  collegeValue: unknown,
  yearLevelValue: unknown,
  cache: Map<string, string | null>,
): Promise<string | null> {
  const collegeKey = normalizeCollegeKey(cleanText(collegeValue));
  const yearLevelKey = normalizeYearLevelKey(cleanText(yearLevelValue));
  const cacheKey = JSON.stringify([event.id, collegeKey, yearLevelKey]);
  if (cache.has(cacheKey)) return cache.get(cacheKey) ?? null;

  const result = await client.query<{
    college_exempt: boolean;
    year_level_exempt: boolean;
  }>(
    `SELECT
      NOT (${getEventCollegeExemptionFilterSql("$1::uuid", "$2::text")}) AS college_exempt,
      NOT (${getEventYearLevelExemptionFilterSql("$1::uuid", "$3::text", "$2::text")}) AS year_level_exempt`,
    [event.id, collegeKey, yearLevelKey],
  );
  const exempt = result.rows[0];
  const reason = exempt?.college_exempt
    ? `College exempted from ${event.name}`
    : exempt?.year_level_exempt
      ? `Year level exempted from ${event.name}`
      : null;
  cache.set(cacheKey, reason);
  return reason;
}

async function assertEventCollegeNotExempt(
  client: PoolClient,
  event: AttendanceEventRecord,
  collegeValue: unknown,
  yearLevelValue: unknown,
  removalInstruction: string,
) {
  const college = cleanText(collegeValue);
  const collegeKey = normalizeCollegeKey(college);
  const yearLevel = cleanText(yearLevelValue);
  const yearLevelKey = normalizeYearLevelKey(yearLevel);

  if (collegeKey) {
    const collegeResult = await client.query<{ is_allowed: boolean }>(
      `
        SELECT ${getEventCollegeExemptionFilterSql(
          "$1::uuid",
          "$2::text",
        )} AS is_allowed
      `,
      [event.id, collegeKey],
    );

    if (collegeResult.rows[0]?.is_allowed === false) {
      throw createValidationError(
        `${college || "This college"} is exempted from the following event: ${event.name}. ${removalInstruction}`,
      );
    }
  }

  if (yearLevelKey) {
    const yearResult = await client.query<{ is_allowed: boolean }>(
      `
        SELECT ${getEventYearLevelExemptionFilterSql(
          "$1::uuid",
          "$2::text",
          "$3::text",
        )} AS is_allowed
      `,
      [event.id, yearLevelKey, collegeKey],
    );

    if (yearResult.rows[0]?.is_allowed === false) {
      throw createValidationError(
        `${yearLevel || getCanonicalYearLevelLabel(yearLevelKey)} is exempted from the following event: ${event.name}. 1 row is affected. ${removalInstruction}`,
      );
    }
  }
}

async function getManualAttendanceEvent(
  client: PoolClient,
  input: RawImportRow,
  attendanceType: "manual" | "zero_attendance",
  collegeValue: unknown,
  yearLevelValue: unknown,
) {
  if (attendanceType === "zero_attendance") return null;

  const eventId = cleanText(
    (input as Record<string, unknown>).eventId ??
      (input as Record<string, unknown>).event_id,
  );

  if (eventId) {
    const event = await getAttendanceEventById(client, eventId);
    if (!event) throw createValidationError("Attendance event not found.", 404);
    await assertEventCollegeNotExempt(
      client,
      event,
      collegeValue,
      yearLevelValue,
      "Remove it from manual attendance.",
    );
    return event;
  }

  throw createValidationError(
    "Please select an existing attendance event for manual attendance.",
  );
}

async function countCollegeEventsForManualRecord(
  client: PoolClient,
  row: ParsedAttendanceRow,
  schoolYearId: string,
) {
  const collegeKey = normalizeCollegeKey(row.college);
  const yearLevelKey = normalizeYearLevelKey(row.yearLevel);
  const scopedCount = await client.query<{ total: number }>(
    `
      SELECT COUNT(DISTINCT ae.id)::INT AS total
      FROM attendance_events ae
      WHERE ae.school_year_id = $1
        AND ${getEventCollegeExemptionFilterSql("ae.id", "$4::text")}
        AND ${getEventYearLevelExemptionFilterSql("ae.id", "$5::text", "$4::text")}
        AND EXISTS (
          SELECT 1
          FROM attendance_records ar
          WHERE ar.event_id = ae.id
            AND ar.deleted_at IS NULL
            AND LOWER(TRIM(COALESCE(ar.college, ''))) = LOWER(TRIM(COALESCE($2, '')))
            AND LOWER(TRIM(COALESCE(ar.program, ''))) = LOWER(TRIM(COALESCE($3, ar.program, '')))
        )
    `,
    [schoolYearId, row.college ?? "", row.program ?? "", collegeKey, yearLevelKey],
  );

  const total = Number(scopedCount.rows[0]?.total ?? 0);
  if (total > 0) return total;

  const fallbackCount = await client.query<{ total: number }>(
    `
      SELECT COUNT(*)::INT AS total
      FROM attendance_events ae
      WHERE ae.school_year_id = $1
        AND ${getEventCollegeExemptionFilterSql("ae.id", "$2::text")}
        AND ${getEventYearLevelExemptionFilterSql("ae.id", "$3::text", "$2::text")}
    `,
    [schoolYearId, collegeKey, yearLevelKey],
  );

  return Number(fallbackCount.rows[0]?.total ?? 0);
}

async function getPenaltyForAbsenceCount(
  client: PoolClient,
  noOfAbsences: number,
) {
  const result = await client.query<{ id: string; prescribed_penalty: string }>(
    `
      SELECT id, prescribed_penalty
      FROM penalties
      WHERE no_of_absences <= $1
      ORDER BY no_of_absences DESC, id DESC
      LIMIT 1
    `,
    [noOfAbsences],
  );

  return result.rows[0] ?? null;
}

function penaltyResultToFine(record: PenaltyResultRecord): FineRecord {
  return {
    id: record.id,
    school_year_id: record.school_year_id,
    attendance_record_id: null,
    penalty_id: record.penalty_id,
    student_id: record.student_id,
    name: record.name,
    no_of_absences: record.no_of_absences,
    prescribed_penalty: record.prescribed_penalty,
    status: record.status,
    attendance_event_id: null,
    attendance_remarks:
      record.source_table === "manual_attendance_records"
        ? "Manual attendance result"
        : "Final attendance result",
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

async function upsertPenaltyResultForManualRecord(
  client: PoolClient,
  record: ManualAttendanceRecord,
) {
  const isEventAttendance =
    Boolean(record.event_id) &&
    record.attendance_type !== "zero_attendance" &&
    cleanText(record.remarks).toLowerCase() !==
      ZERO_ATTENDANCE_REMARK.toLowerCase();
  const noOfAbsences = isEventAttendance
    ? 0
    : Number(record.no_of_absences || 0);

  if (noOfAbsences <= 0) {
    await client.query(
      `
        DELETE FROM penalty_results
        WHERE school_year_id IS NOT DISTINCT FROM $1
          AND LOWER(TRIM(student_id)) = LOWER(TRIM($2))
          AND source_table = 'manual_attendance_records'
          AND source_record_id = $3
      `,
      [record.school_year_id, record.student_id, record.id],
    );
    return null;
  }

  const penalty = await getPenaltyForAbsenceCount(client, noOfAbsences);
  const prescribedPenalty =
    penalty?.prescribed_penalty ?? "No prescribed penalty configured.";
  const result = await client.query<PenaltyResultRecord>(
    `
      INSERT INTO penalty_results (
        school_year_id,
        student_id,
        name,
        no_of_absences,
        penalty_id,
        prescribed_penalty,
        status,
        source_table,
        source_record_id
      )
      VALUES ($1, $2, $3, $4, $5, $6, 'unpaid', 'manual_attendance_records', $7)
      ON CONFLICT (school_year_id, (LOWER(TRIM(student_id))))
      DO UPDATE SET
        name = EXCLUDED.name,
        no_of_absences = EXCLUDED.no_of_absences,
        penalty_id = EXCLUDED.penalty_id,
        prescribed_penalty = EXCLUDED.prescribed_penalty,
        source_table = EXCLUDED.source_table,
        source_record_id = EXCLUDED.source_record_id,
        updated_at = NOW()
      RETURNING *
    `,
    [
      record.school_year_id,
      record.student_id,
      record.name,
      noOfAbsences,
      penalty?.id ?? null,
      prescribedPenalty,
      record.id,
    ],
  );

  return result.rows[0];
}

async function lockManualAttendanceTransaction(client: PoolClient) {
  // Also extend the lock wait itself, not only the work after it is acquired.
  await client.query("SELECT set_config('statement_timeout','180000ms',true)");
  await client.query("SELECT set_config('lock_timeout','60000ms',true)");
  await lockAttendanceAbsenceSync(client);
}

async function insertManualAttendanceRecord(client: PoolClient, input: RawImportRow, cache: MasterlistCache) {
  let row = normalizeImportRows([input])[0];
  const attendanceType = getManualAttendanceType(input);
  const requestedEventId = cleanText(input.eventId ?? input.event_id);
  const requestedEvent = attendanceType === "manual" && requestedEventId ? await getAttendanceEventById(client, requestedEventId) : null;
  const masterlistYearId = requestedEvent?.school_year_id ?? await resolveSchoolYearId(client, (input.schoolYearId ?? input.school_year_id), [row.scannedAt]);
  row = validateAttendanceInput(input, await reconcileAttendanceRow(client, masterlistYearId, row, cache));
  if (row.masterlist_status === "unmatched") throw createValidationError(row.warnings?.join(" ") || "No unique masterlist match.");
  if ((!row.masterlist_status || row.masterlist_status === "no_masterlist") && !cleanText(row.college)) {
    throw createValidationError("Select a college before saving manual attendance.", 400);
  }
  const recordCollege = row.masterlist_status && row.masterlist_status !== "no_masterlist" ? row.college ?? "" : await getEffectiveAttendanceCollege(
    client,
    row.studentId,
    row.college,
  );
  const event = await getManualAttendanceEvent(
    client,
    input,
    attendanceType,
    recordCollege,
    row.yearLevel,
  );
  const schoolYearId =
    event?.school_year_id ??
    (await resolveSchoolYearId(
      client,
      (input as Record<string, unknown>).schoolYearId ??
        (input as Record<string, unknown>).school_year_id,
      [row.scannedAt],
    ));
  const noOfAbsences =
    attendanceType === "manual" && event
      ? 0
      : Math.max(0, Number(row.noOfAbsences ?? 0));

  if (row.masterlist_status && row.masterlist_status !== "no_masterlist") await upsertMasterlistStudent(client, schoolYearId, { ...row, noOfAbsences });
  else await upsertStudent(client, {
    ...row,
    noOfAbsences,
  });

  const result = await client.query<ManualAttendanceRecord>(
    `
      INSERT INTO manual_attendance_records (
        school_year_id,
        event_id,
        attendance_type,
        student_id,
        name,
        year_level,
        college,
        program,
        institution,
        no_of_absences,
        remarks,
        scanned_at,
        masterlist_original,
        masterlist_status
      )
      VALUES ($1, $2, $3, $4, $5, NULLIF($6, ''), NULLIF($7, ''), NULLIF($8, ''), NULLIF($9, ''), $10, NULLIF($11, ''), $12::TIMESTAMPTZ, $13::jsonb, $14)
      RETURNING *
    `,
    [
      schoolYearId,
      event?.id ?? null,
      attendanceType,
      row.studentId,
      row.name,
      row.yearLevel ?? "",
      row.college ?? "",
      row.program ?? "",
      row.institution ?? "",
      noOfAbsences,
      row.remarks ?? "",
      row.scannedAt ?? null,
      row.masterlist_original ? JSON.stringify(row.masterlist_original) : null,
      row.masterlist_status ?? null,
    ],
  );
  const manualRecord = result.rows[0];
  const record = manualRecordToAttendanceRecord({
    ...manualRecord,
    event_name: event?.name ?? null,
  });
  const penaltyResult = await upsertPenaltyResultForManualRecord(
    client,
    manualRecord,
  );

  return {
    event,
    manualRecord: {
      ...manualRecord,
      event_name: event?.name ?? null,
    },
    record,
    records: [record],
    fine: penaltyResult ? penaltyResultToFine(penaltyResult) : null,
  };
}

export type ManualAttendanceProgress = (stage: string, percent: number, message: string) => void;
async function saveManualAttendanceInputs(inputs: RawImportRow[], onProgress?: ManualAttendanceProgress, context?: MaintenancePrimaryContext) {
  return primaryTransaction(context,async client => {
    onProgress?.("waiting_for_lock", 0, "Waiting for lock");
    if (!context) await lockManualAttendanceTransaction(client);
    const cache: MasterlistCache = new Map();
    const results: Awaited<ReturnType<typeof insertManualAttendanceRecord>>[] = [];
    for (const [index, input] of inputs.entries()) {
      onProgress?.("saving_events", 5 + 65 * index / inputs.length, `Saving event ${index + 1} of ${inputs.length}`);
      results.push(await insertManualAttendanceRecord(client, input, cache));
    }
    if (context) { for (const schoolYearId of new Set(results.map(result=>result.manualRecord.school_year_id))) context.defer({schoolYearId}); }
    else await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, results.map(result => result.manualRecord.school_year_id), progress => {
      const stages = { refreshing_final_results: ["Refreshing final results", 0], refreshing_calculations: ["Refreshing calculations", 1], refreshing_penalties: ["Refreshing penalties", 2] } as const;
      const [message, index] = stages[progress.stage];
      onProgress?.(progress.stage, 70 + 27 * ((progress.scopeIndex - 1) * 3 + index) / (progress.scopeTotal * 3), message);
    });
    onProgress?.("committing", 98, "Committing");
    return results;
  });
}

export async function saveManualAttendanceRecord(input: RawImportRow) {
  const [result] = await saveManualAttendanceInputs([input]);
  return result;
}

export async function saveManualAttendanceRecords(input: RawImportRow, onProgress?: ManualAttendanceProgress, context?: MaintenancePrimaryContext) {
  const eventIds = input.eventIds;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (!Array.isArray(eventIds) || eventIds.length > 10000 || eventIds.some(id => typeof id !== "string" || !uuid.test(id))) {
    throw createValidationError("Provide valid attendance event IDs.");
  }
  const ids = [...new Set((eventIds as string[]).map(id => id.toLowerCase()))];
  // An empty selection retains the existing zero-attendance registration behaviour.
  const inputs = ids.length ? ids.map(eventId => ({ ...input, attendanceType: "manual", eventId })) :
    [{ ...input, attendanceType: "zero_attendance", eventId: undefined, event_id: undefined }];
  return saveManualAttendanceInputs(inputs, onProgress, context);
}

export async function updateAttendanceRecords(
  ids: string[],
  input: RawImportRow,
): Promise<UpdatedAttendanceRecordsResult> {
  const row = validateAttendanceInput(input);
  const uniqueIds = uniqueCleanTextValues(ids);

  if (!uniqueIds.length) {
    throw createValidationError("Attendance record IDs are required.");
  }

  return withTransaction(async (client) => {
    const existingResult = await client.query<AttendanceRecord>(
      `
        SELECT *
        FROM attendance_records
        WHERE id = ANY($1::uuid[])
          AND deleted_at IS NULL
        ORDER BY id
        FOR UPDATE
      `,
      [uniqueIds],
    );
    const existingRecords = existingResult.rows;

    if (existingRecords.length !== uniqueIds.length) {
      throw createValidationError(
        "One or more attendance records were not found.",
        404,
      );
    }

    const existingEventRosterCollegeKeys =
      await getAttendanceRecordEventRosterCollegeKeys(client, uniqueIds);
    const event = await findOrCreateAttendanceEvent(
      client,
      getManualAttendanceEventInput(input),
    );
    await upsertStudent(client, row);

    const updatedResult = await client.query<AttendanceRecord>(
      `
        UPDATE attendance_records
        SET
          school_year_id = $2,
          event_id = $3,
          student_id = $4,
          name = $5,
          year_level = NULLIF($6, ''),
          college = NULLIF($7, ''),
          program = NULLIF($8, ''),
          institution = NULLIF($9, ''),
          no_of_absences = $10,
          scanned_at = $11::TIMESTAMPTZ,
          remarks = NULLIF($12, ''),
          updated_at = NOW()
        WHERE id = ANY($1::uuid[])
          AND deleted_at IS NULL
        RETURNING *
      `,
      [
        uniqueIds,
        event?.school_year_id ??
          (await resolveSchoolYearId(
            client,
            (input as Record<string, unknown>).schoolYearId ??
              (input as Record<string, unknown>).school_year_id,
            [row.scannedAt],
          )),
        event?.id ?? null,
        row.studentId,
        row.name,
        row.yearLevel ?? "",
        row.college ?? "",
        row.program ?? "",
        row.institution ?? "",
        row.noOfAbsences ?? 0,
        row.scannedAt ?? null,
        row.remarks ?? "",
      ],
    );
    const updatedRecords = updatedResult.rows;
    const affectedSchoolYearIds = [
      ...existingRecords.map((record) => record.school_year_id),
      ...updatedRecords.map((record) => record.school_year_id),
    ];
    const updatedRecordIds = updatedRecords.map((record) => record.id);
    const updatedEventRosterCollegeKeys =
      await getAttendanceRecordEventRosterCollegeKeys(
        client,
        updatedRecordIds,
      );
    const attendanceSyncEventRosterCollegeKeys =
      uniqueAttendanceEventRosterCollegeKeys([
        ...existingEventRosterCollegeKeys,
        ...updatedEventRosterCollegeKeys,
      ]);

    if (attendanceSyncEventRosterCollegeKeys.length) {
      const attendanceSynced = await syncAbsencesForAttendanceEventRosterColleges(
        client,
        attendanceSyncEventRosterCollegeKeys,
      );
      const directUpdatedFines = await Promise.all(
        updatedRecords
          .filter((record) => !record.event_id)
          .map((record) => syncFineForAttendanceRecord(client, record)),
      );
      const syncedRecords = uniqueAttendanceRecords(attendanceSynced.records);
      const syncedFines = uniqueFineRecords([
        ...attendanceSynced.fines,
        ...directUpdatedFines,
      ]);
      const refreshedRecordIds = Array.from(
        new Set([
          ...updatedRecordIds,
          ...syncedRecords.map((record) => record.id),
        ]),
      );
      const records = await listRecordsByIds(client, refreshedRecordIds);

      await refreshDerivedAttendanceResultsForSchoolYearsWithClient(
        client,
        affectedSchoolYearIds,
      );

      return {
        event,
        records,
        updatedRecordIds,
        fines: filterAttendanceFinesByRecordIds(
          syncedFines,
          refreshedRecordIds,
        ),
      };
    }

    const fines = await Promise.all(
      updatedRecords.map((record) =>
        syncFineForAttendanceRecord(client, record),
      ),
    );
    const records = await listRecordsByIds(client, updatedRecordIds);

    const hasUnscopedSchoolYear = affectedSchoolYearIds.some(
      (schoolYearId) => !cleanText(schoolYearId),
    );
    const refreshScopes: Array<string | undefined> = hasUnscopedSchoolYear
      ? [undefined]
      : uniqueCleanTextValues(affectedSchoolYearIds).map(
          (schoolYearId) => schoolYearId,
        );

    // Student-profile edits should refresh attendance/fines immediately, but
    // they must not silently mark saved calculation results as recalculated.
    // The students-table change trigger intentionally leaves Calculate pending
    // until the user explicitly runs and saves the calculation workflow.
    for (const schoolYearId of refreshScopes) {
      await refreshAttendanceFinalResultsWithClient(client, { schoolYearId });
      await refreshPenaltyResultsForSchoolYearWithClient(client, schoolYearId);
    }

    return {
      event,
      records,
      updatedRecordIds,
      fines: filterAttendanceFinesByRecordIds(fines, updatedRecordIds),
    };
  });
}

async function updateManualAttendanceRecord(
  client: PoolClient,
  id: string,
  input: RawImportRow,
) {
  let row = normalizeImportRows([input])[0];
  await lockManualAttendanceTransaction(client);
  const existingResult = await client.query<ManualAttendanceRecord>(
    `
      SELECT ${getManualRecordSelectSql()}
      FROM manual_attendance_records mar
      LEFT JOIN attendance_events ae ON ae.id = mar.event_id
      WHERE mar.id = $1
      LIMIT 1
    `,
    [id],
  );
  const existingRecord = existingResult.rows[0];

  if (!existingRecord) {
    throw createValidationError("Attendance record not found.", 404);
  }

  const attendanceType = existingRecord.attendance_type;
  const requestedEventId = cleanText(input.eventId ?? input.event_id);
  const requestedEvent = attendanceType === "manual" && requestedEventId ? await getAttendanceEventById(client, requestedEventId) : null;
  const masterlistYearId = requestedEvent?.school_year_id ?? await resolveSchoolYearId(client, (input.schoolYearId ?? input.school_year_id ?? existingRecord.school_year_id), [row.scannedAt, existingRecord.scanned_at]);
  row = validateAttendanceInput(input, await reconcileAttendanceRow(client, masterlistYearId, row, new Map()));
  const recordCollege = row.masterlist_status && row.masterlist_status !== "no_masterlist" ? row.college ?? "" : await getEffectiveAttendanceCollege(
    client,
    row.studentId || existingRecord.student_id,
    cleanText(row.college) || existingRecord.college,
  );
  const event = await getManualAttendanceEvent(
    client,
    input,
    attendanceType,
    recordCollege,
    cleanText(row.yearLevel) || existingRecord.year_level,
  );
  const schoolYearId =
    event?.school_year_id ??
    (await resolveSchoolYearId(
      client,
      (input as Record<string, unknown>).schoolYearId ??
        (input as Record<string, unknown>).school_year_id ??
        existingRecord.school_year_id,
      [row.scannedAt, existingRecord.scanned_at],
    ));
  const noOfAbsences =
    attendanceType === "manual" && event
      ? 0
      : Math.max(
          0,
          Number(row.noOfAbsences ?? existingRecord.no_of_absences ?? 0),
        );

  if (row.masterlist_status && row.masterlist_status !== "no_masterlist") await upsertMasterlistStudent(client, schoolYearId, { ...row, noOfAbsences });
  else await upsertStudent(client, {
    ...row,
    noOfAbsences,
  });

  const updatedResult = await client.query<ManualAttendanceRecord>(
    `
      UPDATE manual_attendance_records
      SET
        school_year_id = $2,
        event_id = $3,
        student_id = $4,
        name = $5,
        year_level = NULLIF($6, ''),
        college = NULLIF($7, ''),
        program = NULLIF($8, ''),
        institution = NULLIF($9, ''),
        no_of_absences = $10,
        remarks = NULLIF($11, ''),
        scanned_at = $12::TIMESTAMPTZ,
        updated_at = NOW()
      WHERE id = $1
      RETURNING *
    `,
    [
      id,
      schoolYearId,
      event?.id ?? existingRecord.event_id ?? null,
      row.studentId,
      row.name,
      row.yearLevel ?? "",
      row.college ?? "",
      row.program ?? "",
      row.institution ?? "",
      noOfAbsences,
      row.remarks ?? "",
      row.scannedAt ?? existingRecord.scanned_at ?? null,
    ],
  );
  const manualRecord = updatedResult.rows[0];
  const penaltyResult = await upsertPenaltyResultForManualRecord(
    client,
    manualRecord,
  );

  await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, [
    existingRecord.school_year_id,
    manualRecord.school_year_id,
  ]);

  return {
    event,
    manualRecord: {
      ...manualRecord,
      event_name: event?.name ?? existingRecord.event_name ?? null,
    },
    record: manualRecordToAttendanceRecord({
      ...manualRecord,
      event_name: event?.name ?? existingRecord.event_name ?? null,
    }),
    records: [
      manualRecordToAttendanceRecord({
        ...manualRecord,
        event_name: event?.name ?? existingRecord.event_name ?? null,
      }),
    ],
    fine: penaltyResult ? penaltyResultToFine(penaltyResult) : null,
  };
}

export async function updateAttendanceRecord(id: string, input: RawImportRow) {

  return withTransaction(async (client) => {
    const existingResult = await client.query<AttendanceRecord>(
      "SELECT * FROM attendance_records WHERE id = $1 AND deleted_at IS NULL LIMIT 1",
      [id],
    );
    const existingRecord = existingResult.rows[0];

    if (!existingRecord) {
      return updateManualAttendanceRecord(client, id, input);
    }

    const row = validateAttendanceInput(input);
    const existingEventRosterCollegeKeys = existingRecord.event_id
      ? await getAttendanceRecordEventRosterCollegeKeys(client, [
          existingRecord.id,
        ])
      : [];
    const event = await findOrCreateAttendanceEvent(
      client,
      getManualAttendanceEventInput(input),
    );
    await upsertStudent(client, row);

    const updatedResult = await client.query<AttendanceRecord>(
      `
        UPDATE attendance_records
        SET
          school_year_id = $2,
          event_id = $3,
          student_id = $4,
          name = $5,
          year_level = NULLIF($6, ''),
          college = NULLIF($7, ''),
          program = NULLIF($8, ''),
          institution = NULLIF($9, ''),
          no_of_absences = $10,
          scanned_at = $11::TIMESTAMPTZ,
          remarks = NULLIF($12, ''),
          updated_at = NOW()
        WHERE id = $1
        RETURNING *
      `,
      [
        id,
        event?.school_year_id ??
          existingRecord.school_year_id ??
          (await resolveSchoolYearId(
            client,
            (input as Record<string, unknown>).schoolYearId ??
              (input as Record<string, unknown>).school_year_id,
            [row.scannedAt],
          )),
        event?.id ?? null,
        row.studentId,
        row.name,
        row.yearLevel ?? "",
        row.college ?? "",
        row.program ?? "",
        row.institution ?? "",
        row.noOfAbsences ?? 0,
        row.scannedAt ?? null,
        row.remarks ?? "",
      ],
    );

    const record = updatedResult.rows[0];

    const updatedEventRosterCollegeKeys = record.event_id
      ? await getAttendanceRecordEventRosterCollegeKeys(client, [record.id])
      : [];
    const attendanceSyncEventRosterCollegeKeys =
      uniqueAttendanceEventRosterCollegeKeys([
        ...existingEventRosterCollegeKeys,
        ...updatedEventRosterCollegeKeys,
      ]);

    if (attendanceSyncEventRosterCollegeKeys.length) {
      const attendanceSynced = await syncAbsencesForAttendanceEventRosterColleges(
        client,
        attendanceSyncEventRosterCollegeKeys,
      );
      const directUpdatedFine = !record.event_id
        ? await syncFineForAttendanceRecord(client, record)
        : null;
      const syncedFines = uniqueFineRecords([
        ...attendanceSynced.fines,
        directUpdatedFine,
      ]);
      const updatedRecord =
        (await listRecordsByIds(client, [record.id]))[0] ?? record;
      const fine =
        syncedFines.find((item) => item.attendance_record_id === record.id) ??
        null;

      await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, [
        existingRecord.school_year_id,
        record.school_year_id,
      ]);

      return {
        event,
        record: updatedRecord,
        fine,
      };
    }

    const fine = await syncFineForAttendanceRecord(client, record);

    await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, [
      existingRecord.school_year_id,
      record.school_year_id,
    ]);

    return {
      event,
      record,
      fine,
    };
  });
}

export async function deleteAttendanceRecord(id: string) {
  return withTransaction(async (client) => {
    const existingResult = await client.query<AttendanceRecord>(
      "SELECT * FROM attendance_records WHERE id = $1 AND deleted_at IS NULL LIMIT 1",
      [id],
    );
    const record = existingResult.rows[0];

    if (record) {
      const eventRosterCollegeKeys = record.event_id
        ? await getAttendanceRecordEventRosterCollegeKeys(client, [record.id])
        : [];

      await client.query("DELETE FROM fines WHERE attendance_record_id = $1", [
        id,
      ]);
      await client.query("DELETE FROM attendance_records WHERE id = $1", [id]);

      if (record.event_id) {
        await syncAbsencesForAttendanceEventRosterColleges(
          client,
          eventRosterCollegeKeys,
        );
      }

      await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, [
        record.school_year_id,
      ]);

      return record;
    }

    await lockManualAttendanceTransaction(client);
    const manualResult = await client.query<ManualAttendanceRecord>(
      `
        SELECT ${getManualRecordSelectSql()}
        FROM manual_attendance_records mar
        LEFT JOIN attendance_events ae ON ae.id = mar.event_id
        WHERE mar.id = $1
        LIMIT 1
      `,
      [id],
    );
    const manualRecord = manualResult.rows[0];

    if (!manualRecord) {
      throw createValidationError("Attendance record not found.", 404);
    }

    await client.query(
      `
        DELETE FROM penalty_results
        WHERE source_table = 'manual_attendance_records'
          AND source_record_id = $1
      `,
      [id],
    );
    await client.query("DELETE FROM manual_attendance_records WHERE id = $1", [
      id,
    ]);

    await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, [
      manualRecord.school_year_id,
    ]);

    return manualRecordToAttendanceRecord(manualRecord);
  });
}

type AttendanceImportVisibilityContext = {
  importIds: string[];
  schoolYearIds: Array<string | null>;
  eventRosterCollegeKeys: string[];
  studentIds: string[];
};

async function getAttendanceImportVisibilityContext(
  client: PoolClient,
  importIds: string[],
  includeDeleted: boolean,
): Promise<AttendanceImportVisibilityContext> {
  const uniqueImportIds = uniqueCleanTextValues(importIds);

  if (!uniqueImportIds.length) {
    return {
      importIds: [],
      schoolYearIds: [],
      eventRosterCollegeKeys: [],
      studentIds: [],
    };
  }

  const importsResult = await client.query<{ id: string; school_year_id: string | null }>(
    `
      SELECT id, school_year_id
      FROM attendance_imports
      WHERE id = ANY($1::uuid[])
        AND ($2::BOOLEAN OR deleted_at IS NULL)
    `,
    [uniqueImportIds, includeDeleted],
  );
  const existingImportIds = importsResult.rows.map((row) => row.id);

  if (!existingImportIds.length) {
    return {
      importIds: [],
      schoolYearIds: [],
      eventRosterCollegeKeys: [],
      studentIds: [],
    };
  }

  const recordsResult = await client.query<{
    student_id: string;
    college_key: string;
  }>(
    `
      SELECT DISTINCT
        ar.student_id,
        ${ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL} AS college_key
      FROM attendance_records ar
      WHERE ar.import_id = ANY($1::uuid[])
        AND ($2::BOOLEAN OR ar.deleted_at IS NULL)
    `,
    [existingImportIds, includeDeleted],
  );
  const eventRosterCollegeKeys = uniqueAttendanceEventRosterCollegeKeys(
    recordsResult.rows.map((row) => row.college_key),
  );
  const scopeStudentIds = includeDeleted
    ? []
    : await getAttendanceStudentIdsByEventRosterCollegeKeys(
        client,
        eventRosterCollegeKeys,
      );

  return {
    importIds: existingImportIds,
    schoolYearIds: Array.from(
      new Set(importsResult.rows.map((row) => row.school_year_id)),
    ),
    eventRosterCollegeKeys,
    studentIds: uniqueCleanTextValues([
      ...recordsResult.rows.map((row) => row.student_id),
      ...scopeStudentIds,
    ]),
  };
}

async function recomputeAttendanceAfterImportVisibilityChange(
  client: PoolClient,
  context: AttendanceImportVisibilityContext,
) {
  await lockAttendanceAbsenceSync(client);

  const currentScopeStudentIds = await getAttendanceStudentIdsByEventRosterCollegeKeys(
    client,
    context.eventRosterCollegeKeys,
  );
  const studentIds = uniqueCleanTextValues([
    ...context.studentIds,
    ...currentScopeStudentIds,
  ]);

  await syncAbsencesForStudents(client, studentIds);

  const schoolYearScopes: Array<string | undefined> = context.schoolYearIds.some(
    (schoolYearId) => !schoolYearId,
  )
    ? [undefined]
    : context.schoolYearIds.map((schoolYearId) => schoolYearId || undefined);

  for (const schoolYearId of schoolYearScopes) {
    await refreshAttendanceFinalResultsWithClient(client, { schoolYearId });
    await refreshCalculationResultsWithClient(client, { schoolYearId });
    await refreshPenaltyResultsForSchoolYearWithClient(client, schoolYearId);
  }
}

async function softDeleteAttendanceImportRecords(
  client: PoolClient,
  importIds: string[],
  deletedBy?: string,
  deleteReason?: string,
) {
  const uniqueImportIds = uniqueCleanTextValues(importIds);
  if (!uniqueImportIds.length) return [];

  const deletedAt = new Date();
  const actorId = cleanText(deletedBy) || null;
  const reason = cleanText(deleteReason) || "Deleted from uploaded files history.";

  await client.query(
    `
      UPDATE attendance_records
      SET deleted_at = $2::timestamptz,
          deleted_by = $3::uuid,
          delete_reason = $4,
          updated_at = NOW()
      WHERE import_id = ANY($1::uuid[])
        AND deleted_at IS NULL
    `,
    [uniqueImportIds, deletedAt, actorId, reason],
  );

  await client.query(
    `
      DELETE FROM fines f
      USING attendance_records ar
      WHERE f.attendance_record_id = ar.id
        AND ar.import_id = ANY($1::uuid[])
        AND ar.deleted_at IS NOT NULL
    `,
    [uniqueImportIds],
  );

  const result = await client.query<AttendanceImportRecord>(
    `
      UPDATE attendance_imports ai
      SET deleted_at = $2::timestamptz,
          deleted_by = $3::uuid,
          delete_reason = $4,
          event_name_snapshot = COALESCE(NULLIF(ai.event_name_snapshot, ''), ae.name)
      FROM attendance_events ae
      WHERE ai.id = ANY($1::uuid[])
        AND ai.deleted_at IS NULL
        AND ae.id = ai.event_id
      RETURNING ai.*
    `,
    [uniqueImportIds, deletedAt, actorId, reason],
  );

  const updatedIds = new Set(result.rows.map((row) => row.id));
  const importsWithoutEvent = uniqueImportIds.filter((id) => !updatedIds.has(id));

  if (importsWithoutEvent.length) {
    const fallbackResult = await client.query<AttendanceImportRecord>(
      `
        UPDATE attendance_imports
        SET deleted_at = $2::timestamptz,
            deleted_by = $3::uuid,
            delete_reason = $4
        WHERE id = ANY($1::uuid[])
          AND deleted_at IS NULL
        RETURNING *
      `,
      [importsWithoutEvent, deletedAt, actorId, reason],
    );
    result.rows.push(...fallbackResult.rows);
  }

  return result.rows.map(withAttendanceImportRetention);
}

export async function deleteAttendanceImport(
  importId: string,
  deletedBy?: string,
  deleteReason?: string,
) {
  return withTransaction(async (client) => {
    await lockAttendanceAbsenceSync(client);

    const importRecord = await getAttendanceImportById(client, importId);

    if (!importRecord) {
      throw createValidationError("Attendance import not found.", 404);
    }

    const context = await getAttendanceImportVisibilityContext(
      client,
      [importId],
      false,
    );
    const deletedImports = await softDeleteAttendanceImportRecords(
      client,
      [importId],
      deletedBy,
      deleteReason,
    );

    await recomputeAttendanceAfterImportVisibilityChange(client, context);

    return deletedImports[0] ?? importRecord;
  });
}

export async function deleteAttendanceImportsByIds(
  importIds: string[],
  deletedBy?: string,
  deleteReason?: string,
): Promise<DeletedAttendanceImportsResult> {
  return withTransaction(async (client) => {
    await lockAttendanceAbsenceSync(client);

    const uniqueImportIds = uniqueCleanTextValues(importIds);

    if (!uniqueImportIds.length) {
      return {
        deletedCount: 0,
        deletedImports: [],
      };
    }

    const context = await getAttendanceImportVisibilityContext(
      client,
      uniqueImportIds,
      false,
    );

    if (!context.importIds.length) {
      return {
        deletedCount: 0,
        deletedImports: [],
      };
    }

    const deletedImports = await softDeleteAttendanceImportRecords(
      client,
      context.importIds,
      deletedBy,
      deleteReason,
    );
    await recomputeAttendanceAfterImportVisibilityChange(client, context);

    return {
      deletedCount: deletedImports.length,
      deletedImports,
    };
  });
}

export async function deleteAttendanceImports(
  schoolYearId?: string,
  deletedBy?: string,
  deleteReason?: string,
): Promise<DeletedAttendanceImportsResult> {
  const scopedSchoolYearId = cleanText(schoolYearId);

  if (!scopedSchoolYearId) {
    throw createValidationError(
      "School year ID is required when deleting all attendance imports.",
    );
  }

  return withTransaction(async (client) => {
    await lockAttendanceAbsenceSync(client);

    const importsResult = await client.query<{ id: string }>(
      `
        SELECT id
        FROM attendance_imports
        WHERE school_year_id = $1
          AND deleted_at IS NULL
        ORDER BY created_at DESC
      `,
      [scopedSchoolYearId],
    );
    const importIds = importsResult.rows.map((record) => record.id);

    if (!importIds.length) {
      return {
        deletedCount: 0,
        deletedImports: [],
      };
    }

    const context = await getAttendanceImportVisibilityContext(
      client,
      importIds,
      false,
    );
    const deletedImports = await softDeleteAttendanceImportRecords(
      client,
      importIds,
      deletedBy,
      deleteReason,
    );
    await recomputeAttendanceAfterImportVisibilityChange(client, context);

    return {
      deletedCount: deletedImports.length,
      deletedImports,
    };
  });
}

async function findRestoreAttendanceEvent(
  client: PoolClient,
  importRecord: AttendanceImportRecord,
) {
  if (importRecord.event_id) {
    const event = await getAttendanceEventById(client, importRecord.event_id);
    if (event) return event;
  }

  const normalizedName = normalizeAttendanceEventName(
    importRecord.event_name_snapshot ?? importRecord.event_name,
  );
  if (!normalizedName) return null;

  const result = await client.query<AttendanceEventRecord>(
    `
      SELECT e.*, 0::INT AS attendees_count
      FROM attendance_events e
      WHERE e.school_year_id IS NOT DISTINCT FROM $1::uuid
      ORDER BY e.event_order ASC NULLS LAST, e.created_at DESC
    `,
    [importRecord.school_year_id],
  );

  return (
    result.rows.find(
      (event) => normalizeAttendanceEventName(event.name) === normalizedName,
    ) ?? null
  );
}

export async function restoreAttendanceImport(
  importId: string,
): Promise<RestoredAttendanceImportResult> {
  return withTransaction(async (client) => {
    await lockAttendanceAbsenceSync(client);

    const importRecord = await getAttendanceImportById(client, importId, true);

    if (!importRecord) {
      throw createValidationError("Attendance import not found.", 404);
    }

    if (!importRecord.deleted_at) {
      return {
        import: importRecord,
        restored: false,
        reattachedEvent: importRecord.event_id
          ? await getAttendanceEventById(client, importRecord.event_id)
          : null,
        needsReattachment: Boolean(importRecord.needs_reattachment),
      };
    }

    const deletedAt = new Date(importRecord.deleted_at).getTime();
    const retentionDeadline =
      deletedAt + ATTENDANCE_IMPORT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    if (Number.isFinite(deletedAt) && Date.now() >= retentionDeadline) {
      throw createValidationError(
        "The attendance import restore window has expired.",
        410,
      );
    }

    const context = await getAttendanceImportVisibilityContext(
      client,
      [importId],
      true,
    );
    const event = await findRestoreAttendanceEvent(client, importRecord);
    const needsReattachment = !event;

    await client.query(
      `
        UPDATE attendance_imports
        SET event_id = $2::uuid,
            deleted_at = NULL,
            deleted_by = NULL,
            delete_reason = NULL,
            needs_reattachment = $3
        WHERE id = $1
      `,
      [importId, event?.id ?? null, needsReattachment],
    );

    await client.query(
      `
        UPDATE attendance_records
        SET event_id = $2::uuid,
            deleted_at = NULL,
            deleted_by = NULL,
            delete_reason = NULL,
            updated_at = NOW()
        WHERE import_id = $1
      `,
      [importId, event?.id ?? null],
    );

    const activeContext = await getAttendanceImportVisibilityContext(
      client,
      [importId],
      false,
    );
    await recomputeAttendanceAfterImportVisibilityChange(client, {
      ...activeContext,
      studentIds: uniqueCleanTextValues([
        ...context.studentIds,
        ...activeContext.studentIds,
      ]),
      eventRosterCollegeKeys: uniqueAttendanceEventRosterCollegeKeys([
        ...context.eventRosterCollegeKeys,
        ...activeContext.eventRosterCollegeKeys,
      ]),
      schoolYearIds: Array.from(
        new Set([...context.schoolYearIds, ...activeContext.schoolYearIds]),
      ),
    });

    const restoredImport = await getAttendanceImportById(client, importId);
    if (!restoredImport) {
      throw createValidationError("Attendance import could not be restored.", 500);
    }

    return {
      import: restoredImport,
      restored: true,
      reattachedEvent: event,
      needsReattachment,
    };
  });
}

export async function purgeAttendanceImport(importId: string) {
  return withTransaction(async (client) => {
    const importRecord = await getAttendanceImportById(client, importId, true);

    if (!importRecord) {
      throw createValidationError("Attendance import not found.", 404);
    }

    if (!importRecord.deleted_at) {
      throw createValidationError(
        "Attendance import must be soft-deleted before it can be purged.",
        409,
      );
    }

    await deleteAttendanceImportRecords(client, [importId]);
    return importRecord;
  });
}

export async function purgeExpiredAttendanceImports() {
  return withTransaction(async (client) => {
    const expired = await client.query<{ exists: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM attendance_imports
        WHERE deleted_at IS NOT NULL
          AND deleted_at <= NOW() - ($1::TEXT || ' days')::INTERVAL) AS exists`,
      [String(ATTENDANCE_IMPORT_RETENTION_DAYS)],
    );
    if (!expired.rows[0]?.exists) return 0;
    // Do not hold import row locks while waiting for an attendance transaction.
    // Retention is background maintenance: defer to the next sweep if busy.
    if (!(await tryLockAttendanceAbsenceSync(client))) return 0;
    await client.query("SELECT set_config('application_name','penalyze: attendance retention sweep',true)");
    await client.query("SELECT set_config('statement_timeout','180000ms',true)");
    const result = await client.query<{ id: string }>(
      `
        SELECT id
        FROM attendance_imports
        WHERE deleted_at IS NOT NULL
          AND deleted_at <= NOW() - ($1::TEXT || ' days')::INTERVAL
        ORDER BY deleted_at ASC
        FOR UPDATE
      `,
      [String(ATTENDANCE_IMPORT_RETENTION_DAYS)],
    );
    const importIds = result.rows.map((row) => row.id);

    if (importIds.length) {
      await deleteAttendanceImportRecords(client, importIds);
    }

    return importIds.length;
  });
}

type AttendanceImpactSnapshot = {
  absencesByStudent: Map<string, number>;
  finesByStudent: Map<string, string>;
};

async function getAttendanceImpactSnapshot(
  client: PoolClient,
  studentIds: string[],
  schoolYearId: string | null,
): Promise<AttendanceImpactSnapshot> {
  const normalizedStudentIds = uniqueCleanTextValues(
    studentIds.map((studentId) => studentId.toLowerCase()),
  );

  if (!normalizedStudentIds.length) {
    return {
      absencesByStudent: new Map(),
      finesByStudent: new Map(),
    };
  }

  const absenceResult = await client.query<{
    student_key: string;
    total_absences: number;
  }>(
    `
      SELECT
        LOWER(TRIM(student_id)) AS student_key,
        MAX(total_absences)::INT AS total_absences
      FROM attendance_final_results afr
      WHERE afr.school_year_id IS NOT DISTINCT FROM $1::uuid
        AND LOWER(TRIM(afr.student_id)) = ANY($2::TEXT[])
        AND (
          afr.import_id IS NULL
          OR EXISTS (
            SELECT 1
            FROM attendance_imports ai
            WHERE ai.id = afr.import_id
              AND ai.deleted_at IS NULL
          )
        )
      GROUP BY LOWER(TRIM(student_id))
    `,
    [schoolYearId, normalizedStudentIds],
  );

  const fineResult = await client.query<{
    student_key: string;
    fine_fingerprint: string;
  }>(
    `
      SELECT
        LOWER(TRIM(f.student_id)) AS student_key,
        STRING_AGG(
          CONCAT_WS(
            ':',
            COALESCE(ar.no_of_absences, 0)::TEXT,
            COALESCE(f.penalty_id::TEXT, ''),
            COALESCE(f.prescribed_penalty, ''),
            COALESCE(f.status, '')
          ),
          '||'
          ORDER BY f.id
        ) AS fine_fingerprint
      FROM fines f
      LEFT JOIN attendance_records ar
        ON ar.id = f.attendance_record_id
       AND ar.deleted_at IS NULL
      WHERE f.school_year_id IS NOT DISTINCT FROM $1::uuid
        AND LOWER(TRIM(f.student_id)) = ANY($2::TEXT[])
        AND (f.attendance_record_id IS NULL OR ar.id IS NOT NULL)
      GROUP BY LOWER(TRIM(f.student_id))
    `,
    [schoolYearId, normalizedStudentIds],
  );

  return {
    absencesByStudent: new Map(
      absenceResult.rows.map((row) => [
        row.student_key,
        Number(row.total_absences ?? 0),
      ]),
    ),
    finesByStudent: new Map(
      fineResult.rows.map((row) => [row.student_key, row.fine_fingerprint]),
    ),
  };
}

export async function getAttendanceImportDeleteImpact(
  importId: string,
): Promise<AttendanceImportDeleteImpact> {
  return withTransaction(async (client) => {
    const importRecord = await getAttendanceImportById(client, importId);

    if (!importRecord) {
      throw createValidationError("Attendance import not found.", 404);
    }

    const statsResult = await client.query<{
      record_count: number;
      distinct_student_count: number;
    }>(
      `
        SELECT
          COUNT(*)::INT AS record_count,
          COUNT(DISTINCT LOWER(TRIM(student_id)))::INT AS distinct_student_count
        FROM attendance_records
        WHERE import_id = $1
          AND deleted_at IS NULL
      `,
      [importId],
    );
    const eventsResult = await client.query<{
      event_id: string | null;
      event_name: string | null;
      record_count: number;
    }>(
      `
        SELECT
          ar.event_id,
          COALESCE(ae.name, ai.event_name_snapshot, 'Unattached event') AS event_name,
          COUNT(*)::INT AS record_count
        FROM attendance_records ar
        JOIN attendance_imports ai ON ai.id = ar.import_id AND ai.deleted_at IS NULL
        LEFT JOIN attendance_events ae ON ae.id = ar.event_id
        WHERE ar.import_id = $1
          AND ar.deleted_at IS NULL
        GROUP BY ar.event_id, COALESCE(ae.name, ai.event_name_snapshot, 'Unattached event')
        ORDER BY event_name ASC
      `,
      [importId],
    );
    const context = await getAttendanceImportVisibilityContext(
      client,
      [importId],
      false,
    );
    const importStudentResult = await client.query<{ student_id: string }>(
      `
        SELECT DISTINCT student_id
        FROM attendance_records
        WHERE import_id = $1
          AND deleted_at IS NULL
      `,
      [importId],
    );
    const importStudentIds = uniqueCleanTextValues(
      importStudentResult.rows.map((row) => row.student_id),
    );
    const impactStudentIds = uniqueCleanTextValues([
      ...context.studentIds,
      ...importStudentIds,
    ]);

    await client.query("SAVEPOINT attendance_delete_impact");

    try {
      await recomputeAttendanceAfterImportVisibilityChange(client, context);
      const before = await getAttendanceImpactSnapshot(
        client,
        impactStudentIds,
        importRecord.school_year_id,
      );

      await softDeleteAttendanceImportRecords(
        client,
        [importId],
        undefined,
        "Delete impact preview",
      );
      await recomputeAttendanceAfterImportVisibilityChange(client, context);

      const after = await getAttendanceImpactSnapshot(
        client,
        impactStudentIds,
        importRecord.school_year_id,
      );

      let studentsGainingAbsence = 0;
      let finesCreated = 0;
      let finesChanged = 0;

      for (const studentId of importStudentIds) {
        const studentKey = studentId.toLowerCase();
        const beforeAbsences = before.absencesByStudent.get(studentKey) ?? 0;
        const afterAbsences = after.absencesByStudent.get(studentKey) ?? 0;
        if (afterAbsences > beforeAbsences) studentsGainingAbsence += 1;
      }

      for (const studentId of impactStudentIds) {
        const studentKey = studentId.toLowerCase();
        const beforeFine = before.finesByStudent.get(studentKey) ?? "";
        const afterFine = after.finesByStudent.get(studentKey) ?? "";
        if (!beforeFine && afterFine) {
          finesCreated += 1;
        } else if (beforeFine !== afterFine) {
          finesChanged += 1;
        }
      }

      return {
        importId,
        fileName: importRecord.file_name,
        uploadedAt: importRecord.created_at,
        uploader: {
          id: importRecord.uploaded_by ?? null,
          name: importRecord.uploader_name ?? null,
          email: importRecord.uploader_email ?? null,
        },
        recordCount: Number(statsResult.rows[0]?.record_count ?? 0),
        distinctStudentCount: Number(
          statsResult.rows[0]?.distinct_student_count ?? 0,
        ),
        affectedEvents: eventsResult.rows.map((row) => ({
          id: row.event_id,
          name: row.event_name || "Unattached event",
          recordCount: Number(row.record_count ?? 0),
        })),
        studentsGainingAbsence,
        finesCreated,
        finesChanged,
        finesCreatedOrChanged: finesCreated + finesChanged,
      };
    } finally {
      await client.query("ROLLBACK TO SAVEPOINT attendance_delete_impact");
      await client.query("RELEASE SAVEPOINT attendance_delete_impact");
    }
  });
}

export type AttendanceEventDuplicateGroup = {
  schoolYearId: string | null;
  score: number;
  confidence: "high" | "medium" | "low";
  reasons: string[];
  events: AttendanceEventRecord[];
};

export type AttendanceEventMergeImpact = {
  targetEvent: AttendanceEventRecord;
  sourceEvents: AttendanceEventRecord[];
  movedCounts: {
    attendanceRecords: number;
    attendanceImports: number;
    manualAttendanceRecords: number;
    attendanceRequestEvents: number;
  };
  affectedStudents: number;
};

export async function listAttendanceEventDuplicateGroups(
  schoolYearId?: string,
) {
  const events = await listAttendanceEvents(500, 0, schoolYearId);
  const groups: AttendanceEventDuplicateGroup[] = [];
  const paired = new Set<string>();

  for (let leftIndex = 0; leftIndex < events.length; leftIndex += 1) {
    for (let rightIndex = leftIndex + 1; rightIndex < events.length; rightIndex += 1) {
      const left = events[leftIndex];
      const right = events[rightIndex];
      if (left.school_year_id !== right.school_year_id) continue;
      if (isProtectedSoeSessionMergeConflict(left.name, right.name)) continue;

      const match = scoreAttendanceEventIdentity(
        { name: left.name, startAt: left.event_start_at, endAt: left.event_end_at },
        { name: right.name, startAt: right.event_start_at, endAt: right.event_end_at },
      );
      if (match.score < 0.66) continue;

      const key = [left.id, right.id].sort().join(":");
      if (paired.has(key)) continue;
      paired.add(key);
      groups.push({
        schoolYearId: left.school_year_id,
        score: match.score,
        confidence: match.confidence,
        reasons: match.reasons,
        events: [left, right],
      });
    }
  }

  return groups.sort((left, right) => right.score - left.score);
}

async function getAttendanceEventMergeImpactWithClient(
  client: PoolClient,
  targetEventId: string,
  sourceEventIds: string[],
): Promise<AttendanceEventMergeImpact> {
  const targetEvent = await getAttendanceEventById(client, targetEventId);
  if (!targetEvent) throw createValidationError("Target attendance event not found.", 404);

  const sources = uniqueCleanTextValues(sourceEventIds).filter(
    (eventId) => eventId !== targetEventId,
  );
  if (!sources.length) {
    throw createValidationError("At least one source attendance event is required.");
  }

  const sourceResult = await client.query<AttendanceEventRecord>(
    `
      SELECT e.*,
        COUNT(DISTINCT ar.student_id)::INT AS attendees_count
      FROM attendance_events e
      LEFT JOIN attendance_records ar ON ar.event_id = e.id AND ar.deleted_at IS NULL
      WHERE e.id = ANY($1::uuid[])
      GROUP BY e.id
      ORDER BY e.event_order ASC NULLS LAST, e.created_at ASC
    `,
    [sources],
  );
  if (sourceResult.rows.length !== sources.length) {
    throw createValidationError("One or more source attendance events were not found.", 404);
  }
  if (
    sourceResult.rows.some(
      (event) => event.school_year_id !== targetEvent.school_year_id,
    )
  ) {
    throw createValidationError("Attendance events can only be merged within the same school year.");
  }
  if (
    sourceResult.rows.some((event) =>
      isProtectedSoeSessionMergeConflict(targetEvent.name, event.name),
    )
  ) {
    throw createValidationError(
      "School of Engineering session Log In/Log Out and Morning/Afternoon events are intentionally separate and cannot be merged.",
    );
  }

  const countResult = await client.query<{
    attendance_records: number;
    attendance_imports: number;
    manual_attendance_records: number;
    attendance_request_events: number;
    affected_students: number;
  }>(
    `
      SELECT
        (SELECT COUNT(*)::INT FROM attendance_records WHERE event_id = ANY($1::uuid[])) AS attendance_records,
        (SELECT COUNT(*)::INT FROM attendance_imports WHERE event_id = ANY($1::uuid[])) AS attendance_imports,
        (SELECT COUNT(*)::INT FROM manual_attendance_records WHERE event_id = ANY($1::uuid[])) AS manual_attendance_records,
        (SELECT COUNT(*)::INT FROM attendance_request_events WHERE event_id = ANY($1::uuid[])) AS attendance_request_events,
        (SELECT COUNT(DISTINCT LOWER(TRIM(student_id)))::INT
          FROM attendance_records
          WHERE event_id = ANY($2::uuid[]) AND deleted_at IS NULL) AS affected_students
    `,
    [sources, [targetEventId, ...sources]],
  );
  const counts = countResult.rows[0];

  return {
    targetEvent,
    sourceEvents: sourceResult.rows,
    movedCounts: {
      attendanceRecords: Number(counts?.attendance_records ?? 0),
      attendanceImports: Number(counts?.attendance_imports ?? 0),
      manualAttendanceRecords: Number(counts?.manual_attendance_records ?? 0),
      attendanceRequestEvents: Number(counts?.attendance_request_events ?? 0),
    },
    affectedStudents: Number(counts?.affected_students ?? 0),
  };
}

export async function getAttendanceEventMergeImpact(
  targetEventId: string,
  sourceEventIds: string[],
) {
  return withTransaction((client) =>
    getAttendanceEventMergeImpactWithClient(client, targetEventId, sourceEventIds),
  );
}

export async function mergeAttendanceEvents(input: {
  targetEventId: string;
  sourceEventIds: string[];
  mergedBy?: string;
  targetName?: string;
  targetEventStartAt?: string | null;
  targetEventEndAt?: string | null;
}) {
  return withTransaction(async (client) => {
    await lockAttendanceAbsenceSync(client);
    const impact = await getAttendanceEventMergeImpactWithClient(
      client,
      cleanText(input.targetEventId),
      input.sourceEventIds,
    );
    const sourceIds = impact.sourceEvents.map((event) => event.id);
    const allEventIds = [impact.targetEvent.id, ...sourceIds];
    const studentResult = await client.query<{ student_id: string }>(
      `
        SELECT DISTINCT student_id
        FROM attendance_records
        WHERE event_id = ANY($1::uuid[])
          AND deleted_at IS NULL
      `,
      [allEventIds],
    );
    const rosterCollegeKeys = await getAttendanceEventRosterCollegeKeys(
      client,
      allEventIds,
    );

    const targetName = cleanText(input.targetName) || impact.targetEvent.name;
    const targetStartAt =
      input.targetEventStartAt === undefined
        ? impact.targetEvent.event_start_at
        : input.targetEventStartAt;
    const targetEndAt =
      input.targetEventEndAt === undefined
        ? impact.targetEvent.event_end_at
        : input.targetEventEndAt;

    await client.query(
      `
        UPDATE attendance_events
        SET name = $2,
            event_start_at = $3::timestamptz,
            event_end_at = $4::timestamptz,
            updated_at = NOW()
        WHERE id = $1
      `,
      [impact.targetEvent.id, targetName, targetStartAt, targetEndAt],
    );

    for (const sourceEvent of impact.sourceEvents) {
      const sourceCounts = await client.query<{
        attendance_records: number;
        attendance_imports: number;
        manual_attendance_records: number;
        attendance_request_events: number;
      }>(
        `
          SELECT
            (SELECT COUNT(*)::INT FROM attendance_records WHERE event_id = $1) AS attendance_records,
            (SELECT COUNT(*)::INT FROM attendance_imports WHERE event_id = $1) AS attendance_imports,
            (SELECT COUNT(*)::INT FROM manual_attendance_records WHERE event_id = $1) AS manual_attendance_records,
            (SELECT COUNT(*)::INT FROM attendance_request_events WHERE event_id = $1) AS attendance_request_events
        `,
        [sourceEvent.id],
      );
      const moved = sourceCounts.rows[0];
      await client.query(
        `
          INSERT INTO attendance_event_merges (
            school_year_id,
            target_event_id,
            source_event_id,
            target_snapshot,
            source_snapshot,
            moved_counts,
            merged_by
          )
          VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7::uuid)
        `,
        [
          impact.targetEvent.school_year_id,
          impact.targetEvent.id,
          sourceEvent.id,
          JSON.stringify({ ...impact.targetEvent, name: targetName, event_start_at: targetStartAt, event_end_at: targetEndAt }),
          JSON.stringify(sourceEvent),
          JSON.stringify({
            attendanceRecords: Number(moved?.attendance_records ?? 0),
            attendanceImports: Number(moved?.attendance_imports ?? 0),
            manualAttendanceRecords: Number(moved?.manual_attendance_records ?? 0),
            attendanceRequestEvents: Number(moved?.attendance_request_events ?? 0),
          }),
          cleanText(input.mergedBy) || null,
        ],
      );
    }

    await client.query(
      `UPDATE attendance_records SET event_id = $1, updated_at = NOW() WHERE event_id = ANY($2::uuid[])`,
      [impact.targetEvent.id, sourceIds],
    );
    await client.query(
      `
        UPDATE attendance_imports
        SET event_id = $1,
            event_name_snapshot = COALESCE(NULLIF(event_name_snapshot, ''), $3),
            needs_reattachment = FALSE
        WHERE event_id = ANY($2::uuid[])
      `,
      [impact.targetEvent.id, sourceIds, targetName],
    );
    await client.query(
      `UPDATE manual_attendance_records SET event_id = $1, updated_at = NOW() WHERE event_id = ANY($2::uuid[])`,
      [impact.targetEvent.id, sourceIds],
    );
    await client.query(
      `
        DELETE FROM attendance_request_events source
        WHERE source.event_id = ANY($2::uuid[])
          AND EXISTS (
            SELECT 1
            FROM attendance_request_events target
            WHERE target.request_id = source.request_id
              AND target.event_id = $1
          )
      `,
      [impact.targetEvent.id, sourceIds],
    );
    await client.query(
      `
        UPDATE attendance_request_events
        SET event_id = $1,
            event_name = $3
        WHERE event_id = ANY($2::uuid[])
      `,
      [impact.targetEvent.id, sourceIds, targetName],
    );
    // Preserve the latest participant correction when duplicate events are merged.
    // Source event FKs cascade on deletion; move corrections beforehand.
    await client.query(
      `INSERT INTO attendance_student_event_overrides AS existing
         (school_year_id, student_key, event_id, attended, updated_by, created_at, updated_at)
       SELECT DISTINCT ON (school_year_id, student_key)
         school_year_id, student_key, $1::uuid, attended, updated_by, created_at, updated_at
       FROM attendance_student_event_overrides
       WHERE event_id = ANY($2::uuid[]) OR event_id = $1::uuid
       ORDER BY school_year_id, student_key, updated_at DESC, id DESC
       ON CONFLICT (school_year_id, student_key, event_id)
       DO UPDATE SET
         attended = EXCLUDED.attended,
         updated_by = EXCLUDED.updated_by,
         updated_at = EXCLUDED.updated_at
       WHERE existing.updated_at < EXCLUDED.updated_at`,
      [impact.targetEvent.id, sourceIds],
    );
    await client.query(`DELETE FROM attendance_events WHERE id = ANY($1::uuid[])`, [sourceIds]);
    await resequenceAttendanceEvents(client, impact.targetEvent.school_year_id);

    const studentIds = uniqueCleanTextValues(
      studentResult.rows.map((row) => row.student_id),
    );
    const currentScopeStudents = await getAttendanceStudentIdsByEventRosterCollegeKeys(
      client,
      rosterCollegeKeys,
    );
    await syncAbsencesForStudents(client, [
      ...studentIds,
      ...currentScopeStudents,
    ]);
    const schoolYearId = impact.targetEvent.school_year_id ?? undefined;
    await refreshAttendanceFinalResultsWithClient(client, { schoolYearId });
    await refreshCalculationResultsWithClient(client, { schoolYearId });
    await refreshPenaltyResultsForSchoolYearWithClient(client, schoolYearId);

    const targetEvent = await getAttendanceEventById(client, impact.targetEvent.id);
    return {
      ...impact,
      targetEvent: targetEvent ?? impact.targetEvent,
      sourceEventIds: sourceIds,
    };
  });
}

export async function listAttendanceEvents(
  limit = 100,
  offset = 0,
  schoolYearId?: string,
) {
  const result = await query<AttendanceEventRecord>(
    `
      WITH event_page AS MATERIALIZED (
        SELECT e.*
        FROM attendance_events e
        ${schoolYearId ? "WHERE e.school_year_id = $3" : ""}
        ORDER BY e.event_order ASC NULLS LAST,
          COALESCE(e.event_start_at, e.event_end_at, e.created_at) ASC,
          e.created_at ASC, e.id ASC
        LIMIT $1 OFFSET $2
      )
      SELECT
        e.*,
        attendee.attendees_count,
        COALESCE(exemptions.items, '[]'::jsonb) AS exempted_colleges,
        COALESCE(year_exemptions.items, '[]'::jsonb) AS exempted_year_levels
      FROM event_page e
      CROSS JOIN LATERAL (
        SELECT COUNT(normalized_student_id)::INT AS attendees_count
        FROM (
        SELECT LOWER(TRIM(ar.student_id)) AS normalized_student_id
        FROM attendance_records ar
        WHERE ar.event_id = e.id
          AND ar.deleted_at IS NULL
        UNION
        SELECT LOWER(TRIM(mar.student_id)) AS normalized_student_id
        FROM manual_attendance_records mar
        WHERE mar.event_id = e.id
          AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
        ) AS distinct_attendees
      ) attendee
      LEFT JOIN LATERAL (
        SELECT JSONB_AGG(JSONB_BUILD_OBJECT(
          'id', x.id,
          'college_key', x.college_key,
          'college_label', x.college_label
        ) ORDER BY x.college_label) AS items
        FROM attendance_event_college_exemptions x
        WHERE x.event_id = e.id
      ) exemptions ON TRUE
      LEFT JOIN LATERAL (
        SELECT JSONB_AGG(JSONB_BUILD_OBJECT(
          'id', x.id,
          'year_level_key', x.year_level_key,
          'year_level_label', x.year_level_label,
          'college_key', x.college_key,
          'college_label', x.college_label
        ) ORDER BY x.year_level_key, x.college_label NULLS FIRST) AS items
        FROM attendance_event_year_level_exemptions x
        WHERE x.event_id = e.id
      ) year_exemptions ON TRUE
      ORDER BY e.event_order ASC NULLS LAST,
        COALESCE(e.event_start_at, e.event_end_at, e.created_at) ASC,
        e.created_at ASC, e.id ASC
    `,
    schoolYearId ? [limit, offset, schoolYearId] : [limit, offset],
  );

  return result.rows;
}

export async function createAttendanceEvent(input: AttendanceEventInput) {
  const eventInput = getEventInput(input);

  if (!eventInput.name) {
    throw createValidationError("Event name is required.");
  }

  return withTransaction(async (client) => {
    const schoolYearId = await resolveSchoolYearId(
      client,
      eventInput.schoolYearId,
      [eventInput.eventStartAt, eventInput.eventEndAt],
    );
    const eventCount = await getAttendanceEventCount(client, schoolYearId);
    const eventOrder = eventInput.eventOrder
      ? Math.min(eventInput.eventOrder, eventCount + 1)
      : eventCount + 1;

    if (eventInput.eventOrder) {
      await shiftAttendanceEventOrderForInsert(
        client,
        schoolYearId,
        eventOrder,
      );
    }

    const result = await client.query<AttendanceEventRecord>(
      `
        INSERT INTO attendance_events (
          school_year_id,
          name,
          event_start_at,
          event_end_at,
          description,
          event_order
        )
        VALUES ($1, $2, $3, $4, $5, $6)
        RETURNING *, 0::INT AS attendees_count
      `,
      [
        schoolYearId,
        eventInput.name,
        eventInput.eventStartAt,
        eventInput.eventEndAt,
        eventInput.description,
        eventOrder,
      ],
    );

    await resequenceAttendanceEvents(client, schoolYearId);

    return (
      (await getAttendanceEventById(client, result.rows[0].id)) ??
      result.rows[0]
    );
  });
}

export async function updateAttendanceEvent(
  id: string,
  input: AttendanceEventInput,
) {
  const eventInput = getEventInput(input);

  if (!eventInput.name) {
    throw createValidationError("Event name is required.");
  }

  return withTransaction(async (client) => {
    const existing = await getAttendanceEventById(client, id);
    if (!existing)
      throw createValidationError("Attendance event not found.", 404);

    const nextSchoolYearId = eventInput.schoolYearId
      ? await resolveSchoolYearId(client, eventInput.schoolYearId, [
          eventInput.eventStartAt,
          eventInput.eventEndAt,
        ])
      : existing.school_year_id;
    const schoolYearChanged = nextSchoolYearId !== existing.school_year_id;
    const eventCount = await getAttendanceEventCount(client, nextSchoolYearId);
    const currentOrder = Number(existing.event_order || 0) || null;
    const maxOrder = schoolYearChanged
      ? eventCount + 1
      : Math.max(1, eventCount);
    const requestedOrder = eventInput.eventOrder
      ? Math.min(eventInput.eventOrder, maxOrder)
      : null;
    const nextOrder =
      requestedOrder ??
      (schoolYearChanged ? eventCount + 1 : (currentOrder ?? eventCount + 1));

    if (schoolYearChanged) {
      await shiftAttendanceEventOrderForInsert(
        client,
        nextSchoolYearId,
        nextOrder,
      );
    } else if (requestedOrder && requestedOrder !== currentOrder) {
      await moveAttendanceEventOrder(client, {
        eventId: id,
        schoolYearId: nextSchoolYearId,
        currentOrder,
        nextOrder: requestedOrder,
      });
    }

    const result = await client.query<AttendanceEventRecord>(
      `
        UPDATE attendance_events
        SET
          school_year_id = $2,
          name = $3,
          event_start_at = $4,
          event_end_at = $5,
          description = $6,
          event_order = $7,
          updated_at = NOW()
        WHERE id = $1
        RETURNING *
      `,
      [
        id,
        nextSchoolYearId,
        eventInput.name,
        eventInput.eventStartAt,
        eventInput.eventEndAt,
        eventInput.description,
        nextOrder,
      ],
    );

    if (schoolYearChanged) {
      await client.query(
        `
          UPDATE attendance_event_college_exemptions
          SET school_year_id = $2, updated_at = NOW()
          WHERE event_id = $1
        `,
        [id, nextSchoolYearId],
      );
      await client.query(
        `
          UPDATE attendance_event_year_level_exemptions
          SET school_year_id = $2, updated_at = NOW()
          WHERE event_id = $1
        `,
        [id, nextSchoolYearId],
      );
      await resequenceAttendanceEvents(client, existing.school_year_id);
    }

    await resequenceAttendanceEvents(client, nextSchoolYearId);

    await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, [
      existing.school_year_id,
      nextSchoolYearId,
    ]);

    return (
      (await getAttendanceEventById(client, result.rows[0].id)) ??
      result.rows[0]
    );
  });
}

export async function deleteAttendanceEvent(id: string) {
  return withTransaction(async (client) => {
    const existing = await getAttendanceEventById(client, id);
    if (!existing)
      throw createValidationError("Attendance event not found.", 404);

    const pendingRequestResult = await client.query<{ count: number }>(
      `
        SELECT COUNT(*)::INT AS count
        FROM attendance_request_events are
        JOIN attendance_requests ar ON ar.id = are.request_id
        WHERE are.event_id = $1
          AND ar.status = 'pending'
      `,
      [id],
    );
    const pendingRequestCount = pendingRequestResult.rows[0]?.count ?? 0;
    if (pendingRequestCount > 0) {
      throw createValidationError(
        `This event is linked to ${pendingRequestCount.toLocaleString()} pending attendance review request(s). Review or reject those requests before deleting the event.`,
        409,
      );
    }

    const eventRosterCollegeKeys =
      await getAttendanceEventRosterCollegeKeys(client, [id]);

    await client.query(
      `
        UPDATE attendance_imports ai
        SET event_name_snapshot = COALESCE(NULLIF(TRIM(ai.event_name_snapshot), ''), ae.name),
            needs_reattachment = CASE WHEN ai.deleted_at IS NOT NULL THEN TRUE ELSE ai.needs_reattachment END
        FROM attendance_events ae
        WHERE ai.event_id = ae.id
          AND ae.id = $1
      `,
      [id],
    );
    await client.query(
      `
        DELETE FROM fines
        WHERE attendance_record_id IN (
          SELECT id
          FROM attendance_records
          WHERE event_id = $1
            AND deleted_at IS NULL
        )
      `,
      [id],
    );
    await client.query(
      "DELETE FROM attendance_records WHERE event_id = $1 AND deleted_at IS NULL",
      [id],
    );
    await client.query(
      "UPDATE attendance_imports SET event_id = NULL WHERE event_id = $1",
      [id],
    );
    await client.query("DELETE FROM attendance_events WHERE id = $1", [id]);
    await resequenceAttendanceEvents(client, existing.school_year_id);
    await syncAbsencesForAttendanceEventRosterColleges(
      client,
      eventRosterCollegeKeys,
    );
    const schoolYearId = existing.school_year_id ?? undefined;
    await refreshAttendanceFinalResultsWithClient(client, { schoolYearId });
    await refreshCalculationResultsWithClient(client, { schoolYearId });
    await refreshPenaltyResultsForSchoolYearWithClient(client, schoolYearId);

    return existing;
  });
}

// Resolve exemption profiles in sets, rather than executing the correlated
// attendance-history resolver for every attendance record in the dashboard.
function getDashboardVisibleRecordsCteSql(schoolYearId?: string) {
  const recordSchoolYearSql = schoolYearId ? "AND ar.school_year_id = $1::uuid" : "";
  const manualSchoolYearSql = schoolYearId ? "AND mar.school_year_id = $1::uuid" : "";
  const scopeSchoolYearSql = schoolYearId ? "WHERE sy.id = $1::uuid" : "";
  const collegeValue = `CASE WHEN ml.id IS NOT NULL THEN ml.college
    ELSE COALESCE(NULLIF(TRIM(cs.college), ''), NULLIF(TRIM(v.college), '')) END`;
  const collegeKey = `NULLIF(TRIM(REGEXP_REPLACE(REGEXP_REPLACE(
    LOWER(REPLACE(${collegeValue}, '&', ' and ')), '[^a-z0-9]+', ' ', 'g'),
    '[[:space:]]+', ' ', 'g')), '')`;

  return `
    school_scopes AS MATERIALIZED (
      SELECT sy.id,
        public.is_masterlist_school_year(sy.id) AND EXISTS (
          SELECT 1 FROM student_masterlist ml WHERE ml.school_year_id = sy.id
        ) AS masterlist_scope
      FROM school_years sy
      ${scopeSchoolYearSql}
    ),
    visible AS MATERIALIZED (
      SELECT ar.id, ar.school_year_id, ar.student_id, ar.college, ar.year_level,
        ar.masterlist_status, ar.scanned_at, ar.created_at, ar.updated_at,
        COALESCE(ar.event_id, ai.event_id) AS effective_event_id
      FROM attendance_records ar
      LEFT JOIN attendance_imports ai ON ai.id = ar.import_id AND ai.deleted_at IS NULL
      WHERE ar.deleted_at IS NULL
        AND (ar.import_id IS NULL OR ai.id IS NOT NULL)
        ${recordSchoolYearSql}
    ),
    exemption_events AS MATERIALIZED (
      SELECT event_id, BOOL_OR(has_year_exemptions) AS has_year_exemptions
      FROM (
        SELECT event_id, FALSE AS has_year_exemptions
        FROM attendance_event_college_exemptions
        UNION ALL
        SELECT event_id, TRUE AS has_year_exemptions
        FROM attendance_event_year_level_exemptions
      ) events
      GROUP BY event_id
    ),
    exempt_candidates AS MATERIALIZED (
      SELECT v.*, ee.has_year_exemptions,
        LOWER(TRIM(v.student_id)) AS student_key,
        public.masterlist_student_number_key(v.student_id) AS masterlist_key,
        COALESCE(ss.masterlist_scope, FALSE) AS masterlist_scope
      FROM visible v
      JOIN exemption_events ee ON ee.event_id = v.effective_event_id
      LEFT JOIN school_scopes ss ON ss.id = v.school_year_id
    ),
    candidate_students AS MATERIALIZED (
      SELECT DISTINCT student_key FROM exempt_candidates
    ),
    canonical_students AS MATERIALIZED (
      SELECT DISTINCT ON (keys.student_key)
        keys.student_key, s.college, s.year_level
      FROM candidate_students keys
      JOIN students s ON LOWER(TRIM(s.student_id)) = keys.student_key
      ORDER BY keys.student_key, s.updated_at DESC, s.created_at DESC, s.id DESC
    ),
    exemption_profiles AS MATERIALIZED (
      SELECT v.id, v.school_year_id, v.effective_event_id, v.student_key,
        v.has_year_exemptions, v.masterlist_scope,
        ml.id IS NOT NULL AS has_masterlist_profile,
        ml.year_level_key AS masterlist_year_key,
        ${getYearLevelKeySql("cs.year_level")} AS student_year_key,
        ${collegeKey} AS college_key
      FROM exempt_candidates v
      LEFT JOIN canonical_students cs ON cs.student_key = v.student_key
      LEFT JOIN student_masterlist ml ON v.masterlist_scope
        AND ml.school_year_id = v.school_year_id
        AND ml.student_number_key = v.masterlist_key
    ),
    year_targets AS MATERIALIZED (
      -- In a masterlist-scoped term, a missing masterlist profile cannot have
      -- resolved attendance history with the same canonical student key.
      -- Such rows fall back to the students table, as in the original resolver.
      SELECT DISTINCT school_year_id, student_key
      FROM exemption_profiles
      WHERE has_year_exemptions AND NOT has_masterlist_profile AND NOT masterlist_scope
    ),
    year_history AS MATERIALIZED (
      SELECT t.school_year_id, t.student_key, v.id, v.updated_at, v.created_at,
        COALESCE(v.scanned_at, v.updated_at, v.created_at) AS sort_at,
        ${getYearLevelKeySql("v.year_level")} AS year_level_key
      FROM visible v
      JOIN year_targets t ON t.student_key = LOWER(TRIM(v.student_id))
        AND t.school_year_id IS NOT DISTINCT FROM v.school_year_id
      WHERE v.masterlist_status IS DISTINCT FROM 'unmatched'
      UNION ALL
      SELECT t.school_year_id, t.student_key, mar.id, mar.updated_at, mar.created_at,
        COALESCE(mar.scanned_at, mar.updated_at, mar.created_at) AS sort_at,
        ${getYearLevelKeySql("mar.year_level")} AS year_level_key
      FROM manual_attendance_records mar
      JOIN year_targets t ON t.student_key = LOWER(TRIM(mar.student_id))
        AND t.school_year_id IS NOT DISTINCT FROM mar.school_year_id
      WHERE mar.masterlist_status IS DISTINCT FROM 'unmatched'
        ${manualSchoolYearSql}
    ),
    latest_year_history AS MATERIALIZED (
      SELECT DISTINCT ON (school_year_id, student_key)
        school_year_id, student_key, year_level_key
      FROM year_history
      WHERE year_level_key IS NOT NULL
      ORDER BY school_year_id, student_key, sort_at DESC NULLS LAST,
        updated_at DESC, created_at DESC, id DESC
    ),
    resolved_profiles AS MATERIALIZED (
      SELECT p.id, p.effective_event_id, p.college_key,
        CASE WHEN p.has_masterlist_profile THEN p.masterlist_year_key
          ELSE COALESCE(h.year_level_key, p.student_year_key) END AS year_level_key
      FROM exemption_profiles p
      LEFT JOIN latest_year_history h ON p.has_year_exemptions
        AND NOT p.has_masterlist_profile AND NOT p.masterlist_scope
        AND h.student_key = p.student_key
        AND h.school_year_id IS NOT DISTINCT FROM p.school_year_id
    ),
    excluded_records AS MATERIALIZED (
      SELECT p.id FROM resolved_profiles p
      JOIN attendance_event_college_exemptions ce
        ON ce.event_id = p.effective_event_id AND ce.college_key = p.college_key
      UNION
      SELECT p.id FROM resolved_profiles p
      JOIN attendance_event_year_level_exemptions ye
        ON ye.event_id = p.effective_event_id AND ye.year_level_key = p.year_level_key
        AND (ye.college_key IS NULL OR ye.college_key = p.college_key)
    ),
    scoped AS MATERIALIZED (
      SELECT v.id, v.effective_event_id, v.scanned_at, v.created_at,
        COALESCE(NULLIF(TRIM(v.college), ''), 'Unassigned') AS college,
        timezone('Asia/Manila', COALESCE(v.scanned_at, v.created_at))::date AS local_date
      FROM visible v
      LEFT JOIN excluded_records e ON e.id = v.id
      WHERE e.id IS NULL
    )`;
}

export type AttendanceDashboardOverview = {
  attendanceRecordCount: number;
  recentAttendanceRecords: AttendanceRecord[];
  recentImports: AttendanceImportRecord[];
  attendanceTrend: Array<{ date: string; count: number }>;
  attendanceByCollege: Array<{ college: string; count: number }>;
  partial?: boolean;
  failedSections?: Array<"summary" | "recentRecords" | "recentImports">;
};

const DASHBOARD_OVERVIEW_TTL_MS = 30_000;
const dashboardOverviewCache = new Map<string, { expiresAt: number; value: AttendanceDashboardOverview }>();
const dashboardOverviewInFlight = new Map<string, Promise<AttendanceDashboardOverview>>();

export function getAttendanceDashboardOverview(
  schoolYearId?: string,
): Promise<AttendanceDashboardOverview> {
  const key = schoolYearId ?? "__all__";
  const cached = dashboardOverviewCache.get(key);
  if (cached && cached.expiresAt > Date.now()) {
    return Promise.resolve(cached.value);
  }
  if (cached) dashboardOverviewCache.delete(key);

  const inFlight = dashboardOverviewInFlight.get(key);
  if (inFlight) return inFlight;

  const computation = computeAttendanceDashboardOverview(schoolYearId)
    .then((value) => {
      if (value.partial !== true) {
        dashboardOverviewCache.set(key, {
          expiresAt: Date.now() + DASHBOARD_OVERVIEW_TTL_MS,
          value,
        });
      }
      return value;
    })
    .finally(() => {
      dashboardOverviewInFlight.delete(key);
    });

  dashboardOverviewInFlight.set(key, computation);
  return computation;
}

async function computeAttendanceDashboardOverview(
  schoolYearId?: string,
): Promise<AttendanceDashboardOverview> {
  const params = schoolYearId ? [schoolYearId] : [];
  const importSchoolYearSql = schoolYearId ? "AND ai.school_year_id = $1" : "";
  const visibleRecordsCteSql = getDashboardVisibleRecordsCteSql(schoolYearId);

  // Aggregate once and select the actual latest eight visible IDs, even if
  // more than 200 of the newest raw records are exempt. Only those eight rows
  // need the expensive display-profile projection.
  const summaryPromise = query<{
    total: number;
    trend: AttendanceDashboardOverview["attendanceTrend"];
    colleges: AttendanceDashboardOverview["attendanceByCollege"];
    recentIds: string[];
  }>(
    `
      WITH ${visibleRecordsCteSql},
      date_range AS (
        SELECT generate_series(
          timezone('Asia/Manila', NOW())::date - INTERVAL '13 days',
          timezone('Asia/Manila', NOW())::date,
          INTERVAL '1 day'
        )::date AS date
      ),
      daily_counts AS (
        SELECT local_date, COUNT(*)::INT AS count
        FROM scoped
        WHERE local_date >= timezone('Asia/Manila', NOW())::date - 13
          AND local_date <= timezone('Asia/Manila', NOW())::date
        GROUP BY local_date
      ),
      trend AS (
        SELECT d.date, COALESCE(dc.count, 0)::INT AS count
        FROM date_range d LEFT JOIN daily_counts dc ON dc.local_date = d.date
      ),
      colleges AS (
        SELECT college, COUNT(*)::INT AS count
        FROM scoped GROUP BY college ORDER BY count DESC, college ASC LIMIT 8
      ),
      recent AS (
        SELECT id, scanned_at, created_at FROM scoped
        ORDER BY COALESCE(scanned_at, created_at) DESC NULLS LAST, created_at DESC, id DESC
        LIMIT 8
      )
      SELECT
        (SELECT COUNT(*)::INT FROM scoped) AS total,
        COALESCE((SELECT json_agg(json_build_object('date', TO_CHAR(t.date, 'YYYY-MM-DD'), 'count', t.count) ORDER BY t.date) FROM trend t), '[]'::json) AS trend,
        COALESCE((SELECT json_agg(json_build_object('college', c.college, 'count', c.count) ORDER BY c.count DESC, c.college ASC) FROM colleges c), '[]'::json) AS colleges,
        ARRAY(SELECT id FROM recent ORDER BY COALESCE(scanned_at, created_at) DESC NULLS LAST, created_at DESC, id DESC) AS "recentIds"
    `,
    params,
  );

  const attendancePromise = summaryPromise.then(async (summary) => {
    const recentIds = summary.rows[0]?.recentIds ?? [];
    if (!recentIds.length) return [] as AttendanceRecord[];

    const result = await query<AttendanceRecord>(
      `
        SELECT ${ATTENDANCE_RECORD_SELECT}
        FROM unnest($1::uuid[]) WITH ORDINALITY AS recent(id, position)
        JOIN attendance_records ar ON ar.id = recent.id
        LEFT JOIN attendance_imports ai ON ai.id = ar.import_id AND ai.deleted_at IS NULL
        LEFT JOIN attendance_events ae ON ae.id = COALESCE(ar.event_id, ai.event_id)
        LEFT JOIN LATERAL (
          SELECT student.* FROM students student
          WHERE LOWER(TRIM(student.student_id)) = LOWER(TRIM(ar.student_id))
          ORDER BY student.updated_at DESC, student.created_at DESC, student.id DESC
          LIMIT 1
        ) s ON TRUE
        WHERE ar.deleted_at IS NULL AND (ar.import_id IS NULL OR ai.id IS NOT NULL)
        ORDER BY recent.position
      `,
      [recentIds],
    );
    return result.rows;
  });

  const [summaryResult, attendanceResult, importResult] = await Promise.allSettled([
    summaryPromise,
    attendancePromise,
    query<AttendanceImportRecord>(
      `
        SELECT ${ATTENDANCE_IMPORT_SELECT}
        FROM attendance_imports ai
        LEFT JOIN attendance_events ae ON ae.id = ai.event_id
        LEFT JOIN users uploader ON uploader.id = ai.uploaded_by
        LEFT JOIN users deleter ON deleter.id = ai.deleted_by
        WHERE ai.deleted_at IS NULL
          ${importSchoolYearSql}
        ORDER BY ai.created_at DESC, ai.id DESC
        LIMIT 5
      `,
      params,
    ),
  ]);

  const failedSections: NonNullable<AttendanceDashboardOverview["failedSections"]> = [];
  if (summaryResult.status === "rejected") {
    failedSections.push("summary");
    console.error("[dashboard-overview] summary failed", summaryResult.reason);
  }
  if (attendanceResult.status === "rejected") {
    failedSections.push("recentRecords");
    console.error("[dashboard-overview] recentRecords failed", attendanceResult.reason);
  }
  if (importResult.status === "rejected") {
    failedSections.push("recentImports");
    console.error("[dashboard-overview] recentImports failed", importResult.reason);
  }

  if (
    summaryResult.status === "rejected" &&
    attendanceResult.status === "rejected" &&
    importResult.status === "rejected"
  ) {
    throw summaryResult.reason;
  }

  const summary = summaryResult.status === "fulfilled" ? summaryResult.value.rows[0] : undefined;

  return {
    attendanceRecordCount: Number(summary?.total ?? 0),
    recentAttendanceRecords: attendanceResult.status === "fulfilled" ? attendanceResult.value : [],
    recentImports: importResult.status === "fulfilled" ? importResult.value.rows.map(withAttendanceImportRetention) : [],
    attendanceTrend: (summary?.trend ?? []).map((row) => ({
      date: row.date,
      count: Number(row.count ?? 0),
    })),
    attendanceByCollege: (summary?.colleges ?? []).map((row) => ({
      college: row.college,
      count: Number(row.count ?? 0),
    })),
    ...(failedSections.length ? { partial: true, failedSections } : {}),
  };
}

export async function listAttendanceRecords(
  limit = 100,
  offset = 0,
  studentId?: string,
  eventId?: string,
  college?: string,
  schoolYearId?: string,
  importIds: string[] = [],
  zeroAttendanceOnly = false,
  excludeUnresolved = false,
) {
  const clauses: string[] = [getAttendanceRecordVisibilitySql("ar")];
  const params: unknown[] = [];

  if (excludeUnresolved) clauses.push(`NOT (COALESCE(ar.masterlist_status, '') = 'unmatched' AND public.is_masterlist_school_year(ar.school_year_id))`);
  if (studentId) {
    params.push(normalizeAttendanceStudentKey(studentId));
    clauses.push(`${attendanceStudentKeySql("ar.student_id")} = $${params.length}::text`);
  }

  if (eventId) {
    params.push(eventId);
    clauses.push(`ar.event_id = $${params.length}`);
  }

  if (college) {
    params.push(college);
    clauses.push(
      `LOWER(TRIM(COALESCE(NULLIF(TRIM(s.college), ''), ar.college, ''))) = LOWER(TRIM($${params.length}))`,
    );
  }

  if (schoolYearId) {
    params.push(schoolYearId);
    clauses.push(`ar.school_year_id = $${params.length}`);
  }

  const cleanImportIds = uniqueCleanTextValues(importIds);
  if (cleanImportIds.length) {
    params.push(cleanImportIds);
    clauses.push(`ar.import_id = ANY($${params.length}::uuid[])`);
  }

  if (zeroAttendanceOnly) {
    clauses.push(
      `LOWER(TRIM(COALESCE(ar.remarks, ''))) LIKE '%zero attendance%'`,
    );
  }

  params.push(limit);
  const limitPosition = params.length;

  params.push(offset);
  const offsetPosition = params.length;

  const result = await query<AttendanceRecord>(
    `
      SELECT ${ATTENDANCE_RECORD_SELECT}
      FROM attendance_records ar
      LEFT JOIN attendance_events ae ON ae.id = ar.event_id
      LEFT JOIN students s ON LOWER(TRIM(s.student_id)) = LOWER(TRIM(ar.student_id))
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY
        ae.event_order ASC NULLS LAST,
        COALESCE(ae.event_start_at, ae.event_end_at, ar.scanned_at, ar.created_at) ASC,
        COALESCE(ar.scanned_at, ar.created_at) ASC,
        ar.created_at ASC
      LIMIT $${limitPosition} OFFSET $${offsetPosition}
    `,
    params,
  );

  return result.rows;
}

export async function listAttendanceImports(
  limit = 50,
  offset = 0,
  schoolYearId?: string,
  includeDeleted = false,
) {
  const clauses = [
    ...(includeDeleted ? [] : ["ai.deleted_at IS NULL"]),
    ...(schoolYearId ? ["ai.school_year_id = $3"] : []),
  ];
  const result = await query<AttendanceImportRecord>(
    `
      SELECT
        ${ATTENDANCE_IMPORT_SELECT}
      FROM attendance_imports ai
      LEFT JOIN attendance_events ae ON ae.id = ai.event_id
      LEFT JOIN users uploader ON uploader.id = ai.uploaded_by
      LEFT JOIN users deleter ON deleter.id = ai.deleted_by
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY
        ai.deleted_at DESC NULLS LAST,
        ae.event_order ASC NULLS LAST,
        COALESCE(ae.event_start_at, ae.event_end_at, ai.created_at) ASC,
        ai.created_at ASC
      LIMIT $1 OFFSET $2
    `,
    schoolYearId ? [limit, offset, schoolYearId] : [limit, offset],
  );

  return result.rows.map(withAttendanceImportRetention);
}

export async function getAttendanceImport(importId: string) {
  const importResult = await query<AttendanceImportRecord>(
    `
      SELECT
        ${ATTENDANCE_IMPORT_SELECT}
      FROM attendance_imports ai
      LEFT JOIN attendance_events ae ON ae.id = ai.event_id
      LEFT JOIN users uploader ON uploader.id = ai.uploaded_by
      LEFT JOIN users deleter ON deleter.id = ai.deleted_by
      WHERE ai.id = $1
        AND ai.deleted_at IS NULL
      LIMIT 1
    `,
    [importId],
  );

  if (!importResult.rows[0]) return null;

  const recordsResult = await query<AttendanceRecord>(
    `
      SELECT ${ATTENDANCE_RECORD_SELECT}
      FROM attendance_records ar
      LEFT JOIN attendance_events ae ON ae.id = ar.event_id
      LEFT JOIN students s ON LOWER(TRIM(s.student_id)) = LOWER(TRIM(ar.student_id))
      WHERE ar.import_id = $1
        AND ar.deleted_at IS NULL
      ORDER BY
        ae.event_order ASC NULLS LAST,
        COALESCE(ae.event_start_at, ae.event_end_at, ar.scanned_at, ar.created_at) ASC,
        COALESCE(ar.scanned_at, ar.created_at) ASC,
        ar.created_at ASC
    `,
    [importId],
  );

  return {
    import: withAttendanceImportRetention(importResult.rows[0]),
    records: recordsResult.rows,
  };
}

type CalculationResultsFilter = {
  schoolYearId?: string;
  importIds?: string[];
  sourceTypes?: CalculationSourceType[];
  studentId?: string;
  college?: string;
  limit?: number;
  offset?: number;
};

function normalizeImportIds(value: unknown) {
  const values = Array.isArray(value) ? value : [value];

  return Array.from(
    new Set(
      values
        .flatMap((item) => String(item ?? "").split(","))
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  ).sort((left, right) => left.localeCompare(right));
}

const CALCULATION_SOURCE_TYPE_ORDER: CalculationSourceType[] = [
  "imported",
  "manual",
  "zero_attendance",
];

function normalizeCalculationSourceTypes(value: unknown) {
  const values = Array.isArray(value) ? value : [value];
  const selectedSourceTypes = Array.from(
    new Set(
      values
        .flatMap((item) => String(item ?? "").split(","))
        .map((item) => cleanText(item))
        .filter((item): item is CalculationSourceType =>
          CALCULATION_SOURCE_TYPE_ORDER.includes(item as CalculationSourceType),
        ),
    ),
  );

  if (!selectedSourceTypes.length) return CALCULATION_SOURCE_TYPE_ORDER;

  return CALCULATION_SOURCE_TYPE_ORDER.filter((sourceType) =>
    selectedSourceTypes.includes(sourceType),
  );
}

const MAX_RAW_CALCULATION_SCOPE_KEY_BYTES = 2048;

function getCalculationScopeKey(
  importIds: string[],
  sourceTypes?: CalculationSourceType[],
) {
  const normalizedImportIds = normalizeImportIds(importIds);
  const normalizedSourceTypes = normalizeCalculationSourceTypes(sourceTypes ?? []);

  if (
    !normalizedImportIds.length &&
    normalizedSourceTypes.length === CALCULATION_SOURCE_TYPE_ORDER.length
  ) {
    return "school_year";
  }

  const sourceKey = normalizedSourceTypes.join(",") || "none";
  const importKey = normalizedImportIds.join(",") || "all";
  const rawScopeKey = [`sources:${sourceKey}`, `imports:${importKey}`].join("|");

  // calculation_scope_key participates in a composite B-tree unique index with
  // school_year_id and normalized student_id. A large selection can contain
  // enough UUIDs for the raw scope string to exceed PostgreSQL's per-index-row
  // size limit. Keep legacy/readable keys for normal selections, but collapse
  // oversized scopes to a deterministic digest. The same helper is used by
  // preview, status, save, list, and delete queries, so the hashed key remains
  // stable throughout the complete calculation lifecycle.
  if (Buffer.byteLength(rawScopeKey, "utf8") <= MAX_RAW_CALCULATION_SCOPE_KEY_BYTES) {
    return rawScopeKey;
  }

  const digest = createHash("sha256").update(rawScopeKey).digest("hex");
  return [
    `sources:${sourceKey}`,
    `imports:sha256:${digest}`,
    `count:${normalizedImportIds.length}`,
  ].join("|");
}

function getCalculationSourceFlags(sourceTypes?: CalculationSourceType[]) {
  const selectedSourceTypes = new Set(
    normalizeCalculationSourceTypes(sourceTypes ?? []),
  );

  return {
    includeImported: selectedSourceTypes.has("imported"),
    includeManual: selectedSourceTypes.has("manual"),
    includeZeroAttendance: selectedSourceTypes.has("zero_attendance"),
  };
}


export async function resolveUnattachedAttendanceEventIdsWithClient(
  client: PoolClient,
  schoolYearId: string | null,
) {
  await client.query(
    `
      UPDATE attendance_records ar
      SET event_id = ai.event_id,
          updated_at = NOW()
      FROM attendance_imports ai
      WHERE ar.import_id = ai.id
        AND ar.event_id IS NULL
        AND ai.event_id IS NOT NULL
        AND EXISTS (SELECT 1 FROM attendance_events linked_event WHERE linked_event.id = ai.event_id AND linked_event.school_year_id IS NOT DISTINCT FROM ar.school_year_id)
        AND ai.deleted_at IS NULL
        AND ar.deleted_at IS NULL
        AND ($1::uuid IS NULL OR ar.school_year_id = $1::uuid)
    `,
    [schoolYearId],
  );

  const unresolvedImports = await client.query<{
    import_id: string;
    school_year_id: string | null;
    event_name_snapshot: string | null;
    created_at: Date | string;
    first_scan_at: Date | string | null;
    masterlist_scope: boolean;
  }>(
    `
      SELECT
        ai.id AS import_id,
        COALESCE(ai.school_year_id, ar.school_year_id) AS school_year_id,
        ai.event_name_snapshot,
        ai.created_at, MIN(ar.scanned_at) AS first_scan_at,
        ${hasMasterlistScopeSql("COALESCE(ai.school_year_id, ar.school_year_id)")} AS masterlist_scope
      FROM attendance_records ar
      JOIN attendance_imports ai ON ai.id = ar.import_id
      WHERE ar.event_id IS NULL
        AND ai.event_id IS NULL
        AND ai.deleted_at IS NULL
        AND ar.deleted_at IS NULL
        AND NULLIF(TRIM(ai.event_name_snapshot), '') IS NOT NULL
        AND ($1::uuid IS NULL OR ar.school_year_id = $1::uuid)
      GROUP BY ai.id, ai.school_year_id, ar.school_year_id, ai.event_name_snapshot, ai.created_at
    `,
    [schoolYearId],
  );

  const unresolvedManual = await client.query<{
    id: string;
    school_year_id: string | null;
    remarks: string | null;
    scanned_at: Date | string | null;
    masterlist_scope: boolean;
  }>(
    `
      SELECT id, school_year_id, remarks, scanned_at, ${hasMasterlistScopeSql("unattached_manual.school_year_id")} AS masterlist_scope
      FROM manual_attendance_records unattached_manual
      WHERE event_id IS NULL
        AND COALESCE(attendance_type, 'manual') <> 'zero_attendance'
        AND NULLIF(TRIM(remarks), '') IS NOT NULL
        AND LOWER(TRIM(remarks)) <> LOWER($2::TEXT)
        AND ($1::uuid IS NULL OR school_year_id = $1::uuid)
    `,
    [schoolYearId, ZERO_ATTENDANCE_REMARK],
  );

  if (!unresolvedImports.rows.length && !unresolvedManual.rows.length) return;

  const eventResult = await client.query<AttendanceEventRecord>(
    `
      SELECT e.*, 0::INT AS attendees_count
      FROM attendance_events e
      WHERE ($1::uuid IS NULL OR e.school_year_id = $1::uuid)
      ORDER BY e.event_order ASC NULLS LAST, e.created_at ASC
    `,
    [schoolYearId],
  );

  const findUniqueHighConfidenceEvent = (
    name: string,
    schoolYear: string | null,
    timestamp?: Date | string | null,
    masterlistScoped = false,
  ) => {
    const ranked = eventResult.rows
      .filter((event) => event.school_year_id === schoolYear && (!masterlistScoped || (
        normalizeAttendanceEventIdentityName(name) === normalizeAttendanceEventIdentityName(event.name) &&
        !haveConflictingMasterlistEventSchedules({ name, startAt: timestamp }, { name: event.name, startAt: event.event_start_at, endAt: event.event_end_at })
      )))
      .map((event) => ({
        event,
        match: scoreAttendanceEventIdentity(
          { name, startAt: timestamp ?? undefined },
          {
            name: event.name,
            startAt: event.event_start_at,
            endAt: event.event_end_at,
          },
        ),
      }))
      .sort((left, right) => right.match.score - left.match.score);
    const best = ranked[0];
    const second = ranked[1];

    if (masterlistScoped) return ranked.length === 1 ? ranked[0].event : null;
    if (!best || best.match.score < 0.94) return null;
    if (second && best.match.score - second.match.score < 0.08) return null;
    return best.event;
  };

  for (const row of unresolvedImports.rows) {
    const event = findUniqueHighConfidenceEvent(
      row.event_name_snapshot ?? "",
      row.school_year_id,
      row.masterlist_scope ? row.first_scan_at : row.created_at,
      row.masterlist_scope,
    );
    if (!event) continue;

    await client.query(
      `
        UPDATE attendance_imports
        SET event_id = $2::uuid
        WHERE id = $1::uuid
          AND event_id IS NULL
      `,
      [row.import_id, event.id],
    );
    await client.query(
      `
        UPDATE attendance_records
        SET event_id = $2::uuid,
            updated_at = NOW()
        WHERE import_id = $1::uuid
          AND event_id IS NULL
          AND deleted_at IS NULL
      `,
      [row.import_id, event.id],
    );
  }

  for (const row of unresolvedManual.rows) {
    const event = findUniqueHighConfidenceEvent(
      row.remarks ?? "",
      row.school_year_id,
      row.scanned_at,
      row.masterlist_scope,
    );
    if (!event) continue;

    await client.query(
      `
        UPDATE manual_attendance_records
        SET event_id = $2::uuid,
            updated_at = NOW()
        WHERE id = $1::uuid
          AND event_id IS NULL
      `,
      [row.id, event.id],
    );
  }
}

type AttendanceConsistencyTable =
  | "attendance_final_results"
  | "calculation_results";

type ExpectedEventViolation = {
  school_year_id: string | null;
  calculation_scope_key: string | null;
  college_key: string;
  college: string | null;
  year_level_key: string | null;
  expected_event_values: number[];
  student_count: number;
};

type ConsistencyResultRow = Pick<
  CalculationResultRecord,
  "school_year_id" | "college_key" | "year_level"
> & { calculation_scope_key?: string | null; college?: string | null };

// This is also used for listing saved calculations. Never compare different
// calculation scopes or invisible rows, even when the caller selects all scopes.
export function getExpectedEventConsistencyQuery(
  table: AttendanceConsistencyTable,
  schoolYearId: string | null,
  calculationScopeKey?: string,
) {
  const isCalculation = table === "calculation_results";
  const alias = isCalculation ? "cr" : "afr";
  const params: unknown[] = [schoolYearId];
  const filters = [`($1::uuid IS NULL OR ${alias}.school_year_id = $1::uuid)`];

  if (isCalculation) {
    filters.push(`NOT EXISTS (
      SELECT 1 FROM attendance_imports hidden_import
      WHERE hidden_import.id = ANY(cr.import_ids)
        AND hidden_import.deleted_at IS NOT NULL
    )`);
    if (calculationScopeKey) {
      params.push(calculationScopeKey);
      filters.push(`cr.calculation_scope_key = $${params.length}::TEXT`);
    }
  } else {
    filters.push("afr.import_id IS NULL");
    filters.push(getAttendanceFinalResultVisibilitySql("afr"));
  }

  const scopeSql = isCalculation
    ? "cr.calculation_scope_key"
    : "NULL::TEXT";
  return {
    sql: `
      WITH visible_rows AS (
        SELECT
          ${alias}.school_year_id,
          ${scopeSql} AS calculation_scope_key,
          ${alias}.college_key,
          ${alias}.college,
          ${getYearLevelKeySql(`${alias}.year_level`)} AS year_level_key,
          ${alias}.expected_events
        FROM ${table} ${alias}
        WHERE ${filters.join(" AND ")}
      )
      SELECT
        school_year_id,
        calculation_scope_key,
        college_key,
        MAX(NULLIF(TRIM(college), '')) AS college,
        year_level_key,
        ARRAY_AGG(DISTINCT expected_events ORDER BY expected_events) AS expected_event_values,
        COUNT(*)::INT AS student_count
      FROM visible_rows
      WHERE college_key IS NOT NULL
      GROUP BY school_year_id, calculation_scope_key, college_key, year_level_key
      HAVING COUNT(DISTINCT expected_events) > 1
      ORDER BY school_year_id, calculation_scope_key, college_key, year_level_key
    `,
    params,
  };
}

function expectedEventGroupKey(
  schoolYearId: string | null,
  calculationScopeKey: string | null,
  collegeKey: string,
  yearLevelKey: string | null,
) {
  return JSON.stringify([
    schoolYearId,
    calculationScopeKey,
    collegeKey,
    yearLevelKey,
  ]);
}

function formatExpectedEventWarning(violation: ExpectedEventViolation) {
  const year = violation.year_level_key;
  const yearLabel = year
    ? `${year}${({ "1": "st", "2": "nd", "3": "rd" } as Record<string, string>)[year] ?? "th"} Year`
    : "Unresolved year level";
  const scopeLabel = violation.calculation_scope_key && violation.calculation_scope_key !== "school_year"
    ? ` (scope: ${violation.calculation_scope_key})`
    : "";
  return `${violation.college || violation.college_key} — ${yearLabel}${scopeLabel}: ` +
    `${violation.expected_event_values.join(" vs ")} expected events`;
}

export function attachExpectedEventConsistencyWarnings<T extends ConsistencyResultRow>(
  rows: T[],
  violations: ExpectedEventViolation[],
  table: AttendanceConsistencyTable,
): Array<T & { consistency_warning: string | null }> {
  const warnings = new Map(
    violations.map((violation) => [
      expectedEventGroupKey(
        violation.school_year_id,
        violation.calculation_scope_key,
        violation.college_key,
        violation.year_level_key,
      ),
      formatExpectedEventWarning(violation),
    ]),
  );
  return rows.map((row) => ({
    ...row,
    consistency_warning: row.college_key
      ? warnings.get(expectedEventGroupKey(
          row.school_year_id,
          table === "calculation_results" ? (row.calculation_scope_key ?? null) : null,
          row.college_key,
          normalizeYearLevelKey(row.year_level),
        )) ?? null
      : null,
  }));
}

async function assertExpectedEventConsistencyWithClient(
  client: PoolClient | null,
  table: AttendanceConsistencyTable,
  schoolYearId: string | null,
  calculationScopeKey?: string,
  logViolation = false,
): Promise<ExpectedEventViolation[]> {
  const { sql, params } = getExpectedEventConsistencyQuery(
    table,
    schoolYearId,
    calculationScopeKey,
  );
  const result = client
    ? await client.query<ExpectedEventViolation>(sql, params)
    : await query<ExpectedEventViolation>(sql, params);
  const violations = result.rows;

  // A preview is always rolled back; its warning must be self-contained.
  // Listing results must not write audit entries either.
  if (!logViolation || !client || !violations.length) return violations;

  const previous = await client.query<{ violations: ExpectedEventViolation[] | null }>(
    `
      SELECT details->'violations' AS violations
      FROM audit_logs
      WHERE (action = 'attendance_expected_events_consistency_violation'
             OR details->>'eventCode' = 'attendance_expected_events_consistency_violation')
        AND (details->>'consistencyTable' = $1::TEXT
             OR (details->>'consistencyTable' IS NULL AND resource_type = $1::TEXT))
        AND (details->>'schoolYearId') IS NOT DISTINCT FROM $2::TEXT
        AND (details->>'calculationScopeKey') IS NOT DISTINCT FROM $3::TEXT
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `,
    [table, schoolYearId, calculationScopeKey ?? null],
  );
  // The query orders groups and totals deterministically. A stable mismatch
  // only needs one audit entry until its values / affected students change.
  const signature = (items: ExpectedEventViolation[] | null | undefined) =>
    JSON.stringify(items?.map((item) => [
      item.school_year_id,
      item.calculation_scope_key,
      item.college_key,
      item.year_level_key,
      item.expected_event_values,
      item.student_count,
    ]));
  if (signature(previous.rows[0]?.violations) === signature(violations)) {
    return violations;
  }

  await client.query(
    `
      INSERT INTO audit_logs (
        action, category, resource_type, method, route, status_code, details
      ) VALUES (
        'Detected expected-event total inconsistency', 'System',
        'calculation result', 'SYSTEM', '/internal/attendance/refresh', 409, $1::jsonb
      )
    `,
    [JSON.stringify({
      eventCode: "attendance_expected_events_consistency_violation",
      consistencyTable: table,
      schoolYearId,
      calculationScopeKey: calculationScopeKey ?? null,
      violations,
      summary: `Detected ${violations.length} inconsistent expected-event groups`,
    })],
  );

  return violations;
}

// Both result refreshes resolve the student's denominator group from the
// same canonical college and latest valid year level, not from display text.
function getStudentEventScopeCteSql(keysCte: "selected_student_keys" | "student_keys") {
  return `student_event_scope AS (
    SELECT
      keys.school_year_id,
      keys.normalized_student_id,
      CASE
        WHEN EXISTS (SELECT 1 FROM student_masterlist ml WHERE ml.school_year_id=keys.school_year_id AND public.is_masterlist_school_year(ml.school_year_id) AND ml.student_number_key=public.masterlist_student_number_key(keys.normalized_student_id))
          THEN ${getCanonicalCollegeKeySql("scoped_master", "scoped_master")}
        WHEN ${getCanonicalCollegeKeySql("s", "s")} IS NOT NULL
          THEN ${getCanonicalCollegeKeySql("s", "s")}
        WHEN COALESCE(colleges.college_key_count, 0) = 1
          THEN colleges.college_key
        ELSE NULL
      END AS college_key,
      COALESCE(resolved_year_level.year_level_key,
        ${getResolvedStudentYearLevelKeySql("keys.normalized_student_id", "keys.school_year_id")}) AS year_level_key
    FROM ${keysCte} keys
    LEFT JOIN student_masterlist scoped_master ON scoped_master.school_year_id=keys.school_year_id AND public.is_masterlist_school_year(scoped_master.school_year_id) AND scoped_master.student_number_key=public.masterlist_student_number_key(keys.normalized_student_id)
    LEFT JOIN canonical_students s
      ON ${canonicalStudentJoinSql("s", "keys.normalized_student_id", "keys.school_year_id")}
    LEFT JOIN calculation_resolved_year_levels resolved_year_level
      ON resolved_year_level.school_year_id IS NOT DISTINCT FROM keys.school_year_id
     AND resolved_year_level.normalized_student_id = keys.normalized_student_id
    LEFT JOIN student_college_totals colleges
      ON colleges.school_year_id IS NOT DISTINCT FROM keys.school_year_id
     AND colleges.normalized_student_id = keys.normalized_student_id
  )`;
}

// Shared materialized resolution keeps both result refreshes consistent and
// avoids per-student correlated year-level lookups when building denominators.
function getYearLevelResolutionCtesSql() {
  return `calculation_year_level_candidates AS MATERIALIZED (
        SELECT
          ar.school_year_id,
          ${scopedAttendanceStudentKeySql("ar.student_id", "ar.school_year_id")} AS normalized_student_id,
          ${getYearLevelKeySql("ar.year_level")} AS year_level_key,
          COALESCE(ar.scanned_at, ar.updated_at, ar.created_at) AS sort_at,
          ar.updated_at,
          ar.created_at,
          ar.id
        FROM attendance_records ar
        WHERE ${resolvedAttendanceSourceSql("ar")} AND ${getAttendanceRecordVisibilitySql("ar")}
          AND NULLIF(TRIM(ar.student_id), '') IS NOT NULL
          AND ($1::uuid IS NULL OR ar.school_year_id = $1::uuid)

        UNION ALL

        SELECT
          mar.school_year_id,
          ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")} AS normalized_student_id,
          ${getYearLevelKeySql("mar.year_level")} AS year_level_key,
          COALESCE(mar.scanned_at, mar.updated_at, mar.created_at) AS sort_at,
          mar.updated_at,
          mar.created_at,
          mar.id
        FROM manual_attendance_records mar
        WHERE ${resolvedAttendanceSourceSql("mar")} AND NULLIF(TRIM(mar.student_id), '') IS NOT NULL
          AND ($1::uuid IS NULL OR mar.school_year_id = $1::uuid)
      ), calculation_latest_year_levels AS MATERIALIZED (
        SELECT DISTINCT ON (school_year_id, normalized_student_id)
          school_year_id,
          normalized_student_id,
          year_level_key
        FROM calculation_year_level_candidates
        WHERE year_level_key IS NOT NULL
        ORDER BY
          school_year_id,
          normalized_student_id,
          sort_at DESC NULLS LAST,
          updated_at DESC,
          created_at DESC,
          id DESC
      ), calculation_resolved_year_levels AS MATERIALIZED (
        SELECT
          keys.school_year_id,
          keys.normalized_student_id,
          ${masterlistProfileSql("keys.normalized_student_id", "keys.school_year_id", "year_level_key", `COALESCE(latest.year_level_key, ${getYearLevelKeySql("student.year_level")})`)} AS year_level_key
        FROM (
          SELECT DISTINCT school_year_id, normalized_student_id
          FROM calculation_year_level_candidates
          UNION
          SELECT ml.school_year_id, ${scopedAttendanceStudentKeySql("ml.student_number", "ml.school_year_id")}
          FROM student_masterlist ml
          WHERE ($1::uuid IS NULL OR ml.school_year_id = $1::uuid)
            AND public.is_masterlist_school_year(ml.school_year_id)
        ) keys
        LEFT JOIN calculation_latest_year_levels latest
          ON latest.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND latest.normalized_student_id = keys.normalized_student_id
        LEFT JOIN canonical_students student
          ON ${canonicalStudentJoinSql("student", "keys.normalized_student_id", "keys.school_year_id")}
      )`;
}

// Both refreshes use the exact same roster and participation CTEs, including
// canonical college and year-level exemptions.
export function getDenominatorEventScopeCtesSql() {
  return `event_participation AS MATERIALIZED (
        SELECT DISTINCT
          ar.school_year_id,
          COALESCE(ar.event_id, ai.event_id) AS event_id,
          ${scopedAttendanceStudentKeySql("ar.student_id", "ar.school_year_id")} AS normalized_student_id
        FROM attendance_records ar
        LEFT JOIN attendance_imports ai
          ON ai.id = ar.import_id
         AND ai.deleted_at IS NULL
        LEFT JOIN canonical_students participation_student
          ON ${canonicalStudentJoinSql("participation_student", "ar.student_id", "ar.school_year_id")}
        LEFT JOIN calculation_resolved_year_levels participation_year_level
          ON participation_year_level.school_year_id IS NOT DISTINCT FROM ar.school_year_id
         AND participation_year_level.normalized_student_id = ${scopedAttendanceStudentKeySql("ar.student_id", "ar.school_year_id")}
        WHERE ${getAttendanceRecordVisibilitySql("ar")} AND ${resolvedAttendanceSourceSql("ar")}
          AND ($1::uuid IS NULL OR ar.school_year_id = $1::uuid)
          AND COALESCE(ar.event_id, ai.event_id) IS NOT NULL
          AND NULLIF(TRIM(ar.student_id), '') IS NOT NULL
          AND ${getStudentEventOverrideExclusionSql(
            "ar.school_year_id", "ar.student_id", "COALESCE(ar.event_id, ai.event_id)",
          )}
          AND ${getEventStudentExemptionFilterSql(
            "COALESCE(ar.event_id, ai.event_id)",
            "participation_year_level.year_level_key",
            getCanonicalCollegeKeySql("ar", "participation_student"),
          )}

        UNION

        SELECT DISTINCT
          mar.school_year_id,
          mar.event_id,
          ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")} AS normalized_student_id
        FROM manual_attendance_records mar
        LEFT JOIN canonical_students participation_manual_student
          ON ${canonicalStudentJoinSql("participation_manual_student", "mar.student_id", "mar.school_year_id")}
        LEFT JOIN calculation_resolved_year_levels participation_manual_year_level
          ON participation_manual_year_level.school_year_id IS NOT DISTINCT FROM mar.school_year_id
         AND participation_manual_year_level.normalized_student_id = ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")}
        WHERE ${resolvedAttendanceSourceSql("mar")} AND mar.event_id IS NOT NULL
          AND ($1::uuid IS NULL OR mar.school_year_id = $1::uuid)
          AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
          AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER('${ZERO_ATTENDANCE_REMARK.replace("'", "''")}')
          AND NULLIF(TRIM(mar.student_id), '') IS NOT NULL
          AND ${getStudentEventOverrideExclusionSql(
            "mar.school_year_id", "mar.student_id", "mar.event_id",
          )}
          AND ${getEventStudentExemptionFilterSql(
            "mar.event_id",
            "participation_manual_year_level.year_level_key",
            getCanonicalCollegeKeySql("mar", "participation_manual_student"),
          )}

        UNION

        SELECT DISTINCT
          correction.school_year_id,
          correction.event_id,
          ${scopedAttendanceStudentKeySql("correction.student_key", "correction.school_year_id")} AS normalized_student_id
        FROM attendance_student_event_overrides correction
        WHERE correction.attended = TRUE
      AND ${getStudentEventOverrideExclusionSql("correction.school_year_id", "correction.student_key", "correction.event_id")}
      AND (NOT ${hasMasterlistScopeSql("correction.school_year_id")} OR EXISTS (
        SELECT 1 FROM student_masterlist override_ml
        WHERE override_ml.school_year_id = correction.school_year_id
          AND override_ml.student_number_key = public.masterlist_student_number_key(correction.student_key)
          AND ${getEventStudentExemptionFilterSql("correction.event_id", "override_ml.year_level_key", getCanonicalCollegeKeySql("override_ml", "override_ml"))}
      ))
          AND ($1::uuid IS NULL OR correction.school_year_id = $1::uuid)
      ), event_roster_scope AS MATERIALIZED (
        SELECT DISTINCT
          ar.school_year_id,
          COALESCE(ar.event_id, ai.event_id) AS event_id,
          ${getCanonicalCollegeKeySql("ar", "roster_student")} AS college_key
        FROM attendance_records ar
        LEFT JOIN attendance_imports ai
          ON ai.id = ar.import_id
         AND ai.deleted_at IS NULL
        LEFT JOIN canonical_students roster_student
          ON ${canonicalStudentJoinSql("roster_student", "ar.student_id", "ar.school_year_id")}
        LEFT JOIN calculation_resolved_year_levels roster_year_level
          ON roster_year_level.school_year_id IS NOT DISTINCT FROM ar.school_year_id
         AND roster_year_level.normalized_student_id = ${scopedAttendanceStudentKeySql("ar.student_id", "ar.school_year_id")}
        WHERE ${getAttendanceRecordVisibilitySql("ar")} AND ${resolvedAttendanceSourceSql("ar")}
          AND ($1::uuid IS NULL OR ar.school_year_id = $1::uuid)
          AND COALESCE(ar.event_id, ai.event_id) IS NOT NULL
          AND ${getCanonicalCollegeKeySql("ar", "roster_student")} IS NOT NULL
          AND ${getEventStudentExemptionFilterSql(
            "COALESCE(ar.event_id, ai.event_id)",
            "roster_year_level.year_level_key",
            getCanonicalCollegeKeySql("ar", "roster_student"),
          )}

        UNION

        SELECT DISTINCT
          mar.school_year_id,
          mar.event_id,
          ${getCanonicalCollegeKeySql("mar", "roster_manual_student")} AS college_key
        FROM manual_attendance_records mar
        LEFT JOIN canonical_students roster_manual_student
          ON ${canonicalStudentJoinSql("roster_manual_student", "mar.student_id", "mar.school_year_id")}
        LEFT JOIN calculation_resolved_year_levels roster_manual_year_level
          ON roster_manual_year_level.school_year_id IS NOT DISTINCT FROM mar.school_year_id
         AND roster_manual_year_level.normalized_student_id = ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")}
        WHERE ${resolvedAttendanceSourceSql("mar")} AND mar.event_id IS NOT NULL
          AND ($1::uuid IS NULL OR mar.school_year_id = $1::uuid)
          AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
          AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER('${ZERO_ATTENDANCE_REMARK.replace("'", "''")}')
          AND ${getCanonicalCollegeKeySql("mar", "roster_manual_student")} IS NOT NULL
          AND ${getEventStudentExemptionFilterSql(
            "mar.event_id",
            "roster_manual_year_level.year_level_key",
            getCanonicalCollegeKeySql("mar", "roster_manual_student"),
          )}

    UNION
    SELECT DISTINCT correction.school_year_id, correction.event_id,
      ${getCanonicalCollegeKeySql("override_ml", "override_ml")} AS college_key
    FROM attendance_student_event_overrides correction
    JOIN student_masterlist override_ml ON override_ml.school_year_id = correction.school_year_id
      AND override_ml.student_number_key = public.masterlist_student_number_key(correction.student_key)
    WHERE correction.attended = TRUE
      AND ${getStudentEventOverrideExclusionSql("correction.school_year_id", "correction.student_key", "correction.event_id")}
      AND ${hasMasterlistScopeSql("correction.school_year_id")}
      AND ${getCanonicalCollegeKeySql("override_ml", "override_ml")} IS NOT NULL
      AND ${getEventStudentExemptionFilterSql("correction.event_id", "override_ml.year_level_key", getCanonicalCollegeKeySql("override_ml", "override_ml"))}
      AND ($1::uuid IS NULL OR correction.school_year_id = $1::uuid)
      )`;
}

// A masterlist rebuild uses authoritative profiles. Keep the complete term's
// roster for every batch (never restrict the denominator to the batch), but
// restrict participation and result writes to the indexed student keys.
function masterlistRefreshFilter(alias: string, parameter?: string, column = "student_id") {
  return parameter ? `AND public.masterlist_student_number_key(${alias}.${column}) = ANY(${parameter}::text[])` : "";
}

function masterlistRefreshYearLevels(parameter: string) {
  return `calculation_resolved_year_levels AS MATERIALIZED (
    SELECT ml.school_year_id, LOWER(ml.student_number_key) AS normalized_student_id, ml.year_level_key
    FROM student_masterlist ml
    WHERE ml.school_year_id = $1::uuid AND ml.student_number_key = ANY(${parameter}::text[])
  )`;
}

function masterlistRosterSourcesSql(schoolYearParam: string, eventIdsParam?: string, activeGate = "TRUE") {
  const eventFilter = (event: string) => eventIdsParam ? `AND ${event} = ANY(${eventIdsParam}::uuid[])` : "";
  const college = getCanonicalCollegeKeySql("ml", "ml");
  const matched = (alias: string) => `${alias}.masterlist_status IN ('matched_by_id', 'matched_by_partial_id', 'matched_by_name', 'id_name_mismatch')`;
  return `masterlist_event_sources AS MATERIALIZED (
    SELECT ar.school_year_id, COALESCE(ar.event_id, ai.event_id) AS event_id,
      ar.student_id, ml.student_number_key, ${college} AS college_key
    FROM attendance_records ar
    JOIN student_masterlist ml ON ml.school_year_id = ar.school_year_id
      AND ml.student_number_key = public.masterlist_student_number_key(ar.student_id)
    LEFT JOIN attendance_imports ai ON ai.id = ar.import_id AND ai.deleted_at IS NULL
    WHERE ${activeGate} AND ar.school_year_id = ${schoolYearParam}::uuid ${eventFilter("COALESCE(ar.event_id, ai.event_id)")} AND ${matched("ar")}
      AND ${getAttendanceRecordVisibilitySql("ar")}
      AND COALESCE(ar.event_id, ai.event_id) IS NOT NULL
      AND ${getEventStudentExemptionFilterSql("COALESCE(ar.event_id, ai.event_id)", "ml.year_level_key", college)}
    UNION ALL
    SELECT mar.school_year_id, mar.event_id, mar.student_id, ml.student_number_key, ${college}
    FROM manual_attendance_records mar
    JOIN student_masterlist ml ON ml.school_year_id = mar.school_year_id
      AND ml.student_number_key = public.masterlist_student_number_key(mar.student_id)
    WHERE ${activeGate} AND mar.school_year_id = ${schoolYearParam}::uuid ${eventFilter("mar.event_id")} AND ${matched("mar")} AND mar.event_id IS NOT NULL
      AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
      AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER('${ZERO_ATTENDANCE_REMARK.replace("'", "''")}')
      AND ${getEventStudentExemptionFilterSql("mar.event_id", "ml.year_level_key", college)}
  ), masterlist_override_events AS MATERIALIZED (
    SELECT correction.school_year_id, correction.event_id, ml.student_number_key, correction.student_key, ${college} AS college_key
    FROM attendance_student_event_overrides correction
    JOIN student_masterlist ml ON ml.school_year_id = correction.school_year_id
      AND ml.student_number_key = public.masterlist_student_number_key(correction.student_key)
    WHERE ${activeGate} AND correction.school_year_id = ${schoolYearParam}::uuid ${eventFilter("correction.event_id")} AND correction.attended = TRUE
      AND ${getStudentEventOverrideExclusionSql("correction.school_year_id", "correction.student_key", "correction.event_id")}
      AND ${getEventStudentExemptionFilterSql("correction.event_id", "ml.year_level_key", college)}
  )`;
}

function masterlistRefreshDenominator(parameter: string) {
  return `${masterlistRosterSourcesSql("$1")}, event_roster_scope AS MATERIALIZED (
    SELECT school_year_id, event_id, college_key FROM masterlist_event_sources WHERE college_key IS NOT NULL
    UNION
    SELECT school_year_id, event_id, college_key FROM masterlist_override_events WHERE college_key IS NOT NULL
  ), event_participation AS MATERIALIZED (
    SELECT source.school_year_id, source.event_id, LOWER(source.student_number_key) AS normalized_student_id
    FROM masterlist_event_sources source
    WHERE source.student_number_key = ANY(${parameter}::text[])
      AND NULLIF(TRIM(source.student_id), '') IS NOT NULL
      AND ${getStudentEventOverrideExclusionSql("source.school_year_id", "source.student_id", "source.event_id")}
    UNION
    SELECT correction.school_year_id, correction.event_id, LOWER(correction.student_number_key) FROM masterlist_override_events correction
    WHERE correction.student_number_key = ANY(${parameter}::text[])
      AND ${getStudentEventOverrideExclusionSql("correction.school_year_id", "correction.student_key", "correction.event_id")}
  )`;
}

export async function prepareMasterlistDerivedRefresh(client: PoolClient, schoolYearId: string, resolveEvents = true) {
  const scope = await client.query<{ active: boolean }>(`SELECT ${hasMasterlistScopeSql("$1::uuid")} AS active`, [schoolYearId]);
  if (!scope.rows[0]?.active) throw createValidationError("An active masterlist is required to refresh in batches.");
  if (resolveEvents) await resolveUnattachedAttendanceEventIdsWithClient(client, schoolYearId);
  // Include stale result keys so each batch can delete only its own obsolete rows.
  const { rows } = await client.query<{ student_key: string }>(`
    SELECT student_number_key AS student_key FROM student_masterlist WHERE school_year_id = $1
    UNION SELECT public.masterlist_student_number_key(student_id) FROM attendance_final_results WHERE school_year_id = $1
    UNION SELECT public.masterlist_student_number_key(student_id) FROM calculation_results WHERE school_year_id = $1 AND calculation_scope_key = 'school_year'
    UNION SELECT public.masterlist_student_number_key(student_id) FROM penalty_results WHERE school_year_id = $1
    ORDER BY student_key`, [schoolYearId]);
  return rows.map(row => row.student_key);
}

export async function finishMasterlistDerivedRefresh(client: PoolClient, schoolYearId: string, table: AttendanceConsistencyTable) {
  await assertExpectedEventConsistencyWithClient(client, table, schoolYearId, table === "calculation_results" ? "school_year" : undefined, true);
}

// Repairs are applied to the *displayed* college and year-level groups (not an
// intermediate raw year level), which also handles source year-level fallbacks.
// When the set of raw totals changes, an old repair no longer applies.
export function getExpectedEventGroupRepairCtesSql(isCalculation: boolean) {
  const yearKey = getYearLevelKeySql("raw.year_level");
  const groupYearKey = getYearLevelKeySql("source.year_level");
  const changed = "aligned.expected_events IS DISTINCT FROM aligned.raw_expected_events";
  const rosterAbsences = "GREATEST(aligned.expected_events - aligned.attended_events, 0)";
  const repairedImported = `CASE WHEN aligned.expected_events > 0
    THEN ${rosterAbsences} ELSE aligned.raw_fallback_imported_absences END`;
  const adjustedImported = `CASE WHEN ${changed}
    THEN ${repairedImported} ELSE aligned.raw_imported_absences END`;
  return `raw_denominator_groups AS (
      SELECT source.school_year_id, source.college_key,
        ${groupYearKey} AS year_level_key,
        ARRAY_AGG(DISTINCT source.raw_expected_events ORDER BY source.raw_expected_events) AS observed_values
      FROM uncorrected_merged source
      WHERE source.college_key IS NOT NULL
      GROUP BY source.school_year_id, source.college_key, ${groupYearKey}
    ), aligned AS (
      SELECT raw.*,
        COALESCE(
          CASE WHEN NOT ${hasMasterlistScopeSql("raw.school_year_id")} AND cardinality(repair.observed_expected_values) > 1
            AND groups.observed_values <@ repair.observed_expected_values
            THEN repair.expected_events END,
          raw.raw_expected_events
        )::INT AS expected_events
      FROM uncorrected_merged raw
      LEFT JOIN raw_denominator_groups groups
        ON groups.school_year_id IS NOT DISTINCT FROM raw.school_year_id
       AND groups.college_key = raw.college_key
       AND groups.year_level_key IS NOT DISTINCT FROM ${yearKey}
      LEFT JOIN attendance_expected_event_group_repairs repair
        ON repair.school_year_id = raw.school_year_id
       AND repair.college_key = raw.college_key
       AND repair.year_level_key = COALESCE(${yearKey}, '')
    ), merged AS (
      SELECT aligned.*,
        ${isCalculation ? adjustedImported + '::INT AS imported_absences,' : ''}
        CASE WHEN ${changed}
          THEN (${repairedImported} + aligned.manual_absences)::INT
          ELSE aligned.raw_total_absences END AS total_absences,
        CASE WHEN ${changed}
          THEN CASE WHEN aligned.expected_events > 0 THEN 'roster' ELSE 'imported_fallback' END
          ELSE aligned.raw_absence_calculation_source END AS absence_calculation_source
      FROM aligned
    )`;
}

// Select the modal expected total by student count, not by the highest value:
// a tie chooses the lower total to avoid an automatic overcharge.
export function selectExpectedEventGroupRepairTargets(
  rows: Array<Pick<CalculationResultRecord, "school_year_id" | "calculation_scope_key" | "college_key" | "year_level" | "expected_events">>,
  violations: ExpectedEventViolation[],
) {
  return violations.map((violation) => {
    const matching = rows.filter((row) =>
      row.school_year_id === violation.school_year_id &&
      row.calculation_scope_key === violation.calculation_scope_key &&
      row.college_key === violation.college_key &&
      normalizeYearLevelKey(row.year_level) === violation.year_level_key
    );
    const counts = new Map<number, number>();
    for (const row of matching) {
      counts.set(row.expected_events, (counts.get(row.expected_events) ?? 0) + 1);
    }
    const winningTotal = Array.from(counts).sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0];
    if (winningTotal === undefined || violation.school_year_id === null) {
      throw createValidationError("Cannot repair a group without its school year and calculation rows.");
    }
    return {
      schoolYearId: violation.school_year_id,
      collegeKey: violation.college_key,
      college: violation.college,
      yearLevelKey: violation.year_level_key ?? "",
      expectedEvents: winningTotal,
      observedValues: violation.expected_event_values,
      studentCount: matching.length,
    };
  });
}

function overrideOnlyAttendanceRecordsSql(batchParam?: string, fullScope = "TRUE") {
  return `override_only_records AS (
    SELECT correction.school_year_id,
      ${scopedAttendanceStudentKeySql("COALESCE(profile.student_id, approval.student_id, correction.student_key)", "correction.school_year_id")} AS normalized_student_id,
      COALESCE(profile.student_id, approval.student_id, correction.student_key) AS student_id,
      COALESCE(NULLIF(TRIM(profile.name), ''), approval.name, correction.student_key) AS name,
      COALESCE(NULLIF(TRIM(profile.year_level), ''), approval.year_level) AS year_level,
      COALESCE(NULLIF(TRIM(profile.college), ''), approval.college) AS college,
      COALESCE(NULLIF(TRIM(profile.program), ''), approval.program) AS program,
      COALESCE(NULLIF(TRIM(profile.institution), ''), approval.institution) AS institution,
      ${getCanonicalCollegeKeySql("resolved_profile", "resolved_profile")} AS college_key,
      correction.event_id, 0::int AS no_of_absences,
      LEAST(correction.updated_at, NOW()) AS scanned_at, correction.updated_at
    FROM attendance_student_event_overrides correction
    LEFT JOIN LATERAL (
      SELECT s.* FROM students s
      WHERE ${attendanceStudentIdsEqualSql("s.student_id", "correction.student_key")}
      ORDER BY s.updated_at DESC, s.created_at DESC, s.id DESC LIMIT 1
    ) profile ON TRUE
    LEFT JOIN LATERAL (
      SELECT ar.* FROM attendance_requests ar
      WHERE ar.school_year_id = correction.school_year_id AND ar.status = 'approved' AND ar.request_type = 'event_review'
        AND ${attendanceStudentIdsEqualSql("ar.student_id", "correction.student_key")}
      ORDER BY COALESCE(ar.reviewed_at, ar.updated_at) DESC, ar.id DESC LIMIT 1
    ) approval ON TRUE
    CROSS JOIN LATERAL (SELECT COALESCE(NULLIF(TRIM(profile.college), ''), approval.college) AS college) resolved_profile
    WHERE ${fullScope} AND (correction.attended = TRUE OR approval.id IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM attendance_student_event_overrides newer
        WHERE newer.school_year_id IS NOT DISTINCT FROM correction.school_year_id AND newer.event_id=correction.event_id
          AND ${attendanceStudentIdsEqualSql("newer.student_key", "correction.student_key")}
          AND (newer.updated_at,newer.id) > (correction.updated_at,correction.id))
      AND ($1::uuid IS NULL OR correction.school_year_id = $1::uuid)
      ${masterlistRefreshFilter("correction", batchParam, "student_key")}
      AND NOT ${hasMasterlistScopeSql("correction.school_year_id")}
      AND (profile.student_id IS NOT NULL OR approval.student_id IS NOT NULL)
      AND ${getEventStudentExemptionFilterSql("correction.event_id", getYearLevelKeySql("COALESCE(NULLIF(TRIM(profile.year_level), ''), approval.year_level)"), getCanonicalCollegeKeySql("resolved_profile", "resolved_profile"))}
      AND NOT EXISTS (SELECT 1 FROM all_imported_records source
        WHERE source.school_year_id = correction.school_year_id AND ${attendanceStudentIdsEqualSql("source.student_id", "correction.student_key")})
      AND NOT EXISTS (SELECT 1 FROM manual_sources source
        WHERE source.school_year_id = correction.school_year_id AND ${attendanceStudentIdsEqualSql("source.student_id", "correction.student_key")})
  ), all_manual_records AS (
    SELECT * FROM manual_sources
    UNION ALL SELECT * FROM override_only_records
  )`;
}

export async function refreshCalculationResultsWithClient(
  client: PoolClient,
  options: Pick<CalculationResultsFilter, "schoolYearId" | "importIds" | "sourceTypes"> & {
    logConsistencyViolation?: boolean;
    resolveUnattachedEvents?: boolean;
    masterlistStudentKeys?: string[];
  } = {},
) {
  const schoolYearId = cleanText(options.schoolYearId) || null;
  const importIds = normalizeImportIds(options.importIds ?? []);
  const sourceTypes = normalizeCalculationSourceTypes(options.sourceTypes ?? []);
  const sourceFlags = getCalculationSourceFlags(sourceTypes);
  const includeMasterlist = importIds.length === 0 && sourceFlags.includeImported && sourceFlags.includeManual && sourceFlags.includeZeroAttendance;
  const calculationScopeKey = getCalculationScopeKey(importIds, sourceTypes);

  const batch = options.masterlistStudentKeys;
  if (batch && (!schoolYearId || !includeMasterlist)) throw createValidationError("Batched calculations require a full masterlist school year.");
  const batchParam = batch ? "$9" : undefined;
  if (options.resolveUnattachedEvents !== false && !batch) {
    await resolveUnattachedAttendanceEventIdsWithClient(client, schoolYearId);
  }

  await client.query(
    `
      WITH ${canonicalStudentsCteSql(batchParam)},
      ${batchParam ? masterlistRefreshYearLevels(batchParam) : getYearLevelResolutionCtesSql()}, ${batchParam ? masterlistRefreshDenominator(batchParam) : getDenominatorEventScopeCtesSql()}, selected_imported_records AS (
        SELECT
          ar.school_year_id,
          ar.import_id,
          ${scopedAttendanceStudentKeySql("ar.student_id", "ar.school_year_id")} AS normalized_student_id
        FROM attendance_records ar
        WHERE ${getAttendanceRecordVisibilitySql("ar")} AND ${resolvedAttendanceSourceSql("ar")}
          AND ($1::uuid IS NULL OR ar.school_year_id = $1::uuid)
          ${masterlistRefreshFilter("ar", batchParam)}
          AND (
            (
              $5::BOOLEAN
              AND ar.import_id IS NOT NULL
              AND (CARDINALITY($2::uuid[]) = 0 OR ar.import_id = ANY($2::uuid[]))
            )
            OR (
              $7::BOOLEAN
              AND LOWER(TRIM(COALESCE(ar.remarks, ''))) = LOWER($4::TEXT)
            )
          )
      ), selected_manual_records AS (
        SELECT
          mar.school_year_id,
          ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")} AS normalized_student_id
        FROM manual_attendance_records mar
        LEFT JOIN canonical_students selected_manual_student
          ON ${canonicalStudentJoinSql("selected_manual_student", "mar.student_id", "mar.school_year_id")}
        LEFT JOIN calculation_resolved_year_levels selected_manual_year_level
          ON selected_manual_year_level.school_year_id IS NOT DISTINCT FROM mar.school_year_id
         AND selected_manual_year_level.normalized_student_id = ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")}
        WHERE ${resolvedAttendanceSourceSql("mar")} AND ($1::uuid IS NULL OR mar.school_year_id = $1::uuid)
          ${masterlistRefreshFilter("mar", batchParam)}
          AND (
            (
              $6::BOOLEAN
              AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
              AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER($4::TEXT)
              AND (
                mar.event_id IS NULL
                OR ${getEventStudentExemptionFilterSql(
                  "mar.event_id",
                  "selected_manual_year_level.year_level_key",
                  getCanonicalCollegeKeySql("mar", "selected_manual_student"),
                )}
              )
            )
            OR (
              $7::BOOLEAN
              AND (
                mar.attendance_type = 'zero_attendance'
                OR LOWER(TRIM(COALESCE(mar.remarks, ''))) = LOWER($4::TEXT)
              )
            )
          )
      ), all_imported_records AS (
        SELECT
          ar.school_year_id,
          ar.import_id,
          ${scopedAttendanceStudentKeySql("ar.student_id", "ar.school_year_id")} AS normalized_student_id,
          ar.student_id,
          ${masterlistProfileSql("ar.student_id", "ar.school_year_id", "full_name", "COALESCE(NULLIF(TRIM(s.name), ''), NULLIF(TRIM(ar.name), ''), ar.student_id)")} AS name,
          ${masterlistProfileSql("ar.student_id", "ar.school_year_id", "year_level", "COALESCE(NULLIF(TRIM(s.year_level), ''), NULLIF(TRIM(ar.year_level), ''))")} AS year_level,
          ${masterlistProfileSql("ar.student_id", "ar.school_year_id", "college", "COALESCE(NULLIF(TRIM(s.college), ''), NULLIF(TRIM(ar.college), ''))")} AS college,
          ${masterlistProfileSql("ar.student_id", "ar.school_year_id", "program", "COALESCE(NULLIF(TRIM(s.program), ''), NULLIF(TRIM(ar.program), ''))")} AS program,
          COALESCE(NULLIF(TRIM(s.institution), ''), NULLIF(TRIM(ar.institution), '')) AS institution,
          ${getCanonicalCollegeKeySql("ar", "s")} AS college_key,
          CASE
            WHEN COALESCE(ar.event_id, ai.event_id) IS NOT NULL
              AND NOT (${getEventStudentExemptionFilterSql(
                "COALESCE(ar.event_id, ai.event_id)",
                "imported_year_level.year_level_key",
                getCanonicalCollegeKeySql("ar", "s"),
              )})
            THEN NULL
            ELSE COALESCE(ar.event_id, ai.event_id)
          END AS event_id,
          GREATEST(0, COALESCE(ar.no_of_absences, 0))::INT AS no_of_absences,
          LEAST(COALESCE(ar.scanned_at, ar.created_at), NOW()) AS scanned_at,
          ar.updated_at
        FROM attendance_records ar
        LEFT JOIN attendance_imports ai
          ON ai.id = ar.import_id
         AND ai.deleted_at IS NULL
        LEFT JOIN canonical_students s ON ${canonicalStudentJoinSql("s", "ar.student_id", "ar.school_year_id")}
        LEFT JOIN calculation_resolved_year_levels imported_year_level
          ON imported_year_level.school_year_id IS NOT DISTINCT FROM ar.school_year_id
         AND imported_year_level.normalized_student_id = ${scopedAttendanceStudentKeySql("ar.student_id", "ar.school_year_id")}
        WHERE ${getAttendanceRecordVisibilitySql("ar")} AND ${resolvedAttendanceSourceSql("ar")}
          AND ($1::uuid IS NULL OR ar.school_year_id = $1::uuid)
          ${masterlistRefreshFilter("ar", batchParam)}
      ), manual_sources AS (
        SELECT
          mar.school_year_id,
          ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")} AS normalized_student_id,
          mar.student_id,
          ${masterlistProfileSql("mar.student_id", "mar.school_year_id", "full_name", "COALESCE(NULLIF(TRIM(s.name), ''), NULLIF(TRIM(mar.name), ''), mar.student_id)")} AS name,
          ${masterlistProfileSql("mar.student_id", "mar.school_year_id", "year_level", "COALESCE(NULLIF(TRIM(s.year_level), ''), NULLIF(TRIM(mar.year_level), ''))")} AS year_level,
          ${masterlistProfileSql("mar.student_id", "mar.school_year_id", "college", "COALESCE(NULLIF(TRIM(s.college), ''), NULLIF(TRIM(mar.college), ''))")} AS college,
          ${masterlistProfileSql("mar.student_id", "mar.school_year_id", "program", "COALESCE(NULLIF(TRIM(s.program), ''), NULLIF(TRIM(mar.program), ''))")} AS program,
          COALESCE(NULLIF(TRIM(s.institution), ''), NULLIF(TRIM(mar.institution), '')) AS institution,
          ${getCanonicalCollegeKeySql("mar", "s")} AS college_key,
          CASE
            WHEN mar.attendance_type = 'zero_attendance'
              OR LOWER(TRIM(COALESCE(mar.remarks, ''))) = LOWER($4::TEXT)
              OR (
                mar.event_id IS NOT NULL
                AND NOT (${getEventStudentExemptionFilterSql(
                  "mar.event_id",
                  "manual_year_level.year_level_key",
                  getCanonicalCollegeKeySql("mar", "s"),
                )})
              )
            THEN NULL
            ELSE mar.event_id
          END AS event_id,
          CASE
            WHEN mar.event_id IS NOT NULL
              AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
              AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER($4::TEXT)
            THEN 0
            ELSE GREATEST(0, COALESCE(mar.no_of_absences, 0))
          END::INT AS no_of_absences,
          LEAST(COALESCE(mar.scanned_at, mar.created_at), NOW()) AS scanned_at,
          mar.updated_at
        FROM manual_attendance_records mar
        LEFT JOIN canonical_students s ON ${canonicalStudentJoinSql("s", "mar.student_id", "mar.school_year_id")}
        LEFT JOIN calculation_resolved_year_levels manual_year_level
          ON manual_year_level.school_year_id IS NOT DISTINCT FROM mar.school_year_id
         AND manual_year_level.normalized_student_id = ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")}
        WHERE ${resolvedAttendanceSourceSql("mar")} AND ($1::uuid IS NULL OR mar.school_year_id = $1::uuid)
          ${masterlistRefreshFilter("mar", batchParam)}
          AND (
            mar.attendance_type = 'zero_attendance'
            OR LOWER(TRIM(COALESCE(mar.remarks, ''))) = LOWER($4::TEXT)
            OR mar.event_id IS NULL
            OR ${getEventStudentExemptionFilterSql(
              "mar.event_id",
              "manual_year_level.year_level_key",
              getCanonicalCollegeKeySql("mar", "s"),
            )}
          )
      ), ${overrideOnlyAttendanceRecordsSql(batchParam, "$8::boolean")}, imported_totals AS (
        SELECT
          school_year_id,
          normalized_student_id,
          MAX(student_id) AS student_id,
          COALESCE(NULLIF(MAX(name), ''), MAX(student_id)) AS name,
          COALESCE(NULLIF(MAX(year_level), ''), '') AS year_level,
          COALESCE(NULLIF(MAX(college), ''), '') AS college,
          COALESCE(NULLIF(MAX(program), ''), '') AS program,
          COALESCE(NULLIF(MAX(institution), ''), '') AS institution,
          GREATEST(0, MAX(no_of_absences))::INT AS imported_absences,
          MAX(scanned_at) AS latest_scanned_at,
          MAX(updated_at) AS source_updated_at
        FROM all_imported_records
        GROUP BY school_year_id, normalized_student_id
      ), manual_totals AS (
        SELECT
          school_year_id,
          normalized_student_id,
          MAX(student_id) AS student_id,
          COALESCE(NULLIF(MAX(name), ''), MAX(student_id)) AS name,
          COALESCE(NULLIF(MAX(year_level), ''), '') AS year_level,
          COALESCE(NULLIF(MAX(college), ''), '') AS college,
          COALESCE(NULLIF(MAX(program), ''), '') AS program,
          COALESCE(NULLIF(MAX(institution), ''), '') AS institution,
          GREATEST(0, SUM(no_of_absences))::INT AS manual_absences,
          MAX(scanned_at) AS latest_scanned_at,
          MAX(updated_at) AS source_updated_at
        FROM all_manual_records
        GROUP BY school_year_id, normalized_student_id
      ), masterlist_students AS (
        SELECT ml.school_year_id, ${scopedAttendanceStudentKeySql("ml.student_number", "ml.school_year_id")} AS normalized_student_id,
          ml.student_number AS student_id, ml.full_name AS name, ml.year_level, ml.college, ml.program
        FROM student_masterlist ml
        WHERE ($1::uuid IS NULL OR ml.school_year_id = $1::uuid)
          AND $8::boolean
          AND public.is_masterlist_school_year(ml.school_year_id)
          ${batchParam ? `AND ml.student_number_key = ANY(${batchParam}::text[])` : ""}
      ), selected_student_keys AS (
        SELECT school_year_id, normalized_student_id FROM selected_imported_records
        UNION
        SELECT school_year_id, normalized_student_id FROM selected_manual_records
        UNION
        SELECT school_year_id, normalized_student_id FROM override_only_records
        UNION
        SELECT m.school_year_id, m.normalized_student_id FROM masterlist_students m
        WHERE NOT EXISTS (
          SELECT 1 FROM (SELECT school_year_id, student_id FROM imported_totals
                         UNION ALL SELECT school_year_id, student_id FROM manual_totals) r
          WHERE r.school_year_id IS NOT DISTINCT FROM m.school_year_id
            AND public.masterlist_student_number_key(r.student_id) = public.masterlist_student_number_key(m.student_id)
        )
      ), student_college_candidates AS (
        SELECT school_year_id, normalized_student_id, college_key
        FROM all_imported_records
        WHERE college_key IS NOT NULL
        UNION
        SELECT school_year_id, normalized_student_id, college_key
        FROM all_manual_records
        WHERE college_key IS NOT NULL
      ), student_college_totals AS (
        SELECT
          school_year_id,
          normalized_student_id,
          COUNT(DISTINCT college_key)::INT AS college_key_count,
          MAX(college_key) AS college_key
        FROM student_college_candidates
        GROUP BY school_year_id, normalized_student_id
      ), ${getStudentEventScopeCteSql("selected_student_keys")}, expected_event_totals AS (
        SELECT
          student.school_year_id,
          student.normalized_student_id,
          COUNT(DISTINCT roster.event_id)::INT AS expected_events
        FROM student_event_scope student
        LEFT JOIN event_roster_scope roster
          ON roster.school_year_id IS NOT DISTINCT FROM student.school_year_id
         AND roster.college_key = student.college_key
         AND ${getEventYearLevelExemptionFilterSql(
           "roster.event_id",
           "student.year_level_key",
           "student.college_key",
         )}
        WHERE ($1::uuid IS NULL OR student.school_year_id = $1::uuid)
        GROUP BY student.school_year_id, student.normalized_student_id
      ), expected_attended_event_totals AS (
        SELECT
          student.school_year_id,
          student.normalized_student_id,
          COUNT(DISTINCT participation.event_id)::INT AS attended_expected_events
        FROM student_event_scope student
        LEFT JOIN event_roster_scope roster
          ON roster.school_year_id IS NOT DISTINCT FROM student.school_year_id
         AND roster.college_key = student.college_key
         AND ${getEventYearLevelExemptionFilterSql(
           "roster.event_id",
           "student.year_level_key",
           "student.college_key",
         )}
        LEFT JOIN event_participation participation
          ON participation.school_year_id IS NOT DISTINCT FROM student.school_year_id
         AND ${attendanceStudentIdsEqualSql("participation.normalized_student_id", "student.normalized_student_id")}
         AND participation.event_id = roster.event_id
        GROUP BY student.school_year_id, student.normalized_student_id
      ), selected_import_ids AS (
        SELECT
          school_year_id,
          normalized_student_id,
          ARRAY_AGG(DISTINCT import_id ORDER BY import_id) FILTER (WHERE import_id IS NOT NULL) AS import_ids,
          COUNT(*)::INT AS selected_imported_count
        FROM selected_imported_records
        GROUP BY school_year_id, normalized_student_id
      ), selected_manual_counts AS (
        SELECT school_year_id, normalized_student_id, COUNT(*)::INT AS selected_manual_count
        FROM selected_manual_records
        GROUP BY school_year_id, normalized_student_id
      ), uncorrected_merged AS (
        SELECT
          keys.school_year_id,
          $3::TEXT AS calculation_scope_key,
          COALESCE(selected_imports.import_ids, ARRAY[]::uuid[]) AS import_ids,
          COALESCE(master.student_id, imported.student_id, manual.student_id, keys.normalized_student_id) AS student_id,
          COALESCE(master.name, imported.name, manual.name, keys.normalized_student_id) AS name,
          CASE WHEN master.student_id IS NOT NULL THEN master.year_level ELSE COALESCE(
            CASE scope.year_level_key
              WHEN '1' THEN '1st Year'
              WHEN '2' THEN '2nd Year'
              WHEN '3' THEN '3rd Year'
              WHEN '4' THEN '4th Year'
              WHEN '5' THEN '5th Year'
              ELSE NULL
            END,
            imported.year_level,
            manual.year_level,
            master.year_level
          ) END AS year_level,
          CASE WHEN master.student_id IS NOT NULL THEN master.college ELSE COALESCE(imported.college, manual.college) END AS college,
          CASE WHEN master.student_id IS NOT NULL THEN master.program ELSE COALESCE(imported.program, manual.program) END AS program,
          COALESCE(imported.institution, manual.institution) AS institution,
          scope.college_key,
          COALESCE(expected.expected_events, 0)::INT AS raw_expected_events,
          COALESCE(imported.imported_absences, 0)::INT AS raw_fallback_imported_absences,
          COALESCE(attended.attended_expected_events, 0)::INT AS attended_events,
          CASE
            WHEN ${hasMasterlistScopeSql("keys.school_year_id")} OR COALESCE(expected.expected_events, 0) > 0 THEN
              GREATEST(
                COALESCE(expected.expected_events, 0) - COALESCE(attended.attended_expected_events, 0),
                0
              )::INT
            ELSE COALESCE(imported.imported_absences, 0)::INT
          END AS raw_imported_absences,
          CASE WHEN ${hasMasterlistScopeSql("keys.school_year_id")} THEN 0 ELSE COALESCE(manual.manual_absences, 0) END::INT AS manual_absences,
          (
            CASE
              WHEN ${hasMasterlistScopeSql("keys.school_year_id")} OR COALESCE(expected.expected_events, 0) > 0 THEN
                GREATEST(
                  COALESCE(expected.expected_events, 0) - COALESCE(attended.attended_expected_events, 0),
                  0
                )
              ELSE COALESCE(imported.imported_absences, 0)
            END
            + CASE WHEN ${hasMasterlistScopeSql("keys.school_year_id")} THEN 0 ELSE COALESCE(manual.manual_absences, 0) END
          )::INT AS raw_total_absences,
          CASE
            WHEN scope.college_key IS NULL THEN 'unresolved_college'
            WHEN ${hasMasterlistScopeSql("keys.school_year_id")} OR COALESCE(expected.expected_events, 0) > 0 THEN 'roster'
            ELSE 'imported_fallback'
          END AS raw_absence_calculation_source,
          (
            COALESCE(selected_imports.selected_imported_count, 0) +
            COALESCE(selected_manual.selected_manual_count, 0)
          )::INT AS source_record_count,
          GREATEST(
            COALESCE(imported.latest_scanned_at, '-infinity'::timestamptz),
            COALESCE(manual.latest_scanned_at, '-infinity'::timestamptz)
          ) AS latest_scanned_at,
          GREATEST(
            COALESCE(imported.source_updated_at, '-infinity'::timestamptz),
            COALESCE(manual.source_updated_at, '-infinity'::timestamptz),
            COALESCE((SELECT MAX(o.updated_at) FROM attendance_student_event_overrides o
              WHERE o.school_year_id = keys.school_year_id
                AND ${attendanceStudentIdsEqualSql("o.student_key", "keys.normalized_student_id")}), '-infinity'::timestamptz)
          ) AS source_updated_at
        FROM selected_student_keys keys
        LEFT JOIN imported_totals imported
          ON imported.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND imported.normalized_student_id = keys.normalized_student_id
        LEFT JOIN manual_totals manual
          ON manual.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND manual.normalized_student_id = keys.normalized_student_id
        LEFT JOIN masterlist_students master
          ON master.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND master.normalized_student_id = keys.normalized_student_id
        LEFT JOIN student_event_scope scope
          ON scope.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND scope.normalized_student_id = keys.normalized_student_id
        LEFT JOIN expected_event_totals expected
          ON expected.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND expected.normalized_student_id = keys.normalized_student_id
        LEFT JOIN expected_attended_event_totals attended
          ON attended.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND attended.normalized_student_id = keys.normalized_student_id
        LEFT JOIN selected_import_ids selected_imports
          ON selected_imports.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND selected_imports.normalized_student_id = keys.normalized_student_id
        LEFT JOIN selected_manual_counts selected_manual
          ON selected_manual.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND selected_manual.normalized_student_id = keys.normalized_student_id
      ), ${getExpectedEventGroupRepairCtesSql(true)}, matched AS (
        SELECT
          merged.*,
          penalty.id AS penalty_id,
          penalty.prescribed_penalty
        FROM merged
        LEFT JOIN LATERAL (
          SELECT id, prescribed_penalty
          FROM penalties
          WHERE no_of_absences <= merged.total_absences
          ORDER BY no_of_absences DESC, id DESC
          LIMIT 1
        ) penalty ON merged.total_absences > 0 AND merged.college_key IS NOT NULL
      ), deduped_matched AS (
        SELECT DISTINCT ON (
          school_year_id,
          calculation_scope_key,
          LOWER(TRIM(student_id))
        )
          matched.*
        FROM matched
        ORDER BY
          school_year_id,
          calculation_scope_key,
          LOWER(TRIM(student_id)),
          source_updated_at DESC NULLS LAST,
          latest_scanned_at DESC NULLS LAST,
          student_id,
          name
      )
      INSERT INTO calculation_results AS existing (
        school_year_id,
        calculation_scope_key,
        import_ids,
        student_id,
        name,
        year_level,
        college,
        program,
        institution,
        college_key,
        attended_events,
        expected_events,
        imported_absences,
        manual_absences,
        total_absences,
        absence_calculation_source,
        attendance_status,
        penalty_id,
        prescribed_penalty,
        source_record_count,
        latest_scanned_at,
        source_updated_at,
        calculated_at
      )
      SELECT
        school_year_id,
        calculation_scope_key,
        import_ids,
        student_id,
        name,
        NULLIF(year_level, ''),
        NULLIF(college, ''),
        NULLIF(program, ''),
        NULLIF(institution, ''),
        college_key,
        attended_events,
        expected_events,
        imported_absences,
        manual_absences,
        total_absences,
        absence_calculation_source,
        CASE
          WHEN college_key IS NULL THEN 'unresolved_college'
          WHEN expected_events > 0 AND attended_events >= expected_events AND total_absences <= 0
            THEN 'perfect_attendance'
          ELSE 'with_absences'
        END,
        penalty_id,
        CASE
          WHEN college_key IS NULL OR total_absences <= 0 THEN NULL
          ELSE COALESCE(prescribed_penalty, 'No prescribed penalty configured.')
        END,
        source_record_count,
        NULLIF(latest_scanned_at, '-infinity'::timestamptz),
        NULLIF(source_updated_at, '-infinity'::timestamptz),
        NOW()
      FROM deduped_matched
      -- Disambiguate INSERT ... SELECT ... ON CONFLICT in PostgreSQL.
      -- Without a WHERE clause, ON may be parsed as part of SELECT.
      WHERE TRUE
      ON CONFLICT (school_year_id, calculation_scope_key, (LOWER(TRIM(student_id))))
      DO UPDATE SET
        import_ids = EXCLUDED.import_ids,
        name = EXCLUDED.name,
        year_level = EXCLUDED.year_level,
        college = EXCLUDED.college,
        program = EXCLUDED.program,
        institution = EXCLUDED.institution,
        college_key = EXCLUDED.college_key,
        attended_events = EXCLUDED.attended_events,
        expected_events = EXCLUDED.expected_events,
        imported_absences = EXCLUDED.imported_absences,
        manual_absences = EXCLUDED.manual_absences,
        total_absences = EXCLUDED.total_absences,
        absence_calculation_source = EXCLUDED.absence_calculation_source,
        attendance_status = EXCLUDED.attendance_status,
        penalty_id = EXCLUDED.penalty_id,
        prescribed_penalty = EXCLUDED.prescribed_penalty,
        source_record_count = EXCLUDED.source_record_count,
        latest_scanned_at = EXCLUDED.latest_scanned_at,
        source_updated_at = EXCLUDED.source_updated_at,
        calculated_at = NOW(),
        updated_at = NOW()
      -- A successful save is a completed calculation even if the results have
      -- the same values. Refresh calculated_at for unchanged rows, too.
      RETURNING *
    `,
    [
      schoolYearId,
      importIds,
      calculationScopeKey,
      ZERO_ATTENDANCE_REMARK,
      sourceFlags.includeImported,
      sourceFlags.includeManual,
      sourceFlags.includeZeroAttendance,
      includeMasterlist,
      ...(batch ? [batch] : []),
    ],
  );

  if (batch) {
    await client.query(`DELETE FROM calculation_results cr
      WHERE cr.school_year_id = $1 AND cr.calculation_scope_key = $2
        AND public.masterlist_student_number_key(cr.student_id) = ANY($3::text[])
        AND NOT EXISTS (SELECT 1 FROM student_masterlist ml WHERE ml.school_year_id = cr.school_year_id
          AND ml.student_number_key = public.masterlist_student_number_key(cr.student_id))`, [schoolYearId, calculationScopeKey, batch]);
    return [];
  }

  await client.query(
    `
      DELETE FROM calculation_results cr
      WHERE ($1::uuid IS NULL OR cr.school_year_id = $1::uuid)
        AND cr.calculation_scope_key = $2::TEXT
        AND NOT (
          ($8::boolean AND EXISTS (
            SELECT 1 FROM student_masterlist ml
            WHERE ml.school_year_id = cr.school_year_id
              AND public.is_masterlist_school_year(ml.school_year_id)
              AND ${scopedAttendanceStudentKeySql("ml.student_number", "ml.school_year_id")} = ${scopedAttendanceStudentKeySql("cr.student_id", "cr.school_year_id")}
              AND NOT EXISTS (
                SELECT 1 FROM attendance_records ar
                WHERE ar.school_year_id = ml.school_year_id AND ${getAttendanceRecordVisibilitySql("ar")} AND ${resolvedAttendanceSourceSql("ar")}
                  AND public.masterlist_student_number_key(ar.student_id) = ml.student_number_key
                  AND ${scopedAttendanceStudentKeySql("ar.student_id", "ar.school_year_id")} <> ${scopedAttendanceStudentKeySql("ml.student_number", "ml.school_year_id")}
              )
              AND NOT EXISTS (
                SELECT 1 FROM manual_attendance_records mar
                WHERE ${resolvedAttendanceSourceSql("mar")} AND mar.school_year_id = ml.school_year_id
                  AND public.masterlist_student_number_key(mar.student_id) = ml.student_number_key
                  AND ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")} <> ${scopedAttendanceStudentKeySql("ml.student_number", "ml.school_year_id")}
                  AND (mar.attendance_type = 'zero_attendance' OR mar.event_id IS NULL OR LOWER(TRIM(COALESCE(mar.remarks, ''))) = LOWER($4::TEXT) OR ${getManualCalculationRecordEligibilitySql("mar")})
              )
          ))
          OR (
            $5::BOOLEAN
            AND EXISTS (
              SELECT 1
              FROM attendance_records ar
              WHERE ${getAttendanceRecordVisibilitySql("ar")} AND ${resolvedAttendanceSourceSql("ar")}
                AND ar.school_year_id IS NOT DISTINCT FROM cr.school_year_id
                AND ${scopedAttendanceStudentKeySql("ar.student_id", "ar.school_year_id")} = ${scopedAttendanceStudentKeySql("cr.student_id", "cr.school_year_id")}
                AND ar.import_id IS NOT NULL
                AND (CARDINALITY($3::uuid[]) = 0 OR ar.import_id = ANY($3::uuid[]))
            )
          )
          OR (
            $7::BOOLEAN
            AND EXISTS (
              SELECT 1
              FROM attendance_records ar
              WHERE ${getAttendanceRecordVisibilitySql("ar")} AND ${resolvedAttendanceSourceSql("ar")}
                AND ar.school_year_id IS NOT DISTINCT FROM cr.school_year_id
                AND ${scopedAttendanceStudentKeySql("ar.student_id", "ar.school_year_id")} = ${scopedAttendanceStudentKeySql("cr.student_id", "cr.school_year_id")}
                AND LOWER(TRIM(COALESCE(ar.remarks, ''))) = LOWER($4::TEXT)
            )
          )
          OR (
            $6::BOOLEAN
            AND EXISTS (
              SELECT 1
              FROM manual_attendance_records mar
              WHERE ${resolvedAttendanceSourceSql("mar")} AND mar.school_year_id IS NOT DISTINCT FROM cr.school_year_id
                AND ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")} = ${scopedAttendanceStudentKeySql("cr.student_id", "cr.school_year_id")}
                AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
                AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER($4::TEXT)
                AND ${getManualCalculationRecordEligibilitySql("mar")}
            )
          )
          OR (
            $7::BOOLEAN
            AND EXISTS (
              SELECT 1
              FROM manual_attendance_records mar
              WHERE ${resolvedAttendanceSourceSql("mar")} AND mar.school_year_id IS NOT DISTINCT FROM cr.school_year_id
                AND ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")} = ${scopedAttendanceStudentKeySql("cr.student_id", "cr.school_year_id")}
                AND (
                  mar.attendance_type = 'zero_attendance'
                  OR LOWER(TRIM(COALESCE(mar.remarks, ''))) = LOWER($4::TEXT)
                )
            )
          )
        )
    `,
    [
      schoolYearId,
      calculationScopeKey,
      importIds,
      ZERO_ATTENDANCE_REMARK,
      sourceFlags.includeImported,
      sourceFlags.includeManual,
      sourceFlags.includeZeroAttendance,
      includeMasterlist,
    ],
  );

  const currentResult = await client.query<CalculationResultRecord>(
    `
      SELECT *
      FROM calculation_results cr
      WHERE ($1::uuid IS NULL OR cr.school_year_id = $1::uuid)
        AND cr.calculation_scope_key = $2::TEXT
        AND NOT EXISTS (
          SELECT 1 FROM attendance_imports hidden_import
          WHERE hidden_import.id = ANY(cr.import_ids)
            AND hidden_import.deleted_at IS NOT NULL
        )
      ORDER BY LOWER(TRIM(cr.student_id)), cr.created_at
    `,
    [schoolYearId, calculationScopeKey],
  );

  const violations = await assertExpectedEventConsistencyWithClient(
    client,
    "calculation_results",
    schoolYearId,
    calculationScopeKey,
    options.logConsistencyViolation !== false,
  );
  return attachExpectedEventConsistencyWarnings(currentResult.rows, violations, "calculation_results");
}

function getCalculationScopeIncludesSourceSql(
  alias: string,
  sourceType: CalculationSourceType,
) {
  return `(
    ${alias}.calculation_scope_key = 'school_year'
    OR '${sourceType}' = ANY(
      string_to_array(
        split_part(split_part(${alias}.calculation_scope_key, '|', 1), ':', 2),
        ','
      )
    )
  )`;
}

function getManualCalculationRecordEligibilitySql(alias: string) {
  return `(
    ${alias}.event_id IS NULL
    OR ${getEventStudentExemptionFilterSql(
      `${alias}.event_id`,
      getResolvedStudentYearLevelKeySql(`${alias}.student_id`, `${alias}.school_year_id`),
      getCanonicalCollegeKeySql(alias),
    )}
  )`;
}

function getCalculationScopeCoversAllImportsSql(alias: string) {
  return `(
    ${alias}.calculation_scope_key = 'school_year'
    OR split_part(${alias}.calculation_scope_key, '|', 2) = 'imports:all'
  )`;
}

function getCalculationImportCoveredByScopeSql(
  importIdSql: string,
  schoolYearIdSql: string,
  scopeAlias: string,
) {
  const scopeKey = `${scopeAlias}.calculation_scope_key`;
  const importSelection = `split_part(${scopeKey}, '|', 2)`;

  return `(
    ${getCalculationScopeIncludesSourceSql(scopeAlias, "imported")}
    AND (
      ${getCalculationScopeCoversAllImportsSql(scopeAlias)}
      OR ${importIdSql}::TEXT = ANY(
        string_to_array(split_part(${importSelection}, ':', 2), ',')
      )
      OR (
        ${importSelection} LIKE 'imports:sha256:%'
        AND EXISTS (
          SELECT 1
          FROM calculation_results scope_import
          WHERE scope_import.school_year_id IS NOT DISTINCT FROM ${schoolYearIdSql}
            AND scope_import.calculation_scope_key = ${scopeKey}
            AND ${importIdSql} = ANY(scope_import.import_ids)
        )
      )
    )
  )`;
}

function getCalculationChangeCoveredByScopeSql(
  changeAlias: string,
  scopeAlias: string,
) {
  const allImports = getCalculationScopeCoversAllImportsSql(scopeAlias);
  const allSources = CALCULATION_SOURCE_TYPE_ORDER.map((sourceType) =>
    getCalculationScopeIncludesSourceSql(scopeAlias, sourceType),
  ).join(" AND ");

  return `(
    (
      ${changeAlias}.source_kind = 'imported'
      AND (
        (
          ${changeAlias}.source_id IS NULL
          AND ${getCalculationScopeIncludesSourceSql(scopeAlias, "imported")}
          AND ${allImports}
        )
        OR (
          ${changeAlias}.source_id IS NOT NULL
          AND ${getCalculationImportCoveredByScopeSql(
            `${changeAlias}.source_id`,
            `${changeAlias}.school_year_id`,
            scopeAlias,
          )}
        )
      )
    )
    OR (
      ${changeAlias}.source_kind = 'manual'
      AND ${getCalculationScopeIncludesSourceSql(scopeAlias, "manual")}
    )
    OR (
      ${changeAlias}.source_kind = 'zero_attendance'
      AND ${getCalculationScopeIncludesSourceSql(scopeAlias, "zero_attendance")}
    )
    OR (
      ${changeAlias}.source_kind IN (
        'events', 'college_exemptions', 'year_level_exemptions',
        'penalties', 'students'
      )
      AND ${allSources}
      AND ${allImports}
    )
  )`;
}

const pendingCalculationSummaryReads = new Map<string, Promise<CalculationPendingSummary>>();

export async function getCalculationPendingSummary(
  schoolYearIdInput?: string,
): Promise<CalculationPendingSummary> {
  const key = cleanText(schoolYearIdInput);
  const existing = pendingCalculationSummaryReads.get(key);
  if (existing) return existing;
  const work = loadCalculationPendingSummary(key || undefined);
  pendingCalculationSummaryReads.set(key, work);
  try {
    return await work;
  } finally {
    if (pendingCalculationSummaryReads.get(key) === work) {
      pendingCalculationSummaryReads.delete(key);
    }
  }
}

async function loadCalculationPendingSummary(
  schoolYearIdInput?: string,
): Promise<CalculationPendingSummary> {
  const schoolYearId = cleanText(schoolYearIdInput) || null;
  const importedScopeSql = getCalculationScopeIncludesSourceSql("cr", "imported");
  const manualScopeSql = getCalculationScopeIncludesSourceSql("cr", "manual");
  const zeroScopeSql = getCalculationScopeIncludesSourceSql("cr", "zero_attendance");

  const summaryResult = await query<{
    last_calculated_at: Date | string | null;
    latest_input_change_at: Date | string | null;
    pending_source_types: string[] | null;
    dependency_changes: string[] | null;
    manual_missing_scope: boolean;
    zero_missing_scope: boolean;
  }>(
    `
      WITH saved_scopes AS MATERIALIZED (
        -- One timestamp per saved scope avoids rechecking every student's
        -- calculation_results row for every tracked input change.
        SELECT
          cr.school_year_id,
          cr.calculation_scope_key,
          MAX(cr.calculated_at) AS calculated_at
        FROM calculation_results cr
        WHERE ($1::uuid IS NULL OR cr.school_year_id = $1::uuid)
        GROUP BY cr.school_year_id, cr.calculation_scope_key
      ), eligible_manual_years AS MATERIALIZED (
        SELECT DISTINCT mar.school_year_id
        FROM manual_attendance_records mar
        WHERE ($1::uuid IS NULL OR mar.school_year_id = $1::uuid)
          AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
          AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER($2::text)
          AND ${getManualCalculationRecordEligibilitySql("mar")}
      ), relevant_changes AS (
        SELECT cic.*
        FROM calculation_input_changes cic
        WHERE ($1::uuid IS NULL OR cic.school_year_id = $1::uuid)
      ), pending_changes AS (
        SELECT cic.*
        FROM relevant_changes cic
        WHERE cic.changed_at > COALESCE(cic.acknowledged_at, '-infinity'::timestamptz)
          AND NOT EXISTS (
            SELECT 1
            FROM saved_scopes saved_scope
            WHERE saved_scope.school_year_id IS NOT DISTINCT FROM cic.school_year_id
              AND saved_scope.calculated_at >= cic.changed_at
              AND ${getCalculationChangeCoveredByScopeSql("cic", "saved_scope")}
          )
          AND (
            (
              cic.source_kind = 'imported'
              AND (
                cic.source_id IS NULL
                OR EXISTS (
                  SELECT 1
                  FROM attendance_records ar
                  WHERE ${getAttendanceRecordVisibilitySql("ar")}
                    AND ar.school_year_id IS NOT DISTINCT FROM cic.school_year_id
                    AND ar.import_id = cic.source_id
                )
                OR EXISTS (
                  SELECT 1
                  FROM calculation_results existing_cr
                  WHERE existing_cr.school_year_id IS NOT DISTINCT FROM cic.school_year_id
                    AND (
                      cic.source_id = ANY(existing_cr.import_ids)
                      OR ${getCalculationScopeCoversAllImportsSql("existing_cr")}
                    )
                )
              )
            )
            OR (
              cic.source_kind = 'manual'
              AND (
                EXISTS (
                  SELECT 1
                  FROM eligible_manual_years manual_year
                  WHERE manual_year.school_year_id IS NOT DISTINCT FROM cic.school_year_id
                )
                OR EXISTS (
                  SELECT 1
                  FROM saved_scopes existing_cr
                  WHERE existing_cr.school_year_id IS NOT DISTINCT FROM cic.school_year_id
                    AND ${getCalculationScopeIncludesSourceSql("existing_cr", "manual")}
                )
              )
            )
            OR (
              cic.source_kind = 'zero_attendance'
              AND (
                EXISTS (
                  SELECT 1
                  FROM attendance_records ar
                  WHERE ${getAttendanceRecordVisibilitySql("ar")}
                    AND ar.school_year_id IS NOT DISTINCT FROM cic.school_year_id
                    AND LOWER(TRIM(COALESCE(ar.remarks, ''))) = LOWER($2::text)
                )
                OR EXISTS (
                  SELECT 1
                  FROM manual_attendance_records mar
                  WHERE mar.school_year_id IS NOT DISTINCT FROM cic.school_year_id
                    AND (
                      mar.attendance_type = 'zero_attendance'
                      OR LOWER(TRIM(COALESCE(mar.remarks, ''))) = LOWER($2::text)
                    )
                )
                OR EXISTS (
                  SELECT 1
                  FROM saved_scopes existing_cr
                  WHERE existing_cr.school_year_id IS NOT DISTINCT FROM cic.school_year_id
                    AND ${getCalculationScopeIncludesSourceSql("existing_cr", "zero_attendance")}
                )
              )
            )
            OR (
              cic.source_kind IN (
                'events',
                'college_exemptions',
                'year_level_exemptions',
                'penalties',
                'students'
              )
              AND (
                EXISTS (
                  SELECT 1
                  FROM calculation_results existing_cr
                  WHERE existing_cr.school_year_id IS NOT DISTINCT FROM cic.school_year_id
                )
                OR EXISTS (
                  SELECT 1
                  FROM attendance_records ar
                  WHERE ${getAttendanceRecordVisibilitySql("ar")}
                    AND ar.school_year_id IS NOT DISTINCT FROM cic.school_year_id
                )
                OR EXISTS (
                  SELECT 1
                  FROM manual_attendance_records mar
                  WHERE mar.school_year_id IS NOT DISTINCT FROM cic.school_year_id
                )
              )
            )
          )
      )
      SELECT
        (
          SELECT MAX(saved_scope.calculated_at)
          FROM saved_scopes saved_scope
        ) AS last_calculated_at,
        (
          SELECT MAX(cic.changed_at)
          FROM relevant_changes cic
        ) AS latest_input_change_at,
        ARRAY(
          SELECT DISTINCT pc.source_kind
          FROM pending_changes pc
          WHERE pc.source_kind IN ('imported', 'manual', 'zero_attendance')
          ORDER BY pc.source_kind
        ) AS pending_source_types,
        ARRAY(
          SELECT DISTINCT pc.source_kind
          FROM pending_changes pc
          WHERE pc.source_kind IN (
            'events',
            'college_exemptions',
            'year_level_exemptions',
            'penalties',
            'students'
          )
          ORDER BY pc.source_kind
        ) AS dependency_changes,
        EXISTS (
          SELECT 1
          FROM eligible_manual_years manual_year
          WHERE NOT EXISTS (
            SELECT 1
            FROM saved_scopes cr
            WHERE cr.school_year_id IS NOT DISTINCT FROM manual_year.school_year_id
              AND ${manualScopeSql}
          )
        ) AS manual_missing_scope,
        EXISTS (
          SELECT 1
          FROM (
            SELECT DISTINCT ar.school_year_id
            FROM attendance_records ar
            WHERE ${getAttendanceRecordVisibilitySql("ar")}
              AND ($1::uuid IS NULL OR ar.school_year_id = $1::uuid)
              AND LOWER(TRIM(COALESCE(ar.remarks, ''))) = LOWER($2::text)
            UNION
            SELECT DISTINCT mar.school_year_id
            FROM manual_attendance_records mar
            WHERE ($1::uuid IS NULL OR mar.school_year_id = $1::uuid)
              AND (
                mar.attendance_type = 'zero_attendance'
                OR LOWER(TRIM(COALESCE(mar.remarks, ''))) = LOWER($2::text)
              )
          ) zero_year
          WHERE NOT EXISTS (
            SELECT 1
            FROM saved_scopes cr
            WHERE cr.school_year_id IS NOT DISTINCT FROM zero_year.school_year_id
              AND ${zeroScopeSql}
          )
        ) AS zero_missing_scope
    `,
    [schoolYearId, ZERO_ATTENDANCE_REMARK],
  );

  const uncalculatedImportResult = await query<{
    id: string;
    file_name: string;
  }>(
    `
      WITH saved_scopes AS MATERIALIZED (
        SELECT
          cr.school_year_id,
          cr.calculation_scope_key,
          MAX(cr.calculated_at) AS calculated_at
        FROM calculation_results cr
        WHERE ($1::uuid IS NULL OR cr.school_year_id = $1::uuid)
        GROUP BY cr.school_year_id, cr.calculation_scope_key
      )
      SELECT ai.id, ai.file_name
      FROM attendance_imports ai
      WHERE ai.deleted_at IS NULL
        AND ($1::uuid IS NULL OR ai.school_year_id = $1::uuid)
        AND EXISTS (
          SELECT 1
          FROM attendance_records ar
          WHERE ${getAttendanceRecordVisibilitySql("ar")}
            AND ar.import_id = ai.id
        )
        AND (
          EXISTS (
            SELECT 1
            FROM calculation_input_changes cic
            WHERE cic.school_year_id IS NOT DISTINCT FROM ai.school_year_id
              AND cic.source_kind = 'imported'
              AND cic.source_id = ai.id
              AND cic.changed_at > COALESCE(cic.acknowledged_at, '-infinity'::timestamptz)
              AND NOT EXISTS (
                SELECT 1
                FROM saved_scopes saved_scope
                WHERE saved_scope.school_year_id IS NOT DISTINCT FROM cic.school_year_id
                  AND saved_scope.calculated_at >= cic.changed_at
                  AND ${getCalculationChangeCoveredByScopeSql("cic", "saved_scope")}
              )
          )
          OR NOT EXISTS (
            SELECT 1
            FROM saved_scopes saved_scope
            WHERE saved_scope.school_year_id IS NOT DISTINCT FROM ai.school_year_id
              AND ${getCalculationImportCoveredByScopeSql(
                "ai.id",
                "ai.school_year_id",
                "saved_scope",
              )}
          )
        )
      ORDER BY ai.created_at, ai.id
    `,
    [schoolYearId],
  );

  const row = summaryResult.rows[0];
  const changedSourceTypes = new Set<CalculationSourceType>();
  for (const sourceKind of row?.pending_source_types ?? []) {
    if (CALCULATION_SOURCE_TYPE_ORDER.includes(sourceKind as CalculationSourceType)) {
      changedSourceTypes.add(sourceKind as CalculationSourceType);
    }
  }
  if (row?.manual_missing_scope) changedSourceTypes.add("manual");
  if (row?.zero_missing_scope) changedSourceTypes.add("zero_attendance");
  if (uncalculatedImportResult.rows.length) changedSourceTypes.add("imported");

  const uncalculatedImports = uncalculatedImportResult.rows.map((item) => ({
    id: item.id,
    name: item.file_name,
  }));
  const dependencyChanges = row?.dependency_changes ?? [];

  return {
    needsCalculation:
      changedSourceTypes.size > 0 || dependencyChanges.length > 0,
    lastCalculatedAt: row?.last_calculated_at ?? null,
    latestInputChangeAt: row?.latest_input_change_at ?? null,
    uncalculatedImports,
    changedSourceTypes: CALCULATION_SOURCE_TYPE_ORDER.filter((sourceType) =>
      changedSourceTypes.has(sourceType),
    ),
    dependencyChanges,
  };
}

export async function acknowledgeCalculationInputChangesWithClient(
  client: PoolClient,
  options: Pick<CalculationResultsFilter, "schoolYearId" | "importIds" | "sourceTypes"> & {
    actor?: { sub: string; name?: string | null; email?: string | null; role?: string | null };
  },
) {
  const schoolYearId = cleanText(options.schoolYearId) || null;
  const importIds = normalizeImportIds(options.importIds ?? []);
  const sourceTypes = normalizeCalculationSourceTypes(options.sourceTypes ?? []);
  const sourceSet = new Set(sourceTypes);

  if (sourceSet.has("manual")) {
    await client.query(
      `
        UPDATE calculation_input_changes
        SET acknowledged_at = GREATEST(
          COALESCE(acknowledged_at, '-infinity'::timestamptz),
          NOW()
        )
        WHERE source_kind = 'manual'
          AND ($1::uuid IS NULL OR school_year_id = $1::uuid)
      `,
      [schoolYearId],
    );
  }

  if (sourceSet.has("zero_attendance")) {
    await client.query(
      `
        UPDATE calculation_input_changes
        SET acknowledged_at = GREATEST(
          COALESCE(acknowledged_at, '-infinity'::timestamptz),
          NOW()
        )
        WHERE source_kind = 'zero_attendance'
          AND ($1::uuid IS NULL OR school_year_id = $1::uuid)
      `,
      [schoolYearId],
    );
  }

  let importedCoverageIsComplete = false;
  if (sourceSet.has("imported")) {
    if (!importIds.length) {
      importedCoverageIsComplete = true;
    } else {
      const coverageResult = await client.query<{ complete: boolean }>(
        `
          SELECT NOT EXISTS (
            SELECT 1
            FROM attendance_imports ai
            WHERE ai.deleted_at IS NULL
              AND ($1::uuid IS NULL OR ai.school_year_id = $1::uuid)
              AND EXISTS (
                SELECT 1
                FROM attendance_records ar
                WHERE ${getAttendanceRecordVisibilitySql("ar")}
                  AND ar.import_id = ai.id
              )
              AND NOT (ai.id = ANY($2::uuid[]))
          ) AS complete
        `,
        [schoolYearId, importIds],
      );
      importedCoverageIsComplete = Boolean(coverageResult.rows[0]?.complete);
    }

    await client.query(
      `
        UPDATE calculation_input_changes
        SET acknowledged_at = GREATEST(
          COALESCE(acknowledged_at, '-infinity'::timestamptz),
          NOW()
        )
        WHERE source_kind = 'imported'
          AND ($1::uuid IS NULL OR school_year_id = $1::uuid)
          AND (
            $3::boolean
            OR (source_id IS NOT NULL AND source_id = ANY($2::uuid[]))
          )
      `,
      [schoolYearId, importIds, importedCoverageIsComplete],
    );
  }

  const isFullCalculation =
    sourceTypes.length === CALCULATION_SOURCE_TYPE_ORDER.length &&
    importedCoverageIsComplete;

  if (isFullCalculation) {
    await client.query(
      `
        UPDATE calculation_input_changes
        SET acknowledged_at = GREATEST(
          COALESCE(acknowledged_at, '-infinity'::timestamptz),
          NOW()
        )
        WHERE source_kind IN (
          'events',
          'college_exemptions',
          'year_level_exemptions',
          'penalties',
          'students'
        )
          AND ($1::uuid IS NULL OR school_year_id = $1::uuid)
      `,
      [schoolYearId],
    );
  }
}

export async function getCalculationStatus(
  options: Pick<CalculationResultsFilter, "schoolYearId" | "importIds" | "sourceTypes"> & {
    includeOutsideSelection?: boolean;
  } = {},
  client?: PoolClient,
): Promise<CalculationStatus> {
  const schoolYearId = cleanText(options.schoolYearId) || null;
  const importIds = normalizeImportIds(options.importIds ?? []);
  const sourceTypes = normalizeCalculationSourceTypes(options.sourceTypes ?? []);
  const sourceFlags = getCalculationSourceFlags(sourceTypes);
  const calculationScopeKey = getCalculationScopeKey(importIds, sourceTypes);

  const runQuery = <T extends QueryResultRow>(text:string,params:unknown[]) => client ? client.query<T>(text,params) : query<T>(text,params);
  const result = await runQuery<{
    source_record_count: string | number;
    source_student_count: string | number;
    latest_source_updated_at: Date | string | null;
    saved_result_count: string | number;
    saved_source_record_count: string | number;
    last_calculated_at: Date | string | null;
    latest_tracked_source_change_at: Date | string | null;
    latest_dependency_change_at: Date | string | null;
    pending: boolean;
  }>(
    `
      WITH ${canonicalStudentsCteSql()},
      ${getYearLevelResolutionCtesSql()}, selected_imported_records AS (
        SELECT
          ar.school_year_id,
          ar.id,
          ${scopedAttendanceStudentKeySql("ar.student_id", "ar.school_year_id")} AS normalized_student_id,
          ar.updated_at
        FROM attendance_records ar
        WHERE ${getAttendanceRecordVisibilitySql("ar")} AND ${resolvedAttendanceSourceSql("ar")}
          AND ($1::uuid IS NULL OR ar.school_year_id = $1::uuid)
          AND (
            (
              $5::BOOLEAN
              AND ar.import_id IS NOT NULL
              AND (CARDINALITY($2::uuid[]) = 0 OR ar.import_id = ANY($2::uuid[]))
            )
            OR (
              $7::BOOLEAN
              AND LOWER(TRIM(COALESCE(ar.remarks, ''))) = LOWER($4::TEXT)
            )
          )
      ), selected_manual_records AS (
        SELECT
          mar.school_year_id,
          mar.id,
          ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")} AS normalized_student_id,
          mar.updated_at
        FROM manual_attendance_records mar
        LEFT JOIN canonical_students selected_manual_student
          ON ${canonicalStudentJoinSql("selected_manual_student", "mar.student_id", "mar.school_year_id")}
        LEFT JOIN calculation_resolved_year_levels selected_manual_year_level
          ON selected_manual_year_level.school_year_id IS NOT DISTINCT FROM mar.school_year_id
         AND selected_manual_year_level.normalized_student_id = ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")}
        WHERE ${resolvedAttendanceSourceSql("mar")} AND ($1::uuid IS NULL OR mar.school_year_id = $1::uuid)
          AND (
            (
              $6::BOOLEAN
              AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
              AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER($4::TEXT)
              AND (
                mar.event_id IS NULL
                OR ${getEventStudentExemptionFilterSql(
                  "mar.event_id",
                  "selected_manual_year_level.year_level_key",
                  getCanonicalCollegeKeySql("mar", "selected_manual_student"),
                )}
              )
            )
            OR (
              $7::BOOLEAN
              AND (
                mar.attendance_type = 'zero_attendance'
                OR LOWER(TRIM(COALESCE(mar.remarks, ''))) = LOWER($4::TEXT)
              )
            )
          )
      ), selected_sources AS (
        SELECT
          'imported'::TEXT AS source_kind,
          school_year_id,
          id,
          normalized_student_id,
          updated_at
        FROM selected_imported_records
        UNION ALL
        SELECT
          'manual'::TEXT AS source_kind,
          school_year_id,
          id,
          normalized_student_id,
          updated_at
        FROM selected_manual_records
      ), current_stats AS (
        SELECT
          COUNT(*)::BIGINT AS source_record_count,
          COUNT(DISTINCT CONCAT(COALESCE(school_year_id::TEXT, 'null'), '::', normalized_student_id))::BIGINT AS source_student_count,
          MAX(updated_at) AS latest_source_updated_at
        FROM selected_sources
      ), saved_stats AS (
        SELECT
          COUNT(*)::BIGINT AS saved_result_count,
          COALESCE(SUM(cr.source_record_count), 0)::BIGINT AS saved_source_record_count,
          MAX(cr.calculated_at) AS last_calculated_at
        FROM calculation_results cr
        WHERE ($1::uuid IS NULL OR cr.school_year_id = $1::uuid)
          AND cr.calculation_scope_key = $3::TEXT
      ), tracked_changes AS (
        SELECT
          MAX(cic.changed_at) FILTER (
            WHERE cic.source_kind IN ('imported', 'manual', 'zero_attendance')
              AND (
                (
                  cic.source_kind = 'imported'
                  AND $5::BOOLEAN
                  AND (
                    CARDINALITY($2::uuid[]) = 0
                    OR (cic.source_id IS NOT NULL AND cic.source_id = ANY($2::uuid[]))
                  )
                )
                OR (cic.source_kind = 'manual' AND $6::BOOLEAN)
                OR (cic.source_kind = 'zero_attendance' AND $7::BOOLEAN)
              )
              AND cic.changed_at > COALESCE(cic.acknowledged_at, '-infinity'::timestamptz)
          ) AS latest_tracked_source_change_at,
          MAX(cic.changed_at) FILTER (
            WHERE cic.source_kind IN (
              'events', 'college_exemptions', 'year_level_exemptions',
              'penalties', 'students'
            )
              AND cic.changed_at > COALESCE(cic.acknowledged_at, '-infinity'::timestamptz)
          ) AS latest_dependency_change_at
        FROM calculation_input_changes cic
        WHERE ($1::uuid IS NULL OR cic.school_year_id = $1::uuid)
      )
      SELECT
        current_stats.source_record_count,
        current_stats.source_student_count,
        current_stats.latest_source_updated_at,
        saved_stats.saved_result_count,
        saved_stats.saved_source_record_count,
        saved_stats.last_calculated_at,
        tracked_changes.latest_tracked_source_change_at,
        tracked_changes.latest_dependency_change_at,
        (
          (
            tracked_changes.latest_tracked_source_change_at IS NOT NULL
            AND (current_stats.source_record_count > 0 OR saved_stats.saved_result_count > 0)
            AND (
              saved_stats.last_calculated_at IS NULL
              OR tracked_changes.latest_tracked_source_change_at > saved_stats.last_calculated_at
            )
          )
          OR (
            tracked_changes.latest_dependency_change_at IS NOT NULL
            AND (current_stats.source_record_count > 0 OR saved_stats.saved_result_count > 0)
            AND (
              saved_stats.last_calculated_at IS NULL
              OR tracked_changes.latest_dependency_change_at > saved_stats.last_calculated_at
            )
          )
          OR (
            saved_stats.saved_result_count = 0
            AND current_stats.source_record_count > 0
          )
          OR (
            saved_stats.saved_result_count > 0
            AND (
              current_stats.source_record_count <> saved_stats.saved_source_record_count
              OR current_stats.source_student_count <> saved_stats.saved_result_count
              OR current_stats.latest_source_updated_at > saved_stats.last_calculated_at
            )
          )
        ) AS pending
      FROM current_stats
      CROSS JOIN saved_stats
      CROSS JOIN tracked_changes
    `,
    [
      schoolYearId,
      importIds,
      calculationScopeKey,
      ZERO_ATTENDANCE_REMARK,
      sourceFlags.includeImported,
      sourceFlags.includeManual,
      sourceFlags.includeZeroAttendance,
    ],
  );

  const row = result.rows[0];
  const sourceRecordCount = Number(row?.source_record_count ?? 0);
  const sourceStudentCount = Number(row?.source_student_count ?? 0);
  const savedResultCount = Number(row?.saved_result_count ?? 0);
  const savedSourceRecordCount = Number(row?.saved_source_record_count ?? 0);
  const latestSourceUpdatedAt = row?.latest_source_updated_at ?? null;
  const lastCalculatedAt = row?.last_calculated_at ?? null;
  const latestTrackedSourceChangeAt =
    row?.latest_tracked_source_change_at ?? null;
  const latestDependencyChangeAt = row?.latest_dependency_change_at ?? null;
  const hasSourceData = sourceRecordCount > 0;
  const hasSavedResults = savedResultCount > 0;

  // PostgreSQL evaluates source, dependency and saved-result timestamps at
  // timestamptz precision. JavaScript millisecond truncation must not affect
  // pending calculations or the matching save-time 409 guard.
  const pending = Boolean(row?.pending);

  // The page loads the school-year summary independently. Preview/save guards
  // only need the selected scope, so avoid waiting for unrelated summary SQL.
  let outsideSelection: CalculationStatus["outsideSelection"];
  if (options.includeOutsideSelection !== false) {
    const summary = await getCalculationPendingSummary(schoolYearId ?? undefined);
    const selectedImportIdSet = new Set(importIds);
    const uncalculatedImportsOutsideSelection = summary.uncalculatedImports.filter(
      (item) =>
        !sourceFlags.includeImported ||
        (importIds.length > 0 && !selectedImportIdSet.has(item.id)),
    );
    const changedSourceTypesOutsideSelection = summary.changedSourceTypes.filter(
      (sourceType) => {
        if (!sourceTypes.includes(sourceType)) return true;

        return (
          sourceType === "imported" &&
          importIds.length > 0 &&
          !pending &&
          uncalculatedImportsOutsideSelection.length > 0
        );
      },
    );
    const dependencyChangesOutsideSelection = pending
      ? []
      : summary.dependencyChanges;
    const outsideSelectionPending =
      uncalculatedImportsOutsideSelection.length > 0 ||
      changedSourceTypesOutsideSelection.length > 0 ||
      dependencyChangesOutsideSelection.length > 0;

    outsideSelection = {
      pending: outsideSelectionPending,
      uncalculatedImports: uncalculatedImportsOutsideSelection,
      changedSourceTypes: changedSourceTypesOutsideSelection,
      dependencyChanges: dependencyChangesOutsideSelection,
    };
  }

  const revision = [
    calculationScopeKey,
    schoolYearId ?? "all",
    sourceRecordCount,
    sourceStudentCount,
    latestSourceUpdatedAt ? new Date(latestSourceUpdatedAt).toISOString() : "none",
    latestTrackedSourceChangeAt
      ? new Date(latestTrackedSourceChangeAt).toISOString()
      : "none",
    latestDependencyChangeAt
      ? new Date(latestDependencyChangeAt).toISOString()
      : "none",
  ].join("|");

  return {
    calculationScopeKey,
    pending,
    hasSourceData,
    hasSavedResults,
    sourceRecordCount,
    savedSourceRecordCount,
    sourceStudentCount,
    savedResultCount,
    latestSourceUpdatedAt,
    lastCalculatedAt,
    revision,
    ...(outsideSelection ? { outsideSelection } : {}),
  };
}

async function prepareCalculationPreviewTable(client: PoolClient) {
  // The calculation engine intentionally uses the unqualified table name
  // `calculation_results`. A temporary table with the same name shadows the
  // persisted public table for this connection only, allowing preview to run
  // the exact same calculation SQL without mutating or locking saved results.
  //
  // Do not copy CHECK/FK constraints: preview rows should show the computed
  // result even when persisted schema constraints are temporarily behind the
  // application during a deployment. The unique index is required by the
  // engine's ON CONFLICT target.
  await client.query(`
    CREATE TEMP TABLE calculation_results (
      LIKE public.calculation_results INCLUDING DEFAULTS
    ) ON COMMIT DROP
  `);

  await client.query(`
    CREATE UNIQUE INDEX calculation_results_preview_scope_student
    ON calculation_results (
      school_year_id,
      calculation_scope_key,
      (LOWER(TRIM(student_id)))
    )
  `);
}

export async function previewCalculationResults(
  options: Pick<CalculationResultsFilter, "schoolYearId" | "importIds" | "sourceTypes"> = {},
) {
  await withTransaction(async (client) => {
    await lockManualAttendanceTransaction(client);
    await resolveUnattachedAttendanceEventIdsWithClient(
      client,
      cleanText(options.schoolYearId) || null,
    );
  });

  const status = await getCalculationStatus({ ...options, includeOutsideSelection: false });

  if (!status.pending) {
    throw createValidationError(
      "Calculation is already up to date. Add or change attendance data before calculating again.",
      409,
    );
  }

  const client = await pool.connect();

  try {
    await client.query("BEGIN");

    try {
      await prepareCalculationPreviewTable(client);
    } catch (previewTableError) {
      // Some managed PostgreSQL roles disallow temporary tables. Preview still
      // remains safe because the fallback transaction is always rolled back.
      await client.query("ROLLBACK");
      console.warn(
        "Calculation preview temp table is unavailable; using rollback-only preview:",
        previewTableError,
      );
      await client.query("BEGIN");
      await lockManualAttendanceTransaction(client);
    }

    const importIds = normalizeImportIds(options.importIds ?? []);
    const sourceTypes = normalizeCalculationSourceTypes(options.sourceTypes ?? []);
    const rows = await refreshCalculationResultsWithClient(client, {
      schoolYearId: options.schoolYearId,
      importIds,
      sourceTypes,
      logConsistencyViolation: false,
      resolveUnattachedEvents: false,
    });

    await client.query("ROLLBACK");
    return rows;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch (rollbackError) {
      console.error("Failed to rollback calculation preview transaction:", rollbackError);
    }

    const databaseError = error as {
      code?: unknown;
      detail?: unknown;
      constraint?: unknown;
      table?: unknown;
    };
    console.error("Calculation preview failed:", {
      code: databaseError?.code ?? null,
      message: error instanceof Error ? error.message : String(error),
      detail: databaseError?.detail ?? null,
      constraint: databaseError?.constraint ?? null,
      table: databaseError?.table ?? null,
      schoolYearId: cleanText(options.schoolYearId) || null,
      importCount: normalizeImportIds(options.importIds ?? []).length,
      sourceTypes: normalizeCalculationSourceTypes(options.sourceTypes ?? []),
    });

    throw error;
  } finally {
    client.release();
  }
}

export async function refreshCalculationResults(
  options: Pick<CalculationResultsFilter, "schoolYearId" | "importIds" | "sourceTypes"> = {},
) {
  await withTransaction(async (client) => {
    await lockManualAttendanceTransaction(client);
    await resolveUnattachedAttendanceEventIdsWithClient(
      client,
      cleanText(options.schoolYearId) || null,
    );
  });

  const status = await getCalculationStatus({ ...options, includeOutsideSelection: false });

  if (!status.pending) {
    throw createValidationError(
      "Calculation is already up to date. Add or change attendance data before calculating again.",
      409,
    );
  }

  return withTransaction(async (client) => {
    await lockManualAttendanceTransaction(client);
    const importIds = normalizeImportIds(options.importIds ?? []);
    const sourceTypes = normalizeCalculationSourceTypes(options.sourceTypes ?? []);
    const rows = await refreshCalculationResultsWithClient(client, {
      schoolYearId: options.schoolYearId,
      importIds,
      sourceTypes,
      resolveUnattachedEvents: false,
    });
    await refreshAttendanceFinalResultsWithClient(client, {
      schoolYearId: options.schoolYearId,
      resolveUnattachedEvents: false,
    });
    await refreshPenaltyResultsForSchoolYearWithClient(
      client,
      options.schoolYearId,
      getCalculationScopeKey(importIds, sourceTypes),
    );
    await acknowledgeCalculationInputChangesWithClient(client, {
      schoolYearId: options.schoolYearId,
      importIds,
      sourceTypes,
    });

    return rows;
  });
}

/**
 * A refresh can leave previously saved rows outside its selected source set.
 * Correct these *visible saved* rows as well, using the exact school-year,
 * calculation scope, college and normalized year level from the warning.
 * Do not touch the underlying imported/manual attendance records.
 *
 * This reconciliation is deliberately restricted to the explicit admin repair
 * action; ordinary refreshes still use the guarded source-signature override.
 * The caller rechecks the full visible scope before committing the transaction.
 */
export function getSavedCalculationGroupRepairQuery() {
  return `
    WITH affected AS (
      SELECT cr.id, cr.college_key, cr.attended_events, cr.manual_absences,
        CASE WHEN $4::INT > 0
          THEN GREATEST($4::INT - cr.attended_events, 0)
          ELSE cr.imported_absences END::INT AS imported_absences
      FROM calculation_results cr
      WHERE cr.school_year_id = $1::UUID
        AND cr.calculation_scope_key = $2::TEXT
        AND cr.college_key = $3::TEXT
        AND ${getYearLevelKeySql('cr.year_level')} IS NOT DISTINCT FROM NULLIF($5::TEXT, '')
        AND cr.expected_events IS DISTINCT FROM $4::INT
        AND NOT EXISTS (
          SELECT 1 FROM attendance_imports hidden_import
          WHERE hidden_import.id = ANY(cr.import_ids)
            AND hidden_import.deleted_at IS NOT NULL
        )
    ), adjusted AS (
      SELECT affected.*,
        (affected.imported_absences + affected.manual_absences)::INT AS total_absences
      FROM affected
    ), matched AS (
      SELECT adjusted.*, penalty.id AS penalty_id, penalty.prescribed_penalty
      FROM adjusted
      LEFT JOIN LATERAL (
        SELECT p.id, p.prescribed_penalty
        FROM penalties p
        WHERE p.no_of_absences <= adjusted.total_absences
        ORDER BY p.no_of_absences DESC, p.id DESC
        LIMIT 1
      ) penalty ON adjusted.total_absences > 0 AND adjusted.college_key IS NOT NULL
    )
    UPDATE calculation_results AS cr
    SET expected_events = $4::INT,
        imported_absences = matched.imported_absences,
        total_absences = matched.total_absences,
        absence_calculation_source = CASE WHEN $4::INT > 0
          THEN 'roster' ELSE 'imported_fallback' END,
        attendance_status = CASE
          WHEN matched.college_key IS NULL THEN 'unresolved_college'
          WHEN $4::INT > 0 AND cr.attended_events >= $4::INT
            AND matched.total_absences <= 0 THEN 'perfect_attendance'
          ELSE 'with_absences' END,
        penalty_id = matched.penalty_id,
        prescribed_penalty = CASE
          WHEN matched.college_key IS NULL OR matched.total_absences <= 0 THEN NULL
          ELSE COALESCE(matched.prescribed_penalty, 'No prescribed penalty configured.') END,
        calculated_at = NOW(),
        updated_at = NOW()
    FROM matched
    WHERE cr.id = matched.id
    RETURNING cr.id
  `;
}

/** Apply the same approved total to consolidated final rows when their
 * independently rebuilt roster still has a conflict. The final-results table
 * has no manual_absences column, so reconstruct the same eligible manual
 * absences used by the calculation engine before correcting the roster total.
 */
export function getSavedFinalGroupRepairQuery() {
  return `
    WITH affected AS (
      SELECT afr.id, afr.college_key, afr.attended_events, afr.total_absences,
        manual.manual_absences
      FROM attendance_final_results afr
      LEFT JOIN LATERAL (
        SELECT COALESCE(SUM(CASE
          WHEN mar.event_id IS NOT NULL
            AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
            AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER($5::TEXT)
          THEN 0
          ELSE GREATEST(mar.no_of_absences, 0)
        END), 0)::INT AS manual_absences
        FROM manual_attendance_records mar
        WHERE mar.school_year_id = afr.school_year_id
          AND ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")} = LOWER(TRIM(afr.student_id))
          AND (
            mar.attendance_type = 'zero_attendance'
            OR LOWER(TRIM(COALESCE(mar.remarks, ''))) = LOWER($5::TEXT)
            OR ${getManualCalculationRecordEligibilitySql("mar")}
          )
      ) manual ON TRUE
      WHERE afr.school_year_id = $1::UUID
        AND afr.import_id IS NULL
        AND ${getAttendanceFinalResultVisibilitySql('afr')}
        AND afr.college_key = $2::TEXT
        AND ${getYearLevelKeySql('afr.year_level')} IS NOT DISTINCT FROM NULLIF($4::TEXT, '')
        AND afr.expected_events IS DISTINCT FROM $3::INT
    ), adjusted AS (
      SELECT affected.*,
        CASE WHEN $3::INT > 0
          THEN GREATEST($3::INT - affected.attended_events, 0) + affected.manual_absences
          ELSE affected.total_absences END::INT AS corrected_absences
      FROM affected
    )
    UPDATE attendance_final_results afr
    SET expected_events = $3::INT,
        total_absences = adjusted.corrected_absences,
        absence_calculation_source = CASE WHEN $3::INT > 0
          THEN 'roster' ELSE 'imported_fallback' END,
        attendance_status = CASE
          WHEN adjusted.college_key IS NULL THEN 'unresolved_college'
          WHEN $3::INT > 0 AND afr.attended_events >= $3::INT
            AND adjusted.corrected_absences <= 0 THEN 'perfect_attendance'
          ELSE 'with_absences' END,
        updated_at = NOW()
    FROM adjusted
    WHERE afr.id = adjusted.id
    RETURNING afr.id
  `;
}

/**
 * One-click repair for every inconsistent displayed group in this school year
 * and calculation scope. Overrides are persisted with the observed conflicting
 * totals, so future source changes invalidate the correction automatically.
 * Uploaded attendance is never modified. All result/fine updates are atomic.
 */
export async function repairCalculationConsistency(
  options: Pick<CalculationResultsFilter, "schoolYearId" | "importIds" | "sourceTypes"> & {
    actor?: { sub: string; name?: string | null; email?: string | null; role?: string | null };
  },
  context?: MaintenancePrimaryContext,
) {
  const schoolYearId = cleanText(options.schoolYearId);
  if (!schoolYearId) {
    throw createValidationError("Choose one school year to repair its saved calculation results.");
  }
  const importIds = normalizeImportIds(options.importIds ?? []);
  const sourceTypes = normalizeCalculationSourceTypes(options.sourceTypes ?? []);
  const calculationScopeKey = getCalculationScopeKey(importIds, sourceTypes);

  return primaryTransaction(context,async (client) => {
    if (!context) await client.query(ATTENDANCE_ABSENCE_SYNC_LOCK_SQL);
    // Repair stale persisted rows first, then inspect fresh source calculations.
    const previousViolations = await assertExpectedEventConsistencyWithClient(
      client, "calculation_results", schoolYearId, calculationScopeKey,
    );
    const calculatedRows = await refreshCalculationResultsWithClient(client, {
      schoolYearId, importIds, sourceTypes, logConsistencyViolation: false,
    });
    const freshViolations = await assertExpectedEventConsistencyWithClient(
      client, "calculation_results", schoolYearId, calculationScopeKey,
    );
    const targets = selectExpectedEventGroupRepairTargets(calculatedRows, freshViolations);

    for (const target of targets) {
      await client.query(
        `INSERT INTO attendance_expected_event_group_repairs (
          school_year_id, college_key, year_level_key, expected_events,
          observed_expected_values
        ) VALUES ($1::uuid, $2::text, $3::text, $4::int, $5::int[])
        ON CONFLICT (school_year_id, college_key, year_level_key)
        DO UPDATE SET expected_events = EXCLUDED.expected_events,
          observed_expected_values = EXCLUDED.observed_expected_values,
          updated_at = NOW()`,
        [target.schoolYearId, target.collegeKey, target.yearLevelKey,
          target.expectedEvents, target.observedValues],
      );
    }

    if (targets.length) {
      await refreshCalculationResultsWithClient(client, {
        schoolYearId, importIds, sourceTypes, logConsistencyViolation: false,
      });
    }
    // The CTE override works for a complete raw roster group. Rows kept from
    // an older/import-limited calculation can have a different visible set of
    // totals, so an exact source signature alone cannot repair them. Apply a
    // scoped, auditable saved-result correction to any remaining conflicts.
    let remainingViolations = await assertExpectedEventConsistencyWithClient(
      client, "calculation_results", schoolYearId, calculationScopeKey,
    );
    let directlyRepairedRows = 0;
    if (remainingViolations.length) {
      const currentRows = await client.query<CalculationResultRecord>(
        `SELECT cr.* FROM calculation_results cr
         WHERE cr.school_year_id = $1::UUID AND cr.calculation_scope_key = $2::TEXT
           AND NOT EXISTS (
             SELECT 1 FROM attendance_imports hidden_import
             WHERE hidden_import.id = ANY(cr.import_ids)
               AND hidden_import.deleted_at IS NOT NULL
           )`,
        [schoolYearId, calculationScopeKey],
      );
      const fallbackTargets = selectExpectedEventGroupRepairTargets(
        currentRows.rows, remainingViolations,
      );
      const initiallyChosen = new Map(targets.map((target) => [
        expectedEventGroupKey(target.schoolYearId, calculationScopeKey, target.collegeKey, target.yearLevelKey || null),
        target.expectedEvents,
      ]));
      for (const target of fallbackTargets) {
        const key = expectedEventGroupKey(
          target.schoolYearId, calculationScopeKey, target.collegeKey, target.yearLevelKey || null,
        );
        const desiredTotal = initiallyChosen.get(key) ?? target.expectedEvents;
        if (!targets.some((existing) => existing.collegeKey === target.collegeKey && existing.yearLevelKey === target.yearLevelKey)) {
          targets.push({ ...target, expectedEvents: desiredTotal });
          await client.query(
            `INSERT INTO attendance_expected_event_group_repairs (
               school_year_id, college_key, year_level_key, expected_events, observed_expected_values
             ) VALUES ($1::UUID, $2::TEXT, $3::TEXT, $4::INT, $5::INT[])
             ON CONFLICT (school_year_id, college_key, year_level_key)
             DO UPDATE SET expected_events = EXCLUDED.expected_events,
               observed_expected_values = EXCLUDED.observed_expected_values,
               updated_at = NOW()`,
            [schoolYearId, target.collegeKey, target.yearLevelKey,
              desiredTotal, target.observedValues],
          );
        }
        const correction = await client.query<{ id: string }>(
          getSavedCalculationGroupRepairQuery(),
          [schoolYearId, calculationScopeKey, target.collegeKey, desiredTotal, target.yearLevelKey],
        );
        directlyRepairedRows += correction.rows.length;
      }
      remainingViolations = await assertExpectedEventConsistencyWithClient(
        client, "calculation_results", schoolYearId, calculationScopeKey,
      );
    }
    if (remainingViolations.length) {
      throw createValidationError(
        `Unable to resolve ${remainingViolations.map(formatExpectedEventWarning).join("; ")}. No records were changed.`,
        409,
      );
    }

    await refreshAttendanceFinalResultsWithClient(client, { schoolYearId, logConsistencyViolation: false });
    // Consolidated final results are independently recalculated. If they
    // still conflict for a repaired group, correct the corresponding visible
    // consolidated records before updating fines (never per-import rows).
    const finalViolations = await assertExpectedEventConsistencyWithClient(
      client, "attendance_final_results", schoolYearId,
    );
    let directlyRepairedFinalRows = 0;
    let attemptedFinalRepairs = 0;
    for (const violation of finalViolations) {
      const chosen = targets.find((target) =>
        target.collegeKey === violation.college_key &&
        target.yearLevelKey === (violation.year_level_key ?? "")
      );
      if (!chosen) continue;
      attemptedFinalRepairs += 1;
      const result = await client.query<{ id: string }>(
        getSavedFinalGroupRepairQuery(),
        [schoolYearId, chosen.collegeKey, chosen.expectedEvents,
          chosen.yearLevelKey, ZERO_ATTENDANCE_REMARK],
      );
      directlyRepairedFinalRows += result.rows.length;
    }
    if (attemptedFinalRepairs) {
      const finalRemaining = await assertExpectedEventConsistencyWithClient(
        client, "attendance_final_results", schoolYearId,
      );
      const unrepairedGroups = finalRemaining.filter((violation) => targets.some((target) =>
        target.collegeKey === violation.college_key &&
        target.yearLevelKey === (violation.year_level_key ?? "")
      ));
      if (unrepairedGroups.length) {
        throw createValidationError(
          `Unable to resolve consolidated totals: ${unrepairedGroups.map(formatExpectedEventWarning).join("; ")}. No records were changed.`,
          409,
        );
      }
    }
    await refreshPenaltyResultsForSchoolYearWithClient(
      client, schoolYearId, calculationScopeKey,
    );
    await acknowledgeCalculationInputChangesWithClient(client, {
      schoolYearId, importIds, sourceTypes,
    });
    if (targets.length) {
      await client.query(
        `INSERT INTO audit_logs (
           user_id, actor_name, actor_email, actor_role, action, category,
           resource_type, method, route, status_code, details
         ) VALUES (
           $1, $2, $3, $4, 'Automatically repaired expected-event totals', 'System',
           'calculation result', 'SYSTEM', '/api/attendance/calculation-results/repair-consistency',
           200, $5::jsonb
         )`,
        [
          options.actor?.sub ?? null,
          options.actor?.name ?? null,
          options.actor?.email ?? null,
          options.actor?.role ?? null,
          JSON.stringify({
            eventCode: "attendance_expected_events_auto_repaired",
            schoolYearId, calculationScopeKey, targets, directlyRepairedRows, directlyRepairedFinalRows,
            summary: `${targets.length} groups repaired · ${directlyRepairedRows} calculation rows · ${directlyRepairedFinalRows} final-result rows`,
          }),
        ],
      );
    }
    return {
      repaired: targets.length > 0 || previousViolations.length > 0,
      repairedGroups: targets,
      directlyRepairedRows,
      directlyRepairedFinalRows,
      remainingViolations,
    };
  });
}

export async function listCalculationResults(
  options: CalculationResultsFilter = {},
) {
  const clauses: string[] = [
    `NOT EXISTS (
      SELECT 1
      FROM attendance_imports hidden_import
      WHERE hidden_import.id = ANY(cr.import_ids)
        AND hidden_import.deleted_at IS NOT NULL
    )`,
  ];
  const params: unknown[] = [];

  if (options.schoolYearId) {
    params.push(options.schoolYearId);
    clauses.push(`cr.school_year_id = $${params.length}`);
  }

  const importIds = normalizeImportIds(options.importIds ?? []);
  const sourceTypes = normalizeCalculationSourceTypes(options.sourceTypes ?? []);
  if (importIds.length || options.sourceTypes?.length) {
    params.push(getCalculationScopeKey(importIds, sourceTypes));
    clauses.push(`cr.calculation_scope_key = $${params.length}`);
  }

  if (options.studentId) {
    params.push(options.studentId);
    clauses.push(`LOWER(TRIM(cr.student_id)) = LOWER(TRIM($${params.length}))`);
  }

  if (options.college) {
    params.push(options.college);
    clauses.push(
      `LOWER(TRIM(COALESCE(cr.college, ''))) = LOWER(TRIM($${params.length}))`,
    );
  }

  params.push(options.limit ?? 100);
  const limitPosition = params.length;

  params.push(options.offset ?? 0);
  const offsetPosition = params.length;

  const result = await query<CalculationResultRecord>(
    `
      SELECT
        cr.*,
        event_scope.event_order,
        event_scope.event_start_at,
        event_scope.event_end_at
      FROM calculation_results cr
      LEFT JOIN LATERAL (
        SELECT
          MIN(ae.event_order) AS event_order,
          MIN(ae.event_start_at) AS event_start_at,
          MIN(ae.event_end_at) AS event_end_at,
          MIN(COALESCE(ae.event_start_at, ae.event_end_at, ai.created_at)) AS event_sort_at
        FROM attendance_imports ai
        LEFT JOIN attendance_events ae ON ae.id = ai.event_id
        WHERE ai.id = ANY(cr.import_ids)
          AND ai.deleted_at IS NULL
      ) event_scope ON TRUE
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY
        event_scope.event_order ASC NULLS LAST,
        event_scope.event_sort_at ASC NULLS LAST,
        cr.calculated_at DESC,
        cr.updated_at DESC,
        cr.student_id ASC
      LIMIT $${limitPosition} OFFSET $${offsetPosition}
    `,
    params,
  );

  const violations = await assertExpectedEventConsistencyWithClient(
    null,
    "calculation_results",
    options.schoolYearId ?? null,
    importIds.length || options.sourceTypes?.length
      ? getCalculationScopeKey(importIds, sourceTypes)
      : undefined,
  );
  return attachExpectedEventConsistencyWarnings(result.rows, violations, "calculation_results");
}

export async function deleteCalculationResultsByIds(
  ids: string[],
): Promise<DeletedCalculationResultsResult> {
  return withTransaction(async (client) => {
    const uniqueIds = uniqueCleanTextValues(ids);

    if (!uniqueIds.length) {
      return {
        deletedCount: 0,
        deletedRecords: [],
      };
    }

    const recordsResult = await client.query<CalculationResultRecord>(
      `
        SELECT *
        FROM calculation_results
        WHERE id = ANY($1::uuid[])
        ORDER BY calculated_at DESC, updated_at DESC
      `,
      [uniqueIds],
    );
    const records = recordsResult.rows;
    const recordIds = records.map((record) => record.id);

    if (!recordIds.length) {
      return {
        deletedCount: 0,
        deletedRecords: [],
      };
    }

    await client.query(
      `
        DELETE FROM penalty_results
        WHERE source_table = 'calculation_results'
          AND source_record_id::TEXT = ANY($1::TEXT[])
      `,
      [recordIds],
    );

    await client.query(
      `
        DELETE FROM calculation_results
        WHERE id = ANY($1::uuid[])
      `,
      [recordIds],
    );

    return {
      deletedCount: records.length,
      deletedRecords: records,
    };
  });
}

export async function deleteCalculationResultsBySchoolYear(
  schoolYearId: string,
): Promise<DeletedCalculationResultsResult> {
  const scopedSchoolYearId = cleanText(schoolYearId);

  if (!scopedSchoolYearId) {
    return {
      deletedCount: 0,
      deletedRecords: [],
    };
  }

  const result = await query<CalculationResultRecord>(
    `
      SELECT *
      FROM calculation_results
      WHERE school_year_id = $1::uuid
    `,
    [scopedSchoolYearId],
  );

  return deleteCalculationResultsByIds(result.rows.map((record) => record.id));
}

type AttendanceFinalResultsFilter = {
  schoolYearId?: string;
  importId?: string;
  studentId?: string;
  studentProfile?: { name: string; college?: string; program?: string; yearLevel?: string };
  studentKeys?: string[];
  college?: string;
  includeMissedEvents?: boolean;
  includeEventDetails?: boolean;
  eventDetailsCursor?: string;
  eventDetailsPageSize?: number;
  eventRosterScope?: { college_key: string; event_id: string }[];
  consolidatedOnly?: boolean;
  limit?: number;
  offset?: number;
};

export async function refreshAttendanceFinalResultsWithClient(
  client: PoolClient,
  options: Pick<AttendanceFinalResultsFilter, "schoolYearId" | "importId"> & {
    logConsistencyViolation?: boolean;
    resolveUnattachedEvents?: boolean;
    masterlistStudentKeys?: string[];
  } = {},
) {
  const schoolYearId = cleanText(options.schoolYearId) || null;

  const batch = options.masterlistStudentKeys;
  if (batch && !schoolYearId) throw createValidationError("Batched final results require a masterlist school year.");
  const batchParam = batch ? "$3" : undefined;
  if (options.resolveUnattachedEvents !== false && !batch) {
    await resolveUnattachedAttendanceEventIdsWithClient(client, schoolYearId);
  }

  await client.query(
    `
      WITH ${canonicalStudentsCteSql(batchParam)},
      ${batchParam ? masterlistRefreshYearLevels(batchParam) : getYearLevelResolutionCtesSql()},
      ${batchParam ? masterlistRefreshDenominator(batchParam) : getDenominatorEventScopeCtesSql()},
      all_imported_records AS (
        SELECT
          ar.school_year_id,
          ${scopedAttendanceStudentKeySql("ar.student_id", "ar.school_year_id")} AS normalized_student_id,
          ar.student_id,
          ${masterlistProfileSql("ar.student_id", "ar.school_year_id", "full_name", "COALESCE(NULLIF(TRIM(s.name), ''), NULLIF(TRIM(ar.name), ''), ar.student_id)")} AS name,
          ${masterlistProfileSql("ar.student_id", "ar.school_year_id", "year_level", "COALESCE(NULLIF(TRIM(s.year_level), ''), NULLIF(TRIM(ar.year_level), ''))")} AS year_level,
          ${masterlistProfileSql("ar.student_id", "ar.school_year_id", "college", "COALESCE(NULLIF(TRIM(s.college), ''), NULLIF(TRIM(ar.college), ''))")} AS college,
          ${masterlistProfileSql("ar.student_id", "ar.school_year_id", "program", "COALESCE(NULLIF(TRIM(s.program), ''), NULLIF(TRIM(ar.program), ''))")} AS program,
          COALESCE(NULLIF(TRIM(s.institution), ''), NULLIF(TRIM(ar.institution), '')) AS institution,
          ${getCanonicalCollegeKeySql("ar", "s")} AS college_key,
          CASE
            WHEN COALESCE(ar.event_id, ai.event_id) IS NOT NULL
              AND NOT (${getEventStudentExemptionFilterSql(
                "COALESCE(ar.event_id, ai.event_id)",
                batch ? "imported_year_level.year_level_key" : getResolvedStudentYearLevelKeySql("ar.student_id", "ar.school_year_id"),
                getCanonicalCollegeKeySql("ar", "s"),
              )})
            THEN NULL
            ELSE COALESCE(ar.event_id, ai.event_id)
          END AS event_id,
          GREATEST(0, COALESCE(ar.no_of_absences, 0))::INT AS no_of_absences,
          LEAST(COALESCE(ar.scanned_at, ar.created_at), NOW()) AS scanned_at,
          ar.updated_at
        FROM attendance_records ar
        LEFT JOIN attendance_imports ai
          ON ai.id = ar.import_id
         AND ai.deleted_at IS NULL
        LEFT JOIN canonical_students s ON ${canonicalStudentJoinSql("s", "ar.student_id", "ar.school_year_id")}
        ${batch ? `LEFT JOIN calculation_resolved_year_levels imported_year_level
          ON imported_year_level.school_year_id = ar.school_year_id
          AND imported_year_level.normalized_student_id = LOWER(public.masterlist_student_number_key(ar.student_id))` : ""}
        WHERE ${getAttendanceRecordVisibilitySql("ar")} AND ${resolvedAttendanceSourceSql("ar")}
          AND ($1::uuid IS NULL OR ar.school_year_id = $1::uuid)
          ${masterlistRefreshFilter("ar", batchParam)}
      ), manual_sources AS (
        SELECT
          mar.school_year_id,
          ${scopedAttendanceStudentKeySql("mar.student_id", "mar.school_year_id")} AS normalized_student_id,
          mar.student_id,
          ${masterlistProfileSql("mar.student_id", "mar.school_year_id", "full_name", "COALESCE(NULLIF(TRIM(s.name), ''), NULLIF(TRIM(mar.name), ''), mar.student_id)")} AS name,
          ${masterlistProfileSql("mar.student_id", "mar.school_year_id", "year_level", "COALESCE(NULLIF(TRIM(s.year_level), ''), NULLIF(TRIM(mar.year_level), ''))")} AS year_level,
          ${masterlistProfileSql("mar.student_id", "mar.school_year_id", "college", "COALESCE(NULLIF(TRIM(s.college), ''), NULLIF(TRIM(mar.college), ''))")} AS college,
          ${masterlistProfileSql("mar.student_id", "mar.school_year_id", "program", "COALESCE(NULLIF(TRIM(s.program), ''), NULLIF(TRIM(mar.program), ''))")} AS program,
          COALESCE(NULLIF(TRIM(s.institution), ''), NULLIF(TRIM(mar.institution), '')) AS institution,
          ${getCanonicalCollegeKeySql("mar", "s")} AS college_key,
          CASE
            WHEN mar.attendance_type = 'zero_attendance'
              OR LOWER(TRIM(COALESCE(mar.remarks, ''))) = LOWER($2::TEXT)
              OR (
                mar.event_id IS NOT NULL
                AND NOT (${getEventStudentExemptionFilterSql(
                  "mar.event_id",
                  batch ? "manual_year_level.year_level_key" : getResolvedStudentYearLevelKeySql("mar.student_id", "mar.school_year_id"),
                  getCanonicalCollegeKeySql("mar", "s"),
                )})
              )
            THEN NULL
            ELSE mar.event_id
          END AS event_id,
          CASE
            WHEN mar.event_id IS NOT NULL
              AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
              AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER($2::TEXT)
            THEN 0
            ELSE GREATEST(0, COALESCE(mar.no_of_absences, 0))
          END::INT AS no_of_absences,
          LEAST(COALESCE(mar.scanned_at, mar.created_at), NOW()) AS scanned_at,
          mar.updated_at
        FROM manual_attendance_records mar
        LEFT JOIN canonical_students s ON ${canonicalStudentJoinSql("s", "mar.student_id", "mar.school_year_id")}
        ${batch ? `LEFT JOIN calculation_resolved_year_levels manual_year_level
          ON manual_year_level.school_year_id = mar.school_year_id
          AND manual_year_level.normalized_student_id = LOWER(public.masterlist_student_number_key(mar.student_id))` : ""}
        WHERE ${resolvedAttendanceSourceSql("mar")} AND ($1::uuid IS NULL OR mar.school_year_id = $1::uuid)
          ${masterlistRefreshFilter("mar", batchParam)}
          AND (
            mar.attendance_type = 'zero_attendance'
            OR LOWER(TRIM(COALESCE(mar.remarks, ''))) = LOWER($2::TEXT)
            OR mar.event_id IS NULL
            OR ${getEventStudentExemptionFilterSql(
              "mar.event_id",
              batch ? "manual_year_level.year_level_key" : getResolvedStudentYearLevelKeySql("mar.student_id", "mar.school_year_id"),
              getCanonicalCollegeKeySql("mar", "s"),
            )}
          )
      ), ${overrideOnlyAttendanceRecordsSql(batchParam, "TRUE")}, imported_totals AS (
        SELECT
          school_year_id,
          normalized_student_id,
          MAX(student_id) AS student_id,
          COALESCE(NULLIF(MAX(name), ''), MAX(student_id)) AS name,
          COALESCE(NULLIF(MAX(year_level), ''), '') AS year_level,
          COALESCE(NULLIF(MAX(college), ''), '') AS college,
          COALESCE(NULLIF(MAX(program), ''), '') AS program,
          COALESCE(NULLIF(MAX(institution), ''), '') AS institution,
          GREATEST(0, MAX(no_of_absences))::INT AS imported_absences,
          MAX(scanned_at) AS latest_scanned_at,
          MAX(updated_at) AS source_updated_at
        FROM all_imported_records
        GROUP BY school_year_id, normalized_student_id
      ), manual_totals AS (
        SELECT
          school_year_id,
          normalized_student_id,
          MAX(student_id) AS student_id,
          COALESCE(NULLIF(MAX(name), ''), MAX(student_id)) AS name,
          COALESCE(NULLIF(MAX(year_level), ''), '') AS year_level,
          COALESCE(NULLIF(MAX(college), ''), '') AS college,
          COALESCE(NULLIF(MAX(program), ''), '') AS program,
          COALESCE(NULLIF(MAX(institution), ''), '') AS institution,
          GREATEST(0, SUM(no_of_absences))::INT AS manual_absences,
          MAX(scanned_at) AS latest_scanned_at,
          MAX(updated_at) AS source_updated_at
        FROM all_manual_records
        GROUP BY school_year_id, normalized_student_id
      ), masterlist_students AS (
        SELECT ml.school_year_id, ${scopedAttendanceStudentKeySql("ml.student_number", "ml.school_year_id")} AS normalized_student_id,
          ml.student_number AS student_id, ml.full_name AS name, ml.year_level, ml.college, ml.program
        FROM student_masterlist ml
        WHERE ($1::uuid IS NULL OR ml.school_year_id = $1::uuid)
          AND public.is_masterlist_school_year(ml.school_year_id)
          ${batchParam ? `AND ml.student_number_key = ANY(${batchParam}::text[])` : ""}
      ), student_keys AS (
        SELECT school_year_id, normalized_student_id FROM imported_totals
        UNION
        SELECT school_year_id, normalized_student_id FROM manual_totals
        UNION
        SELECT m.school_year_id, m.normalized_student_id FROM masterlist_students m
        WHERE NOT EXISTS (
          SELECT 1 FROM (SELECT school_year_id, student_id FROM imported_totals
                         UNION ALL SELECT school_year_id, student_id FROM manual_totals) r
          WHERE r.school_year_id IS NOT DISTINCT FROM m.school_year_id
            AND public.masterlist_student_number_key(r.student_id) = public.masterlist_student_number_key(m.student_id)
        )
      ), student_college_candidates AS (
        SELECT school_year_id, normalized_student_id, college_key
        FROM all_imported_records
        WHERE college_key IS NOT NULL
        UNION
        SELECT school_year_id, normalized_student_id, college_key
        FROM all_manual_records
        WHERE college_key IS NOT NULL
      ), student_college_totals AS (
        SELECT
          school_year_id,
          normalized_student_id,
          COUNT(DISTINCT college_key)::INT AS college_key_count,
          MAX(college_key) AS college_key
        FROM student_college_candidates
        GROUP BY school_year_id, normalized_student_id
      ), ${getStudentEventScopeCteSql("student_keys")}, expected_event_totals AS (
        SELECT
          student.school_year_id,
          student.normalized_student_id,
          COUNT(DISTINCT roster.event_id)::INT AS expected_events
        FROM student_event_scope student
        LEFT JOIN event_roster_scope roster
          ON roster.school_year_id IS NOT DISTINCT FROM student.school_year_id
         AND roster.college_key = student.college_key
         AND ${getEventYearLevelExemptionFilterSql(
           "roster.event_id",
           "student.year_level_key",
           "student.college_key",
         )}
        WHERE ($1::uuid IS NULL OR student.school_year_id = $1::uuid)
        GROUP BY student.school_year_id, student.normalized_student_id
      ), expected_attended_event_totals AS (
        SELECT
          student.school_year_id,
          student.normalized_student_id,
          COUNT(DISTINCT participation.event_id)::INT AS attended_expected_events
        FROM student_event_scope student
        LEFT JOIN event_roster_scope roster
          ON roster.school_year_id IS NOT DISTINCT FROM student.school_year_id
         AND roster.college_key = student.college_key
         AND ${getEventYearLevelExemptionFilterSql(
           "roster.event_id",
           "student.year_level_key",
           "student.college_key",
         )}
        LEFT JOIN event_participation participation
          ON participation.school_year_id IS NOT DISTINCT FROM student.school_year_id
         AND ${attendanceStudentIdsEqualSql("participation.normalized_student_id", "student.normalized_student_id")}
         AND participation.event_id = roster.event_id
        GROUP BY student.school_year_id, student.normalized_student_id
      ), uncorrected_merged AS (
        SELECT
          keys.school_year_id,
          COALESCE(master.student_id, imported.student_id, manual.student_id, keys.normalized_student_id) AS student_id,
          COALESCE(master.name, imported.name, manual.name, keys.normalized_student_id) AS name,
          CASE WHEN master.student_id IS NOT NULL THEN master.year_level ELSE COALESCE(
            CASE scope.year_level_key
              WHEN '1' THEN '1st Year'
              WHEN '2' THEN '2nd Year'
              WHEN '3' THEN '3rd Year'
              WHEN '4' THEN '4th Year'
              WHEN '5' THEN '5th Year'
              ELSE NULL
            END,
            imported.year_level,
            manual.year_level,
            master.year_level,
            ''
          ) END AS year_level,
          CASE WHEN master.student_id IS NOT NULL THEN master.college ELSE COALESCE(imported.college, manual.college) END AS college,
          CASE WHEN master.student_id IS NOT NULL THEN master.program ELSE COALESCE(imported.program, manual.program) END AS program,
          COALESCE(imported.institution, manual.institution, '') AS institution,
          scope.college_key,
          COALESCE(expected.expected_events, 0)::INT AS raw_expected_events,
          COALESCE(imported.imported_absences, 0)::INT AS raw_fallback_imported_absences,
          COALESCE(attended.attended_expected_events, 0)::INT AS attended_events,
          CASE WHEN ${hasMasterlistScopeSql("keys.school_year_id")} THEN 0 ELSE COALESCE(manual.manual_absences, 0) END::INT AS manual_absences,
          (
            CASE
              WHEN ${hasMasterlistScopeSql("keys.school_year_id")} OR COALESCE(expected.expected_events, 0) > 0 THEN
                GREATEST(
                  COALESCE(expected.expected_events, 0) - COALESCE(attended.attended_expected_events, 0),
                  0
                )
              ELSE COALESCE(imported.imported_absences, 0)
            END
            + CASE WHEN ${hasMasterlistScopeSql("keys.school_year_id")} THEN 0 ELSE COALESCE(manual.manual_absences, 0) END
          )::INT AS raw_total_absences,
          CASE
            WHEN scope.college_key IS NULL THEN 'unresolved_college'
            WHEN ${hasMasterlistScopeSql("keys.school_year_id")} OR COALESCE(expected.expected_events, 0) > 0 THEN 'roster'
            ELSE 'imported_fallback'
          END AS raw_absence_calculation_source,
          GREATEST(
            COALESCE(imported.latest_scanned_at, '-infinity'::timestamptz),
            COALESCE(manual.latest_scanned_at, '-infinity'::timestamptz)
          ) AS latest_scanned_at,
          GREATEST(
            COALESCE(imported.source_updated_at, '-infinity'::timestamptz),
            COALESCE(manual.source_updated_at, '-infinity'::timestamptz),
            COALESCE((SELECT MAX(o.updated_at) FROM attendance_student_event_overrides o
              WHERE o.school_year_id = keys.school_year_id
                AND ${attendanceStudentIdsEqualSql("o.student_key", "keys.normalized_student_id")}), '-infinity'::timestamptz)
          ) AS source_updated_at
        FROM student_keys keys
        LEFT JOIN imported_totals imported
          ON imported.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND imported.normalized_student_id = keys.normalized_student_id
        LEFT JOIN manual_totals manual
          ON manual.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND manual.normalized_student_id = keys.normalized_student_id
        LEFT JOIN masterlist_students master
          ON master.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND master.normalized_student_id = keys.normalized_student_id
        LEFT JOIN student_event_scope scope
          ON scope.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND scope.normalized_student_id = keys.normalized_student_id
        LEFT JOIN expected_event_totals expected
          ON expected.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND expected.normalized_student_id = keys.normalized_student_id
        LEFT JOIN expected_attended_event_totals attended
          ON attended.school_year_id IS NOT DISTINCT FROM keys.school_year_id
         AND attended.normalized_student_id = keys.normalized_student_id
      ), ${getExpectedEventGroupRepairCtesSql(false)}, candidates AS (
        SELECT
          school_year_id,
          student_id,
          name,
          NULLIF(year_level, '') AS year_level,
          NULLIF(college, '') AS college,
          NULLIF(program, '') AS program,
          NULLIF(institution, '') AS institution,
          college_key,
          attended_events,
          expected_events,
          total_absences,
          absence_calculation_source,
          CASE
            WHEN college_key IS NULL THEN 'unresolved_college'
            WHEN expected_events > 0 AND attended_events >= expected_events AND total_absences <= 0
              THEN 'perfect_attendance'
            ELSE 'with_absences'
          END AS attendance_status,
          NULLIF(latest_scanned_at, '-infinity'::timestamptz) AS latest_scanned_at,
          NULLIF(source_updated_at, '-infinity'::timestamptz) AS source_updated_at
        FROM merged
      ), updated AS (
        UPDATE attendance_final_results AS existing
        SET
          student_id = candidate.student_id,
          name = candidate.name,
          year_level = candidate.year_level,
          college = candidate.college,
          program = candidate.program,
          institution = candidate.institution,
          college_key = candidate.college_key,
          attended_events = candidate.attended_events,
          expected_events = candidate.expected_events,
          total_absences = candidate.total_absences,
          absence_calculation_source = candidate.absence_calculation_source,
          attendance_status = candidate.attendance_status,
          latest_scanned_at = candidate.latest_scanned_at,
          source_updated_at = candidate.source_updated_at,
          updated_at = NOW()
        FROM candidates candidate
        WHERE existing.import_id IS NULL
          ${masterlistRefreshFilter("existing", batchParam)}
          AND existing.school_year_id IS NOT DISTINCT FROM candidate.school_year_id
          AND ${scopedAttendanceStudentKeySql("existing.student_id", "existing.school_year_id")} = ${scopedAttendanceStudentKeySql("candidate.student_id", "candidate.school_year_id")}
          AND (
            existing.student_id,
            existing.name,
            existing.year_level,
            existing.college,
            existing.program,
            existing.institution,
            existing.college_key,
            existing.attended_events,
            existing.expected_events,
            existing.total_absences,
            existing.absence_calculation_source,
            existing.attendance_status,
            existing.latest_scanned_at,
            existing.source_updated_at
          ) IS DISTINCT FROM (
            candidate.student_id,
            candidate.name,
            candidate.year_level,
            candidate.college,
            candidate.program,
            candidate.institution,
            candidate.college_key,
            candidate.attended_events,
            candidate.expected_events,
            candidate.total_absences,
            candidate.absence_calculation_source,
            candidate.attendance_status,
            candidate.latest_scanned_at,
            candidate.source_updated_at
          )
        RETURNING existing.id
      ), inserted AS (
        INSERT INTO attendance_final_results (
          school_year_id,
          import_id,
          student_id,
          name,
          year_level,
          college,
          program,
          institution,
          college_key,
          attended_events,
          expected_events,
          total_absences,
          absence_calculation_source,
          attendance_status,
          latest_scanned_at,
          source_updated_at
        )
        SELECT
          candidate.school_year_id,
          NULL::uuid,
          candidate.student_id,
          candidate.name,
          candidate.year_level,
          candidate.college,
          candidate.program,
          candidate.institution,
          candidate.college_key,
          candidate.attended_events,
          candidate.expected_events,
          candidate.total_absences,
          candidate.absence_calculation_source,
          candidate.attendance_status,
          candidate.latest_scanned_at,
          candidate.source_updated_at
        FROM candidates candidate
        WHERE NOT EXISTS (
          SELECT 1
          FROM attendance_final_results existing
          WHERE existing.import_id IS NULL
            AND existing.school_year_id IS NOT DISTINCT FROM candidate.school_year_id
            AND ${scopedAttendanceStudentKeySql("existing.student_id", "existing.school_year_id")} = ${scopedAttendanceStudentKeySql("candidate.student_id", "candidate.school_year_id")}
        )
        RETURNING id
      ), deleted AS (
        DELETE FROM attendance_final_results AS existing
        WHERE ($1::uuid IS NULL OR existing.school_year_id = $1::uuid)
          ${masterlistRefreshFilter("existing", batchParam)}
          AND (
            existing.import_id IS NOT NULL
            OR NOT EXISTS (
              SELECT 1
              FROM candidates candidate
              WHERE existing.school_year_id IS NOT DISTINCT FROM candidate.school_year_id
                AND ${scopedAttendanceStudentKeySql("existing.student_id", "existing.school_year_id")} = ${scopedAttendanceStudentKeySql("candidate.student_id", "candidate.school_year_id")}
            )
          )
        RETURNING existing.id
      )
      SELECT
        (SELECT COUNT(*)::INT FROM updated) AS updated_count,
        (SELECT COUNT(*)::INT FROM inserted) AS inserted_count,
        (SELECT COUNT(*)::INT FROM deleted) AS deleted_count
    `,
    [schoolYearId, ZERO_ATTENDANCE_REMARK, ...(batch ? [batch] : [])],
  );

  if (batch) return [];

  return readRefreshedAttendanceFinalResultsWithClient(client, schoolYearId, options.logConsistencyViolation !== false);
}

// Read the same response after a checkpointed refresh without running the
// school-year write query again.
export async function readRefreshedAttendanceFinalResultsWithClient(
  client: PoolClient,
  schoolYearId: string | null,
  logConsistencyViolation = true,
) {
  const currentResult = await client.query<AttendanceFinalResultRecord>(
    `
      SELECT *
      FROM attendance_final_results afr
      WHERE ($1::uuid IS NULL OR afr.school_year_id = $1::uuid)
        AND afr.import_id IS NULL
        AND ${getAttendanceFinalResultVisibilitySql("afr")}
      ORDER BY LOWER(TRIM(afr.student_id)), afr.created_at
    `,
    [schoolYearId],
  );

  const violations = await assertExpectedEventConsistencyWithClient(
    client,
    "attendance_final_results",
    schoolYearId,
    undefined,
    logConsistencyViolation,
  );
  return attachExpectedEventConsistencyWarnings(currentResult.rows, violations, "attendance_final_results");
}
export async function refreshPenaltyResultsForSchoolYearWithClient(
  client: PoolClient,
  schoolYearId?: string,
  _calculationScopeKey?: string,
  masterlistStudentKeys?: string[],
) {
  if (masterlistStudentKeys && !schoolYearId) throw createValidationError("Batched penalties require a school year.");
  const batchParams = masterlistStudentKeys ? [schoolYearId, masterlistStudentKeys] : [];
  const batchScope = masterlistStudentKeys ? "pr.school_year_id = $1::uuid AND public.masterlist_student_number_key(pr.student_id) = ANY($2::text[]) AND " : "";
  const visibleFinalResultSql = getAttendanceFinalResultVisibilitySql("afr");
  const result = await client.query<PenaltyResultRecord>(
    `
      WITH visible_final_results AS (
        SELECT DISTINCT ON (
          afr.school_year_id,
          LOWER(TRIM(afr.student_id))
        )
          afr.*
        FROM attendance_final_results afr
        WHERE ($1::uuid IS NULL OR afr.school_year_id = $1::uuid)
          ${masterlistRefreshFilter("afr", masterlistStudentKeys ? "$2" : undefined)}
          AND afr.total_absences > 0
          AND afr.college_key IS NOT NULL
          AND ${visibleFinalResultSql}
        ORDER BY
          afr.school_year_id,
          LOWER(TRIM(afr.student_id)),
          (afr.import_id IS NULL) DESC,
          afr.source_updated_at DESC NULLS LAST,
          afr.latest_scanned_at DESC NULLS LAST,
          afr.updated_at DESC,
          afr.created_at DESC,
          afr.id DESC
      ), totals AS (
        SELECT
          afr.school_year_id,
          afr.student_id,
          afr.name,
          afr.total_absences::INT AS no_of_absences,
          penalty.id AS penalty_id,
          COALESCE(penalty.prescribed_penalty, 'No prescribed penalty configured.') AS prescribed_penalty,
          'attendance_final_results'::TEXT AS source_table,
          afr.id AS source_record_id
        FROM visible_final_results afr
        LEFT JOIN LATERAL (
          SELECT id, prescribed_penalty
          FROM penalties
          WHERE no_of_absences <= afr.total_absences
          ORDER BY no_of_absences DESC, id DESC
          LIMIT 1
        ) penalty ON afr.total_absences > 0 AND afr.college_key IS NOT NULL
      )
      INSERT INTO penalty_results (
        school_year_id,
        student_id,
        name,
        no_of_absences,
        penalty_id,
        prescribed_penalty,
        status,
        source_table,
        source_record_id
      )
      SELECT
        school_year_id,
        student_id,
        name,
        no_of_absences,
        penalty_id,
        prescribed_penalty,
        'unpaid',
        source_table,
        source_record_id
      FROM totals
      ON CONFLICT (school_year_id, (LOWER(TRIM(student_id))))
      DO UPDATE SET
        name = EXCLUDED.name,
        no_of_absences = EXCLUDED.no_of_absences,
        penalty_id = EXCLUDED.penalty_id,
        prescribed_penalty = EXCLUDED.prescribed_penalty,
        source_table = EXCLUDED.source_table,
        source_record_id = EXCLUDED.source_record_id,
        updated_at = NOW()
      WHERE (
        penalty_results.student_id,
        penalty_results.name,
        penalty_results.no_of_absences,
        penalty_results.penalty_id,
        penalty_results.prescribed_penalty,
        penalty_results.source_table,
        penalty_results.source_record_id
      ) IS DISTINCT FROM (
        EXCLUDED.student_id,
        EXCLUDED.name,
        EXCLUDED.no_of_absences,
        EXCLUDED.penalty_id,
        EXCLUDED.prescribed_penalty,
        EXCLUDED.source_table,
        EXCLUDED.source_record_id
      )
      RETURNING *
    `,
    [schoolYearId ?? null, ...(masterlistStudentKeys ? [masterlistStudentKeys] : [])],
  );

  await client.query(
    `
      DELETE FROM penalty_results pr
      WHERE ${batchScope}NOT EXISTS (
        SELECT 1
        FROM attendance_final_results afr
        WHERE afr.school_year_id IS NOT DISTINCT FROM pr.school_year_id
          AND LOWER(TRIM(afr.student_id)) = LOWER(TRIM(pr.student_id))
          AND afr.total_absences > 0
          AND afr.college_key IS NOT NULL
          AND ${visibleFinalResultSql}
      )
    `,
    batchParams,
  );

  const unresolved = await client.query<{
    id: string;
    school_year_id: string | null;
    student_id: string;
    source_table: string | null;
  }>(
    `
      SELECT
        pr.id,
        pr.school_year_id,
        pr.student_id,
        pr.source_table
      FROM penalty_results pr
      WHERE ${batchScope}NOT EXISTS (
        SELECT 1
        FROM attendance_final_results afr
        WHERE afr.school_year_id IS NOT DISTINCT FROM pr.school_year_id
          AND LOWER(TRIM(afr.student_id)) = LOWER(TRIM(pr.student_id))
          AND afr.total_absences > 0
          AND afr.college_key IS NOT NULL
          AND ${visibleFinalResultSql}
      )
      ORDER BY pr.updated_at DESC, pr.id
      LIMIT 10
    `,
    batchParams,
  );

  if (unresolved.rows.length) {
    const sample = unresolved.rows
      .map(
        (row) =>
          `${row.student_id} [${row.school_year_id ?? "NULL"}] ${row.source_table ?? "unknown"}`,
      )
      .join(", ");

    throw new Error(
      `Penalty result reconciliation invariant failed: penalty result(s) have no visible backing final result. ${sample}`,
    );
  }

  return result.rows;
}

export async function refreshAttendanceFinalResults(
  options: Pick<AttendanceFinalResultsFilter, "schoolYearId" | "importId"> = {},
) {
  return withTransaction(async (client) => {
    await lockManualAttendanceTransaction(client);
    const rows = await refreshAttendanceFinalResultsWithClient(client, options);
    await refreshPenaltyResultsForSchoolYearWithClient(
      client,
      options.schoolYearId,
    );
    return rows;
  });
}

const ATTENDANCE_FINAL_RESULT_PROFILE_FIELDS = new Set<AttendanceFinalResultProfileField>([
  "studentId",
  "name",
  "yearLevel",
  "college",
  "program",
  "institution",
]);

function parseAttendanceFinalResultProfileFields(value: unknown) {
  const values = Array.isArray(value) ? value : String(value ?? "").split(",");
  const requested = values.map((item) => cleanText(item)).filter(Boolean);
  const invalidFields = requested.filter(
    (field) =>
      !ATTENDANCE_FINAL_RESULT_PROFILE_FIELDS.has(
        field as AttendanceFinalResultProfileField,
      ),
  );

  if (invalidFields.length) {
    throw createValidationError(
      `Unsupported student detail field${invalidFields.length === 1 ? "" : "s"}: ${invalidFields.join(", ")}.`,
    );
  }

  return Array.from(
    new Set(requested as AttendanceFinalResultProfileField[]),
  );
}

export type AttendanceFinalResultProfileProgress = {
  percent: number;
  message: string;
};

// A profile/ID merge can affect every attendance result in its school years.
// Queue behind the same lock as approvals instead of repeatedly failing with
// the default five-second transaction lock timeout. PostgreSQL manages the queue.
async function lockAttendanceProfileTransaction(client: PoolClient) {
  const configured = Number(process.env.ATTENDANCE_PROFILE_LOCK_WAIT_MS ?? 600000);
  const waitMs = Number.isFinite(configured)
    ? Math.min(1800000, Math.max(1000, Math.floor(configured))) : 600000;
  await client.query("SELECT set_config('application_name','penalyze: attendance profile update',true)");
  await client.query("SELECT set_config('statement_timeout',$1,true), set_config('lock_timeout',$1,true)", [`${waitMs}ms`]);
  if (!(await tryLockAttendanceAbsenceSync(client))) {
    const holders = await listAttendanceAbsenceSyncLockHolders(client);
    console.info("Attendance profile update waiting for lock:", holders);
    try {
      await lockAttendanceAbsenceSync(client);
    } catch (error) {
      const code = (error as { code?: string })?.code;
      if (code === "55P03" || code === "57014") {
        // Avoid restarting the entire lock wait through withTransaction retries.
        throw createValidationError("Attendance recalculation is still running after the lock wait limit. No profile changes were saved. Check the active attendance operation before retrying.", 409);
      }
      throw error;
    }
  }
  await client.query("SELECT set_config('statement_timeout','180000ms',true), set_config('lock_timeout','60000ms',true)");
}

export async function updateAttendanceFinalResultProfile(
  id: string,
  input: RawImportRow,
  onProgress?: (progress: AttendanceFinalResultProfileProgress) => void,
  isDisconnected?: () => boolean,
): Promise<AttendanceFinalResultProfileUpdateResult> {
  const updatedFields = parseAttendanceFinalResultProfileFields(input.fields);

  if (!updatedFields.length) {
    throw createValidationError("Choose at least one student detail to update.");
  }

  const fieldSet = new Set(updatedFields);

  const emit = (percent: number, message: string) => onProgress?.({ percent, message });
  const result = await withTransaction(async (client) => {
    // Use the same transaction lock as the attendance refresh and event-update
    // paths. A merge must not race a recalculation or another student-ID edit.
    emit(5, "Waiting for attendance recalculation access. Your save will continue when the database lock is available.");
    if (isDisconnected?.()) throw createValidationError("Profile save disconnected before it started. No changes were saved.", 409);
    await lockAttendanceProfileTransaction(client);
    if (isDisconnected?.()) throw createValidationError("Profile save disconnected before it started. No changes were saved.", 409);
    emit(15, "Database lock acquired. Checking student identities and affected school years.");

    const finalResultQuery = await client.query<AttendanceFinalResultRecord>(
      `
        SELECT *
        FROM attendance_final_results
        WHERE id = $1
        LIMIT 1
        FOR UPDATE
      `,
      [id],
    );
    const finalResult = finalResultQuery.rows[0];

    if (!finalResult) {
      throw createValidationError("Final attendance result not found.", 404);
    }

    const originalStudentId = cleanText(finalResult.student_id);
    const targetStudentId = fieldSet.has("studentId")
      ? cleanText(input.studentId ?? input.student_id)
      : originalStudentId;

    if (!targetStudentId) {
      throw createValidationError("Student ID is required.");
    }

    const normalizedIdChanged =
      targetStudentId.toLowerCase() !== originalStudentId.toLowerCase();

    // Lock both identities in deterministic row order. The destination student
    // is canonical if it already exists; the source must not replace it.
    const studentsQuery = await client.query<{
      id: string;
      student_id: string;
      name: string;
      year_level: string | null;
      college: string | null;
      program: string | null;
      institution: string | null;
    }>(
      `
        SELECT id, student_id, name, year_level, college, program, institution
        FROM students
        WHERE LOWER(TRIM(student_id)) IN (LOWER(TRIM($1)), LOWER(TRIM($2)))
        ORDER BY id
        FOR UPDATE
      `,
      [originalStudentId, targetStudentId],
    );
    const existingStudent = studentsQuery.rows.find(
      (student) => student.student_id.trim().toLowerCase() === originalStudentId.toLowerCase(),
    ) ?? null;
    const targetStudent = normalizedIdChanged
      ? studentsQuery.rows.find(
          (student) => student.student_id.trim().toLowerCase() === targetStudentId.toLowerCase(),
        ) ?? null
      : null;

    // A destination ID may have attendance evidence but no students row.
    // Prefer its existing profile over the source profile when merging.
    const targetSourceProfileQuery = normalizedIdChanged && !targetStudent
      ? await client.query<{
          name: string;
          year_level: string | null;
          college: string | null;
          program: string | null;
          institution: string | null;
        }>(
          `
            SELECT name, year_level, college, program, institution
            FROM (
              SELECT student_id, school_year_id, name, year_level, college,
                     program, institution, updated_at, 0 AS priority
              FROM attendance_final_results
              WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1))
              UNION ALL
              SELECT student_id, school_year_id, name, year_level, college,
                     program, institution, updated_at, 1 AS priority
              FROM attendance_records
              WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1)) AND deleted_at IS NULL
              UNION ALL
              SELECT student_id, school_year_id, name, year_level, college,
                     program, institution, updated_at, 2 AS priority
              FROM manual_attendance_records
              WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1))
            ) destination_profile
            ORDER BY (school_year_id IS NOT DISTINCT FROM $2::uuid) DESC,
                     priority ASC, updated_at DESC
            LIMIT 1
          `,
          [targetStudentId, finalResult.school_year_id],
        )
      : null;
    const targetSourceProfile = targetSourceProfileQuery?.rows[0] ?? null;
    const destinationProfile = targetStudent ?? targetSourceProfile;

    // The destination might exist only in imported/manual records (without a
    // row in students). That is still a merge, not an unused-ID correction.
    const destinationExistsQuery = normalizedIdChanged
      ? await client.query<{ exists: boolean }>(
          `
            SELECT EXISTS (
              SELECT 1 FROM students WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1))
              UNION ALL
              SELECT 1 FROM attendance_records WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1))
              UNION ALL
              SELECT 1 FROM manual_attendance_records WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1))
              UNION ALL
              SELECT 1 FROM attendance_requests WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1))
              UNION ALL
              SELECT 1 FROM attendance_final_results WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1))
              UNION ALL
              SELECT 1 FROM calculation_results WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1))
              UNION ALL
              SELECT 1 FROM penalty_results WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1))
              UNION ALL
              SELECT 1 FROM fines WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1))
              UNION ALL
              SELECT 1 FROM attendance_student_event_overrides WHERE ${attendanceStudentKeySql("student_key")} = ${attendanceStudentKeySql("$1::text")}
            ) AS exists
          `,
          [targetStudentId],
        )
      : null;
    const mergedIntoExistingStudent = destinationExistsQuery?.rows[0]?.exists ?? false;

    const targetName = fieldSet.has("name")
      ? cleanText(input.name)
      : cleanText(destinationProfile?.name) || cleanText(existingStudent?.name) || cleanText(finalResult.name);

    if (!targetName) {
      throw createValidationError("Name is required.");
    }

    const affectedSchoolYearsQuery = await client.query<{ school_year_id: string | null }>(
      `
        SELECT DISTINCT school_year_id
        FROM (
          SELECT school_year_id FROM attendance_records
          WHERE LOWER(TRIM(student_id)) IN (LOWER(TRIM($1)), LOWER(TRIM($2)))
            AND deleted_at IS NULL
          UNION ALL
          SELECT school_year_id FROM manual_attendance_records
          WHERE LOWER(TRIM(student_id)) IN (LOWER(TRIM($1)), LOWER(TRIM($2)))
          UNION ALL
          SELECT school_year_id FROM attendance_final_results
          WHERE LOWER(TRIM(student_id)) IN (LOWER(TRIM($1)), LOWER(TRIM($2)))
          UNION ALL
          SELECT school_year_id FROM attendance_student_event_overrides
          WHERE ${attendanceStudentKeySql("student_key")} IN (${attendanceStudentKeySql("$1::text")}, ${attendanceStudentKeySql("$2::text")})
        ) scoped_years
      `,
      [originalStudentId, targetStudentId],
    );
    const affectedSchoolYearIds = affectedSchoolYearsQuery.rows.map(
      (row) => row.school_year_id,
    );

    const canonicalStudent = targetStudent ?? existingStudent;
    const adoptDestinationProfile = normalizedIdChanged && !targetStudent && !!targetSourceProfile;
    const profileValues = {
      name: targetName,
      yearLevel: fieldSet.has("yearLevel")
        ? cleanText(input.yearLevel ?? input.year_level)
        : cleanText(destinationProfile?.year_level ?? canonicalStudent?.year_level ?? finalResult.year_level),
      college: fieldSet.has("college")
        ? cleanText(input.college)
        : cleanText(destinationProfile?.college ?? canonicalStudent?.college ?? finalResult.college),
      program: fieldSet.has("program")
        ? cleanText(input.program)
        : cleanText(destinationProfile?.program ?? canonicalStudent?.program ?? finalResult.program),
      institution: fieldSet.has("institution")
        ? cleanText(input.institution)
        : cleanText(destinationProfile?.institution ?? canonicalStudent?.institution ?? finalResult.institution),
    };

    const allowProfile = !isPlaceholderStudentNumber(targetStudentId) && !(await client.query<{blocked:boolean}>(`SELECT public.is_masterlist_school_year($1::uuid) AND EXISTS (
      SELECT 1 FROM attendance_records a WHERE a.school_year_id=$1 AND public.masterlist_student_number_key(a.student_id)=public.masterlist_student_number_key($2) AND a.masterlist_status='unmatched' AND ${getAttendanceRecordVisibilitySql("a")} AND LOWER(TRIM(a.name))=LOWER(TRIM($3))
      UNION ALL SELECT 1 FROM manual_attendance_records a WHERE a.school_year_id=$1 AND public.masterlist_student_number_key(a.student_id)=public.masterlist_student_number_key($2) AND a.masterlist_status='unmatched' AND LOWER(TRIM(a.name))=LOWER(TRIM($3))
    ) AND NOT EXISTS (SELECT 1 FROM student_masterlist m WHERE m.school_year_id=$1 AND m.student_number_key=public.masterlist_student_number_key($2) AND LOWER(TRIM(m.full_name))=LOWER(TRIM($3))) AS blocked`,[finalResult.school_year_id,targetStudentId,profileValues.name])).rows[0]?.blocked;
    emit(30, "Saving the canonical student profile.");
    if (allowProfile && canonicalStudent) {
      await client.query(
        `
          UPDATE students
          SET
            student_id = CASE WHEN $8::BOOLEAN THEN $2 ELSE student_id END,
            name = CASE WHEN $9::BOOLEAN THEN $3 ELSE name END,
            year_level = CASE WHEN $10::BOOLEAN THEN NULLIF($4, '') ELSE year_level END,
            college = CASE WHEN $11::BOOLEAN THEN NULLIF($5, '') ELSE college END,
            program = CASE WHEN $12::BOOLEAN THEN NULLIF($6, '') ELSE program END,
            institution = CASE WHEN $13::BOOLEAN THEN NULLIF($7, '') ELSE institution END,
            updated_at = NOW()
          WHERE id = $1
        `,
        [
          canonicalStudent.id,
          targetStudentId,
          profileValues.name,
          profileValues.yearLevel,
          profileValues.college,
          profileValues.program,
          profileValues.institution,
          fieldSet.has("studentId") && !targetStudent,
          fieldSet.has("name") || (adoptDestinationProfile && !!cleanText(targetSourceProfile?.name)),
          fieldSet.has("yearLevel") || (adoptDestinationProfile && !!cleanText(targetSourceProfile?.year_level)),
          fieldSet.has("college") || (adoptDestinationProfile && !!cleanText(targetSourceProfile?.college)),
          fieldSet.has("program") || (adoptDestinationProfile && !!cleanText(targetSourceProfile?.program)),
          fieldSet.has("institution") || (adoptDestinationProfile && !!cleanText(targetSourceProfile?.institution)),
        ],
      );

      if (targetStudent && existingStudent && targetStudent.id !== existingStudent.id) {
        // Both students have their own UUID. Preserve the destination row,
        // then remove the source identity after its records have been merged.
        await client.query(`DELETE FROM students WHERE id = $1`, [existingStudent.id]);
      }
    } else if (allowProfile) {
      await client.query(
        `
          INSERT INTO students (
            student_id, name, year_level, college, program, institution
          )
          VALUES ($1, $2, NULLIF($3, ''), NULLIF($4, ''), NULLIF($5, ''), NULLIF($6, ''))
        `,
        [
          targetStudentId,
          profileValues.name,
          profileValues.yearLevel,
          profileValues.college,
          profileValues.program,
          profileValues.institution,
        ],
      );
    }

    const sourceProfileFieldsChanged =
      fieldSet.has("name") ||
      fieldSet.has("yearLevel") ||
      fieldSet.has("college") ||
      fieldSet.has("program") ||
      fieldSet.has("institution");

    if (sourceProfileFieldsChanged) {
      const sourceProfileParams = [
        originalStudentId,
        fieldSet.has("name"),
        profileValues.name,
        fieldSet.has("yearLevel"),
        profileValues.yearLevel,
        fieldSet.has("college"),
        profileValues.college,
        fieldSet.has("program"),
        profileValues.program,
        fieldSet.has("institution"),
        profileValues.institution,
        targetStudentId,
      ];
      const sourceProfileSetSql = `
        name = CASE WHEN $2::BOOLEAN THEN $3 ELSE name END,
        year_level = CASE WHEN $4::BOOLEAN THEN NULLIF($5, '') ELSE year_level END,
        college = CASE WHEN $6::BOOLEAN THEN NULLIF($7, '') ELSE college END,
        program = CASE WHEN $8::BOOLEAN THEN NULLIF($9, '') ELSE program END,
        institution = CASE WHEN $10::BOOLEAN THEN NULLIF($11, '') ELSE institution END,
        updated_at = NOW()
      `;

      // Only explicitly edited profile fields change. Do not alter event IDs,
      // attendance counts, scan times, remarks, or imported file provenance.
      for (const table of ["attendance_records", "manual_attendance_records"]) {
        await client.query(
          `
            UPDATE ${table}
            SET ${sourceProfileSetSql}
            WHERE (LOWER(TRIM(student_id)) = LOWER(TRIM($1))
               OR LOWER(TRIM(student_id)) = LOWER(TRIM($12)))
            ${table === "attendance_records" ? "AND deleted_at IS NULL" : ""}
          `,
          sourceProfileParams,
        );
      }
    }

    emit(45, "Updating selected profile fields and merging student IDs if needed.");
    if (normalizedIdChanged) {
      const collidingRecords = await client.query<{ keep_id: string; drop_id: string }>(
        `
          SELECT
            CASE WHEN d.deleted_at IS NOT NULL AND s.deleted_at IS NULL THEN s.id ELSE d.id END AS keep_id,
            CASE WHEN d.deleted_at IS NOT NULL AND s.deleted_at IS NULL THEN d.id ELSE s.id END AS drop_id
          FROM attendance_records s
          JOIN attendance_records d
            ON d.event_id = s.event_id AND d.id <> s.id
           AND LOWER(TRIM(d.student_id)) = LOWER(TRIM($1))
          WHERE LOWER(TRIM(s.student_id)) = LOWER(TRIM($2)) AND s.event_id IS NOT NULL
        `,
        [targetStudentId, originalStudentId],
      );
      if (collidingRecords.rows.length) {
        const keepIds = collidingRecords.rows.map((row) => row.keep_id);
        const dropIds = collidingRecords.rows.map((row) => row.drop_id);
        await client.query(
          `
            UPDATE fines SET attendance_record_id = p.keep_id, updated_at = NOW()
            FROM unnest($1::uuid[], $2::uuid[]) AS p(keep_id, drop_id)
            WHERE fines.attendance_record_id = p.drop_id
          `,
          [keepIds, dropIds],
        );
        await client.query(
          `DELETE FROM attendance_records WHERE id = ANY($1::uuid[])`,
          [dropIds],
        );
      }

      // These are the original evidence and transaction rows. Preserve every
      // non-conflicting source row and its primary key, paid fine record, and
      // separately submitted correction request.
      for (const table of [
        "attendance_records",
        "manual_attendance_records",
        "attendance_requests",
        "fines",
      ]) {
        await client.query(
          `
            UPDATE ${table}
            SET student_id = $1
            WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($2))
          `,
          [targetStudentId, originalStudentId],
        );
      }

      // Derived tables have unique student/school-year/scope indexes. Retain
      // the destination row on overlap and rekey source-only rows, then
      // recalculate the consolidated figures from all merged evidence.
      for (const { table, scope } of [
        {
          table: "attendance_final_results",
          scope: "destination.school_year_id IS NOT DISTINCT FROM source.school_year_id AND destination.import_id IS NOT DISTINCT FROM source.import_id",
        },
        {
          table: "calculation_results",
          scope: "destination.school_year_id IS NOT DISTINCT FROM source.school_year_id AND destination.calculation_scope_key = source.calculation_scope_key",
        },
      ]) {
        await client.query(
          `
            DELETE FROM ${table} AS source
            WHERE LOWER(TRIM(source.student_id)) = LOWER(TRIM($2))
              AND EXISTS (
                SELECT 1 FROM ${table} AS destination
                WHERE LOWER(TRIM(destination.student_id)) = LOWER(TRIM($1))
                  AND ${scope}
                  AND destination.id <> source.id
              )
          `,
          [targetStudentId, originalStudentId],
        );
        await client.query(
          `
            UPDATE ${table}
            SET student_id = $1
            WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($2))
          `,
          [targetStudentId, originalStudentId],
        );
      }

      // Penalty statuses are not derived. Never reset a paid or waived result
      // to unpaid when two student identities collide for the same year.
      await client.query(
        `
          UPDATE penalty_results AS destination
          SET status = CASE
            WHEN destination.status = 'paid' OR source.status = 'paid' THEN 'paid'
            WHEN destination.status = 'waived' OR source.status = 'waived' THEN 'waived'
            ELSE destination.status
          END,
          updated_at = NOW()
          FROM penalty_results AS source
          WHERE LOWER(TRIM(destination.student_id)) = LOWER(TRIM($1))
            AND LOWER(TRIM(source.student_id)) = LOWER(TRIM($2))
            AND destination.school_year_id IS NOT DISTINCT FROM source.school_year_id
            AND destination.id <> source.id
        `,
        [targetStudentId, originalStudentId],
      );
      await client.query(
        `
          DELETE FROM penalty_results AS source
          WHERE LOWER(TRIM(source.student_id)) = LOWER(TRIM($2))
            AND EXISTS (
              SELECT 1 FROM penalty_results AS destination
              WHERE LOWER(TRIM(destination.student_id)) = LOWER(TRIM($1))
                AND destination.school_year_id IS NOT DISTINCT FROM source.school_year_id
                AND destination.id <> source.id
            )
        `,
        [targetStudentId, originalStudentId],
      );
      await client.query(
        `
          UPDATE penalty_results
          SET student_id = $1
          WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($2))
        `,
        [targetStudentId, originalStudentId],
      );

      // Existing destination corrections win when both identifiers have an
      // explicit adjustment for the same event. All non-conflicting source
      // corrections move to the destination key, then the old key is removed.
      await client.query(
        `
          INSERT INTO attendance_student_event_overrides (
            school_year_id, student_key, event_id, attended, updated_by,
            created_at, updated_at
          )
          SELECT DISTINCT ON (school_year_id,event_id) school_year_id, ${attendanceStudentKeySql("$1::text")}, event_id, attended,
                 updated_by, created_at, updated_at
          FROM attendance_student_event_overrides
          WHERE ${attendanceStudentKeySql("student_key")} = ${attendanceStudentKeySql("$2::text")}
            AND ${attendanceStudentKeySql("$1::text")} <> ${attendanceStudentKeySql("$2::text")}
          ORDER BY school_year_id,event_id,updated_at DESC,id DESC
          ON CONFLICT (school_year_id, student_key, event_id) DO UPDATE
            SET attended=EXCLUDED.attended,updated_by=EXCLUDED.updated_by,updated_at=EXCLUDED.updated_at
            WHERE attendance_student_event_overrides.updated_at < EXCLUDED.updated_at
        `,
        [targetStudentId, originalStudentId],
      );
      await client.query(
        `
          DELETE FROM attendance_student_event_overrides
          WHERE ${attendanceStudentKeySql("student_key")} = ${attendanceStudentKeySql("$1::text")}
            AND ${attendanceStudentKeySql("$1::text")} <> ${attendanceStudentKeySql("$2::text")}
        `,
        [originalStudentId,targetStudentId],
      );
    } else if (targetStudentId !== originalStudentId) {
      // Only the capitalization changed: normalize stored ID copies without
      // merging rows or touching the already-normalized correction keys.
      for (const table of [
        "attendance_records",
        "manual_attendance_records",
        "attendance_requests",
        "attendance_final_results",
        "calculation_results",
        "penalty_results",
        "fines",
      ]) {
        await client.query(
          `UPDATE ${table}
           SET student_id = $1
           WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($2))`,
          [targetStudentId, originalStudentId],
        );
      }
    }

    if (!affectedSchoolYearIds.length) {
      affectedSchoolYearIds.push(finalResult.school_year_id);
    }

    await refreshDerivedAttendanceResultsForSchoolYearsWithClient(
      client,
      affectedSchoolYearIds,
      ({ stage, scopeIndex, scopeTotal }) => {
        const phase = { refreshing_final_results: 0, refreshing_calculations: 1, refreshing_penalties: 2 }[stage];
        const label = { refreshing_final_results: "Rebuilding final attendance results", refreshing_calculations: "Refreshing calculations", refreshing_penalties: "Refreshing penalties" }[stage];
        emit(55 + Math.floor(36 * ((scopeIndex - 1) * 3 + phase) / (scopeTotal * 3)), `${label} (school year ${scopeIndex}/${scopeTotal}).`);
      },
    );

    // The source final-result row can legitimately disappear when its scope
    // collides with the destination. Return the merged result by canonical ID.
    const refreshedResultQuery = await client.query<AttendanceFinalResultRecord>(
      `
        SELECT *
        FROM attendance_final_results
        WHERE import_id IS NULL
          AND school_year_id IS NOT DISTINCT FROM $2::uuid
          AND LOWER(TRIM(student_id)) = LOWER(TRIM($3))
        ORDER BY (id = $1::uuid) DESC, updated_at DESC
        LIMIT 1
      `,
      [id, finalResult.school_year_id, targetStudentId],
    );
    let refreshedResult = refreshedResultQuery.rows[0];

    if (!refreshedResult) {
      const fallbackResultQuery = await client.query<AttendanceFinalResultRecord>(
        `
          SELECT *
          FROM attendance_final_results
          WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1))
          ORDER BY (import_id IS NULL) DESC, updated_at DESC
          LIMIT 1
        `,
        [targetStudentId],
      );
      refreshedResult = fallbackResultQuery.rows[0] ?? finalResult;
    }

    emit(95, "Committing the student profile and recalculated results.");
    return {
      finalResult: refreshedResult,
      updatedFields,
      mergedIntoExistingStudent,
    };
  });
  emit(100, "Student profile saved successfully.");
  return result;
}

export type StudentEventAttendanceProgress = {
  stage:
    | "validating"
    | "waiting_for_lock"
    | "checking_student"
    | "checking_event"
    | "saving_override"
    | "refreshing_final_results"
    | "refreshing_calculations"
    | "refreshing_penalties"
    | "committing"
    | "completed";
  percent: number;
  message: string;
};

export type StudentEventAttendanceChange = {
  eventId: string;
  attended: boolean;
};

function validateStudentEventAttendanceChanges(finalResultId: string, changes: StudentEventAttendanceChange[]) {
  const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (
    !uuidPattern.test(finalResultId) ||
    !Array.isArray(changes) ||
    !changes.length ||
    changes.length > 10000 ||
    changes.some((change) =>
      !change || !uuidPattern.test(change.eventId) || typeof change.attended !== "boolean"
    ) ||
    new Set(changes.map((change) => change.eventId.toLowerCase())).size !== changes.length
  ) {
    throw createValidationError("Select 1 to 10,000 distinct events with an attended or missed status.", 400);
  }
}

export async function writeStudentEventAttendancesWithClient(
  client: PoolClient,
  finalResultId: string,
  changes: StudentEventAttendanceChange[],
  updatedBy?: string,
  onProgress?: (progress: StudentEventAttendanceProgress) => void,
  expectedSchoolYearId?: string,
) {
  validateStudentEventAttendanceChanges(finalResultId, changes);

  const eventIds = changes.map((change) => change.eventId);
  const attendedStatuses = changes.map((change) => change.attended);
  const total = changes.length;
  const label = `${total} event${total === 1 ? "" : "s"}`;
  const emitProgress = (
    stage: StudentEventAttendanceProgress["stage"],
    percent: number,
    message: string,
  ) => onProgress?.({ stage, percent, message });

  emitProgress("checking_student", 20, "Lock acquired. Checking the student's final record and school year.");

  const studentResult = await client.query<{
    school_year_id: string;
    student_id: string;
    college_key: string | null;
  }>(
    `SELECT afr.school_year_id, afr.student_id, afr.college_key
     FROM attendance_final_results afr
     WHERE afr.id = $1::uuid
       AND afr.import_id IS NULL
       AND afr.school_year_id IS NOT NULL
       AND ${getAttendanceFinalResultVisibilitySql("afr")}
     FOR UPDATE OF afr`,
    [finalResultId],
  );
  const student = studentResult.rows[0];
  if (!student || !student.college_key || (expectedSchoolYearId && student.school_year_id !== expectedSchoolYearId)) {
    throw createValidationError("Student's school year or college is not resolved.", 404);
  }

  emitProgress("checking_event", 30, `Checking the college and year-level eligibility of all ${label}.`);
  const eligible = await client.query<{ id: string; name: string }>(
    `WITH ${attendanceEventRosterScopeCteSql("$2", "$1")}
     SELECT event.id, event.name
     FROM attendance_events event
     JOIN event_roster_scope roster
       ON roster.event_id = event.id
      AND roster.school_year_id IS NOT DISTINCT FROM $2::uuid
      AND roster.college_key = $3::text
     WHERE event.id = ANY($1::uuid[])
       AND event.school_year_id IS NOT DISTINCT FROM $2::uuid
       AND ${getEventYearLevelExemptionFilterSql(
         "event.id",
         getResolvedStudentYearLevelKeySql("$4::text", "$2::uuid"),
         "$3::text",
       )}
     GROUP BY event.id, event.name`,
    [eventIds, student.school_year_id, student.college_key, student.student_id],
  );
  const eventNames = new Map(eligible.rows.map((event) => [event.id.toLowerCase(), event.name]));
  const ineligible = changes.find((change) => !eventNames.has(change.eventId.toLowerCase()));
  if (ineligible) {
    throw createValidationError(
      `An event (${ineligible.eventId}) is not expected for this student's college and year level. No changes were saved.`,
      409,
    );
  }

  emitProgress("saving_override", 42, `All ${label} checked. Saving corrections together without modifying uploads.`);
  const saved = await client.query<{ event_id: string }>(
    `WITH updates AS (
       SELECT * FROM UNNEST($3::uuid[], $4::boolean[]) AS requested(event_id, attended)
     ), changed AS (
       UPDATE attendance_student_event_overrides o
       SET attended = updates.attended, updated_by = $5::uuid, updated_at = NOW()
       FROM updates WHERE o.school_year_id = $1::uuid AND o.event_id = updates.event_id
         AND ${attendanceStudentIdsEqualSql("o.student_key", "$2::text")}
         AND o.attended IS DISTINCT FROM updates.attended
       RETURNING o.event_id
     ), inserted AS (
       INSERT INTO attendance_student_event_overrides
         (school_year_id, student_key, event_id, attended, updated_by)
       SELECT $1::uuid, ${attendanceStudentKeySql("$2::text")}, updates.event_id, updates.attended, $5::uuid
       FROM updates WHERE NOT EXISTS (SELECT 1 FROM attendance_student_event_overrides o
         WHERE o.school_year_id = $1::uuid AND o.event_id = updates.event_id
           AND ${attendanceStudentIdsEqualSql("o.student_key", "$2::text")})
       RETURNING event_id
     ) SELECT event_id FROM changed UNION SELECT event_id FROM inserted`,
    [student.school_year_id, student.student_id, eventIds, attendedStatuses, updatedBy ?? null],
  );
  const updatedEventIds = new Set(saved.rows.map((row) => row.event_id.toLowerCase()));

  return {
    schoolYearId: student.school_year_id,
    studentId: student.student_id,
    totalCount: total,
    updatedCount: updatedEventIds.size,
    changes: changes.map((change) => ({
      eventId: change.eventId,
      eventName: eventNames.get(change.eventId.toLowerCase()) ?? "Event",
      attended: change.attended,
      updated: updatedEventIds.has(change.eventId.toLowerCase()),
    })),
  };
}

// Attendance adjustments cannot introduce a new college event: eligibility was
// checked before saving. A removed override can, however, remove the last source
// for an event. In that case refresh all keys in resumable batches.
export async function planStudentEventRefreshKeys(
  client: PoolClient,
  schoolYearId: string,
  studentId: string,
  changes: StudentEventAttendanceChange[],
): Promise<string[] | null> {
  const scope = await client.query<{ active: boolean }>(`SELECT ${hasMasterlistScopeSql("$1::uuid")} AS active`, [schoolYearId]);
  if (!scope.rows[0]?.active) return null;
  const removed = changes.filter(change => !change.attended).map(change => change.eventId);
  if (removed.length) {
    const { rows } = await client.query<{ unchanged: boolean }>(`
      WITH ${attendanceEventRosterScopeCteSql("$1", "$3")}
      SELECT NOT EXISTS (
        SELECT 1 FROM unnest($3::uuid[]) AS removed(event_id)
        WHERE NOT EXISTS (
          SELECT 1 FROM event_roster_scope roster
          JOIN student_masterlist ml ON ml.school_year_id = $1::uuid
            AND ml.student_number_key = public.masterlist_student_number_key($2::text)
          WHERE roster.event_id = removed.event_id AND roster.college_key = ${getCanonicalCollegeKeySql("ml", "ml")}
        )
      ) AS unchanged`, [schoolYearId, studentId, removed]);
    if (!rows[0]?.unchanged) return prepareMasterlistDerivedRefresh(client, schoolYearId, false);
  }
  return planScopedStudentRefreshKeys(client, schoolYearId, [studentId]);
}

// Request approvals cannot introduce a new college event (requestable events are
// validated before approval), so only the approved students' derived rows change.
export async function planScopedStudentRefreshKeys(
  client: PoolClient,
  schoolYearId: string,
  studentIds: string[],
): Promise<string[] | null> {
  if (!(await isMasterlistDerivedRefreshScope(client, schoolYearId))) return null;
  const attendanceKeys = [...new Set(studentIds.map(normalizeAttendanceStudentKey).filter(Boolean))];
  if (!attendanceKeys.length) return null;
  // The batched refresh queries use the indexed, uppercase masterlist key.
  // Translate from the attendance key explicitly using the SQL implementation.
  const { rows } = await client.query<{ student_key: string }>(`
    SELECT DISTINCT public.masterlist_student_number_key(student_id) AS student_key
    FROM unnest($1::text[]) AS requested(student_id)
    WHERE public.masterlist_student_number_key(student_id) <> ''
    ORDER BY student_key`, [[...new Set([...studentIds, ...attendanceKeys])]]);
  return rows.length ? rows.map((row) => row.student_key) : null;
}

export async function isMasterlistDerivedRefreshScope(client: PoolClient, schoolYearId: string) {
  const { rows } = await client.query<{ active: boolean }>(`SELECT ${hasMasterlistScopeSql("$1::uuid")} AS active`, [schoolYearId]);
  return rows[0]?.active === true;
}

export async function setStudentEventAttendances(
  finalResultId: string,
  changes: StudentEventAttendanceChange[],
  updatedBy?: string,
  onProgress?: (progress: StudentEventAttendanceProgress) => void,
) {
  const emit = (stage: StudentEventAttendanceProgress["stage"], percent: number, message: string) =>
    onProgress?.({ stage, percent, message });
  validateStudentEventAttendanceChanges(finalResultId, changes);
  emit("validating", 4, "Preparing attendance corrections.");
  const result = await withTransaction(async client => {
    emit("waiting_for_lock", 10, "Waiting for the attendance database lock.");
    await lockManualAttendanceTransaction(client);
    const { schoolYearId, ...saved } = await writeStudentEventAttendancesWithClient(client, finalResultId, changes, updatedBy, onProgress);
    if (saved.updatedCount) {
      await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, [schoolYearId], ({ stage }) => {
        const progress = { refreshing_final_results: 52, refreshing_calculations: 65, refreshing_penalties: 77 };
        emit(stage, progress[stage], `${stage.replace(/_/g, " ")}: recalculating school-year results.`);
      });
    }
    emit("committing", 85, `Committing ${saved.updatedCount} changed event(s).`);
    return saved;
  });
  emit("completed", 88, "Attendance corrections committed. Reloading attendance details.");
  return result;
}

// Administrative repairs share one lock, transaction and derived refresh.
// Skip individual validation failures; database failures roll back the batch.
export async function setStudentEventAttendancesBatch(
  schoolYearId: string,
  entries: { finalResultId: string; changes: StudentEventAttendanceChange[] }[],
  onProgress?: (message: string) => void,
) {
  if (!entries.length) return [];
  if (new Set(entries.map(entry => entry.finalResultId.toLowerCase())).size !== entries.length) {
    throw createValidationError("A student may only appear once in an attendance repair batch.");
  }
  return withTransaction(async client => {
    onProgress?.("Waiting for the attendance database lock for the repair batch…");
    await lockManualAttendanceTransaction(client);
    const active = await client.query<{ id: string }>("SELECT id FROM school_years WHERE is_active ORDER BY starts_at DESC LIMIT 1");
    if (active.rows[0]?.id !== schoolYearId) {
      throw createValidationError("The active school year changed. Restart the repair.", 409);
    }
    type Saved = Awaited<ReturnType<typeof writeStudentEventAttendancesWithClient>>;
    const results: ({ finalResultId: string; saved: Saved; error?: never } | { finalResultId: string; saved?: never; error: string })[] = [];
    for (const [i, entry] of entries.entries()) {
      onProgress?.(`Saving overrides for student ${i + 1}/${entries.length} (${entry.finalResultId})…`);
      // The shared helper's application validation errors occur before its
      // INSERT. SQL errors must propagate to withTransaction for rollback/retry.
      try {
        const saved = await writeStudentEventAttendancesWithClient(client, entry.finalResultId, entry.changes, undefined, undefined, schoolYearId);
        results.push({ finalResultId: entry.finalResultId, saved });
      } catch (error) {
        if (!(error instanceof Error) || !("expose" in error) || error.expose !== true || !("statusCode" in error) || ![400, 404, 409].includes(Number(error.statusCode))) throw error;
        results.push({ finalResultId: entry.finalResultId, error: error.message });
      }
    }
    if (results.some(result => (result.saved?.updatedCount ?? 0) > 0)) {
      await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, [schoolYearId], ({ stage }) =>
        onProgress?.(`${stage.replace(/_/g, " ")} (one refresh for the entire repair batch)…`));
    }
    onProgress?.("Committing the repair batch…");
    return results;
  });
}

export async function setStudentEventAttendance(
  finalResultId: string,
  eventId: string,
  attended: boolean,
  updatedBy?: string,
  onProgress?: (progress: StudentEventAttendanceProgress) => void,
) {
  const result = await setStudentEventAttendances(
    finalResultId,
    [{ eventId, attended }],
    updatedBy,
    onProgress,
  );
  return { studentId: result.studentId, ...result.changes[0] };
}

export async function listFinalAttendanceEventRoster(client: PoolClient, schoolYearId: string) {
  const result = await client.query<{ college: string | null; event_id: string }>(`
    WITH final_scopes AS (
      SELECT DISTINCT afr.college, afr.college_key,
        ${getResolvedStudentYearLevelKeySql("afr.student_id", "afr.school_year_id")} AS year_level_key
      FROM attendance_final_results afr
      WHERE afr.school_year_id=$1 AND afr.import_id IS NULL AND ${getAttendanceFinalResultVisibilitySql("afr")}
    ), roster AS (
          SELECT DISTINCT
            COALESCE(detail_record.event_id, detail_import.event_id) AS event_id,
            ${getCanonicalCollegeKeySql("detail_record", "detail_student")} AS college_key
          FROM attendance_records detail_record
          LEFT JOIN attendance_imports detail_import
            ON detail_import.id = detail_record.import_id
           AND detail_import.deleted_at IS NULL
          LEFT JOIN students detail_student
            ON ${scopedAttendanceStudentKeySql("detail_student.student_id", "detail_record.school_year_id")} = ${scopedAttendanceStudentKeySql("detail_record.student_id", "detail_record.school_year_id")}
          WHERE ${getAttendanceRecordVisibilitySql("detail_record")} AND ${resolvedAttendanceSourceSql("detail_record")}
            AND detail_record.school_year_id = $1
            AND COALESCE(detail_record.event_id, detail_import.event_id) IS NOT NULL
            AND ${getEventStudentExemptionFilterSql(
              "COALESCE(detail_record.event_id, detail_import.event_id)",
              getResolvedStudentYearLevelKeySql("detail_record.student_id", "detail_record.school_year_id"),
              getCanonicalCollegeKeySql("detail_record", "detail_student"),
            )}

          UNION

          SELECT DISTINCT
            detail_manual.event_id,
            ${getCanonicalCollegeKeySql("detail_manual", "detail_manual_student")} AS college_key
          FROM manual_attendance_records detail_manual
          LEFT JOIN students detail_manual_student
            ON ${scopedAttendanceStudentKeySql("detail_manual_student.student_id", "detail_manual.school_year_id")} = ${scopedAttendanceStudentKeySql("detail_manual.student_id", "detail_manual.school_year_id")}
          WHERE ${resolvedAttendanceSourceSql("detail_manual")} AND detail_manual.school_year_id = $1
            AND detail_manual.event_id IS NOT NULL
            AND COALESCE(detail_manual.attendance_type, 'manual') <> 'zero_attendance'
            AND LOWER(TRIM(COALESCE(detail_manual.remarks, ''))) <> LOWER('${ZERO_ATTENDANCE_REMARK.replace("'", "''")}')
            AND ${getEventStudentExemptionFilterSql(
              "detail_manual.event_id",
              getResolvedStudentYearLevelKeySql("detail_manual.student_id", "detail_manual.school_year_id"),
              getCanonicalCollegeKeySql("detail_manual", "detail_manual_student"),
            )}
    )
    SELECT DISTINCT scope.college, roster.event_id
    FROM final_scopes scope
    JOIN roster ON roster.college_key=scope.college_key
    JOIN attendance_events expected_event ON expected_event.id=roster.event_id
      AND ${getEventYearLevelExemptionFilterSql("roster.event_id", "scope.year_level_key", "scope.college_key")}
  `, [schoolYearId]);
  return result.rows;
}

export async function listAttendanceFinalResults(
  options: AttendanceFinalResultsFilter = {},
  client?: PoolClient,
): Promise<AttendanceFinalResultRecord[]> {
  const clauses: string[] = [getAttendanceFinalResultVisibilitySql("afr")];
  const params: unknown[] = [];
  let schoolYearParam: string | undefined;

  if (options.schoolYearId) {
    params.push(options.schoolYearId);
    schoolYearParam = `$${params.length}`;
    clauses.push(`afr.school_year_id = $${params.length}`);
  }

  if (options.importId) {
    params.push(options.importId);
    clauses.push(`afr.import_id = $${params.length}`);
  }
  if (options.consolidatedOnly) {
    clauses.push("afr.import_id IS NULL");
  }

  if (options.studentId) {
    let studentId = options.studentId;
    if (options.studentProfile && options.schoolYearId) {
      const lookupClient = client ?? await pool.connect();
      try {
        const resolution = await resolveStudentAgainstMasterlist(lookupClient, options.schoolYearId, { studentId, ...options.studentProfile });
        if (resolution.master) studentId = resolution.master.student_number;
        else if (resolution.status === "unmatched") return [];
      } finally { if (!client) lookupClient.release(); }
    }
    params.push(normalizeAttendanceStudentKey(studentId));
    clauses.push(`${attendanceStudentKeySql("afr.student_id")} = $${params.length}::text`);
  }

  if (options.studentKeys !== undefined) {
    params.push(options.studentKeys.map(normalizeAttendanceStudentKey));
    clauses.push(`${attendanceStudentKeySql("afr.student_id")} = ANY($${params.length}::text[])`);
  }

  if (options.college) {
    params.push(options.college);
    clauses.push(
      `LOWER(TRIM(COALESCE(afr.college, ''))) = LOWER(TRIM($${params.length}))`,
    );
  }

  // Reuse the semester roster across all requested students instead of scanning
  // the attendance records once per student in the event-details lateral join.
  let eventRosterParam: string | undefined;
  if (options.includeEventDetails && schoolYearParam && options.eventRosterScope !== undefined) {
    params.push(JSON.stringify(options.eventRosterScope));
    eventRosterParam = `$${params.length}`;
  }

  // Candidate IDs are cheap to enumerate, even for old event references whose
  // school year differs from the source. Page by UUID, not by unstable offset.
  let detailPageCtes = "";
  let detailPageSelect = "";
  let detailPageEventIds: string | undefined;
  if (options.eventDetailsPageSize !== undefined && options.includeEventDetails && schoolYearParam && options.studentId && options.consolidatedOnly && !eventRosterParam && !options.includeMissedEvents) {
    const pageSize = Math.min(25, Math.max(1, Math.floor(options.eventDetailsPageSize)));
    params.push(options.eventDetailsCursor || null);
    const cursorParam = `$${params.length}`;
    params.push(pageSize);
    const sizeParam = `$${params.length}`;
    detailPageCtes = `detail_event_candidates AS MATERIALIZED (
      SELECT COALESCE(ar.event_id, ai.event_id) AS id FROM attendance_records ar
      LEFT JOIN attendance_imports ai ON ai.id=ar.import_id AND ai.deleted_at IS NULL
      WHERE ar.school_year_id=${schoolYearParam}::uuid AND ar.deleted_at IS NULL AND COALESCE(ar.event_id, ai.event_id) IS NOT NULL
      UNION SELECT mar.event_id FROM manual_attendance_records mar WHERE mar.school_year_id=${schoolYearParam}::uuid AND mar.event_id IS NOT NULL
      UNION SELECT correction.event_id FROM attendance_student_event_overrides correction WHERE correction.school_year_id=${schoolYearParam}::uuid AND correction.attended=TRUE
    ), detail_event_window AS MATERIALIZED (
      SELECT id FROM detail_event_candidates WHERE (${cursorParam}::uuid IS NULL OR id>${cursorParam}::uuid) ORDER BY id LIMIT (${sizeParam}::int+1)
    ), detail_event_page AS MATERIALIZED (
      SELECT id FROM detail_event_window ORDER BY id LIMIT ${sizeParam}::int
    ),`;
    detailPageEventIds = "(ARRAY(SELECT id FROM detail_event_page))";
    detailPageSelect = `, JSONB_BUILD_OBJECT(
      'nextCursor', CASE WHEN (SELECT count(*) FROM detail_event_window)>${sizeParam}::int THEN (SELECT id FROM detail_event_page ORDER BY id DESC LIMIT 1) ELSE NULL END,
      'scanned', (SELECT count(*) FROM detail_event_page),
      'total', (SELECT count(*) FROM detail_event_candidates)
    ) AS event_details_page`;
  }

  params.push(options.limit ?? 100);
  const limitPosition = params.length;

  params.push(options.offset ?? 0);
  const offsetPosition = params.length;

  const includeMissedEvents = options.includeMissedEvents === true;
  const includeEventDetails = options.includeEventDetails === true;
  const useScopedRoster = Boolean(includeEventDetails && schoolYearParam && !eventRosterParam);
  const rosterCteSql = includeMissedEvents || useScopedRoster
    ? `WITH ${detailPageCtes} ${schoolYearParam ? attendanceEventRosterScopeCteSql(schoolYearParam, detailPageEventIds) : ATTENDANCE_EVENT_ROSTER_SCOPE_CTE_SQL}`
    : "";
  const missedEventsSelectSql = includeMissedEvents
    ? `, COALESCE(missed.missed_events, '[]'::jsonb) AS missed_events`
    : "";
  const missedEventsJoinSql = includeMissedEvents
    ? `
      LEFT JOIN LATERAL (
        SELECT JSONB_AGG(
          JSONB_BUILD_OBJECT(
            'id', roster.event_id,
            'name', expected_event.name,
            'event_order', expected_event.event_order,
            'event_start_at', expected_event.event_start_at,
            'event_end_at', expected_event.event_end_at
          )
          ORDER BY expected_event.event_order ASC NULLS LAST,
                   COALESCE(expected_event.event_start_at, expected_event.event_end_at) ASC NULLS LAST,
                   expected_event.name ASC
        ) AS missed_events
        FROM event_roster_scope roster
        JOIN attendance_events expected_event ON expected_event.id = roster.event_id
        LEFT JOIN LATERAL (
          SELECT o.* FROM attendance_student_event_overrides o
          WHERE o.school_year_id IS NOT DISTINCT FROM afr.school_year_id
            AND ${attendanceStudentIdsEqualSql("o.student_key", "afr.student_id")}
            AND o.event_id = roster.event_id
          ORDER BY o.updated_at DESC, o.id DESC LIMIT 1
        ) correction ON TRUE
        WHERE roster.school_year_id IS NOT DISTINCT FROM afr.school_year_id
          AND roster.college_key = afr.college_key
          AND ${getEventYearLevelExemptionFilterSql(
            "roster.event_id",
            getResolvedStudentYearLevelKeySql("afr.student_id", "afr.school_year_id"),
            "afr.college_key",
          )}
          AND (
            -- A saved adjustment always wins over the original uploaded/manual row.
            (correction.id IS NOT NULL AND correction.attended = FALSE)
            OR (
              correction.id IS NULL
              AND NOT EXISTS (
                SELECT 1
                FROM attendance_records attended_record
                LEFT JOIN attendance_imports attended_import
                  ON attended_import.id = attended_record.import_id
                 AND attended_import.deleted_at IS NULL
                WHERE ${getAttendanceRecordVisibilitySql("attended_record")} AND ${resolvedAttendanceSourceSql("attended_record")}
                  AND attended_record.school_year_id IS NOT DISTINCT FROM afr.school_year_id
                  AND ${attendanceStudentIdsEqualSql("attended_record.student_id", "afr.student_id")}
                  AND COALESCE(attended_record.event_id, attended_import.event_id) = roster.event_id
              )
              AND NOT EXISTS (
                SELECT 1
                FROM manual_attendance_records attended_manual
                WHERE ${resolvedAttendanceSourceSql("attended_manual")} AND attended_manual.school_year_id IS NOT DISTINCT FROM afr.school_year_id
                  AND ${attendanceStudentIdsEqualSql("attended_manual.student_id", "afr.student_id")}
                  AND attended_manual.event_id = roster.event_id
                  AND COALESCE(attended_manual.attendance_type, 'manual') <> 'zero_attendance'
                  AND LOWER(TRIM(COALESCE(attended_manual.remarks, ''))) <> LOWER('${ZERO_ATTENDANCE_REMARK.replace("'", "''")}')
              )
            )
          )
      ) missed ON TRUE`
    : "";
  const eventDetailsSelectSql = includeEventDetails
    ? `, COALESCE(details.event_details, '[]'::jsonb) AS event_details`
    : "";
  const eventDetailsJoinSql = includeEventDetails
    ? `
      LEFT JOIN LATERAL (
        SELECT JSONB_AGG(
          JSONB_BUILD_OBJECT(
            'id', roster.event_id,
            'name', expected_event.name,
            'event_order', expected_event.event_order,
            'event_start_at', expected_event.event_start_at,
            'event_end_at', expected_event.event_end_at,
            'attended', COALESCE(correction.attended, attended.record_id IS NOT NULL),
            'source', CASE WHEN correction.attended IS TRUE THEN 'Manual' WHEN correction.attended IS FALSE THEN NULL ELSE attended.source END,
            'record_id', CASE WHEN correction.attended IS TRUE THEN correction.id WHEN correction.attended IS FALSE THEN NULL ELSE attended.record_id END,
            'scanned_at', CASE WHEN correction.attended IS TRUE THEN correction.updated_at WHEN correction.attended IS FALSE THEN NULL ELSE attended.scanned_at END,
            'remarks', CASE WHEN correction.attended IS TRUE THEN 'Added by attendance adjustment' WHEN correction.attended IS FALSE THEN NULL ELSE attended.remarks END
          )
          ORDER BY expected_event.event_order ASC NULLS LAST,
                   COALESCE(expected_event.event_start_at, expected_event.event_end_at) ASC NULLS LAST,
                   expected_event.name ASC
        ) AS event_details
        FROM ${eventRosterParam
          ? `(SELECT event_id FROM jsonb_to_recordset(${eventRosterParam}::jsonb)
               AS scope(college_key text, event_id uuid)
             WHERE scope.college_key = afr.college_key)`
          : useScopedRoster
          ? `(SELECT event_id FROM event_roster_scope scope WHERE scope.college_key = afr.college_key)`
          : `(
          SELECT DISTINCT
            COALESCE(detail_record.event_id, detail_import.event_id) AS event_id
          FROM attendance_records detail_record
          LEFT JOIN attendance_imports detail_import
            ON detail_import.id = detail_record.import_id
           AND detail_import.deleted_at IS NULL
          LEFT JOIN students detail_student
            ON ${scopedAttendanceStudentKeySql("detail_student.student_id", "detail_record.school_year_id")} = ${scopedAttendanceStudentKeySql("detail_record.student_id", "detail_record.school_year_id")}
          WHERE ${getAttendanceRecordVisibilitySql("detail_record")} AND ${resolvedAttendanceSourceSql("detail_record")}
            AND detail_record.school_year_id IS NOT DISTINCT FROM afr.school_year_id
            AND COALESCE(detail_record.event_id, detail_import.event_id) IS NOT NULL
            AND ${getCanonicalCollegeKeySql("detail_record", "detail_student")} = afr.college_key
            AND ${getEventStudentExemptionFilterSql(
              "COALESCE(detail_record.event_id, detail_import.event_id)",
              getResolvedStudentYearLevelKeySql("detail_record.student_id", "detail_record.school_year_id"),
              getCanonicalCollegeKeySql("detail_record", "detail_student"),
            )}

          UNION

          SELECT DISTINCT
            detail_manual.event_id
          FROM manual_attendance_records detail_manual
          LEFT JOIN students detail_manual_student
            ON ${scopedAttendanceStudentKeySql("detail_manual_student.student_id", "detail_manual.school_year_id")} = ${scopedAttendanceStudentKeySql("detail_manual.student_id", "detail_manual.school_year_id")}
          WHERE ${resolvedAttendanceSourceSql("detail_manual")} AND detail_manual.school_year_id IS NOT DISTINCT FROM afr.school_year_id
            AND detail_manual.event_id IS NOT NULL
            AND COALESCE(detail_manual.attendance_type, 'manual') <> 'zero_attendance'
            AND LOWER(TRIM(COALESCE(detail_manual.remarks, ''))) <> LOWER('${ZERO_ATTENDANCE_REMARK.replace("'", "''")}')
            AND ${getCanonicalCollegeKeySql("detail_manual", "detail_manual_student")} = afr.college_key
            AND ${getEventStudentExemptionFilterSql(
              "detail_manual.event_id",
              getResolvedStudentYearLevelKeySql("detail_manual.student_id", "detail_manual.school_year_id"),
              getCanonicalCollegeKeySql("detail_manual", "detail_manual_student"),
            )}
          UNION
          SELECT correction.event_id FROM attendance_student_event_overrides correction
          JOIN student_masterlist override_ml ON override_ml.school_year_id = correction.school_year_id
            AND override_ml.student_number_key = public.masterlist_student_number_key(correction.student_key)
          WHERE correction.school_year_id = afr.school_year_id AND correction.attended = TRUE
            AND ${getStudentEventOverrideExclusionSql("correction.school_year_id", "correction.student_key", "correction.event_id")}
            AND ${hasMasterlistScopeSql("correction.school_year_id")}
            AND ${getCanonicalCollegeKeySql("override_ml", "override_ml")} = afr.college_key
            AND ${getEventStudentExemptionFilterSql("correction.event_id", "override_ml.year_level_key", getCanonicalCollegeKeySql("override_ml", "override_ml"))}
        )`} roster
        JOIN attendance_events expected_event ON expected_event.id = roster.event_id
          AND ${getEventYearLevelExemptionFilterSql(
            "roster.event_id",
            getResolvedStudentYearLevelKeySql("afr.student_id", "afr.school_year_id"),
            "afr.college_key",
          )}
        LEFT JOIN LATERAL (
          SELECT o.* FROM attendance_student_event_overrides o
          WHERE o.school_year_id ${schoolYearParam ? `= ${schoolYearParam}::uuid` : "IS NOT DISTINCT FROM afr.school_year_id"}
            AND ${attendanceStudentIdsEqualSql("o.student_key", "afr.student_id")}
            AND o.event_id = roster.event_id
          ORDER BY o.updated_at DESC, o.id DESC LIMIT 1
        ) correction ON TRUE
        LEFT JOIN LATERAL (
          SELECT source_record.source,
                 source_record.record_id,
                 source_record.scanned_at,
                 source_record.remarks
          FROM (
            SELECT
              'Uploaded'::TEXT AS source,
              attended_record.id AS record_id,
              COALESCE(attended_record.scanned_at, attended_record.created_at) AS scanned_at,
              attended_record.remarks
            FROM attendance_records attended_record
            LEFT JOIN attendance_imports attended_import
              ON attended_import.id = attended_record.import_id
             AND attended_import.deleted_at IS NULL
            WHERE ${getAttendanceRecordVisibilitySql("attended_record")} AND ${resolvedAttendanceSourceSql("attended_record")}
              AND attended_record.school_year_id ${schoolYearParam ? `= ${schoolYearParam}::uuid` : "IS NOT DISTINCT FROM afr.school_year_id"}
              AND ${attendanceStudentIdsEqualSql("attended_record.student_id", "afr.student_id")}
              AND COALESCE(attended_record.event_id, attended_import.event_id) = roster.event_id

            UNION ALL

            SELECT
              'Manual'::TEXT AS source,
              attended_manual.id AS record_id,
              COALESCE(attended_manual.scanned_at, attended_manual.created_at) AS scanned_at,
              attended_manual.remarks
            FROM manual_attendance_records attended_manual
            WHERE ${resolvedAttendanceSourceSql("attended_manual")} AND attended_manual.school_year_id ${schoolYearParam ? `= ${schoolYearParam}::uuid` : "IS NOT DISTINCT FROM afr.school_year_id"}
              AND ${attendanceStudentIdsEqualSql("attended_manual.student_id", "afr.student_id")}
              AND attended_manual.event_id = roster.event_id
              AND COALESCE(attended_manual.attendance_type, 'manual') <> 'zero_attendance'
              AND LOWER(TRIM(COALESCE(attended_manual.remarks, ''))) <> LOWER('${ZERO_ATTENDANCE_REMARK.replace("'", "''")}')
          ) source_record
          ORDER BY source_record.scanned_at DESC NULLS LAST, source_record.record_id DESC
          LIMIT 1
        ) attended ON TRUE
      ) details ON TRUE`
    : "";

  const runQuery = client ? client.query.bind(client) : query;
  const result = await runQuery<AttendanceFinalResultRecord>(
    `
      ${rosterCteSql}
      SELECT
        afr.*,
        CASE
          WHEN afr.latest_scanned_at > NOW() THEN NOW()
          ELSE afr.latest_scanned_at
        END AS latest_scanned_at,
        ai.event_id,
        ae.name AS event_name,
        ae.event_order,
        ae.event_start_at,
        ae.event_end_at
        ${missedEventsSelectSql}
        ${eventDetailsSelectSql}
        ${detailPageSelect}
      FROM attendance_final_results afr
      LEFT JOIN attendance_imports ai ON ai.id = afr.import_id AND ai.deleted_at IS NULL
      LEFT JOIN attendance_events ae ON ae.id = ai.event_id
      ${missedEventsJoinSql}
      ${eventDetailsJoinSql}
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY
        ae.event_order ASC NULLS LAST,
        COALESCE(ae.event_start_at, ae.event_end_at, afr.latest_scanned_at, afr.created_at) ASC,
        afr.student_id ASC
      LIMIT $${limitPosition} OFFSET $${offsetPosition}
    `,
    params,
  );

  return result.rows;
}

export async function listManualAttendanceRecords(
  options: AttendanceFinalResultsFilter & { eventId?: string; excludeUnresolved?: boolean } = {},
) {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (options.excludeUnresolved) clauses.push(`NOT (COALESCE(mar.masterlist_status, '') = 'unmatched' AND public.is_masterlist_school_year(mar.school_year_id))`);
  if (options.schoolYearId) {
    params.push(options.schoolYearId);
    clauses.push(`mar.school_year_id = $${params.length}`);
  }

  if (options.studentId) {
    params.push(normalizeAttendanceStudentKey(options.studentId));
    clauses.push(`${attendanceStudentKeySql("mar.student_id")} = $${params.length}::text`);
  }

  if (options.college) {
    params.push(options.college);
    clauses.push(
      `LOWER(TRIM(COALESCE(mar.college, ''))) = LOWER(TRIM($${params.length}))`,
    );
  }

  if (options.eventId) {
    params.push(options.eventId);
    clauses.push(`mar.event_id = $${params.length}`);
  }

  params.push(options.limit ?? 100);
  const limitPosition = params.length;

  params.push(options.offset ?? 0);
  const offsetPosition = params.length;

  const result = await query<ManualAttendanceRecord>(
    `
      SELECT ${getManualRecordSelectSql()}
      FROM manual_attendance_records mar
      LEFT JOIN attendance_events ae ON ae.id = mar.event_id
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY
        ae.event_order ASC NULLS LAST,
        COALESCE(ae.event_start_at, ae.event_end_at, mar.scanned_at, mar.created_at) ASC,
        COALESCE(mar.scanned_at, mar.created_at) ASC,
        mar.created_at ASC
      LIMIT $${limitPosition} OFFSET $${offsetPosition}
    `,
    params,
  );

  return result.rows;
}

export async function deleteAttendanceFinalResultsByIds(
  ids: string[],
): Promise<DeletedAttendanceFinalResultsResult> {
  return withTransaction(async (client) => {
    const uniqueIds = uniqueCleanTextValues(ids);

    if (!uniqueIds.length) {
      return {
        deletedCount: 0,
        deletedRecords: [],
      };
    }

    const result = await client.query<AttendanceFinalResultRecord>(
      `
        SELECT
          afr.*,
          ai.event_id,
          ae.name AS event_name,
          ae.event_order,
          ae.event_start_at,
          ae.event_end_at
        FROM attendance_final_results afr
        LEFT JOIN attendance_imports ai ON ai.id = afr.import_id AND ai.deleted_at IS NULL
        LEFT JOIN attendance_events ae ON ae.id = ai.event_id
        WHERE afr.id = ANY($1::uuid[])
          AND (afr.import_id IS NULL OR ai.id IS NOT NULL)
        ORDER BY afr.created_at DESC
      `,
      [uniqueIds],
    );
    const records = result.rows;
    const recordIds = records.map((record) => record.id);

    if (!recordIds.length) {
      return {
        deletedCount: 0,
        deletedRecords: [],
      };
    }

    await client.query(
      `
        DELETE FROM penalty_results pr
        USING attendance_final_results afr
        WHERE afr.id = ANY($1::uuid[])
          AND pr.school_year_id IS NOT DISTINCT FROM afr.school_year_id
          AND LOWER(TRIM(pr.student_id)) = LOWER(TRIM(afr.student_id))
      `,
      [recordIds],
    );

    await client.query(
      "DELETE FROM attendance_final_results WHERE id = ANY($1::uuid[])",
      [recordIds],
    );

    return {
      deletedCount: records.length,
      deletedRecords: records,
    };
  });
}

export async function deleteAttendanceFinalResultsBySchoolYear(
  schoolYearId: string,
): Promise<DeletedAttendanceFinalResultsResult> {
  const records = await listAttendanceFinalResults({
    schoolYearId,
    limit: 100000,
    offset: 0,
  });

  return deleteAttendanceFinalResultsByIds(records.map((record) => record.id));
}

export async function deleteManualAttendanceRecordsByIds(
  ids: string[],
): Promise<DeletedManualAttendanceRecordsResult> {
  return withTransaction(async (client) => {
    const uniqueIds = uniqueCleanTextValues(ids);

    if (!uniqueIds.length) {
      return {
        deletedCount: 0,
        deletedRecords: [],
      };
    }

    const result = await client.query<ManualAttendanceRecord>(
      `
        SELECT ${getManualRecordSelectSql()}
        FROM manual_attendance_records mar
        LEFT JOIN attendance_events ae ON ae.id = mar.event_id
        WHERE mar.id = ANY($1::uuid[])
        ORDER BY mar.created_at DESC
      `,
      [uniqueIds],
    );
    const records = result.rows;
    const recordIds = records.map((record) => record.id);

    if (!recordIds.length) {
      return {
        deletedCount: 0,
        deletedRecords: [],
      };
    }

    await client.query(
      `
        DELETE FROM penalty_results
        WHERE source_table = 'manual_attendance_records'
          AND source_record_id::TEXT = ANY($1::TEXT[])
      `,
      [recordIds],
    );

    await client.query(
      "DELETE FROM manual_attendance_records WHERE id = ANY($1::uuid[])",
      [recordIds],
    );

    await refreshDerivedAttendanceResultsForSchoolYearsWithClient(
      client,
      records.map((record) => record.school_year_id),
    );

    return {
      deletedCount: records.length,
      deletedRecords: records,
    };
  });
}

export async function deleteManualAttendanceRecordsBySchoolYear(
  schoolYearId: string,
): Promise<DeletedManualAttendanceRecordsResult> {
  const records = await listManualAttendanceRecords({
    schoolYearId,
    limit: 100000,
    offset: 0,
  });

  return deleteManualAttendanceRecordsByIds(records.map((record) => record.id));
}


/** Remove newly exempted events from pending reviews without changing non-exempt requests. */
export async function applyExemptionsToPendingAttendanceRequests(
  client: PoolClient,
  scope: { schoolYearId: string; requestIds?: string[]; studentId?: string; skipLocked?: boolean },
): Promise<{
  requestsUpdated: number;
  eventsRemoved: number;
  requestsClosed: number;
  removedByRequest: Map<string, string[]>;
}> {
  const removedByRequest = new Map<string, string[]>();
  let requestsClosed = 0;
  let eventsRemoved = 0;

  if (scope.requestIds && !scope.requestIds.length) {
    return { requestsUpdated: 0, eventsRemoved, requestsClosed, removedByRequest };
  }

  const pending = await client.query<{
    id: string;
    college: string | null;
    year_level: string | null;
    student_college: string | null;
    student_year_level: string | null;
  }>(`
    SELECT ar.id, ar.college, ar.year_level,
      (SELECT NULLIF(TRIM(s.college), '')
       FROM students s
       WHERE LOWER(TRIM(s.student_id)) = LOWER(TRIM(ar.student_id))
         AND NULLIF(TRIM(s.college), '') IS NOT NULL
       ORDER BY s.updated_at DESC NULLS LAST LIMIT 1) AS student_college,
      (SELECT NULLIF(TRIM(s.year_level), '')
       FROM students s
       WHERE LOWER(TRIM(s.student_id)) = LOWER(TRIM(ar.student_id))
         AND NULLIF(TRIM(s.year_level), '') IS NOT NULL
       ORDER BY s.updated_at DESC NULLS LAST LIMIT 1) AS student_year_level
    FROM attendance_requests ar
    WHERE ar.school_year_id = $1
      AND ar.status = 'pending'
      AND ar.request_type = 'event_review'
      AND ($2::uuid[] IS NULL OR ar.id = ANY($2::uuid[]))
      AND ($3::text IS NULL OR LOWER(TRIM(ar.student_id)) = LOWER(TRIM($3::text)))
    ORDER BY ar.id
    FOR UPDATE OF ar ${scope.skipLocked ? 'SKIP LOCKED' : ''}
  `, [scope.schoolYearId, scope.requestIds ?? null, scope.studentId ?? null]);

  for (const request of pending.rows) {
    const college = cleanText(request.college) || cleanText(request.student_college);
    const yearLevel = cleanText(request.year_level) || cleanText(request.student_year_level);
    const collegeKey = normalizeCollegeKey(college);
    const yearLevelKey = normalizeYearLevelKey(yearLevel);

    const deleted = await client.query<{ event_name: string }>(`
      DELETE FROM attendance_request_events are
      USING attendance_events e
      WHERE are.request_id = $1
        AND are.event_id = e.id
        AND (
          NOT (${getEventCollegeExemptionFilterSql('e.id', '$2::text')})
          OR NOT (${getEventYearLevelExemptionFilterSql('e.id', '$3::text', '$2::text')})
        )
      RETURNING are.event_name
    `, [request.id, collegeKey, yearLevelKey]);

    if (!deleted.rows.length) continue;
    const names = deleted.rows.map((row) => row.event_name);
    removedByRequest.set(request.id, names);
    eventsRemoved += names.length;

    const remaining = await client.query<{ exists: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM attendance_request_events WHERE request_id = $1
      ) AS exists
    `, [request.id]);

    if (!remaining.rows[0]?.exists) {
      requestsClosed += 1;
      await client.query(`
        UPDATE attendance_requests
        SET status = 'rejected', reviewed_by = NULL, reviewed_at = NOW(),
            review_note = $2, updated_at = NOW()
        WHERE id = $1
      `, [
        request.id,
        `Automatically closed: all requested events (${names.join(', ')}) are exempted for ${college || 'unknown college'} / ${yearLevel || 'unknown year level'}. No attendance needs to be credited.`,
      ]);
    } else {
      await client.query(`
        UPDATE attendance_requests
        SET review_note = CONCAT_WS(E'\n', NULLIF(review_note, ''), $2::text),
            updated_at = NOW()
        WHERE id = $1
      `, [request.id, `Exempted event(s) removed automatically: ${names.join(', ')}.`]);
    }
  }

  return {
    requestsUpdated: removedByRequest.size,
    eventsRemoved,
    requestsClosed,
    removedByRequest,
  };
}

export type EventCollegeExemption = {
  id: string;
  school_year_id: string | null;
  event_id: string;
  event_name: string;
  college_key: string;
  college_label: string;
  reason: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

export type SaveEventExemptionsProgress = {
  stage:
    | "validating"
    | "waiting_for_lock"
    | "saving_exemptions"
    | "collecting_students"
    | "syncing_absences"
    | "refreshing_final_results"
    | "refreshing_calculations"
    | "refreshing_penalties"
    | "finalizing";
  percent: number;
  message: string;
  completed?: number;
  total?: number;
};

export type EventExemptionImpact = {
  event_id: string;
  event_name: string;
  students_attended: number;
  students_losing_absence: number;
  penalties_before: number;
  penalties_after: number;
  already_exempted: boolean;
  in_roster_scope: boolean;
};

export async function listAttendanceColleges() {
  const known = [...ATTENDANCE_UPLOAD_COLLEGES];
  const result = await query<{ college: string }>(`
    SELECT DISTINCT TRIM(college) AS college
    FROM students
    WHERE NULLIF(TRIM(college), '') IS NOT NULL
    ORDER BY TRIM(college)
  `);
  const labels = Array.from(new Set([...known, ...result.rows.map((r) => r.college)].filter(Boolean)));
  return labels
    .map((label) => ({ key: normalizeCollegeKey(label), label }))
    .filter((item): item is { key: string; label: string } => Boolean(item.key))
    .sort((a, b) => a.label.localeCompare(b.label));
}

export type EventCollegeCheckerRow = {
  event_id: string;
  event_name: string;
  college_key: string;
  college_label: string;
  record_count: number;
  uploaded_student_count: number;
  last_record_at: string | null;
  has_upload: boolean;
  is_exempt: boolean;
  exemption_id: string | null;
  status: "exempt" | "missing" | "uploaded";
};

export async function getEventCollegeChecker(input: {
  schoolYearId: unknown;
  eventId?: unknown;
}): Promise<EventCollegeCheckerRow[]> {
  const schoolYearId = cleanText(input.schoolYearId);
  const eventId = cleanText(input.eventId) || null;
  if (!schoolYearId || !isUuid(schoolYearId)) {
    throw createValidationError("A valid school year is required.");
  }
  if (eventId && !isUuid(eventId)) {
    throw createValidationError("A valid event is required.");
  }

  const collegeOptions = ATTENDANCE_UPLOAD_COLLEGES.map((label) => ({
    key: normalizeCollegeKey(label)!, label,
  }));
  const result = await query<EventCollegeCheckerRow>(`
    WITH target_events AS (
      SELECT e.id, e.event_order, e.name
      FROM attendance_events e
      WHERE e.school_year_id = $1::uuid
        AND ($2::uuid IS NULL OR e.id = $2::uuid)
    ), college_options AS (
      SELECT keys.key AS college_key, labels.label AS college_label, keys.ordinality AS college_order
      FROM UNNEST($3::text[]) WITH ORDINALITY AS keys(key, ordinality)
      JOIN UNNEST($4::text[]) WITH ORDINALITY AS labels(label, ordinality)
        ON labels.ordinality = keys.ordinality
    ), record_sources AS (
      SELECT COALESCE(ar.event_id, ai.event_id) AS event_id,
        ${getCanonicalCollegeKeySql("ar")} AS college_key,
        LOWER(TRIM(ar.student_id)) AS student_key,
        COALESCE(ar.scanned_at, ar.created_at) AS record_at
      FROM attendance_records ar
      LEFT JOIN attendance_imports ai ON ai.id = ar.import_id AND ai.deleted_at IS NULL
      WHERE ar.deleted_at IS NULL
        AND COALESCE(ar.event_id, ai.event_id) IN (SELECT id FROM target_events)

      UNION ALL

      SELECT mar.event_id,
        ${getCanonicalCollegeKeySql("mar")} AS college_key,
        LOWER(TRIM(mar.student_id)) AS student_key,
        COALESCE(mar.scanned_at, mar.created_at) AS record_at
      FROM manual_attendance_records mar
      WHERE mar.event_id IN (SELECT id FROM target_events)
        AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
        AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER('Zero attendance registration from landing page.')
    ), record_totals AS (
      SELECT event_id, college_key,
        COUNT(*)::int AS record_count,
        COUNT(DISTINCT student_key)::int AS uploaded_student_count,
        MAX(record_at) AS last_record_at
      FROM record_sources
      GROUP BY event_id, college_key
    ), import_uploads AS (
      SELECT DISTINCT ai.event_id, ai.college_key
      FROM attendance_imports ai
      WHERE ai.deleted_at IS NULL
        AND ai.event_id IN (SELECT id FROM target_events)
        AND ai.college_key IS NOT NULL
    )
    SELECT e.id AS event_id, e.name AS event_name, c.college_key, c.college_label,
      COALESCE(r.record_count, 0)::int AS record_count,
      COALESCE(r.uploaded_student_count, 0)::int AS uploaded_student_count,
      r.last_record_at,
      (COALESCE(r.record_count, 0) > 0 OR u.event_id IS NOT NULL) AS has_upload,
      (x.id IS NOT NULL) AS is_exempt,
      x.id AS exemption_id,
      CASE
        WHEN x.id IS NOT NULL THEN 'exempt'
        WHEN COALESCE(r.record_count, 0) > 0 OR u.event_id IS NOT NULL THEN 'uploaded'
        ELSE 'missing'
      END AS status
    FROM target_events e
    CROSS JOIN college_options c
    LEFT JOIN record_totals r ON r.event_id = e.id AND r.college_key = c.college_key
    LEFT JOIN import_uploads u ON u.event_id = e.id AND u.college_key = c.college_key
    LEFT JOIN attendance_event_college_exemptions x
      ON x.event_id = e.id AND x.college_key = c.college_key
    ORDER BY e.event_order ASC NULLS LAST, e.name, e.id, c.college_order
  `, [schoolYearId, eventId, collegeOptions.map((college) => college.key), collegeOptions.map((college) => college.label)]);
  return result.rows;
}

export async function listEventCollegeExemptions(options: { schoolYearId?: unknown; eventId?: unknown; college?: unknown } = {}) {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const schoolYearId = cleanText(options.schoolYearId);
  const eventId = cleanText(options.eventId);
  const collegeKey = normalizeCollegeKey(options.college);
  if (schoolYearId) { params.push(schoolYearId); clauses.push(`x.school_year_id = $${params.length}`); }
  if (eventId) { params.push(eventId); clauses.push(`x.event_id = $${params.length}`); }
  if (collegeKey) { params.push(collegeKey); clauses.push(`x.college_key = $${params.length}`); }
  const result = await query<EventCollegeExemption>(`
    SELECT x.*, e.name AS event_name
    FROM attendance_event_college_exemptions x
    JOIN attendance_events e ON e.id = x.event_id
    ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
    ORDER BY x.college_label, e.event_order, e.name
  `, params);
  return result.rows;
}

async function getCollegeStudentIds(client: PoolClient, collegeKey: string) {
  const result = await client.query<{ student_id: string }>(`
    SELECT DISTINCT student_id
    FROM (
      SELECT s.student_id
      FROM students s
      WHERE ${getCanonicalCollegeKeySql("s", "s")} = $1

      UNION

      SELECT ar.student_id
      FROM attendance_records ar
      WHERE ar.deleted_at IS NULL
        AND ${getCanonicalCollegeKeySql("ar")} = $1

      UNION

      SELECT mar.student_id
      FROM manual_attendance_records mar
      WHERE ${getCanonicalCollegeKeySql("mar")} = $1
    ) college_students
    WHERE NULLIF(TRIM(student_id), '') IS NOT NULL
  `, [collegeKey]);
  return result.rows.map((row) => row.student_id);
}

export async function getEventCollegeExemptionImpact(input: { college?: unknown; eventIds?: unknown; schoolYearId?: unknown }) {
  const collegeKey = normalizeCollegeKey(input.college);
  const schoolYearId = cleanText(input.schoolYearId);
  const eventIds = Array.isArray(input.eventIds) ? uniqueCleanTextValues(input.eventIds.map(String)) : [];
  if (!collegeKey) throw createValidationError("College is required.");
  if (!schoolYearId) throw createValidationError("School year is required.");
  if (!eventIds.length) return [] as EventExemptionImpact[];
  const rows = await query<EventExemptionImpact>(`
    WITH impact_event_roster_scope AS (
      SELECT DISTINCT
        ar.school_year_id,
        COALESCE(ar.event_id, ai.event_id) AS event_id,
        ${ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL} AS college_key
      FROM attendance_records ar
      LEFT JOIN attendance_imports ai
        ON ai.id = ar.import_id
       AND ai.deleted_at IS NULL
      WHERE ${getAttendanceRecordVisibilitySql("ar")}
        AND COALESCE(ar.event_id, ai.event_id) IS NOT NULL
        AND ${ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL} IS NOT NULL
        AND ${getEventYearLevelExemptionFilterSql(
          "COALESCE(ar.event_id, ai.event_id)",
          getResolvedStudentYearLevelKeySql("ar.student_id", "ar.school_year_id"),
          ATTENDANCE_RECORD_EVENT_ROSTER_COLLEGE_SQL,
        )}

      UNION

      SELECT DISTINCT
        mar.school_year_id,
        mar.event_id,
        ${MANUAL_ATTENDANCE_EVENT_ROSTER_COLLEGE_SQL} AS college_key
      FROM manual_attendance_records mar
      WHERE mar.event_id IS NOT NULL
        AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
        AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER('${ZERO_ATTENDANCE_REMARK.replace("'", "''")}')
        AND ${MANUAL_ATTENDANCE_EVENT_ROSTER_COLLEGE_SQL} IS NOT NULL
        AND ${getEventYearLevelExemptionFilterSql(
          "mar.event_id",
          getResolvedStudentYearLevelKeySql("mar.student_id", "mar.school_year_id"),
          MANUAL_ATTENDANCE_EVENT_ROSTER_COLLEGE_SQL,
        )}
    ), college_students AS (
      SELECT DISTINCT LOWER(TRIM(student_id)) AS student_key
      FROM (
        SELECT s.student_id
        FROM students s
        WHERE ${getCanonicalCollegeKeySql("s", "s")} = $1
        UNION
        SELECT ar.student_id
        FROM attendance_records ar
        WHERE ar.deleted_at IS NULL
          AND ${getCanonicalCollegeKeySql("ar")} = $1
        UNION
        SELECT mar.student_id
        FROM manual_attendance_records mar
        WHERE ${getCanonicalCollegeKeySql("mar")} = $1
      ) scoped_students
      WHERE NULLIF(TRIM(student_id), '') IS NOT NULL
    ), college_attendance AS (
      SELECT DISTINCT
        COALESCE(ar.event_id, ai.event_id) AS event_id,
        LOWER(TRIM(ar.student_id)) AS student_key
      FROM attendance_records ar
      LEFT JOIN attendance_imports ai
        ON ai.id = ar.import_id
       AND ai.deleted_at IS NULL
      WHERE ${getAttendanceRecordVisibilitySql("ar")}
        AND COALESCE(ar.event_id, ai.event_id) IS NOT NULL
        AND NULLIF(TRIM(ar.student_id), '') IS NOT NULL
        AND ${getCanonicalCollegeKeySql("ar")} = $1
        AND ${getEventYearLevelExemptionFilterSql(
          "COALESCE(ar.event_id, ai.event_id)",
          getResolvedStudentYearLevelKeySql("ar.student_id", "ar.school_year_id"),
          getCanonicalCollegeKeySql("ar"),
        )}

      UNION

      SELECT DISTINCT
        mar.event_id,
        LOWER(TRIM(mar.student_id)) AS student_key
      FROM manual_attendance_records mar
      WHERE mar.event_id IS NOT NULL
        AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
        AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER('${ZERO_ATTENDANCE_REMARK.replace("'", "''")}')
        AND NULLIF(TRIM(mar.student_id), '') IS NOT NULL
        AND ${getCanonicalCollegeKeySql("mar")} = $1
        AND ${getEventYearLevelExemptionFilterSql(
          "mar.event_id",
          getResolvedStudentYearLevelKeySql("mar.student_id", "mar.school_year_id"),
          getCanonicalCollegeKeySql("mar"),
        )}
    ), current_final AS (
      SELECT
        LOWER(TRIM(student_id)) AS student_key,
        total_absences,
        ${getResolvedStudentYearLevelKeySql("afr.student_id", "afr.school_year_id")} AS year_level_key
      FROM attendance_final_results afr
      WHERE school_year_id = $2
        AND college_key = $1
        AND ${getAttendanceFinalResultVisibilitySql("afr")}
    ), current_penalty AS (
      SELECT DISTINCT LOWER(TRIM(student_id)) AS student_key
      FROM penalty_results
      WHERE school_year_id = $2
        AND COALESCE(no_of_absences, 0) > 0
    )
    SELECT
      e.id AS event_id,
      e.name AS event_name,
      COALESCE(COUNT(DISTINCT attended.student_key), 0)::INT AS students_attended,
      COALESCE(COUNT(DISTINCT CASE
        WHEN roster.event_id IS NOT NULL
          AND exemption.id IS NULL
          AND cf.total_absences > 0
          AND attended.student_key IS NULL
          AND ${getEventYearLevelExemptionFilterSql(
            "e.id",
            "cf.year_level_key",
            "$1::text",
          )}
        THEN cs.student_key
      END), 0)::INT AS students_losing_absence,
      COALESCE(COUNT(DISTINCT CASE
        WHEN roster.event_id IS NOT NULL
          AND ${getEventYearLevelExemptionFilterSql(
            "e.id",
            "cf.year_level_key",
            "$1::text",
          )}
        THEN cp.student_key
      END), 0)::INT AS penalties_before,
      COALESCE(COUNT(DISTINCT CASE
        WHEN roster.event_id IS NOT NULL
          AND cp.student_key IS NOT NULL
          AND ${getEventYearLevelExemptionFilterSql(
            "e.id",
            "cf.year_level_key",
            "$1::text",
          )}
          AND GREATEST(
            COALESCE(cf.total_absences, 0)
              - CASE WHEN exemption.id IS NULL AND attended.student_key IS NULL THEN 1 ELSE 0 END,
            0
          ) > 0
        THEN cp.student_key
      END), 0)::INT AS penalties_after,
      COALESCE(BOOL_OR(exemption.id IS NOT NULL), FALSE) AS already_exempted,
      COALESCE(BOOL_OR(roster.event_id IS NOT NULL), FALSE) AS in_roster_scope
    FROM attendance_events e
    LEFT JOIN impact_event_roster_scope roster
      ON roster.event_id = e.id
     AND roster.school_year_id IS NOT DISTINCT FROM e.school_year_id
     AND roster.college_key = $1
    LEFT JOIN attendance_event_college_exemptions exemption
      ON exemption.event_id = e.id
     AND exemption.college_key = $1
    LEFT JOIN college_students cs ON TRUE
    LEFT JOIN current_final cf ON cf.student_key = cs.student_key
    LEFT JOIN current_penalty cp ON cp.student_key = cs.student_key
    LEFT JOIN college_attendance attended
      ON attended.event_id = e.id
     AND attended.student_key = cs.student_key
    WHERE e.id = ANY($3::uuid[]) AND e.school_year_id = $2
    GROUP BY e.id
    ORDER BY e.event_order, e.name
  `, [collegeKey, schoolYearId, eventIds]);
  return rows.rows;
}

export async function createEventCollegeExemptions(input: {
  college?: unknown;
  colleges?: unknown;
  eventIds?: unknown;
  reason?: unknown;
  schoolYearId?: unknown;
  createdBy?: unknown;
  onProgress?: (progress: SaveEventExemptionsProgress) => void;
}, context?: MaintenancePrimaryContext) {
  const requestedCollegeLabels = Array.isArray(input.colleges)
    ? uniqueCleanTextValues(input.colleges.map(String))
    : [];
  const fallbackCollegeLabel = cleanText(input.college);
  const collegeLabels = requestedCollegeLabels.length
    ? requestedCollegeLabels
    : fallbackCollegeLabel
      ? [fallbackCollegeLabel]
      : [];
  const normalizedCollegeCandidates = collegeLabels.map((collegeLabel) => ({
    collegeLabel,
    collegeKey: normalizeCollegeKey(collegeLabel),
  }));
  const normalizedColleges = Array.from(
    new Map(
      normalizedCollegeCandidates
        .filter(
          (college): college is { collegeLabel: string; collegeKey: string } =>
            Boolean(college.collegeKey),
        )
        .map((college) => [college.collegeKey, college]),
    ).values(),
  );
  const schoolYearId = cleanText(input.schoolYearId);
  const createdBy = cleanText(input.createdBy) || null;
  const reason = cleanText(input.reason) || null;
  const eventIds = Array.isArray(input.eventIds)
    ? uniqueCleanTextValues(input.eventIds.map(String))
    : [];

  if (!normalizedColleges.length || normalizedColleges.length !== collegeLabels.length) {
    throw createValidationError("Select at least one valid college.");
  }
  if (!schoolYearId) throw createValidationError("School year is required.");
  if (!eventIds.length) throw createValidationError("Select at least one event.");

  const emit = (progress: SaveEventExemptionsProgress) => {
    input.onProgress?.(progress);
  };
  const totalExemptions = normalizedColleges.length * eventIds.length;

  emit({
    stage: "validating",
    percent: 5,
    message: `Validating ${normalizedColleges.length} college${normalizedColleges.length === 1 ? "" : "s"} and ${eventIds.length} event${eventIds.length === 1 ? "" : "s"}.`,
    completed: 0,
    total: totalExemptions,
  });

  return primaryTransaction(context,async (client) => {
    emit({
      stage: "waiting_for_lock",
      percent: 10,
      message: "Waiting for attendance recalculation access.",
    });
    if (!context) await lockAttendanceAbsenceSync(client);
    const eventResult = await client.query<{ id: string }>(
      `SELECT id FROM attendance_events WHERE id = ANY($1::uuid[]) AND school_year_id = $2`,
      [eventIds, schoolYearId],
    );
    if (eventResult.rows.length !== eventIds.length) {
      throw createValidationError("One or more events do not belong to the selected school year.");
    }

    let completedExemptions = 0;
    for (const { collegeKey, collegeLabel } of normalizedColleges) {
      for (const eventId of eventIds) {
        emit({
          stage: "saving_exemptions",
          percent: 18 + Math.floor((completedExemptions / Math.max(totalExemptions, 1)) * 12),
          message: `Saving ${collegeLabel} exemption ${completedExemptions + 1} of ${totalExemptions}.`,
          completed: completedExemptions,
          total: totalExemptions,
        });
        await client.query(`
          INSERT INTO attendance_event_college_exemptions (school_year_id, event_id, college_key, college_label, reason, created_by)
          VALUES ($1, $2, $3, $4, $5, $6)
          ON CONFLICT (event_id, college_key) DO UPDATE SET
            school_year_id = EXCLUDED.school_year_id, college_label = EXCLUDED.college_label,
            reason = EXCLUDED.reason, updated_at = NOW()
        `, [schoolYearId, eventId, collegeKey, collegeLabel, reason, createdBy]);
        completedExemptions += 1;
      }
    }

    const applied = await applyExemptionsToPendingAttendanceRequests(client, {
      schoolYearId,
      skipLocked: true,
    });
    emit({
      stage: "collecting_students",
      percent: 32,
      message: `Applied exemptions to ${applied.requestsUpdated} pending attendance request(s).`,
      completed: completedExemptions,
      total: totalExemptions,
    });
    const affectedStudentIds = new Set<string>();
    for (const { collegeKey } of normalizedColleges) {
      const studentIds = await getCollegeStudentIds(client, collegeKey);
      for (const studentId of studentIds) affectedStudentIds.add(studentId);
    }

    emit({
      stage: "syncing_absences",
      percent: 40,
      message: `Recalculating absences for ${affectedStudentIds.size} affected student${affectedStudentIds.size === 1 ? "" : "s"}.`,
    });
    if (context) context.defer({schoolYearId,studentIds:[...affectedStudentIds]});
    else {
    await syncAbsencesForStudents(client, Array.from(affectedStudentIds), schoolYearId);
    await refreshDerivedAttendanceResultsForSchoolYearsWithClient(
      client,
      [schoolYearId],
      (progress) => {
        const progressMap = {
          refreshing_final_results: {
            percent: 56,
            message: "Refreshing final attendance results.",
          },
          refreshing_calculations: {
            percent: 72,
            message: "Refreshing attendance calculations.",
          },
          refreshing_penalties: {
            percent: 88,
            message: "Refreshing fines and penalties.",
          },
        } as const;
        const mapped = progressMap[progress.stage];
        emit({
          stage: progress.stage,
          percent: mapped.percent,
          message: mapped.message,
          completed: progress.scopeIndex,
          total: progress.scopeTotal,
        });
      },
    );

    }

    emit({
      stage: "finalizing",
      percent: 97,
      message: "Finalizing saved college exemptions.",
      completed: totalExemptions,
      total: totalExemptions,
    });

    const saved = await client.query<EventCollegeExemption>(`
      SELECT x.*, e.name AS event_name
      FROM attendance_event_college_exemptions x
      JOIN attendance_events e ON e.id = x.event_id
      WHERE x.school_year_id = $1 AND x.college_key = ANY($2::text[])
      ORDER BY x.college_label, e.event_order, e.name
    `, [schoolYearId, normalizedColleges.map((college) => college.collegeKey)]);
    return saved.rows;
  });
}

export async function deleteEventCollegeExemptionsBulk(input: {
  college?: unknown;
  eventIds?: unknown;
  schoolYearId?: unknown;
}) {
  const collegeLabel = cleanText(input.college);
  const collegeKey = normalizeCollegeKey(collegeLabel);
  const schoolYearId = cleanText(input.schoolYearId);
  const eventIds = Array.isArray(input.eventIds)
    ? uniqueCleanTextValues(input.eventIds.map(String))
    : [];

  if (!collegeKey || !collegeLabel) throw createValidationError("College is required.");
  if (!schoolYearId) throw createValidationError("School year is required.");
  if (!isUuid(schoolYearId)) throw createValidationError("School year ID is invalid.");
  if (!eventIds.length) throw createValidationError("Select at least one event.");
  if (eventIds.some((eventId) => !isUuid(eventId))) {
    throw createValidationError("One or more event IDs are invalid.");
  }

  return withTransaction(async (client) => {
    await lockAttendanceAbsenceSync(client);

    const schoolYearResult = await client.query<{ id: string }>(
      `SELECT id FROM school_years WHERE id = $1 LIMIT 1`,
      [schoolYearId],
    );
    if (!schoolYearResult.rows[0]) {
      throw createValidationError("School year not found.", 404);
    }

    const deleted = await client.query<Omit<EventCollegeExemption, "event_name">>(
      `
        DELETE FROM attendance_event_college_exemptions
        WHERE school_year_id = $1
          AND college_key = $2
          AND event_id = ANY($3::uuid[])
        RETURNING *
      `,
      [schoolYearId, collegeKey, eventIds],
    );

    const studentIds = await getCollegeStudentIds(client, collegeKey);
    await syncAbsencesForStudents(client, studentIds, schoolYearId);
    await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, [schoolYearId]);

    return deleted.rows;
  });
}

export async function deleteEventCollegeExemption(idValue: unknown) {
  const id = cleanText(idValue);
  if (!id) throw createValidationError("Exemption ID is required.");
  return withTransaction(async (client) => {
    await lockAttendanceAbsenceSync(client);
    const found = await client.query<EventCollegeExemption>(`
      SELECT x.*, e.name AS event_name FROM attendance_event_college_exemptions x
      JOIN attendance_events e ON e.id = x.event_id WHERE x.id = $1 FOR UPDATE
    `, [id]);
    const exemption = found.rows[0];
    if (!exemption) throw createValidationError("Event college exemption not found.", 404);
    await client.query(`DELETE FROM attendance_event_college_exemptions WHERE id = $1`, [id]);
    const studentIds = await getCollegeStudentIds(client, exemption.college_key);
    await syncAbsencesForStudents(client, studentIds, exemption.school_year_id);
    await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, [exemption.school_year_id]);
    return exemption;
  });
}

export type EventYearLevelExemption = {
  id: string;
  school_year_id: string | null;
  event_id: string;
  event_name: string;
  year_level_key: string;
  year_level_label: string;
  college_key: string | null;
  college_label: string | null;
  reason: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
};

function getCanonicalYearLevelLabel(yearLevelKey: string) {
  return ({
    "1": "1st Year",
    "2": "2nd Year",
    "3": "3rd Year",
    "4": "4th Year",
    "5": "5th Year",
  } as Record<string, string>)[yearLevelKey] ?? yearLevelKey;
}

export async function listEventYearLevelExemptions(options: {
  schoolYearId?: unknown;
  eventId?: unknown;
  yearLevel?: unknown;
  college?: unknown;
} = {}) {
  const clauses: string[] = [];
  const params: unknown[] = [];
  const schoolYearId = cleanText(options.schoolYearId);
  const eventId = cleanText(options.eventId);
  const yearLevelKey = normalizeYearLevelKey(options.yearLevel);
  const collegeValue = cleanText(options.college);
  const collegeKey = normalizeCollegeKey(collegeValue);

  if (schoolYearId) {
    params.push(schoolYearId);
    clauses.push(`x.school_year_id = $${params.length}`);
  }
  if (eventId) {
    params.push(eventId);
    clauses.push(`x.event_id = $${params.length}`);
  }
  if (yearLevelKey) {
    params.push(yearLevelKey);
    clauses.push(`x.year_level_key = $${params.length}`);
  }
  if (collegeValue) {
    params.push(collegeKey);
    clauses.push(`x.college_key IS NOT DISTINCT FROM $${params.length}::text`);
  }

  const result = await query<EventYearLevelExemption>(`
    SELECT x.*, e.name AS event_name
    FROM attendance_event_year_level_exemptions x
    JOIN attendance_events e ON e.id = x.event_id
    ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
    ORDER BY x.year_level_key, x.college_label NULLS FIRST, e.event_order, e.name
  `, params);
  return result.rows;
}

async function getYearLevelStudentIds(
  client: PoolClient,
  yearLevelKey: string,
  schoolYearId: string,
  collegeKey?: string | null,
) {
  const result = await client.query<{ student_id: string }>(`
    WITH candidates AS (
      SELECT student_id FROM students
      UNION
      SELECT student_id FROM attendance_records
      WHERE deleted_at IS NULL AND school_year_id = $2::uuid
      UNION
      SELECT student_id FROM manual_attendance_records
      WHERE school_year_id = $2::uuid
    )
    SELECT DISTINCT candidate.student_id
    FROM candidates candidate
    WHERE NULLIF(TRIM(candidate.student_id), '') IS NOT NULL
      AND ${getResolvedStudentYearLevelKeySql("candidate.student_id", "$2::uuid")} = $1::text
      AND (
        $3::text IS NULL
        OR EXISTS (
          SELECT 1
          FROM students college_student
          WHERE LOWER(TRIM(college_student.student_id)) = LOWER(TRIM(candidate.student_id))
            AND ${getCanonicalCollegeKeySql("college_student", "college_student")} = $3::text
        )
        OR EXISTS (
          SELECT 1
          FROM attendance_records college_ar
          WHERE college_ar.deleted_at IS NULL
            AND college_ar.school_year_id = $2::uuid
            AND LOWER(TRIM(college_ar.student_id)) = LOWER(TRIM(candidate.student_id))
            AND ${getCanonicalCollegeKeySql("college_ar")} = $3::text
        )
        OR EXISTS (
          SELECT 1
          FROM manual_attendance_records college_mar
          WHERE college_mar.school_year_id = $2::uuid
            AND LOWER(TRIM(college_mar.student_id)) = LOWER(TRIM(candidate.student_id))
            AND ${getCanonicalCollegeKeySql("college_mar")} = $3::text
        )
      )
  `, [yearLevelKey, schoolYearId, collegeKey ?? null]);

  return uniqueCleanTextValues(result.rows.map((row) => row.student_id));
}

export type RemoveSelectedEventExemptionsProgress = {
  stage:
    | "validating"
    | "waiting_for_lock"
    | "removing_exemptions"
    | "syncing_absences"
    | "refreshing_final_results"
    | "refreshing_calculations"
    | "refreshing_penalties"
    | "finalizing";
  percent: number;
  message: string;
  completed?: number;
  total?: number;
};

export async function deleteEventExemptionsByIds(input: {
  schoolYearId?: unknown;
  collegeExemptionIds?: unknown;
  yearLevelExemptionIds?: unknown;
  onProgress?: (progress: RemoveSelectedEventExemptionsProgress) => void;
}, context?: MaintenancePrimaryContext) {
  const schoolYearId = cleanText(input.schoolYearId);
  const collegeExemptionIds = Array.isArray(input.collegeExemptionIds)
    ? uniqueCleanTextValues(input.collegeExemptionIds.map(String))
    : [];
  const yearLevelExemptionIds = Array.isArray(input.yearLevelExemptionIds)
    ? uniqueCleanTextValues(input.yearLevelExemptionIds.map(String))
    : [];
  const allIds = [...collegeExemptionIds, ...yearLevelExemptionIds];

  if (!schoolYearId || !isUuid(schoolYearId)) {
    throw createValidationError("School year ID is invalid.");
  }
  if (!allIds.length) {
    throw createValidationError("Select at least one exemption to remove.");
  }
  if (allIds.some((id) => !isUuid(id))) {
    throw createValidationError("One or more exemption IDs are invalid.");
  }

  const emit = (progress: RemoveSelectedEventExemptionsProgress) => {
    input.onProgress?.(progress);
  };

  emit({
    stage: "validating",
    percent: 5,
    message: "Validating selected exemptions.",
    completed: 0,
    total: allIds.length,
  });

  const result = await primaryTransaction(context,async (client) => {
    emit({
      stage: "waiting_for_lock",
      percent: 10,
      message: "Waiting for attendance recalculation access.",
    });
    if (!context) await lockAttendanceAbsenceSync(client);

    const schoolYearResult = await client.query<{ id: string }>(
      `SELECT id FROM school_years WHERE id = $1 LIMIT 1`,
      [schoolYearId],
    );
    if (!schoolYearResult.rows[0]) {
      throw createValidationError("School year not found.", 404);
    }

    const collegeRows = collegeExemptionIds.length
      ? (
          await client.query<EventCollegeExemption>(
            `
              SELECT x.*, e.name AS event_name
              FROM attendance_event_college_exemptions x
              JOIN attendance_events e ON e.id = x.event_id
              WHERE x.id = ANY($1::uuid[])
              FOR UPDATE OF x
            `,
            [collegeExemptionIds],
          )
        ).rows
      : [];

    const yearLevelRows = yearLevelExemptionIds.length
      ? (
          await client.query<EventYearLevelExemption>(
            `
              SELECT x.*, e.name AS event_name
              FROM attendance_event_year_level_exemptions x
              JOIN attendance_events e ON e.id = x.event_id
              WHERE x.id = ANY($1::uuid[])
              FOR UPDATE OF x
            `,
            [yearLevelExemptionIds],
          )
        ).rows
      : [];

    const foundCollegeIds = new Set(collegeRows.map((row) => row.id));
    const foundYearLevelIds = new Set(yearLevelRows.map((row) => row.id));
    const missingIds = [
      ...collegeExemptionIds.filter((id) => !foundCollegeIds.has(id)),
      ...yearLevelExemptionIds.filter((id) => !foundYearLevelIds.has(id)),
    ];
    if (missingIds.length) {
      throw createValidationError(
        `Selected exemption${missingIds.length === 1 ? "" : "s"} not found: ${missingIds.join(", ")}.`,
        404,
      );
    }

    const wrongSchoolYearIds = [
      ...collegeRows
        .filter((row) => row.school_year_id !== schoolYearId)
        .map((row) => row.id),
      ...yearLevelRows
        .filter((row) => row.school_year_id !== schoolYearId)
        .map((row) => row.id),
    ];
    if (wrongSchoolYearIds.length) {
      throw createValidationError(
        `Selected exemption${wrongSchoolYearIds.length === 1 ? "" : "s"} do not belong to the selected school year: ${wrongSchoolYearIds.join(", ")}.`,
        409,
      );
    }

    emit({
      stage: "removing_exemptions",
      percent: 24,
      message: `Removing ${allIds.length} selected exemption${allIds.length === 1 ? "" : "s"}.`,
      completed: 0,
      total: allIds.length,
    });

    if (collegeExemptionIds.length) {
      await client.query(
        `DELETE FROM attendance_event_college_exemptions WHERE id = ANY($1::uuid[])`,
        [collegeExemptionIds],
      );
    }
    if (yearLevelExemptionIds.length) {
      await client.query(
        `DELETE FROM attendance_event_year_level_exemptions WHERE id = ANY($1::uuid[])`,
        [yearLevelExemptionIds],
      );
    }

    const affectedStudentIds = new Set<string>();
    for (const collegeKey of Array.from(new Set(collegeRows.map((row) => row.college_key)))) {
      const studentIds = await getCollegeStudentIds(client, collegeKey);
      studentIds.forEach((studentId) => affectedStudentIds.add(studentId));
    }

    const yearLevelScopes = new Map<
      string,
      { yearLevelKey: string; collegeKey: string | null }
    >();
    for (const row of yearLevelRows) {
      const scopeKey = `${row.year_level_key}\u0000${row.college_key ?? ""}`;
      yearLevelScopes.set(scopeKey, {
        yearLevelKey: row.year_level_key,
        collegeKey: row.college_key,
      });
    }
    for (const scope of yearLevelScopes.values()) {
      const studentIds = await getYearLevelStudentIds(
        client,
        scope.yearLevelKey,
        schoolYearId,
        scope.collegeKey,
      );
      studentIds.forEach((studentId) => affectedStudentIds.add(studentId));
    }

    emit({
      stage: "syncing_absences",
      percent: 38,
      message: `Recalculating absences for ${affectedStudentIds.size} affected student${affectedStudentIds.size === 1 ? "" : "s"}.`,
    });
    if (context) context.defer({schoolYearId,studentIds:[...affectedStudentIds]});
    else {
    await syncAbsencesForStudents(
      client,
      Array.from(affectedStudentIds),
      schoolYearId,
    );

    await refreshDerivedAttendanceResultsForSchoolYearsWithClient(
      client,
      [schoolYearId],
      (progress) => {
        const progressMap = {
          refreshing_final_results: {
            percent: 54,
            message: "Refreshing final attendance results.",
          },
          refreshing_calculations: {
            percent: 72,
            message: "Refreshing attendance calculations.",
          },
          refreshing_penalties: {
            percent: 88,
            message: "Refreshing fines and penalties.",
          },
        } as const;
        const mapped = progressMap[progress.stage];
        emit({
          stage: progress.stage,
          percent: mapped.percent,
          message: mapped.message,
          completed: progress.scopeIndex,
          total: progress.scopeTotal,
        });
      },
    );

    }

    emit({
      stage: "finalizing",
      percent: 97,
      message: "Finalizing exemption removal.",
      completed: allIds.length,
      total: allIds.length,
    });

    return {
      removedCollegeExemptions: collegeRows,
      removedYearLevelExemptions: yearLevelRows,
    };
  });

  emit({
    stage: "finalizing",
    percent: 100,
    message: "Selected exemptions removed.",
    completed: allIds.length,
    total: allIds.length,
  });

  return result;
}

export async function getEventYearLevelExemptionImpact(input: {
  yearLevel?: unknown;
  college?: unknown;
  eventIds?: unknown;
  schoolYearId?: unknown;
}) {
  const yearLevelKey = normalizeYearLevelKey(input.yearLevel);
  const collegeLabel = cleanText(input.college);
  const collegeKey = collegeLabel ? normalizeCollegeKey(collegeLabel) : null;
  const schoolYearId = cleanText(input.schoolYearId);
  const eventIds = Array.isArray(input.eventIds)
    ? uniqueCleanTextValues(input.eventIds.map(String))
    : [];

  if (!yearLevelKey) throw createValidationError("Year level is required.");
  if (collegeLabel && !collegeKey) throw createValidationError("College is invalid.");
  if (!schoolYearId) throw createValidationError("School year is required.");
  if (!eventIds.length) return [] as EventExemptionImpact[];

  const rows = await query<EventExemptionImpact>(`
    WITH ${ATTENDANCE_EVENT_ROSTER_SCOPE_CTE_SQL},
    year_students AS (
      SELECT DISTINCT
        afr.school_year_id,
        LOWER(TRIM(afr.student_id)) AS student_key,
        afr.student_id,
        afr.college_key,
        afr.total_absences
      FROM attendance_final_results afr
      WHERE afr.school_year_id = $2::uuid
        AND ${getAttendanceFinalResultVisibilitySql("afr")}
        AND ${getResolvedStudentYearLevelKeySql("afr.student_id", "afr.school_year_id")} = $1::text
        AND ($3::text IS NULL OR afr.college_key = $3::text)
    ), attendance AS (
      SELECT DISTINCT COALESCE(ar.event_id, ai.event_id) AS event_id, LOWER(TRIM(ar.student_id)) AS student_key
      FROM attendance_records ar
      LEFT JOIN attendance_imports ai ON ai.id = ar.import_id AND ai.deleted_at IS NULL
      WHERE ${getAttendanceRecordVisibilitySql("ar")}
        AND ar.school_year_id = $2::uuid
      UNION
      SELECT DISTINCT mar.event_id, LOWER(TRIM(mar.student_id)) AS student_key
      FROM manual_attendance_records mar
      WHERE mar.school_year_id = $2::uuid
        AND mar.event_id IS NOT NULL
        AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
        AND LOWER(TRIM(COALESCE(mar.remarks, ''))) <> LOWER('${ZERO_ATTENDANCE_REMARK.replace("'", "''")}')
    )
    SELECT
      e.id AS event_id,
      e.name AS event_name,
      COUNT(DISTINCT a.student_key)::INT AS students_attended,
      COUNT(DISTINCT CASE
        WHEN ys.total_absences > 0
          AND a.student_key IS NULL
          AND roster.event_id IS NOT NULL
          AND ${getEventCollegeExemptionFilterSql("e.id", "ys.college_key")}
          AND ${getEventYearLevelExemptionFilterSql("e.id", "$1::text", "ys.college_key")}
        THEN ys.student_key
      END)::INT AS students_losing_absence,
      COUNT(DISTINCT CASE WHEN ys.total_absences > 0 THEN ys.student_key END)::INT AS penalties_before,
      COUNT(DISTINCT CASE
        WHEN GREATEST(
          ys.total_absences - CASE
            WHEN a.student_key IS NULL
              AND roster.event_id IS NOT NULL
              AND ${getEventCollegeExemptionFilterSql("e.id", "ys.college_key")}
              AND ${getEventYearLevelExemptionFilterSql("e.id", "$1::text", "ys.college_key")}
            THEN 1 ELSE 0 END,
          0
        ) > 0 THEN ys.student_key
      END)::INT AS penalties_after,
      COALESCE(BOOL_OR(existing.id IS NOT NULL), FALSE) AS already_exempted,
      COALESCE(BOOL_OR(roster.event_id IS NOT NULL), FALSE) AS in_roster_scope
    FROM attendance_events e
    LEFT JOIN year_students ys ON TRUE
    LEFT JOIN event_roster_scope roster
      ON roster.event_id = e.id
     AND roster.school_year_id = e.school_year_id
     AND roster.college_key = ys.college_key
    LEFT JOIN attendance a ON a.event_id = e.id AND a.student_key = ys.student_key
    LEFT JOIN attendance_event_year_level_exemptions existing
      ON existing.event_id = e.id
     AND existing.year_level_key = $1::text
     AND existing.college_key IS NOT DISTINCT FROM $3::text
    WHERE e.id = ANY($4::uuid[])
      AND e.school_year_id = $2::uuid
    GROUP BY e.id
    ORDER BY e.event_order, e.name
  `, [yearLevelKey, schoolYearId, collegeKey, eventIds]);

  return rows.rows;
}

export async function createEventYearLevelExemptions(input: {
  yearLevels?: unknown;
  college?: unknown;
  eventIds?: unknown;
  reason?: unknown;
  schoolYearId?: unknown;
  createdBy?: unknown;
  onProgress?: (progress: SaveEventExemptionsProgress) => void;
}, context?: MaintenancePrimaryContext) {
  const requestedYearLevels = Array.isArray(input.yearLevels)
    ? uniqueCleanTextValues(input.yearLevels.map(String))
    : [];
  const normalizedYearLevels = Array.from(new Set(
    requestedYearLevels.map(normalizeYearLevelKey).filter((key): key is string => Boolean(key)),
  ));
  const collegeLabel = cleanText(input.college) || null;
  const collegeKey = collegeLabel ? normalizeCollegeKey(collegeLabel) : null;
  const schoolYearId = cleanText(input.schoolYearId);
  const createdBy = cleanText(input.createdBy) || null;
  const reason = cleanText(input.reason) || null;
  const eventIds = Array.isArray(input.eventIds)
    ? uniqueCleanTextValues(input.eventIds.map(String))
    : [];

  if (!requestedYearLevels.length || normalizedYearLevels.length !== requestedYearLevels.length) {
    throw createValidationError("Select at least one valid year level.");
  }
  if (collegeLabel && !collegeKey) throw createValidationError("College is invalid.");
  if (!schoolYearId) throw createValidationError("School year is required.");
  if (!eventIds.length) throw createValidationError("Select at least one event.");

  const emit = (progress: SaveEventExemptionsProgress) => {
    input.onProgress?.(progress);
  };
  const totalExemptions = normalizedYearLevels.length * eventIds.length;

  emit({
    stage: "validating",
    percent: 5,
    message: `Validating ${normalizedYearLevels.length} year level${normalizedYearLevels.length === 1 ? "" : "s"} and ${eventIds.length} event${eventIds.length === 1 ? "" : "s"}.`,
    completed: 0,
    total: totalExemptions,
  });

  return primaryTransaction(context,async (client) => {
    emit({
      stage: "waiting_for_lock",
      percent: 10,
      message: "Waiting for attendance recalculation access.",
    });
    if (!context) await lockAttendanceAbsenceSync(client);
    const eventResult = await client.query<{ id: string }>(
      `SELECT id FROM attendance_events WHERE id = ANY($1::uuid[]) AND school_year_id = $2`,
      [eventIds, schoolYearId],
    );
    if (eventResult.rows.length !== eventIds.length) {
      throw createValidationError("One or more events do not belong to the selected school year.");
    }

    let completedExemptions = 0;
    for (const yearLevelKey of normalizedYearLevels) {
      const yearLevelLabel = getCanonicalYearLevelLabel(yearLevelKey);
      for (const eventId of eventIds) {
        emit({
          stage: "saving_exemptions",
          percent: 18 + Math.floor((completedExemptions / Math.max(totalExemptions, 1)) * 12),
          message: `Saving ${yearLevelLabel} exemption ${completedExemptions + 1} of ${totalExemptions}.`,
          completed: completedExemptions,
          total: totalExemptions,
        });
        const updated = await client.query(
          `
            UPDATE attendance_event_year_level_exemptions
            SET school_year_id = $1,
                year_level_label = $4,
                college_label = $6,
                reason = $7,
                updated_at = NOW()
            WHERE event_id = $2
              AND year_level_key = $3
              AND college_key IS NOT DISTINCT FROM $5::text
          `,
          [schoolYearId, eventId, yearLevelKey, yearLevelLabel, collegeKey, collegeLabel, reason],
        );
        if (!updated.rowCount) {
          await client.query(
            `
              INSERT INTO attendance_event_year_level_exemptions (
                school_year_id, event_id, year_level_key, year_level_label,
                college_key, college_label, reason, created_by
              ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
            `,
            [schoolYearId, eventId, yearLevelKey, yearLevelLabel, collegeKey, collegeLabel, reason, createdBy],
          );
        }
        completedExemptions += 1;
      }
    }

    const applied = await applyExemptionsToPendingAttendanceRequests(client, {
      schoolYearId,
      skipLocked: true,
    });
    emit({
      stage: "collecting_students",
      percent: 32,
      message: `Applied exemptions to ${applied.requestsUpdated} pending attendance request(s).`,
      completed: completedExemptions,
      total: totalExemptions,
    });
    const affectedStudentIds = new Set<string>();
    for (const yearLevelKey of normalizedYearLevels) {
      const studentIds = await getYearLevelStudentIds(client, yearLevelKey, schoolYearId, collegeKey);
      studentIds.forEach((studentId) => affectedStudentIds.add(studentId));
    }

    emit({
      stage: "syncing_absences",
      percent: 40,
      message: `Recalculating absences for ${affectedStudentIds.size} affected student${affectedStudentIds.size === 1 ? "" : "s"}.`,
    });
    if (context) context.defer({schoolYearId,studentIds:[...affectedStudentIds]});
    else {
    await syncAbsencesForStudents(client, Array.from(affectedStudentIds), schoolYearId);
    await refreshDerivedAttendanceResultsForSchoolYearsWithClient(
      client,
      [schoolYearId],
      (progress) => {
        const progressMap = {
          refreshing_final_results: {
            percent: 56,
            message: "Refreshing final attendance results.",
          },
          refreshing_calculations: {
            percent: 72,
            message: "Refreshing attendance calculations.",
          },
          refreshing_penalties: {
            percent: 88,
            message: "Refreshing fines and penalties.",
          },
        } as const;
        const mapped = progressMap[progress.stage];
        emit({
          stage: progress.stage,
          percent: mapped.percent,
          message: mapped.message,
          completed: progress.scopeIndex,
          total: progress.scopeTotal,
        });
      },
    );

    }

    emit({
      stage: "finalizing",
      percent: 97,
      message: "Finalizing saved year level exemptions.",
      completed: totalExemptions,
      total: totalExemptions,
    });

    const saved = await client.query<EventYearLevelExemption>(`
      SELECT x.*, e.name AS event_name
      FROM attendance_event_year_level_exemptions x
      JOIN attendance_events e ON e.id = x.event_id
      WHERE x.school_year_id = $1
        AND x.year_level_key = ANY($2::text[])
        AND x.college_key IS NOT DISTINCT FROM $3::text
      ORDER BY x.year_level_key, e.event_order, e.name
    `, [schoolYearId, normalizedYearLevels, collegeKey]);
    return saved.rows;
  });
}

export async function deleteEventYearLevelExemptionsBulk(input: {
  yearLevels?: unknown;
  college?: unknown;
  eventIds?: unknown;
  schoolYearId?: unknown;
}) {
  const requestedYearLevels = Array.isArray(input.yearLevels)
    ? uniqueCleanTextValues(input.yearLevels.map(String))
    : [];
  const yearLevelKeys = Array.from(new Set(
    requestedYearLevels.map(normalizeYearLevelKey).filter((key): key is string => Boolean(key)),
  ));
  const collegeLabel = cleanText(input.college) || null;
  const collegeKey = collegeLabel ? normalizeCollegeKey(collegeLabel) : null;
  const schoolYearId = cleanText(input.schoolYearId);
  const eventIds = Array.isArray(input.eventIds)
    ? uniqueCleanTextValues(input.eventIds.map(String))
    : [];

  if (!yearLevelKeys.length || yearLevelKeys.length !== requestedYearLevels.length) {
    throw createValidationError("Select at least one valid year level.");
  }
  if (collegeLabel && !collegeKey) throw createValidationError("College is invalid.");
  if (!schoolYearId || !isUuid(schoolYearId)) throw createValidationError("School year ID is invalid.");
  if (!eventIds.length || eventIds.some((eventId) => !isUuid(eventId))) {
    throw createValidationError("Select valid event IDs.");
  }

  return withTransaction(async (client) => {
    await lockAttendanceAbsenceSync(client);
    const deleted = await client.query<Omit<EventYearLevelExemption, "event_name">>(`
      DELETE FROM attendance_event_year_level_exemptions
      WHERE school_year_id = $1
        AND year_level_key = ANY($2::text[])
        AND college_key IS NOT DISTINCT FROM $3::text
        AND event_id = ANY($4::uuid[])
      RETURNING *
    `, [schoolYearId, yearLevelKeys, collegeKey, eventIds]);

    const affectedStudentIds = new Set<string>();
    for (const yearLevelKey of yearLevelKeys) {
      const studentIds = await getYearLevelStudentIds(client, yearLevelKey, schoolYearId, collegeKey);
      studentIds.forEach((studentId) => affectedStudentIds.add(studentId));
    }
    await syncAbsencesForStudents(client, Array.from(affectedStudentIds), schoolYearId);
    await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, [schoolYearId]);
    return deleted.rows;
  });
}

export async function deleteEventYearLevelExemption(idValue: unknown) {
  const id = cleanText(idValue);
  if (!id) throw createValidationError("Exemption ID is required.");

  return withTransaction(async (client) => {
    await lockAttendanceAbsenceSync(client);
    const found = await client.query<EventYearLevelExemption>(`
      SELECT x.*, e.name AS event_name
      FROM attendance_event_year_level_exemptions x
      JOIN attendance_events e ON e.id = x.event_id
      WHERE x.id = $1
      FOR UPDATE OF x
    `, [id]);
    const exemption = found.rows[0];
    if (!exemption) throw createValidationError("Event year level exemption not found.", 404);

    await client.query(`DELETE FROM attendance_event_year_level_exemptions WHERE id = $1`, [id]);
    if (exemption.school_year_id) {
      const studentIds = await getYearLevelStudentIds(
        client,
        exemption.year_level_key,
        exemption.school_year_id,
        exemption.college_key,
      );
      await syncAbsencesForStudents(client, studentIds, exemption.school_year_id);
      await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, [exemption.school_year_id]);
    }
    return exemption;
  });
}
