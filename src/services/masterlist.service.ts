import { createHash } from "node:crypto";
import type { PoolClient } from "pg";
import * as XLSX from "xlsx";
import type { MasterlistStatus, SchoolYearRecord, StudentMasterlistRecord, StudentMasterlistImportRecord, ParsedAttendanceRow, MaintenanceJob } from "../database/model/schema.model";
import { pool, withTransaction, afterTransactionCommit } from "../lib/db";
import { getSchoolYearMetadataLabels, validateXlsxContainer, normalizeYearLevelKey, normalizeCollegeKey, getYearLevelKeySql, lockAttendanceAbsenceSync, refreshDerivedAttendanceResultsForSchoolYearsWithClient, refreshAttendanceFinalResultsWithClient, bumpDerivedResultVersionWithClient, processAttendanceChangeWithClient, prepareMasterlistDerivedRefresh, finishMasterlistDerivedRefresh, refreshPenaltyResultsForSchoolYearWithClient, listAttendanceFinalResults, listFinalAttendanceEventRoster, syncAbsencesForStudents, attendanceEventRosterScopeCteSql, attendanceEventParticipationCteSql } from "./attendance.service";
import { getAttendanceRecordVisibilitySql } from "./attendance-result-visibility";
import { normalizeAttendanceStudentKey, normalizeStudentNumberKey, normalizeNameKey, normalizeProgram, cleanProgram, collegeForProgram, parseStudentNumberParts, isPlaceholderStudentNumber, nameTokens, nameTokensAgree, nameKeysAgree, sharedNameTokenCount, nameTokenSignatures, repairNameMojibake, surnameTokensOverlap, joinedGivenNamesAgree, masterlistNameMatchRank, masterlistNameSignatures, studentIdSimilarity, programInitials } from "./masterlist-normalize";

const bad = (message: string) => Object.assign(new Error(message), { statusCode: 400, expose: true });
export type MasterlistProgress = {
  stage: "parsing" | "saving_masterlist" | "reconciling_records" | "remapping_overrides" | "updating_students" | "syncing_absences" | "refreshing_final_results" | "refreshing_penalties" | "finalizing";
  percent: number;
  message: string;
  table?: string;
  processed?: number;
  total?: number;
  chunkIndex?: number;
  chunkTotal?: number;
};
type ProgressCallback = (progress: MasterlistProgress) => void;
const MASTERLIST_CHUNK_SIZE = 500;
const MASTERLIST_REFRESH_CHUNK_SIZE = 50;
function checkCancelled(isCancelled?: () => boolean) {
  if (isCancelled?.()) throw Object.assign(new Error("Masterlist operation was cancelled."), { statusCode: 499 });
}
async function yieldChunk(isCancelled?: () => boolean) {
  await new Promise<void>(resolve => setImmediate(resolve));
  checkCancelled(isCancelled);
}
function progressReporter(onProgress?: ProgressCallback, isCancelled?: () => boolean): ProgressCallback {
  let percent = 0;
  return progress => {
    checkCancelled(isCancelled);
    percent = Math.max(percent, Math.min(100, Math.max(0, progress.percent)));
    onProgress?.({ ...progress, percent });
  };
}
export function isMasterlistSchoolYear(year: SchoolYearRecord | undefined | null): boolean {
  return !!year && year.semester === "first_semester" && (getSchoolYearMetadataLabels(year).some(label => /2026\s*[-–—/]\s*2027/.test(label)) || (new Date(year.starts_at).getUTCFullYear() === 2026 && new Date(year.ends_at).getUTCFullYear() === 2027));
}
export const ZERO_ATTENDANCE_MASTERLIST_MESSAGE = "Zero attendance is not needed: every masterlist student is already listed on the Attendance page with all expected events marked absent.";
export const MANUAL_ATTENDANCE_MASTERLIST_MESSAGE = "Manual attendance is disabled while the masterlist is active. Use the Attendance page: search the student, open Events, then use + / − to add or subtract events.";
export function masterlistActiveError(message: string) {
  return Object.assign(new Error(message), { statusCode: 409, expose: true, code: "MASTERLIST_ACTIVE" });
}
export async function isMasterlistActiveForSchoolYear(client: PoolClient, schoolYearId: string | null | undefined, fallback?: { eventId?: string; eventIds?: string[] }): Promise<boolean> {
  const { rows } = await client.query<{ active: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM student_masterlist ml
      WHERE (ml.school_year_id = COALESCE($1::uuid,
        CASE WHEN $3::boolean THEN COALESCE(
          (SELECT school_year_id FROM attendance_events WHERE id = $2::uuid),
          (SELECT id FROM school_years WHERE is_active ORDER BY starts_at DESC LIMIT 1)
        ) END)
        OR ml.school_year_id IN (SELECT school_year_id FROM attendance_events WHERE id = ANY($4::uuid[])))
      AND public.is_masterlist_school_year(ml.school_year_id)
    ) AS active
  `, [schoolYearId ?? null, fallback?.eventId ?? null, fallback !== undefined, fallback?.eventIds ?? []]);
  return rows[0]?.active === true;
}
type MasterlistStatusResult = { active: boolean; schoolYearId: string | null; schoolYearName: string | null; studentCount: number };
const MASTERLIST_STATUS_TTL_MS = 5_000;
let masterlistStatusCache: { value: MasterlistStatusResult; expiresAt: number } | undefined;
let masterlistStatusInFlight: Promise<MasterlistStatusResult> | undefined;
let masterlistStatusGeneration = 0;
export function invalidateMasterlistStatusCache() {
  masterlistStatusGeneration++;
  masterlistStatusCache = undefined;
  masterlistStatusInFlight = undefined;
}
export async function getMasterlistStatus(): Promise<MasterlistStatusResult> {
  if (masterlistStatusCache && masterlistStatusCache.expiresAt > Date.now()) return masterlistStatusCache.value;
  if (masterlistStatusInFlight) return masterlistStatusInFlight;
  const generation = masterlistStatusGeneration;
  const request = pool.query<{ id: string; name: string; count: string }>(`
    SELECT sy.id, sy.name, CASE WHEN public.is_masterlist_school_year(sy.id) THEN
      (SELECT COUNT(*) FROM student_masterlist ml WHERE ml.school_year_id = sy.id) ELSE 0 END AS count
    FROM (SELECT id, name FROM school_years WHERE is_active ORDER BY starts_at DESC LIMIT 1) sy
  `).then(({ rows }) => {
    // An older read must not repopulate the cache after a committed write.
    if (generation !== masterlistStatusGeneration) return getMasterlistStatus();
    const year = rows[0];
    const studentCount = Number(year?.count ?? 0);
    const value = { active: studentCount > 0, schoolYearId: year?.id ?? null, schoolYearName: year?.name ?? null, studentCount };
    masterlistStatusCache = { value, expiresAt: Date.now() + MASTERLIST_STATUS_TTL_MS };
    return value;
  }).finally(() => {
    if (generation === masterlistStatusGeneration) masterlistStatusInFlight = undefined;
  });
  masterlistStatusInFlight = request;
  return request;
}
async function activeYear(client: PoolClient) {
  const year = (await client.query<SchoolYearRecord>("SELECT * FROM school_years WHERE is_active ORDER BY starts_at DESC LIMIT 1")).rows[0];
  if (!isMasterlistSchoolYear(year)) throw bad("Masterlist is only available for the active 1st Semester, A.Y. 2026-2027.");
  return year;
}
function checkFilename(file: string, year: SchoolYearRecord) {
  if (!isMasterlistSchoolYear(year)) throw bad("The filename cannot be associated with the active school year.");
  const semesters = [...file.matchAll(/(?:\b|_)(1ST|2ND|FIRST|SECOND)[\s_-]*SEMESTER/gi)];
  const years = [...file.matchAll(/(\d{4})\s*[-–—]\s*(\d{4})/g)];
  if (semesters.some(m => !/^(1ST|FIRST)$/i.test(m[1])) || years.some(m => m[1] !== "2026" || m[2] !== "2027")) throw bad("The filename conflicts with the active school year.");
}
type Profile = { studentId: string; name: string; program?: string | null; college?: string | null; yearLevel?: string | null; reconciledStudentNumber?: string };
type Resolution = { status: MasterlistStatus; master?: StudentMasterlistRecord; reason?: string };
export type MasterIndex = { rows: StudentMasterlistRecord[]; ids: Map<string, StudentMasterlistRecord>; names: Map<string, StudentMasterlistRecord[]>; tokens: Map<string, StudentMasterlistRecord[]>; serials: Map<string, StudentMasterlistRecord[]> };
export type MasterlistCache = Map<string, MasterIndex>;

export async function loadMasterlist(client: PoolClient, schoolYearId: string, cache: MasterlistCache = new Map()): Promise<MasterIndex> {
  const cached = cache.get(schoolYearId); if (cached) return cached;
  const year = (await client.query<SchoolYearRecord>("SELECT * FROM school_years WHERE id=$1", [schoolYearId])).rows[0];
  const rows = isMasterlistSchoolYear(year) ? (await client.query<StudentMasterlistRecord>("SELECT * FROM student_masterlist WHERE school_year_id=$1", [schoolYearId])).rows : [];
  const index: MasterIndex = { rows, ids: new Map(), names: new Map(), tokens: new Map(), serials: new Map() };
  let processed = 0;
  for (const row of rows) {
    if (++processed % 200 === 0) await yieldChunk();
    row.name_key = normalizeNameKey(`${row.given_name} ${row.last_name}`);
    const parts = parseStudentNumberParts(row.student_number_key);
    if (parts) {
      index.ids.set(normalizeStudentNumberKey(row.student_number_key), row);
      const serialRows = index.serials.get(parts.serial) ?? [];
      serialRows.push(row); index.serials.set(parts.serial, serialRows);
    }
    index.names.set(row.name_key, [...(index.names.get(row.name_key) ?? []), row]);
    for (const signature of masterlistNameSignatures(`${row.given_name} ${row.last_name}`)) {
      const candidates = index.tokens.get(signature) ?? [];
      candidates.push(row); index.tokens.set(signature, candidates);
    }
  }
  cache.set(schoolYearId, index); return index;
}
export function resolveMasterlistProfile(index: MasterIndex, profile: Profile): Resolution {
  if (!index.rows.length) return { status: "no_masterlist" };
  if (profile.reconciledStudentNumber) {
    const master = index.ids.get(normalizeStudentNumberKey(profile.reconciledStudentNumber));
    if (master) return { status: "matched_by_id", master };
  }
  const id = normalizeStudentNumberKey(profile.studentId);
  const owner = isPlaceholderStudentNumber(profile.studentId) ? undefined : index.ids.get(id);
  const rank = (r: StudentMasterlistRecord) => masterlistNameMatchRank(profile.name, r.last_name, r.given_name);
  // An exact name candidate takes precedence over a merely fuzzy ID/name match.
  // Only candidates at the best name rank are eligible for tie-breaking.
  const possible = new Set(masterlistNameSignatures(profile.name).flatMap(signature => index.tokens.get(signature) ?? []));
  if (owner) possible.add(owner);
  const ranked = [...possible].map(master => ({ master, rank: rank(master) })).filter(r => r.rank > 0);
  const best = ranked.reduce((max, r) => Math.max(max, r.rank), 0);
  let candidates = ranked.filter(r => r.rank === best).map(r => r.master);
  if (owner && (!normalizeNameKey(profile.name) || candidates.some(r => r.id === owner.id))) {
    return { status: "matched_by_id", master: owner };
  }
  let similarity = 0;
  const wasAmbiguous = candidates.length > 1;
  if (wasAmbiguous) {
    const narrow = (predicate: (m: StudentMasterlistRecord) => boolean) => {
      if (candidates.length <= 1) return;
      const filtered = candidates.filter(predicate);
      if (filtered.length) candidates = filtered;
    };
    if (!isPlaceholderStudentNumber(profile.studentId)) {
      similarity = Math.max(...candidates.map(m => studentIdSimilarity(profile.studentId, m.student_number)));
      if (similarity > 0) narrow(m => studentIdSimilarity(profile.studentId, m.student_number) === similarity);
    }
    const college = normalizeCollegeKey(collegeForProgram(profile.program) ?? profile.college);
    const year = normalizeYearLevelKey(profile.yearLevel);
    const program = programInitials(profile.program);
    if (college) narrow(m => normalizeCollegeKey(m.college) === college);
    if (year) narrow(m => normalizeYearLevelKey(m.year_level) === year);
    if (program) narrow(m => programInitials(m.program) === program);
  }
  if (candidates.length === 1) {
    const master = candidates[0];
    const parts = parseStudentNumberParts(profile.studentId);
    const target = parseStudentNumberParts(master.student_number_key);
    const partialAgrees = !owner && parts && target && parts.serial === target.serial &&
      (!parts.year || parts.year === target.year) && (!parts.letter || parts.letter === target.letter);
    return { status: owner && owner.id !== master.id ? "id_name_mismatch" : (wasAmbiguous ? similarity >= 2 : partialAgrees) ? "matched_by_partial_id" : "matched_by_name", master };
  }
  return { status: "unmatched", reason: candidates.length > 1
    ? "Ambiguous name: multiple masterlist students match. Correct the student ID and name."
    : owner ? "Student ID and name conflict; no unique masterlist name match."
      : "No unique masterlist student matches the uploaded ID and name." };
}
export async function resolveStudentAgainstMasterlist(client: PoolClient, schoolYearId: string, profile: Profile, cache: MasterlistCache = new Map()): Promise<Resolution> {
  return resolveMasterlistProfile(await loadMasterlist(client, schoolYearId, cache), profile);
}
export async function reconcileAttendanceRow(client: PoolClient, schoolYearId: string, row: ParsedAttendanceRow, cache: MasterlistCache): Promise<ParsedAttendanceRow> {
  const original = row.masterlist_original ?? { studentId: row.studentId, name: row.name, college: row.college, program: row.program, yearLevel: row.yearLevel };
  const result = await resolveStudentAgainstMasterlist(client, schoolYearId, original, cache);
  if (result.status === "no_masterlist") { const { masterlist_original: _original, ...unchanged } = row; return unchanged; }
  const m = result.master;
  const warnings = (row.warnings ?? []).filter(w => !w.startsWith("Masterlist: "));
  if (!m) return { ...row, masterlist_status: "unmatched", masterlist_original: original,
    warnings: [...warnings, `Masterlist: ${result.reason ?? "No unique match."}`],
    errors: row.errors.filter(e => !e.includes(": unrecognised college ")) };
  return { ...row, studentId: m.student_number, name: m.full_name, college: m.college ?? undefined,
    program: m.program ?? undefined, yearLevel: m.year_level ?? undefined,
    masterlist_status: result.status, masterlist_original: original, warnings,
    errors: row.errors.filter(e => !e.includes(": unrecognised college ") && e !== "Student ID is required." && e !== "Name is required." && e !== "A usable Student ID or Name is required.") };

}

export async function applyMasterlistReconciliation(client: PoolClient, schoolYearId: string, row: ParsedAttendanceRow, studentNumber: string, cache: MasterlistCache): Promise<ParsedAttendanceRow> {
  const index = await loadMasterlist(client, schoolYearId, cache);
  const master = index.ids.get(normalizeStudentNumberKey(studentNumber));
  if (!master) throw bad(`Row ${row.rowNumber}: ${studentNumber} is not in the masterlist for this school year.`);
  const original = {
    ...(row.masterlist_original ?? { studentId: row.studentId, name: row.name, college: row.college, program: row.program, yearLevel: row.yearLevel }),
    reconciledStudentNumber: master.student_number,
  };
  return reconcileAttendanceRow(client, schoolYearId, { ...row, masterlist_original: original }, cache);
}

const scopedTables = ["attendance_records", "manual_attendance_records", "attendance_requests", "attendance_final_results", "penalty_results", "fines"] as const;
// Only tables with physical year_level, program and college columns.
// penalty_results and fines carry identity and penalty data, not full profiles.
const profileTables: readonly string[] = [
  "attendance_records", "manual_attendance_records", "attendance_requests", "attendance_final_results",
];

// Canonical rows may be skipped only in non-source tables.
const skipsCanonicalRows = (table: string) => table !== "attendance_records" && table !== "manual_attendance_records";
// A row identical to its masterlist profile can only reconcile to itself (no-op).
function canonicalMasterlistRowSql(table: string, alias: string) {
  const full = (profileTables as readonly string[]).includes(table);
  return `EXISTS (SELECT 1 FROM student_masterlist ml
    WHERE ml.school_year_id = ${alias}.school_year_id
      AND ml.student_number_key = public.masterlist_student_number_key(${alias}.student_id)
      AND ml.student_number = ${alias}.student_id
      AND ml.full_name = ${alias}.name
      ${full ? `AND ml.program IS NOT DISTINCT FROM ${alias}.program
      AND ml.college IS NOT DISTINCT FROM ${alias}.college
      AND ml.year_level IS NOT DISTINCT FROM ${alias}.year_level` : ""})`;
}
// Authoritative result tables are rebuilt from source tables by the refresh phases.
// A derived row whose student_id already equals an exact masterlist
// student_number is already at its destination and never needs remapping or
// merging, so only non-canonical IDs are scanned row by row.
const isDerivedTable = (table: string) => table === "attendance_final_results" || table === "penalty_results";
function canonicalDerivedIdSql(alias: string) {
  return `EXISTS (SELECT 1 FROM student_masterlist ml
    WHERE ml.school_year_id = ${alias}.school_year_id
      AND ml.student_number = ${alias}.student_id)`;
}
function reconcileRowFilterSql(table: string, alias: string) {
  if (isDerivedTable(table)) return ` AND NOT ${canonicalDerivedIdSql(alias)}`;
  return skipsCanonicalRows(table) ? ` AND NOT ${canonicalMasterlistRowSql(table, alias)}` : "";
}

// A global profile must not be inserted, updated or removed if another semester
// relies on the same identifier, including formatting variants of that identifier.
function otherTermReferences(studentIdSql: string, schoolYearSql: string) {
  return `${scopedTables.map(t => `SELECT 1 FROM ${t} WHERE school_year_id IS DISTINCT FROM ${schoolYearSql} AND public.masterlist_student_number_key(student_id)=public.masterlist_student_number_key(${studentIdSql})`).join(" UNION ALL ")} UNION ALL SELECT 1 FROM attendance_student_event_overrides WHERE school_year_id IS DISTINCT FROM ${schoolYearSql} AND public.masterlist_student_number_key(student_key)=public.masterlist_student_number_key(${studentIdSql})`;
}
// Never overwrite a global profile with evidence belonging to another term.
export async function upsertMasterlistStudent(client: PoolClient, year: string, row: ParsedAttendanceRow) {
  if (isPlaceholderStudentNumber(row.studentId) || row.masterlist_status === "unmatched") return;
  const matched = true;
  await client.query("SELECT set_config('penalyze.masterlist_school_year',$1,true)", [year]);
  await client.query(`INSERT INTO students(student_id,name,year_level,program,college,institution)
    SELECT $1,$2,$3,$4,$5,$6 WHERE NOT EXISTS (${otherTermReferences("$1::text", "$7::uuid")})
    ON CONFLICT ((LOWER(TRIM(student_id)))) DO UPDATE SET
      student_id=CASE WHEN $8::boolean THEN EXCLUDED.student_id ELSE students.student_id END,
      name=EXCLUDED.name,
      year_level=CASE WHEN $8::boolean THEN EXCLUDED.year_level ELSE COALESCE(EXCLUDED.year_level,students.year_level) END,
      program=CASE WHEN $8::boolean THEN EXCLUDED.program ELSE COALESCE(EXCLUDED.program,students.program) END,
      college=CASE WHEN $8::boolean THEN EXCLUDED.college ELSE COALESCE(EXCLUDED.college,students.college) END,
      institution=COALESCE(EXCLUDED.institution,students.institution),updated_at=NOW()`,
    [row.studentId,row.name,row.yearLevel ?? null,row.program ?? null,row.college ?? null,row.institution ?? null,year,matched]);
  await client.query("SELECT set_config('penalyze.masterlist_school_year','',true)");
}
type Existing = { masterlist_original?: ParsedAttendanceRow["masterlist_original"] | null; masterlist_status?: MasterlistStatus | null; id: string; student_id: string; name: string; program: string | null; college: string | null; year_level: string | null };
type ReconcileUpdate = Array<{ id: string; student_id: string; name: string; year_level: string | null; program: string | null; college: string | null; masterlist_original?: ParsedAttendanceRow["masterlist_original"]; masterlist_status?: MasterlistStatus }>;
const derivedTables = ["attendance_final_results", "penalty_results"] as const;
function initialSummary(schoolYear: SchoolYearRecord, index: MasterIndex) {
  return { schoolYear, masterlistRows: index.rows.length, matchedById: 0, matchedByPartialId: 0, matchedByName: 0, idNameMismatches: 0, unmatched: 0, studentsUpdated: 0, recordsUpdated: 0, unmappedPrograms: [...new Set(index.rows.filter(r => !r.college).map(r => r.program ?? ""))] };
}
type ReconcileState = {
  summary: ReturnType<typeof initialSummary>;
  seen: string[];
  aliases: Record<string, string[]>;
  changed: string[];
  unresolvedAliases: string[];
  sourceProfiles: Record<string, string[]>;
  matched: string[];
  totals: number[];
  version: 4;
  mapping: { old: string; target: string }[];
  studentIds: string[];
  refreshKeys?: string[];
};
type ReconcileCursor = { id?: string; tableIndex: number; offset?: number; refreshOffset?: number; refreshBatchSize?: number; subphase?: string };
// Older approvals omitted masterlist_status. Recover only persisted manual rows
// that can be tied to an approved request, event and exact masterlist identity.
// Never recreate deleted rows or override a later officer attendance correction.
async function repairApprovedAttendanceSources(client: PoolClient, schoolYearId: string, afterId: string | null, limit: number): Promise<string[]> {
  const result = await client.query<{ student_id: string }>(`
    WITH batch AS MATERIALIZED (SELECT id FROM manual_attendance_records WHERE school_year_id=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT $3)
    UPDATE manual_attendance_records mar
    SET student_id = ml.student_number, name = ml.full_name, college = ml.college,
        program = ml.program, year_level = ml.year_level, masterlist_status = 'matched_by_id',
        masterlist_original = COALESCE(mar.masterlist_original, jsonb_build_object(
          'studentId', mar.student_id, 'name', mar.name, 'college', mar.college,
          'program', mar.program, 'yearLevel', mar.year_level))
          || jsonb_build_object('reconciledStudentNumber', ml.student_number),
        updated_at = NOW()
    FROM student_masterlist ml
    WHERE mar.id IN (SELECT id FROM batch) AND mar.school_year_id = $1 AND ml.school_year_id = mar.school_year_id
      AND ml.student_number_key = public.masterlist_student_number_key(COALESCE(NULLIF(mar.masterlist_original->>'reconciledStudentNumber',''),mar.student_id))
      AND mar.attendance_type = 'manual' AND mar.event_id IS NOT NULL
      AND (mar.masterlist_status IS NULL OR mar.masterlist_status IN ('no_masterlist','unmatched'))
      AND EXISTS (
        SELECT 1 FROM attendance_requests ar
        JOIN attendance_request_events are ON are.request_id = ar.id AND are.event_id = mar.event_id
        JOIN attendance_events ae ON ae.id = are.event_id AND ae.school_year_id = ar.school_year_id
        WHERE ar.school_year_id = mar.school_year_id AND ar.status = 'approved'
          AND ar.request_type = 'event_review'
          AND (public.masterlist_student_number_key(ar.student_id) = ml.student_number_key OR (mar.masterlist_original->>'reconciledStudentNumber' IS NOT NULL AND mar.remarks = 'Approved attendance request (' || ar.id::text || ').'))
          AND (mar.remarks = 'Approved attendance request. Evidence: ' || are.evidence_url OR mar.remarks = 'Approved attendance request (' || ar.id::text || ').')
      )
    RETURNING mar.student_id
  `, [schoolYearId,afterId,limit]);
  return result.rows.map(row => row.student_id);
}

async function planReconciliation(client: PoolClient, schoolYear: SchoolYearRecord, cache: MasterlistCache = new Map()): Promise<ReconcileState> {
  const index = await loadMasterlist(client, schoolYear.id, cache);
  if (!index.rows.length) throw bad("Upload a masterlist before reconciling.");
  const totals: number[] = [];
  for (const table of scopedTables) {
    const visibility = table === "attendance_records" ? ` AND ${getAttendanceRecordVisibilitySql(table)}` : "";
    // Count only rows that need reconciliation in non-source tables.
    const canonicalFilter = reconcileRowFilterSql(table, table);
    const count = await client.query<{ count: string }>(`SELECT COUNT(*) AS count FROM ${table} WHERE school_year_id=$1${visibility}${canonicalFilter}`, [schoolYear.id]);
    totals.push(Number(count.rows[0].count));
  }
  return { summary: initialSummary(schoolYear,index), seen: [], aliases: {}, changed: [], unresolvedAliases: [], sourceProfiles: {}, matched: [], totals, version: 4, mapping: [], studentIds: [] };
}
async function absenceStudentIds(client: PoolClient, schoolYearId: string) {
  const rows = (await client.query<{ student_id: string }>(`SELECT student_number AS student_id FROM student_masterlist WHERE school_year_id=$1 UNION SELECT DISTINCT ar.student_id FROM attendance_records ar WHERE school_year_id=$1 AND ${getAttendanceRecordVisibilitySql("ar")} AND ar.masterlist_status IS DISTINCT FROM 'unmatched'`, [schoolYearId])).rows;
  const ids = [...new Set<string>(rows.map(row => normalizeAttendanceStudentKey(row.student_id)).filter(Boolean))];
  return ids.sort();
}
function reconciliationStage(phase: string): MasterlistProgress["stage"] {
  if (phase === "queued") return "parsing";
  if (phase === "primary") return "reconciling_records";
  if (phase === "normalize_masterlist") return "saving_masterlist";
  if (phase.startsWith("reconcile:") || phase.startsWith("dedupe:")) return "reconciling_records";
  if (phase === "remap_overrides") return "remapping_overrides";
  if (phase === "update_students") return "updating_students";
  if (phase === "sync_absences") return "syncing_absences";
  if (phase === "refresh_final_results") return "refreshing_final_results";
  if (phase === "refresh_calculations") return "refreshing_penalties";
  if (phase === "refresh_penalties") return "refreshing_penalties";
  return "finalizing";
}
export { reconciliationStage };
async function reconcileStep(client: PoolClient, schoolYear: SchoolYearRecord, phase: string, cursor: ReconcileCursor, state: ReconcileState, rebuild: boolean, cache: MasterlistCache = new Map(), checkpointRefresh = false, fullAbsenceSync = true) {
  afterTransactionCommit(client, invalidateMasterlistStatusCache);
  if (phase === "refresh_calculations") {
    phase = "refresh_penalties";
    delete state.refreshKeys;
    cursor = {tableIndex:0};
  }
  const summary = state.summary;
  const batchSize = cursor.refreshBatchSize ?? MASTERLIST_CHUNK_SIZE;
  const index = await loadMasterlist(client, schoolYear.id, cache);
  if (!index.rows.length) throw bad("Upload a masterlist before reconciling.");
  const seen = new Set(state.seen), changed = new Set(state.changed), unresolvedAliases = new Set(state.unresolvedAliases), matched = new Set(state.matched);
  const aliases = new Map(Object.entries(state.aliases).map(([key, values]) => [key, new Set(values)]));
  const sourceProfiles = new Map(Object.entries(state.sourceProfiles).map(([key, values]) => [key, new Set(values)]));
  const byId = new Map(index.rows.map(row => [row.id,row]));
  const resolutionCache = new Map<string, Resolution>();
  let nextPhase = phase, nextCursor = {...cursor}, processed = 0, total = 0, percent = 0, message = "", done = false;
  const nextTable = () => { nextCursor = {tableIndex:cursor.tableIndex+1}; nextPhase = scopedTables[nextCursor.tableIndex] ? `reconcile:${scopedTables[nextCursor.tableIndex]}` : "remap_overrides"; };
  if (phase === "normalize_masterlist") {
    const rows = (await client.query<StudentMasterlistRecord>(`SELECT * FROM student_masterlist WHERE school_year_id=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT ${MASTERLIST_CHUNK_SIZE}`, [schoolYear.id,cursor.id ?? null])).rows;
      const profiles = rows.map(row => ({
        id: row.id, name_key: normalizeNameKey(`${row.given_name} ${row.last_name}`), college: row.college ?? collegeForProgram(row.program),
        last_name: repairNameMojibake(row.last_name), given_name: repairNameMojibake(row.given_name),
        full_name: repairNameMojibake(row.full_name),
      }));
      await client.query(`UPDATE student_masterlist m SET name_key=x.name_key,last_name=x.last_name,
        given_name=x.given_name,full_name=x.full_name,college=x.college,updated_at=NOW()
        FROM jsonb_to_recordset($1::jsonb) AS x(id uuid,name_key text,last_name text,given_name text,full_name text,college text)
        WHERE m.id=x.id AND (m.name_key,m.last_name,m.given_name,m.full_name,m.college)
          IS DISTINCT FROM (x.name_key,x.last_name,x.given_name,x.full_name,x.college)`, [JSON.stringify(profiles)]);
    processed = (cursor.offset ?? 0) + rows.length; total = index.rows.length;
    percent = 10 * Math.min(1,processed / Math.max(1,total)); message = `Normalizing masterlist: ${processed} / ${total}`;
    if (rows.length < MASTERLIST_CHUNK_SIZE) { const normalized = await loadMasterlist(client,schoolYear.id,new Map()); summary.unmappedPrograms = [...new Set(normalized.rows.filter(r=>!r.college).map(r=>r.program ?? ""))]; nextPhase = `reconcile:${scopedTables[0]}`; nextCursor = {tableIndex:0}; }
    else nextCursor = {tableIndex:0,id:rows[rows.length-1].id,offset:processed};
  } else if (phase.startsWith("reconcile:") || phase.startsWith("dedupe:")) {
    const table = scopedTables[cursor.tableIndex];
    if (!table) throw new Error("Invalid reconciliation table checkpoint.");
    if (phase === "reconcile:manual_attendance_records") {
      const repaired = await repairApprovedAttendanceSources(client, schoolYear.id,cursor.id ?? null,batchSize);
      summary.recordsUpdated += repaired.length;
      for (const studentId of repaired) changed.add(studentId);
    }
    const full = profileTables.includes(table);
    const isSource = table === "attendance_records" || table === "manual_attendance_records";
    const isDerived = derivedTables.some(value => value === table);
    const visibility = table === "attendance_records" ? ` AND ${getAttendanceRecordVisibilitySql(table)}` : "";
    total = state.totals[cursor.tableIndex];
    const grandTotal = state.totals.reduce((sum,count)=>sum+count,0);
    const completed = state.totals.slice(0,cursor.tableIndex).reduce((sum,count)=>sum+count,0);
    const updates: ReconcileUpdate = [];
    // Share identity-based summary accounting between canonical and chunk rows.
    // Count each masterlist student once (first status wins) and each unmatched
    // source identity once. Only the attendance source tables are counted, so
    // name variants in requests, fines and derived results cannot inflate the
    // totals beyond the number of masterlist rows.
    const countResolution = (key: string, resolution: Resolution) => {
      if (!isSource) return;
      const countKey = resolution.master ? `master:${resolution.master.id}` : `unmatched:${key}`;
      if (seen.has(countKey)) return;
      seen.add(countKey);
      if (resolution.status === "matched_by_id") summary.matchedById++;
      else if (resolution.status === "matched_by_partial_id") summary.matchedByPartialId++;
      else if (resolution.status === "matched_by_name") summary.matchedByName++;
      else if (resolution.status === "id_name_mismatch") summary.idNameMismatches++;
      else summary.unmatched++;
    };
    {
      const canonicalFilter = reconcileRowFilterSql(table, table);
      // Derived rows that already carry an exact masterlist ID only need their
      // display profile aligned. Do it in one set-based statement per table.
      if (cursor.id === undefined && isDerived) {
        const synced = await client.query(`UPDATE ${table} t SET name=ml.full_name${full ? ",year_level=ml.year_level,program=ml.program,college=ml.college" : ""},updated_at=NOW()
          FROM student_masterlist ml
          WHERE t.school_year_id=$1 AND ml.school_year_id=t.school_year_id AND ml.student_number=t.student_id
            AND (t.name${full ? ",t.year_level,t.program,t.college" : ""}) IS DISTINCT FROM (ml.full_name${full ? ",ml.year_level,ml.program,ml.college" : ""})`, [schoolYear.id]);
        summary.recordsUpdated += synced.rowCount ?? 0;
      }
      // Preserve matched students without queuing canonical rows for updates.
      if (cursor.id === undefined && skipsCanonicalRows(table) && !isDerived) {
        const canonical = (await client.query<{ student_id: string; name: string }>(
          `SELECT DISTINCT student_id, name FROM ${table} WHERE school_year_id=$1 AND ${canonicalMasterlistRowSql(table, table)}`,
          [schoolYear.id])).rows;
        for (const row of canonical) {
          const key = `${normalizeStudentNumberKey(row.student_id)}|${normalizeNameKey(row.name)}`;
          const original: Profile = { studentId: row.student_id, name: row.name };
          const profileKey = JSON.stringify([original.studentId, original.name, original.reconciledStudentNumber ?? "", original.college, original.program, original.yearLevel]);
          let resolution = resolutionCache.get(profileKey);
          if (!resolution) {
            resolution = resolveMasterlistProfile(index, original);
            resolutionCache.set(profileKey, resolution);
          }
          if (resolution.master) matched.add(resolution.master.student_number);
          countResolution(key, resolution);
        }
      }
      // Skip canonical rows in chunk selection only; derived ranking still sees all targets.
      const rows: Existing[] = (await client.query<Existing>(`SELECT id,student_id,name,${isSource ? "masterlist_original,masterlist_status," : ""}${full ? "program,college,year_level" : "NULL::text AS program,NULL::text AS college,NULL::text AS year_level"} FROM ${table} WHERE school_year_id=$1${visibility}${canonicalFilter} AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT ${batchSize}`, [schoolYear.id,cursor.id ?? null])).rows;
      for (const row of rows) {
        const original = row.masterlist_original ?? { studentId: row.student_id, name: row.name, program: row.program ?? undefined, college: row.college ?? undefined, yearLevel: row.year_level ?? undefined };
        const profileKey = JSON.stringify([original.studentId, original.name, original.reconciledStudentNumber ?? "", original.college, original.program, original.yearLevel]);
        let resolution = resolutionCache.get(profileKey);
        if (!resolution) {
          resolution = resolveMasterlistProfile(index, original);
          resolutionCache.set(profileKey, resolution);
        }
        const key = `${normalizeStudentNumberKey(original.studentId)}|${normalizeNameKey(original.name)}`;
        // Profile-less derived records can inherit a unique authoritative match from
        // the scoped source rows, but never guess between conflicting people.
        const prior = sourceProfiles.get(key);
        if (resolution.status === "unmatched" && !full && prior?.size === 1) {
          resolution = { status: "matched_by_name", master: byId.get([...prior][0]) };
        }
        countResolution(key, resolution);
        const m = resolution.master;
        if (!m) {
          if (table === "manual_attendance_records" && original.reconciledStudentNumber && row.masterlist_status === "matched_by_id") continue;
          if (isSource) unresolvedAliases.add(normalizeStudentNumberKey(original.studentId).toLowerCase());
          if (isSource && (row.masterlist_status !== "unmatched" || !row.masterlist_original)) {
            updates.push({ ...row, student_id: original.studentId, name: original.name, college: original.college ?? null, program: original.program ?? null, year_level: original.yearLevel ?? null, masterlist_original: original, masterlist_status: "unmatched" });
          }
          continue;
        }
        if (isSource) {
          const profiles = sourceProfiles.get(key) ?? new Set<string>();
          profiles.add(m.id); sourceProfiles.set(key, profiles);
        }
        matched.add(m.student_number);
        if (isSource) {
          const alias = normalizeStudentNumberKey(original.studentId).toLowerCase();
          const targets = aliases.get(alias) ?? new Set<string>(); targets.add(m.student_number); aliases.set(alias, targets);
        }
        const resolvedName = m.full_name;
        if (!isDerived && row.student_id === m.student_number && row.name === resolvedName && (!full || (row.program === m.program && row.college === m.college && row.year_level === m.year_level)) && (!isSource || (row.masterlist_original && row.masterlist_status === resolution.status))) continue;
        if (row.student_id !== m.student_number || row.name !== resolvedName || (full && (row.program !== m.program || row.college !== m.college || row.year_level !== m.year_level))) changed.add(m.student_number);
        updates.push({ id: row.id, student_id: m.student_number, name: resolvedName, year_level: m.year_level, program: m.program, college: m.college, ...(isSource ? { masterlist_original: {...original, reconciledStudentNumber: m.student_number}, masterlist_status: resolution.status } : {}) });
      }
      if (isDerived && updates.length) {
        const scope = table === "attendance_final_results" ? ", t.import_id" : "";
        const data = JSON.stringify(updates);
        // Only rank destinations touched by this checkpoint. A later chunk
        // that maps another alias to the same destination merges it then.
        const ranking = `WITH changes AS MATERIALIZED (SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(id uuid,student_id text)),
          targets AS MATERIALIZED (SELECT DISTINCT public.masterlist_student_number_key(student_id) AS key FROM changes),
          ranked AS (SELECT t.id, first_value(t.id) OVER w AS keep_id,row_number() OVER w AS rn
            FROM ${table} t LEFT JOIN changes c ON c.id=t.id
            WHERE t.school_year_id=$1 AND (c.id IS NOT NULL OR public.masterlist_student_number_key(t.student_id) IN (SELECT key FROM targets))
            WINDOW w AS (PARTITION BY public.masterlist_student_number_key(COALESCE(c.student_id,t.student_id))${scope}
              ORDER BY ${table === "penalty_results" ? "CASE t.status WHEN 'paid' THEN 0 WHEN 'waived' THEN 1 ELSE 2 END," : ""} t.updated_at DESC,t.id DESC))`;
        if (table !== "penalty_results") await client.query(`${ranking} UPDATE penalty_results p SET source_record_id=r.keep_id FROM ranked r WHERE r.rn>1 AND p.school_year_id=$1 AND p.source_table='${table}' AND p.source_record_id=r.id`, [schoolYear.id,data]);
        const merged = await client.query(`${ranking} DELETE FROM ${table} t USING ranked r WHERE r.rn>1 AND t.id=r.id AND t.school_year_id=$1`, [schoolYear.id,data]);
        summary.recordsUpdated += merged.rowCount ?? 0;
      }
      if (updates.length) {
        const chunk = updates;
      const result = await client.query(`UPDATE ${table} t SET student_id=x.student_id,name=x.name${full ? ",year_level=x.year_level,program=x.program,college=x.college" : ""}${isSource ? ",masterlist_original=x.masterlist_original,masterlist_status=x.masterlist_status" : ""},updated_at=NOW() FROM jsonb_to_recordset($2::jsonb) AS x(id uuid,student_id text,name text,year_level text,program text,college text,masterlist_original jsonb,masterlist_status text) WHERE t.id=x.id AND t.school_year_id=$1 AND (t.student_id,t.name${full ? ",t.year_level,t.program,t.college" : ""}${isSource ? ",t.masterlist_original,t.masterlist_status" : ""}) IS DISTINCT FROM (x.student_id,x.name${full ? ",x.year_level,x.program,x.college" : ""}${isSource ? ",x.masterlist_original,x.masterlist_status" : ""})`, [schoolYear.id,JSON.stringify(chunk)]);
      summary.recordsUpdated += result.rowCount ?? 0;
      }
      processed = (cursor.offset ?? 0) + rows.length;
      if (rows.length < batchSize) nextTable();
      else nextCursor = {tableIndex:cursor.tableIndex,id:rows[rows.length-1].id,offset:processed,refreshBatchSize:batchSize};
    }
    percent = 10 + 50 * (grandTotal ? Math.min(1,(completed + Math.min(total,processed))/grandTotal) : 1);
    message = `Reconciling ${table}: ${processed} / ${total} rows`;
  } else if (phase === "remap_overrides") {
  if (!cursor.subphase || cursor.subphase === "cleanup") {
    const ids = (await client.query<{id:string}>(`SELECT id FROM attendance_records ar WHERE school_year_id=$1 AND masterlist_status='unmatched' AND ${getAttendanceRecordVisibilitySql("ar")} AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT $3`, [schoolYear.id,cursor.id ?? null,batchSize])).rows.map(row=>row.id);
    if (ids.length) {
      await client.query("DELETE FROM fines WHERE school_year_id=$1 AND attendance_record_id=ANY($2::uuid[])", [schoolYear.id,ids]);
      await client.query("UPDATE attendance_records SET no_of_absences=0,updated_at=NOW() WHERE id=ANY($1::uuid[]) AND no_of_absences<>0",[ids]);
    }
    nextCursor = ids.length === batchSize ? {tableIndex:0,subphase:"cleanup",id:ids[ids.length-1],refreshBatchSize:batchSize} : {tableIndex:0,subphase:"mapping",offset:0};
    percent=60; message="Cleaning unmatched attendance sources.";
  } else {
  if (cursor.offset === 0 && !state.mapping.length) {
  const overrideKeys = (await client.query<{ student_key: string }>(
    "SELECT DISTINCT student_key FROM attendance_student_event_overrides WHERE school_year_id=$1", [schoolYear.id],
  )).rows;
  for (const { student_key } of overrideKeys) {
    const alias = normalizeStudentNumberKey(student_key).toLowerCase();
    if (aliases.has(alias) || unresolvedAliases.has(alias)) continue;
    const key = normalizeStudentNumberKey(student_key);
    const master = isPlaceholderStudentNumber(student_key) ? undefined : index.ids.get(key);
    if (master) aliases.set(alias, new Set([master.student_number]));
  }
  state.mapping = [...aliases].filter(([old, values]) => {
    const owner = index.ids.get(normalizeStudentNumberKey(old));
    return !owner || values.has(owner.student_number);
  }).filter(([, values]) => values.size === 1).filter(([old]) => !unresolvedAliases.has(old)).map(([old, values]) => ({ old, target: normalizeAttendanceStudentKey([...values][0]) }));
  }
  const mapping = state.mapping;
  const targets = [...new Set(mapping.map(row=>row.target))].sort();
  const offset = cursor.offset ?? 0;
  const targetChunk = targets.slice(offset,offset+batchSize);
  if (targetChunk.length) {
    const data = JSON.stringify(mapping.filter(row=>targetChunk.includes(row.target)));
    const rank = `WITH mapping AS (SELECT * FROM jsonb_to_recordset($2::jsonb) AS x(old text,target text)), ranked AS (SELECT o.id,ROW_NUMBER() OVER(PARTITION BY COALESCE(m.target,LOWER(public.masterlist_student_number_key(o.student_key))),o.event_id ORDER BY o.updated_at DESC,o.id DESC) AS rn FROM attendance_student_event_overrides o LEFT JOIN mapping m ON m.old=LOWER(public.masterlist_student_number_key(o.student_key)) WHERE o.school_year_id=$1 AND (m.old IS NOT NULL OR LOWER(public.masterlist_student_number_key(o.student_key))=ANY($3::text[])))`;
    const merged = await client.query(`${rank} DELETE FROM attendance_student_event_overrides o USING ranked r WHERE r.rn>1 AND o.id=r.id AND o.school_year_id=$1`, [schoolYear.id,data,targetChunk]);
    summary.recordsUpdated += merged.rowCount ?? 0;
    const result = await client.query(`UPDATE attendance_student_event_overrides o SET student_key=m.target FROM jsonb_to_recordset($2::jsonb) AS m(old text,target text) WHERE o.school_year_id=$1 AND LOWER(public.masterlist_student_number_key(o.student_key))=m.old AND o.student_key<>m.target`, [schoolYear.id,data]);
    summary.recordsUpdated += result.rowCount ?? 0;
  }
    if (offset+targetChunk.length < targets.length) {
      nextCursor={tableIndex:0,subphase:"mapping",offset:offset+targetChunk.length,refreshBatchSize:batchSize};
      percent=61;message=`Remapping attendance overrides: ${offset+targetChunk.length} / ${targets.length}`;
    } else {
      nextPhase = "update_students"; nextCursor={tableIndex:0,offset:0}; percent = 63; message = "Attendance overrides remapped.";
      seen.clear(); aliases.clear(); sourceProfiles.clear(); unresolvedAliases.clear();
    }
  }
  } else if (phase === "update_students") {
    const mapping = state.mapping;
  const offset = cursor.offset ?? 0;
  const profiles = index.rows.filter(row=>matched.has(row.student_number)).sort((a,b)=>a.id.localeCompare(b.id));
  if (cursor.subphase !== "cleanup") {
  const chunk = profiles.slice(offset,offset+batchSize);
  // Batch global profiles; old identifiers are retained whenever another school year references them.
  if (chunk.length) {
    await client.query("SELECT set_config('penalyze.masterlist_school_year',$1,true)",[schoolYear.id]);
    const values = JSON.stringify(chunk);
    const inserted = await client.query<{student_id:string}>(`INSERT INTO students(student_id,name,year_level,program,college)
      SELECT m.student_number,m.full_name,m.year_level,m.program,m.college
      FROM jsonb_to_recordset($1::jsonb) AS m(student_number text,full_name text,year_level text,program text,college text)
      WHERE NOT EXISTS (${otherTermReferences("m.student_number", "$2::uuid")})
      ON CONFLICT ((LOWER(TRIM(student_id)))) DO NOTHING RETURNING student_id`, [values,schoolYear.id]);
    const updated = await client.query<{student_id:string}>(`UPDATE students s SET student_id=m.student_number,name=m.full_name,year_level=m.year_level,program=m.program,college=m.college,updated_at=NOW()
      FROM jsonb_to_recordset($1::jsonb) AS m(student_number text,full_name text,year_level text,program text,college text)
      WHERE LOWER(TRIM(s.student_id))=LOWER(TRIM(m.student_number))
        AND (s.student_id,s.name,s.year_level,s.program,s.college) IS DISTINCT FROM (m.student_number,m.full_name,m.year_level,m.program,m.college)
        AND NOT EXISTS (${otherTermReferences("s.student_id", "$2::uuid")}) RETURNING s.student_id`, [values,schoolYear.id]);
    for (const student of [...inserted.rows,...updated.rows]) changed.add(student.student_id);
    await client.query(`DELETE FROM students s USING jsonb_to_recordset($1::jsonb) AS m(old text,target text) WHERE LOWER(TRIM(s.student_id))=m.old AND m.old<>m.target AND NOT EXISTS (${scopedTables.map(t => `SELECT 1 FROM ${t} WHERE public.masterlist_student_number_key(student_id)=public.masterlist_student_number_key(m.old)`).join(" UNION ALL ")} UNION ALL SELECT 1 FROM attendance_student_event_overrides WHERE public.masterlist_student_number_key(student_key)=public.masterlist_student_number_key(m.old))`, [JSON.stringify(mapping.filter(row=>chunk.some(profile=>normalizeStudentNumberKey(profile.student_number).toLowerCase()===row.target)))]);
  }
  await client.query("SELECT set_config('penalyze.masterlist_school_year','',true)");
  nextCursor = offset+chunk.length < profiles.length ? {tableIndex:0,offset:offset+chunk.length,refreshBatchSize:batchSize} : {tableIndex:0,subphase:"cleanup"};
  percent=65;message=`Updating student profiles: ${offset+chunk.length} / ${profiles.length}`;
  } else {
  const ids = (await client.query<{id:string}>(`SELECT id FROM students WHERE ($1::uuid IS NULL OR id>$1) ORDER BY id LIMIT $2`,[cursor.id ?? null,batchSize])).rows.map(row=>row.id);
  await client.query(`DELETE FROM students s WHERE s.id=ANY($1::uuid[]) AND (public.masterlist_student_number_key(s.student_id) LIKE '%-00000' OR TRIM(COALESCE(s.student_id,'')) = '')`,[ids]);
  const sources = ["attendance_records", "manual_attendance_records"];
  const sourceReferences = (condition: string) => sources.map(t => `SELECT 1 FROM ${t} a WHERE a.school_year_id=$1 AND public.masterlist_student_number_key(a.student_id)=public.masterlist_student_number_key(s.student_id) AND ${condition}`).join(" UNION ALL ");
  await client.query(`DELETE FROM students s WHERE s.id=ANY($2::uuid[]) AND NOT EXISTS (SELECT 1 FROM student_masterlist m WHERE m.school_year_id=$1 AND m.student_number_key=public.masterlist_student_number_key(s.student_id))
    AND EXISTS (${sourceReferences("a.masterlist_status='unmatched'")})
    AND NOT EXISTS (${sourceReferences("a.masterlist_status IS DISTINCT FROM 'unmatched'")})
    AND NOT EXISTS (${otherTermReferences("s.student_id", "$1::uuid")})`, [schoolYear.id,ids]);
  if (ids.length === batchSize) {
    nextCursor={tableIndex:0,subphase:"cleanup",id:ids[ids.length-1],refreshBatchSize:batchSize};
    percent=67;message="Cleaning obsolete student profiles.";
  } else {
  summary.studentsUpdated = changed.size;
    if (rebuild) {
      // A plain "Reconcile now" only re-syncs absences for students whose
      // identity or attendance source actually changed. Unchanged students keep
      // their saved absences untouched. The presence rebuild job keeps the
      // full-roster synchronization.
      const affected = new Set<string>();
      for (const studentId of changed) affected.add(normalizeAttendanceStudentKey(studentId));
      for (const row of state.mapping) if (row.old !== row.target.toLowerCase()) affected.add(normalizeAttendanceStudentKey(row.target));
      affected.delete("");
      state.studentIds = fullAbsenceSync ? await absenceStudentIds(client,schoolYear.id) : [...affected].sort();
      nextCursor = {tableIndex:0,offset:0};
      if (state.studentIds.length) nextPhase = "sync_absences";
      else if (!fullAbsenceSync && summary.recordsUpdated === 0) nextPhase = "finalize";
      else nextPhase = "refresh_final_results";
    }
    else {done = true; nextPhase = "finalize";}
    percent = 68; message = "Student profiles updated.";
    matched.clear(); changed.clear(); state.mapping=[];
  }
  }
  } else if (phase === "sync_absences") {
    const offset = cursor.offset ?? 0;
    const chunk = state.studentIds.slice(offset,offset+(cursor.refreshBatchSize ?? RESUMABLE_ABSENCE_CHUNK_SIZE));
    if (chunk.length) await syncAbsencesForStudents(client,chunk,schoolYear.id,true,true);
    processed = offset+chunk.length; total = state.studentIds.length;
    percent = 68+12*(total ? processed/total : 1); message = `Synced absences: ${processed} / ${total} students`;
    nextCursor = {tableIndex:0,offset:processed,refreshBatchSize:cursor.refreshBatchSize};
    if (processed>=total) {nextPhase = "refresh_final_results";nextCursor={tableIndex:0};state.studentIds=[];}
  } else if (phase === "refresh_final_results" || phase === "refresh_penalties") {
    const final = phase === "refresh_final_results";
    const start = final ? 80 : 89;
    const end = final ? 89 : 98;
    const following = final ? "refresh_penalties" : "finalize";
    const label = final ? "final results" : "penalties";
    const completedMessage = final ? "Final attendance results refreshed." : "Penalties refreshed.";
    if (!checkpointRefresh) {
      if (final) await refreshAttendanceFinalResultsWithClient(client,{schoolYearId:schoolYear.id});
      else {
        await refreshPenaltyResultsForSchoolYearWithClient(client,schoolYear.id);
        await bumpDerivedResultVersionWithClient(client,schoolYear.id);
      }
      nextPhase = following; percent = end; message = completedMessage;
    } else if (!state.refreshKeys) {
      state.refreshKeys = await prepareMasterlistDerivedRefresh(client,schoolYear.id,final);
      nextCursor = {tableIndex:0,refreshOffset:0};
      processed = 0; total = state.refreshKeys.length; percent = start;
      message = `Preparing ${label}: ${total} student keys`;
    } else {
      const offset = cursor.refreshOffset ?? 0;
      total = state.refreshKeys.length;
      if (offset < total) {
        const batchSize = cursor.refreshBatchSize ?? MASTERLIST_REFRESH_CHUNK_SIZE;
        const chunk = state.refreshKeys.slice(offset,offset+batchSize);
        const options = {schoolYearId:schoolYear.id,masterlistStudentKeys:chunk,resolveUnattachedEvents:false};
        if (final) await refreshAttendanceFinalResultsWithClient(client,options);
        else await refreshPenaltyResultsForSchoolYearWithClient(client,schoolYear.id,undefined,chunk);
        processed = offset+chunk.length;
        nextCursor = {tableIndex:0,refreshOffset:processed,refreshBatchSize:batchSize};
        percent = start+(end-start)*processed/Math.max(1,total);
        message = `Refreshed ${label}: ${processed} / ${total} student keys`;
      } else {
        if (final) await finishMasterlistDerivedRefresh(client,schoolYear.id,"attendance_final_results");
        else await bumpDerivedResultVersionWithClient(client,schoolYear.id);
        // Refresh the key list for the next phase; never reuse an absence offset.
        delete state.refreshKeys;
        nextCursor = {tableIndex:0};
        processed = total; nextPhase = following; percent = end; message = completedMessage;
      }
    }
  } else if (phase === "finalize") {
    await client.query(`UPDATE student_masterlist_imports SET summary=$2 WHERE id=(SELECT id FROM student_masterlist_imports WHERE school_year_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1)`, [schoolYear.id,JSON.stringify(summary)]);
    done = true; percent = 100; message = "Masterlist reconciled.";
  } else throw new Error("Invalid reconciliation phase.");
  state.seen = [...seen]; state.changed = [...changed]; state.unresolvedAliases = [...unresolvedAliases]; state.matched = [...matched];
  state.aliases = Object.fromEntries([...aliases].map(([key,values])=>[key,[...values]]));
  state.sourceProfiles = Object.fromEntries([...sourceProfiles].map(([key,values])=>[key,[...values]]));
  return {done,phase:nextPhase,cursor:nextCursor,state,processed,total,percent,message,result:done ? summary : undefined};
}
export async function reconcileWithClient(client: PoolClient, schoolYear: SchoolYearRecord, rebuild = true, cache: MasterlistCache = new Map(), onProgress?: ProgressCallback, isCancelled?: () => boolean) {
  const emit = progressReporter(onProgress,isCancelled);
  await client.query("SET LOCAL statement_timeout = '180s'");
  let state = await planReconciliation(client,schoolYear,cache), phase = `reconcile:${scopedTables[0]}`, cursor: ReconcileCursor = {tableIndex:0};
  while (true) {
    checkCancelled(isCancelled);
    const step = await reconcileStep(client,schoolYear,phase,cursor,state,rebuild,cache);
    emit({stage:reconciliationStage(phase),percent:step.percent,message:step.message,processed:step.processed,total:step.total});
    if (step.done) return state.summary;
    ({state,phase,cursor}=step);
    await yieldChunk(isCancelled);
  }
}
type StoredReconcileState = Pick<ReconcileState, "summary" | "totals" | "version"> & {
  externalized: true; hasRefreshKeys: boolean; refreshKeyCount: number; entryCount: number;
};
type CheckpointEntry = { field: string; entry_key: string; value: unknown };
const checkpointArrayFields = ["seen", "changed", "unresolvedAliases", "matched", "mapping", "studentIds", "refreshKeys"] as const;
const checkpointMapFields = ["aliases", "sourceProfiles"] as const;
function checkpointEntries(state: ReconcileState): CheckpointEntry[] {
  const entries: CheckpointEntry[] = [];
  for (const field of checkpointArrayFields) {
    const list = state[field] ?? [];
    for (const [i,value] of list.entries()) {
      const key = field === "mapping" ? (value as ReconcileState["mapping"][number]).old
        : field === "studentIds" || field === "refreshKeys" ? String(i).padStart(12,"0") : String(value);
      entries.push({field,entry_key:key,value});
    }
  }
  for (const field of checkpointMapFields) {
    for (const [key,value] of Object.entries(state[field])) entries.push({field,entry_key:key,value});
  }
  return entries;
}
async function restoreReconcileCheckpoint(client: PoolClient, job: MaintenanceJob): Promise<ReconcileState | null> {
  const raw = job.state as Partial<ReconcileState> & Partial<StoredReconcileState>;
  if (!raw || raw.version !== 4 || !raw.summary?.schoolYear || raw.summary.schoolYear.id !== job.school_year_id ||
      !Array.isArray(raw.totals) || raw.totals.length !== scopedTables.length) return null;
  if (!raw.externalized) return raw as ReconcileState;
  const {rows} = await client.query<CheckpointEntry>(`SELECT field,entry_key,value FROM masterlist_reconcile_checkpoint_entries WHERE job_id=$1 ORDER BY field,entry_key`,[job.id]);
  if (rows.length !== raw.entryCount) return null;
  const state: ReconcileState = {version:4,summary:raw.summary,totals:raw.totals,seen:[],changed:[],unresolvedAliases:[],matched:[],mapping:[],studentIds:[],aliases:{},sourceProfiles:{},...(raw.hasRefreshKeys ? {refreshKeys:[]} : {})};
  for (const row of rows) {
    if (row.field === "mapping") {
      const value = row.value as ReconcileState["mapping"][number] | null;
      if (!value || typeof value.old !== "string" || typeof value.target !== "string") return null;
      state.mapping.push(value);
    } else if (row.field === "aliases" || row.field === "sourceProfiles") {
      if (!Array.isArray(row.value) || !row.value.every(value=>typeof value === "string")) return null;
      Object.defineProperty(state[row.field],row.entry_key,{value:row.value,enumerable:true,writable:true,configurable:true});
    } else if (row.field === "seen" || row.field === "changed" || row.field === "unresolvedAliases" || row.field === "matched" || row.field === "studentIds" || row.field === "refreshKeys") {
      if (typeof row.value !== "string" || !state[row.field]) return null;
      state[row.field]!.push(row.value);
    } else return null;
  }
  if (raw.hasRefreshKeys && state.refreshKeys?.length !== raw.refreshKeyCount) return null;
  return state;
}
async function persistReconcileCheckpoint(client: PoolClient, job: MaintenanceJob, previous: CheckpointEntry[], state: ReconcileState, done: boolean): Promise<StoredReconcileState> {
  const entries = done ? [] : checkpointEntries(state);
  const identity = (entry: CheckpointEntry) => JSON.stringify([entry.field,entry.entry_key]);
  const before = new Map(previous.map(entry=>[identity(entry),entry]));
  const changed: CheckpointEntry[] = [];
  for (const entry of entries) {
    const key = identity(entry);
    const prior = before.get(key);
    if (!prior || JSON.stringify(prior.value) !== JSON.stringify(entry.value)) changed.push(entry);
    before.delete(key);
  }
  const removed = [...before.values()].map(({field,entry_key})=>({field,entry_key}));
  for (let i=0;i<removed.length;i+=MASTERLIST_CHUNK_SIZE) {
    await client.query(`DELETE FROM masterlist_reconcile_checkpoint_entries e USING jsonb_to_recordset($2::jsonb) AS x(field text,entry_key text) WHERE e.job_id=$1 AND e.field=x.field AND e.entry_key=x.entry_key`,[job.id,JSON.stringify(removed.slice(i,i+MASTERLIST_CHUNK_SIZE))]);
  }
  for (let i=0;i<changed.length;i+=MASTERLIST_CHUNK_SIZE) {
    await client.query(`INSERT INTO masterlist_reconcile_checkpoint_entries(job_id,field,entry_key,value)
      SELECT $1,x.field,x.entry_key,x.value FROM jsonb_to_recordset($2::jsonb) AS x(field text,entry_key text,value jsonb)
      ON CONFLICT(job_id,field,entry_key) DO UPDATE SET value=EXCLUDED.value`,[job.id,JSON.stringify(changed.slice(i,i+MASTERLIST_CHUNK_SIZE))]);
  }
  return {version:4,summary:state.summary,totals:state.totals,externalized:true,hasRefreshKeys:!done && state.refreshKeys !== undefined,refreshKeyCount:done ? 0 : state.refreshKeys?.length ?? 0,entryCount:entries.length};
}
export async function planMasterlistMaintenance(client: PoolClient, job: MaintenanceJob) {
  const year = (await client.query<SchoolYearRecord>("SELECT * FROM school_years WHERE id=$1",[job.school_year_id])).rows[0];
  if (!isMasterlistSchoolYear(year)) throw bad("Invalid masterlist school year.");
  if (await getUploadCheckpoint(client,year.id)) throw bad("Resume or discard the unfinished masterlist upload first.");
  await client.query("DELETE FROM masterlist_reconcile_checkpoint_entries WHERE job_id=$1",[job.id]);
  const state = await planReconciliation(client,year);
  return {total:state.totals.reduce((sum,count)=>sum+count,0),phase:job.kind === "masterlist_presence_rebuild" ? "normalize_masterlist" : `reconcile:${scopedTables[0]}`,cursor:{tableIndex:0},state};
}
// Only a rolled-back result batch can be reduced and replayed safely. Do not
// retry planning, the whole-term consistency audit, or other job kinds here.
export function smallerMasterlistRefreshCursor(job: MaintenanceJob): ReconcileCursor | null {
  if (job.kind !== "masterlist_presence_rebuild" && job.kind !== "masterlist_reconcile") return null;
  if (job.phase.startsWith("reconcile:") || job.phase.startsWith("dedupe:") || ["sync_absences","remap_overrides","update_students"].includes(job.phase)) {
    const cursor=job.cursor as ReconcileCursor;
    const size=cursor.refreshBatchSize ?? (job.phase === "sync_absences" ? RESUMABLE_ABSENCE_CHUNK_SIZE : MASTERLIST_CHUNK_SIZE);
    return size > 1 ? {...cursor,refreshBatchSize:Math.max(1,Math.floor(size/2))} : null;
  }
  if (!["refresh_final_results", "refresh_calculations", "refresh_penalties"].includes(job.phase)) return null;
  const state = job.state as Partial<ReconcileState> & Partial<StoredReconcileState>;
  const cursor = job.cursor as ReconcileCursor;
  const offset = cursor.refreshOffset;
  const size = cursor.refreshBatchSize ?? MASTERLIST_REFRESH_CHUNK_SIZE;
  if (offset === undefined || offset >= (state.refreshKeyCount ?? state.refreshKeys?.length ?? 0) || size <= 1) return null;
  return {...cursor,refreshBatchSize:Math.max(1,Math.floor(size/2))};
}
export async function stepMasterlistMaintenance(client: PoolClient, job: MaintenanceJob) {
  const state = await restoreReconcileCheckpoint(client,job);
  const cursor = job.cursor as ReconcileCursor;
  if (!state || state.version !== 4 || !state.summary?.schoolYear || !Array.isArray(state.totals) || state.totals.length !== scopedTables.length ||
      !Array.isArray(state.seen) || !Array.isArray(state.changed) || !Array.isArray(state.matched) ||
      !Array.isArray(state.unresolvedAliases) || !Array.isArray(state.studentIds) || !Array.isArray(state.mapping) ||
      !state.aliases || typeof state.aliases !== "object" || !state.sourceProfiles || typeof state.sourceProfiles !== "object" || !cursor || !Number.isInteger(cursor.tableIndex) || cursor.tableIndex < 0 ||
      [cursor.offset,cursor.refreshOffset,cursor.refreshBatchSize].some(value=>value!==undefined && (!Number.isSafeInteger(value) || value<0)) || cursor.refreshBatchSize===0 ||
      job.phase.startsWith("dedupe:") || !["normalize_masterlist","remap_overrides","update_students","sync_absences","refresh_final_results","refresh_calculations","refresh_penalties","finalize",...scopedTables.map(table=>`reconcile:${table}`)].includes(job.phase) ||
      (job.phase.startsWith("reconcile:") && job.phase !== `reconcile:${scopedTables[cursor.tableIndex]}`)) {
    const planned = await planMasterlistMaintenance(client,job);
    return {...planned,done:false,processed:0,percent:0,message:"Replanned an outdated reconciliation checkpoint."};
  }
  const previous = (job.state as Partial<StoredReconcileState>).externalized ? checkpointEntries(state) : [];
  const step = await reconcileStep(client,state.summary.schoolYear,job.phase,cursor,state,true,new Map(),true,job.kind === "masterlist_presence_rebuild");
  const stored = await persistReconcileCheckpoint(client,job,previous,step.state,step.done);
  return {...step,state:stored};
}

// Called inside the existing upload transaction, after its raw rows are saved.
// The caller holds the attendance synchronization lock and owns the derived refresh.
export async function reconcileMasterlistForAttendanceUpload(client: PoolClient, schoolYearId: string, cache: MasterlistCache, onProgress?: ProgressCallback) {
  const index = await loadMasterlist(client, schoolYearId, cache);
  if (!index.rows.length) return false;
  const year = (await client.query<SchoolYearRecord>("SELECT * FROM school_years WHERE id=$1", [schoolYearId])).rows[0];
  if (!isMasterlistSchoolYear(year)) return false;
  await reconcileWithClient(client, year, false, cache, onProgress);
  return true;
}

export async function syncMasterlistAbsences(client: PoolClient, schoolYearId: string, onProgress?: ProgressCallback, isCancelled?: () => boolean) {
  const emit = progressReporter(onProgress, isCancelled);
  emit({ stage: "syncing_absences", percent: 68, message: "Preparing absence synchronization…" });
  const rows = (await client.query<{ student_id: string }>(`SELECT student_number AS student_id FROM student_masterlist WHERE school_year_id=$1 UNION SELECT DISTINCT ar.student_id FROM attendance_records ar WHERE school_year_id=$1 AND ${getAttendanceRecordVisibilitySql("ar")} AND ar.masterlist_status IS DISTINCT FROM 'unmatched'`, [schoolYearId])).rows;
  const ids = [...new Set<string>(rows.map(row => normalizeAttendanceStudentKey(row.student_id)).filter(Boolean))];
  type SyncResult = Awaited<ReturnType<typeof syncAbsencesForStudents>>;
  const records = new Map<string, SyncResult["records"][number]>();
  const fines = new Map<string, SyncResult["fines"][number]>();
  const chunkSize = 250;
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i,i + chunkSize);
    const chunkIndex = Math.floor(i / chunkSize) + 1;
    const chunkTotal = Math.ceil(ids.length / chunkSize);
    emit({ stage: "syncing_absences", percent: 68 + 12 * i / ids.length, message: `Syncing absences: ${i} / ${ids.length} students`, processed: i, total: ids.length, chunkIndex, chunkTotal });
    await yieldChunk(isCancelled);
    const result = await syncAbsencesForStudents(client, chunk, schoolYearId, true);
    for (const record of result.records) records.set(record.id,record);
    for (const fine of result.fines) fines.set(fine.id,fine);
    const processed = i + chunk.length;
    emit({ stage: "syncing_absences", percent: 68 + 12 * processed / ids.length, message: `Syncing absences: ${processed} / ${ids.length} students`, processed, total: ids.length, chunkIndex: Math.floor(i / chunkSize) + 1, chunkTotal: Math.ceil(ids.length / chunkSize) });
    await yieldChunk(isCancelled);
  }
  if (!ids.length) emit({ stage: "syncing_absences", percent: 80, message: "No absences to synchronize." });
  return { records: [...records.values()], fines: [...fines.values()] };
}

export async function uploadMasterlist(file: {originalname: string;buffer: Buffer}, actor?: string, onProgress?: ProgressCallback, isCancelled?: () => boolean) {
  const emit = progressReporter(onProgress, isCancelled);
  emit({ stage: "parsing", percent: 0, message: "Parsing masterlist…" });
  await yieldChunk(isCancelled);
  let workbook: XLSX.WorkBook;
  const extension = file.originalname.trim().toLowerCase().match(/\.[a-z0-9]+$/)?.[0];
  if (!file.buffer.length || file.buffer.length > 5 * 1024 * 1024) throw bad("Invalid masterlist size. Upload a file no larger than 5 MB.");
  if (extension !== ".xlsx" && extension !== ".csv") throw bad("Unsupported file. Please upload an .xlsx or .csv file.");
  const options = { cellFormula: false, cellHTML: false, sheetRows: 20001 };
  if (extension === ".xlsx") {
    if (!file.buffer.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) throw bad("Invalid XLSX file signature.");
    try { validateXlsxContainer(file.buffer); }
    catch { throw bad("Invalid or oversized XLSX workbook archive."); }
    try { workbook = XLSX.read(file.buffer, { ...options, type: "buffer" }); }
    catch { throw bad("Unable to read the XLSX masterlist."); }
  } else {
    if (file.buffer.some(byte => byte < 0x09 || (byte > 0x0d && byte < 0x20))) throw bad("Invalid CSV text data.");
    let csv: string;
    try { csv = new TextDecoder("utf-8", { fatal: true }).decode(file.buffer); }
    catch { csv = new TextDecoder("windows-1252").decode(file.buffer); }
    try { workbook = XLSX.read(csv, { ...options, type: "string", raw: true }); }
    catch { throw bad("Unable to read the CSV masterlist."); }
  }
  const sheet = workbook.Sheets.Sheet1 ?? (/\.csv$/i.test(file.originalname) ? workbook.Sheets[workbook.SheetNames[0]] : undefined);
  if (!sheet) throw bad("Masterlist must contain Sheet1.");
  if (!sheet["!ref"]) throw bad("Masterlist is empty.");
  const range = XLSX.utils.decode_range(sheet["!ref"]);
  if (range.e.r - range.s.r >= 20000 || range.e.c - range.s.c > 255) throw bad("Masterlist exceeds sheet limits.");
  const raw = XLSX.utils.sheet_to_json<unknown[]>(sheet,{header:1,defval:"",raw:false,blankrows:true});
  const header = (v: unknown) => String(v ?? "").toLowerCase().replace(/\s/g, "");
  const headerIndex = raw.slice(0,20).findIndex(r => r.map(header).includes("studentnumber") && r.map(header).includes("lastname"));
  if (headerIndex < 0) throw bad("Masterlist header not found.");
  const headers = raw[headerIndex].map(header);
  const fields = ["studentnumber","lastname","givenname","middleinitial","degreeprogram","yearlevel"];
  if (fields.some(f => !headers.includes(f))) throw bad("Missing required masterlist column.");
  const rows: Array<Omit<StudentMasterlistRecord,"id"|"school_year_id"|"import_id"|"created_at"|"updated_at">> = [];
  const ids = new Set<string>(); let total=0, invalid=0;
  const invalidRows: string[] = [];
  for (const [offset, r] of raw.slice(headerIndex+1).entries()) {
    if (r.every(v => !String(v ?? "").trim()) || (r.map(header).includes("studentnumber") && r.map(header).includes("lastname"))) continue;
    total++;
    const get = (f:string) => String(r[headers.indexOf(f)] ?? "").trim();
    const student_number=normalizeStudentNumberKey(get("studentnumber")), student_number_key=student_number, last_name=repairNameMojibake(get("lastname")), given_name=repairNameMojibake(get("givenname")), middle_initial=get("middleinitial").replace(/\.+$/, "") || null;
    const program=cleanProgram(get("degreeprogram")); const year_level_key=normalizeYearLevelKey(get("yearlevel"));
    const year_level=({"1":"1st Year","2":"2nd Year","3":"3rd Year","4":"4th Year","5":"5th Year"} as Record<string,string>)[year_level_key ?? ""];
    const suppliedCollege = headers.includes("college") ? get("college") : "";
    const knownColleges = ["College of Business Administration", "College of Teacher Education", "College of Computing Studies", "College of Agriculture and Forestry", "College of Liberal Arts, Mathematics and Sciences", "School of Engineering", "School of Criminal Justice Education"];
    const college = suppliedCollege ? knownColleges.find(c => normalizeCollegeKey(c) === normalizeCollegeKey(suppliedCollege)) ?? null : collegeForProgram(program);
    const reasons = [
      !/^TC-\d{2}-[A-Z]-\d{5}$/.test(student_number_key) || isPlaceholderStudentNumber(student_number_key) ? "invalid student number" : "",
      !last_name || !given_name ? "missing name" : "", !year_level ? "invalid year level" : "",
      ids.has(student_number_key) ? "duplicate student number" : "", !college ? `unmapped degree program or college (${program || "blank"}${suppliedCollege ? ` / ${suppliedCollege}` : ""})` : "",
    ].filter(Boolean);
    if (reasons.length) { invalid++; invalidRows.push(`Row ${headerIndex + offset + 2}: ${student_number || "no ID"}: ${reasons.join(", ")}`); continue; }
    ids.add(student_number_key);
    rows.push({student_number,student_number_key,last_name,given_name,middle_initial,full_name:`${last_name}, ${given_name}${middle_initial ? ` ${middle_initial}.` : ""}`,name_key:normalizeNameKey(`${given_name} ${last_name}`),program,year_level,year_level_key,college});
  }
  if (invalidRows.length) throw bad(`Masterlist not replaced. Correct ${invalidRows.length} invalid row(s): ${invalidRows.join("; ")}`);
  if (!rows.length) throw bad("No valid masterlist students found.");
  emit({ stage: "parsing", percent: 5, message: `Parsed ${rows.length} valid students.` });
  const hash = createHash("sha256").update(file.buffer).digest("hex");
  const jobId = await withTransaction(async client => {
    await lockAttendanceAbsenceSync(client);
    const year = await activeYear(client);
    checkFilename(file.originalname,year);
    checkCancelled(isCancelled);
    await client.query("SELECT set_config('statement_timeout','180000ms',true)");
    const existing = await getUploadCheckpoint(client,year.id);
    if (existing) {
      if (existing.file_hash !== hash) throw bad("An unfinished masterlist upload exists. Resume it or discard it before uploading another file.");
      return existing.id;
    }
    const result = await client.query<{id:string}>(`INSERT INTO student_masterlist_upload_jobs(school_year_id,file_name,file_hash,rows_total,rows_valid,rows_invalid,source_rows,created_by) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb,$8) RETURNING id`,[year.id,file.originalname,hash,total,rows.length,invalid,JSON.stringify(rows),actor ?? null]);
    return result.rows[0].id;
  });
  return resumeMasterlistUpload(jobId,emit,isCancelled);
}

type MasterlistSummary = Awaited<ReturnType<typeof reconcileWithClient>>;
type UploadResult = { import: StudentMasterlistImportRecord; schoolYear: SchoolYearRecord; summary: MasterlistSummary };
type SourceRow = Omit<StudentMasterlistRecord,"id"|"school_year_id"|"import_id"|"created_at"|"updated_at">;
type UploadCheckpoint = {
  id:string; file_name:string; file_hash:string; rows_total:number; rows_valid:number; rows_invalid:number;
  phase:"staged"|"syncing"|"refreshing"; import_id:string|null; processed:number; total_students:number;
};
type UploadStep = { done:false; progress:MasterlistProgress } | { done:true; result:UploadResult };
const RESUMABLE_ABSENCE_CHUNK_SIZE = 25;

export async function getUploadCheckpoint(client:PoolClient,schoolYearId:string) {
  return (await client.query<UploadCheckpoint>(`SELECT id,file_name,file_hash,rows_total,rows_valid,rows_invalid,phase,import_id,processed,cardinality(student_ids) AS total_students FROM student_masterlist_upload_jobs WHERE school_year_id=$1`,[schoolYearId])).rows[0] ?? null;
}
function absenceCheckpoint(processed:number,total:number):MasterlistProgress {
  return { stage:"syncing_absences",percent:total ? 68+12*processed/total : 80,message:`Saved absence synchronization: ${processed} / ${total} students`,processed,total, ...(total ? {chunkIndex:Math.max(1,Math.ceil(processed/RESUMABLE_ABSENCE_CHUNK_SIZE)),chunkTotal:Math.ceil(total/RESUMABLE_ABSENCE_CHUNK_SIZE)} : {}) };
}

// The source snapshot, identity reconciliation, and each absence batch have
// separate durable checkpoints. The checkpoint and its writes commit together.
// Keep identity remapping/deduplication and the derived refresh atomic.
export async function resumeMasterlistUpload(jobId:string,onProgress?:ProgressCallback,isCancelled?:()=>boolean):Promise<UploadResult> {
  const emit=progressReporter(onProgress,isCancelled);
  let announced=false;
  while (true) {
    checkCancelled(isCancelled);
    const step=await withTransaction<UploadStep>(async client=>{
      await lockAttendanceAbsenceSync(client);
      await client.query("SELECT set_config('statement_timeout','180000ms',true)");
      const year=await activeYear(client);
      const job=await getUploadCheckpoint(client,year.id);
      if (!job || job.id!==jobId) throw bad("The saved upload changed or was removed. Refresh the masterlist and try again.");
      checkCancelled(isCancelled);
      if (!announced) {
        if (job.phase==="staged") emit({stage:"saving_masterlist",percent:5,message:`${job.rows_valid} students saved in the upload checkpoint.`});
        else if (job.phase==="syncing") emit(absenceCheckpoint(job.processed,job.total_students));
        else emit({stage:"refreshing_final_results",percent:80,message:"Resuming the saved results refresh…"});
        announced=true;
      }
      if (job.phase==="staged") {
        afterTransactionCommit(client, invalidateMasterlistStatusCache);
        const source=(await client.query<{source_rows:SourceRow[];created_by:string|null}>("SELECT source_rows,created_by FROM student_masterlist_upload_jobs WHERE id=$1",[job.id])).rows[0];
        const imported=(await client.query<StudentMasterlistImportRecord>("INSERT INTO student_masterlist_imports(school_year_id,file_name,rows_total,rows_valid,rows_invalid,created_by) VALUES($1,$2,$3,$4,$5,$6) RETURNING *",[year.id,job.file_name,job.rows_total,job.rows_valid,job.rows_invalid,source.created_by])).rows[0];
        await client.query("DELETE FROM student_masterlist WHERE school_year_id=$1",[year.id]);
        for (let i=0;i<source.source_rows.length;i+=MASTERLIST_CHUNK_SIZE) {
          const chunk=source.source_rows.slice(i,i+MASTERLIST_CHUNK_SIZE);
          await client.query(`INSERT INTO student_masterlist(school_year_id,import_id,student_number,student_number_key,last_name,given_name,middle_initial,full_name,name_key,program,year_level,year_level_key,college) SELECT $1,$2,x.* FROM jsonb_to_recordset($3::jsonb) AS x(student_number text,student_number_key text,last_name text,given_name text,middle_initial text,full_name text,name_key text,program text,year_level text,year_level_key text,college text)`,[year.id,imported.id,JSON.stringify(chunk)]);
          const processed=i+chunk.length;
          emit({stage:"saving_masterlist",percent:5+5*processed/job.rows_valid,message:`Publishing masterlist: ${processed} / ${job.rows_valid} students`,processed,total:job.rows_valid,chunkIndex:Math.floor(i/MASTERLIST_CHUNK_SIZE)+1,chunkTotal:Math.ceil(job.rows_valid/MASTERLIST_CHUNK_SIZE)});
          await yieldChunk(isCancelled);
        }
        const summary=await reconcileWithClient(client,year,false,new Map(),emit,isCancelled);
        const students=(await client.query<{student_id:string}>(`SELECT DISTINCT LOWER(public.masterlist_student_number_key(ar.student_id)) AS student_id FROM attendance_records ar WHERE school_year_id=$1 AND ${getAttendanceRecordVisibilitySql("ar")} AND ar.masterlist_status IS DISTINCT FROM 'unmatched' AND NULLIF(TRIM(student_id),'') IS NOT NULL ORDER BY student_id`,[year.id])).rows.map(row=>row.student_id);
        await client.query("UPDATE student_masterlist_upload_jobs SET phase=$2,import_id=$3,summary=$4::jsonb,student_ids=$5::text[],source_rows='[]'::jsonb,processed=0,updated_at=NOW() WHERE id=$1",[job.id,students.length ? "syncing" : "refreshing",imported.id,JSON.stringify(summary),students]);
        await yieldChunk(isCancelled);
        return {done:false,progress:absenceCheckpoint(0,students.length)};
      }
      if (job.phase==="syncing") {
        const chunk=(await client.query<{ids:string[]}>("SELECT student_ids[($2::int):($3::int)] AS ids FROM student_masterlist_upload_jobs WHERE id=$1",[job.id,job.processed+1,job.processed+RESUMABLE_ABSENCE_CHUNK_SIZE])).rows[0].ids;
        if (!chunk.length) throw new Error("Invalid saved absence checkpoint.");
        emit({...absenceCheckpoint(job.processed,job.total_students),message:`Syncing absences: ${job.processed} / ${job.total_students} students`,chunkIndex:Math.floor(job.processed/RESUMABLE_ABSENCE_CHUNK_SIZE)+1});
        await syncAbsencesForStudents(client,chunk,year.id,true);
        const processed=job.processed+chunk.length;
        await client.query("UPDATE student_masterlist_upload_jobs SET processed=$2,phase=$3,updated_at=NOW() WHERE id=$1",[job.id,processed,processed===job.total_students ? "refreshing" : "syncing"]);
        await yieldChunk(isCancelled);
        return {done:false,progress:absenceCheckpoint(processed,job.total_students)};
      }
      const saved=(await client.query<{summary:MasterlistSummary|null}>("SELECT summary FROM student_masterlist_upload_jobs WHERE id=$1",[job.id])).rows[0];
      if (!saved.summary || !job.import_id) throw new Error("Invalid saved masterlist reconciliation checkpoint.");
      await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client,[year.id],progress=>{
        const stages=["refreshing_final_results","refreshing_penalties"] as const;
        const messages=["Refreshing final attendance results…","Refreshing penalties…"];
        const index=stages.indexOf(progress.stage);
        emit({stage:progress.stage,percent:80+6*index,message:messages[index]});
      });
      await yieldChunk(isCancelled);
      emit({stage:"finalizing",percent:98,message:"Finalizing reconciliation…"});
      const imported=(await client.query<StudentMasterlistImportRecord>("UPDATE student_masterlist_imports SET summary=$2::jsonb WHERE id=$1 AND school_year_id=$3 RETURNING *",[job.import_id,JSON.stringify(saved.summary),year.id])).rows[0];
      if (!imported) throw new Error("The saved masterlist import no longer exists.");
      await client.query("DELETE FROM student_masterlist_upload_jobs WHERE id=$1",[job.id]);
      afterTransactionCommit(client, invalidateMasterlistStatusCache);
      checkCancelled(isCancelled);
      return {done:true,result:{import:imported,schoolYear:year,summary:saved.summary}};
    });
    if (step.done) {
      onProgress?.({stage:"finalizing",percent:100,message:"Masterlist reconciled."});
      return step.result;
    }
    emit(step.progress);
    await yieldChunk(isCancelled);
  }
}

export const discardMasterlistUpload=(jobId:string)=>withTransaction(async client=>{
  await lockAttendanceAbsenceSync(client);
  const year=await activeYear(client);
  const job=await getUploadCheckpoint(client,year.id);
  if (!job || job.id!==jobId) throw bad("The saved upload changed. Refresh and try again.");
  if (job.phase!=="staged") throw bad("This upload has already published records. Resume it or use Delete masterlist to start over.");
  await client.query("DELETE FROM student_masterlist_upload_jobs WHERE id=$1",[job.id]);
  afterTransactionCommit(client, invalidateMasterlistStatusCache);
  return {schoolYear:year,discardedRows:job.rows_valid};
});

export async function reconcileMasterlist(onProgress?: ProgressCallback, isCancelled?: () => boolean, actor?: string) {
  const year = await withTransaction(activeYear);
  const { createOrGetJob, runJob } = await import("./maintenance-jobs.service.js");
  const job = await createOrGetJob("masterlist_reconcile",year.id,null,actor);
  const finished = await runJob(job.id,onProgress,isCancelled);
  if (finished.status !== "completed") throw bad(finished.last_error ?? "Reconciliation paused. Resume the saved job.");
  return finished.result as MasterlistSummary;
}
export const deleteMasterlist = (importId: string) => withTransaction(async client => {
  await lockAttendanceAbsenceSync(client);
  const year = await activeYear(client);
  const latest = (await client.query<StudentMasterlistImportRecord>("SELECT * FROM student_masterlist_imports WHERE school_year_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1", [year.id])).rows[0];
  if (!latest || latest.id !== importId) throw bad("The masterlist changed since this page was loaded. Refresh and try again.");
  const pending=await getUploadCheckpoint(client,year.id);
  if (pending?.phase==="staged") throw bad("Discard the unfinished upload before deleting the published masterlist.");
  if (pending && pending.import_id!==importId) throw bad("The masterlist changed since this page was loaded. Refresh and try again.");
  const result = await client.query("DELETE FROM student_masterlist WHERE school_year_id=$1", [year.id]);
  if (pending) await client.query("DELETE FROM student_masterlist_upload_jobs WHERE id=$1",[pending.id]);
  await refreshDerivedAttendanceResultsForSchoolYearsWithClient(client, [year.id]);
  afterTransactionCommit(client, invalidateMasterlistStatusCache);
  return { schoolYear: year, deletedRows: result.rowCount ?? 0 };
});

export type MasterlistFilters = { schoolYearId?: string; search?: string; college?: string; yearLevel?: string; program?: string; limit?: number; offset?: number; includeUnmatched?: boolean; countOnly?: boolean };
function matchesSearch(studentNumber: string, name: string, search?: string) {
  const text = search?.trim();
  if (!text) return true;
  const fold = (value: string) => value.normalize("NFD").replace(/\p{M}/gu, "").toUpperCase();
  const searchKey = normalizeNameKey(text);
  const studentNameTokens = new Set(nameTokens(normalizeNameKey(name)));
  return fold(`${studentNumber} ${name}`).includes(fold(text)) ||
    (searchKey !== "" && nameTokens(searchKey).every(token => studentNameTokens.has(token))) ||
    (/^TC[-\s–—]*\d/i.test(text) && normalizeStudentNumberKey(studentNumber) === normalizeStudentNumberKey(text));
}
function filterRows<T extends {college: string|null; program: string|null; year_level: string|null; student_number: string; name?: string|null; full_name?: string}>(rows:T[],f:MasterlistFilters) {
  return rows.filter(r => (!f.college || normalizeCollegeKey(r.college)===normalizeCollegeKey(f.college)) && (!f.yearLevel || normalizeYearLevelKey(r.year_level)===normalizeYearLevelKey(f.yearLevel)) && (!f.program || normalizeProgram(r.program)===normalizeProgram(f.program)) && matchesSearch(r.student_number, r.full_name ?? r.name ?? "", f.search));
}
const sortRows = <T extends {college:string|null;program:string|null;year_level:string|null;last_name:string|null;given_name:string|null;name?:string|null}>(rows:T[]) => rows.sort((a,b) => [a.college,a.program,a.year_level,a.last_name ?? a.name,a.given_name].map(v=>v??"").join("\0").localeCompare([b.college,b.program,b.year_level,b.last_name ?? b.name,b.given_name].map(v=>v??"").join("\0")));
export async function listMasterlist(f:MasterlistFilters) {
  const client=await pool.connect(); try {
    const years=(await client.query<SchoolYearRecord>("SELECT * FROM school_years ORDER BY is_active DESC, starts_at DESC")).rows;
    const schoolYear=years.find(year => (!f.schoolYearId || year.id === f.schoolYearId) && isMasterlistSchoolYear(year)) ?? null;
    const params: unknown[] = [schoolYear?.id ?? null];
    const where = ["school_year_id=$1::uuid"];
    const add = (value: unknown) => { params.push(value); return `$${params.length}`; };
    if (f.college) where.push(`TRIM(REGEXP_REPLACE(LOWER(REPLACE(COALESCE(college,''),'&',' and ')),'[^a-z0-9]+',' ','g')) IS NOT DISTINCT FROM ${add(normalizeCollegeKey(f.college))}::text`);
    if (f.yearLevel) where.push(`${getYearLevelKeySql("year_level")} IS NOT DISTINCT FROM ${add(normalizeYearLevelKey(f.yearLevel))}::text`);
    if (f.program) where.push(`UPPER(REGEXP_REPLACE(REGEXP_REPLACE(REGEXP_REPLACE(TRIM(COALESCE(program,'')),'[-[:space:]]+$','','g'),'[[:space:]]+',' ','g'),'[[:space:]]*-[[:space:]]*','-','g'))=${add(normalizeProgram(f.program))}`);
    if (f.search?.trim()) {
      const search = f.search.trim();
      const literal=add(search); const tokens=add(nameTokens(normalizeNameKey(search)));
      const key=add(/^TC[-\s–—]*\d/i.test(search) ? normalizeStudentNumberKey(search) : null);
      where.push(`(STRPOS(LOWER(student_number || ' ' || full_name),LOWER(${literal}::text))>0 OR (CARDINALITY(${tokens}::text[])>0 AND STRING_TO_ARRAY(name_key,' ') @> ${tokens}::text[]) OR student_number_key=${key}::text)`);
    }
    const clause=where.join(" AND ");
    const total=Number((await client.query<{count:string}>(`SELECT COUNT(*) AS count FROM student_masterlist WHERE ${clause}`,params)).rows[0].count);
    const rows=(await client.query<StudentMasterlistRecord>(`SELECT * FROM student_masterlist WHERE ${clause} ORDER BY college NULLS FIRST,program NULLS FIRST,year_level NULLS FIRST,last_name,given_name,id LIMIT $${params.length+1} OFFSET $${params.length+2}`,[...params,f.limit ?? 50,f.offset ?? 0])).rows;
    const latest=schoolYear ? (await client.query<StudentMasterlistImportRecord>("SELECT * FROM student_masterlist_imports WHERE school_year_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1",[schoolYear.id])).rows[0] : null;
    const checkpoint=schoolYear ? await getUploadCheckpoint(client,schoolYear.id) : null;
    const pendingUpload=checkpoint ? {id:checkpoint.id,fileName:checkpoint.file_name,rowsValid:checkpoint.rows_valid,phase:checkpoint.phase,processed:checkpoint.processed,totalStudents:checkpoint.total_students,percent:checkpoint.phase==="staged" ? 5 : checkpoint.phase==="refreshing" ? 80 : absenceCheckpoint(checkpoint.processed,checkpoint.total_students).percent} : null;
    return {rows,total,schoolYear,import:latest,pendingUpload};
  } finally {client.release();}
}

type EventColumn = { id:string; name:string; event_order:number|null; event_start_at:string|null };
type FinalRow = { student_number:string; name:string; last_name:string|null; given_name:string|null; middle_initial:string|null; program:string|null; year_level:string|null; college:string|null; attended_events:number; expected_events:number|null; total_absences:number|null; attendance_status:string; event_details:Record<string,"P"|"A"|"E"> };
async function withFinalAttendanceSnapshot<T>(work: (client: PoolClient) => Promise<T>, exportAll = false): Promise<T> {
  const client = await pool.connect();
  let releaseError: Error | undefined;
  try {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await client.query(exportAll ? "SET LOCAL statement_timeout = '120000ms'" : "SET LOCAL statement_timeout = '30000ms'");
    await client.query("SET LOCAL lock_timeout = '5000ms'");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); }
    catch (rollbackError) { releaseError = rollbackError instanceof Error ? rollbackError : new Error(String(rollbackError)); }
    console.error("[final-attendance]", error);
    throw error;
  } finally {
    client.release(releaseError);
  }
}
async function finalAttendanceSchoolYear(client: PoolClient, f: MasterlistFilters) {
  const schoolYear=(await client.query<SchoolYearRecord>(`SELECT * FROM school_years WHERE ${f.schoolYearId ? "id=$1" : "is_active"} ORDER BY starts_at DESC LIMIT 1`,f.schoolYearId ? [f.schoolYearId] : [])).rows[0];
  if (!schoolYear) throw bad("School year not found.");
  return schoolYear;
}
export async function getFinalAttendance(f:MasterlistFilters, exportAll=false) {
  return withFinalAttendanceSnapshot(async client => {
    const schoolYear=await finalAttendanceSchoolYear(client,f);
    const pending=await getUploadCheckpoint(client,schoolYear.id);
    if (pending && pending.phase!=="staged") throw Object.assign(new Error("Final attendance is being rebuilt. Resume the unfinished masterlist upload before viewing or exporting results."),{statusCode:409,expose:true});
    const index=await loadMasterlist(client,schoolYear.id);
    const hasMasterlist=index.rows.length>0;
    const events=(await client.query<EventColumn>("SELECT id,name,event_order,event_start_at FROM attendance_events WHERE school_year_id=$1 ORDER BY event_order NULLS LAST,COALESCE(event_start_at,event_end_at) NULLS LAST,name",[schoolYear.id])).rows;
    const baseFinals=hasMasterlist ? [] : await listAttendanceFinalResults({schoolYearId:schoolYear.id,consolidatedOnly:true,limit:2147483647,offset:0},client);
    const filteredMaster=sortRows(filterRows(index.rows,f));
    const filteredFinals=sortRows(filterRows(baseFinals.map(r=>({...r,student_number:r.student_id,last_name:null,given_name:null})),f));
    const start=f.offset ?? 0, end=start+(f.limit ?? 50);
    const pageMaster=exportAll ? filteredMaster : filteredMaster.slice(start,end);
    const pageFinals=exportAll ? filteredFinals : filteredFinals.slice(start,end);
    const studentKeys=[...new Set(hasMasterlist ? pageMaster.map(r=>normalizeAttendanceStudentKey(r.student_number)) : pageFinals.map(r=>normalizeAttendanceStudentKey(r.student_id)))];
    // Calculate the event/college roster once for the selected semester, and
    // reuse it for every page student (and every batch when exporting).
    const eventRosterScope=hasMasterlist || studentKeys.length
      ? (await client.query<{college_key:string;event_id:string}>(`WITH ${attendanceEventRosterScopeCteSql("$1")} SELECT college_key,event_id FROM event_roster_scope`,[schoolYear.id])).rows
      : [];
    const finals: Awaited<ReturnType<typeof listAttendanceFinalResults>> = [];
    const participation = new Map<string, Set<string>>();
    for (let i = 0; i < studentKeys.length; i += 200) {
      const keys = studentKeys.slice(i, i + 200);
      if (hasMasterlist) {
        // The masterlist view derives every cell and count from actual evidence.
        // Do not fetch stored final rows and repeat the per-student event scans.
        const observed = await client.query<{normalized_student_id:string;event_id:string}>(
          `WITH ${attendanceEventParticipationCteSql(true)} SELECT normalized_student_id,event_id FROM event_participation`,
          [keys, schoolYear.id],
        );
        for (const record of observed.rows) {
          const eventIds = participation.get(record.normalized_student_id) ?? new Set<string>();
          eventIds.add(record.event_id);
          participation.set(record.normalized_student_id, eventIds);
        }
      } else {
        finals.push(...await listAttendanceFinalResults({schoolYearId:schoolYear.id,consolidatedOnly:true,includeEventDetails:true,eventRosterScope,studentKeys:keys,limit:2147483647,offset:0},client));
      }
    }
    const finalByUuid = new Map(finals.map(r => [r.id, r]));
    const exemptions=(await client.query<{event_id:string;college_key:string|null;year_level_key:string|null}>(`SELECT x.event_id,x.college_key,NULL::text AS year_level_key FROM attendance_event_college_exemptions x JOIN attendance_events e ON e.id=x.event_id WHERE e.school_year_id=$1 UNION ALL SELECT x.event_id,x.college_key,x.year_level_key FROM attendance_event_year_level_exemptions x JOIN attendance_events e ON e.id=x.event_id WHERE e.school_year_id=$1`,[schoolYear.id])).rows;
    const roster = new Set<string>();
    if (hasMasterlist) {
      for (const r of eventRosterScope) roster.add(`${r.college_key}|${r.event_id}`);
    } else if (pageFinals.length && exemptions.some(x=>x.college_key===null)) {
      // Without a masterlist the whole-year roster only affects globally exempt cells.
      for (const row of await listFinalAttendanceEventRoster(client,schoolYear.id)) roster.add(`${normalizeCollegeKey(row.college)}|${row.event_id}`);
    }
    function eventValues(row:{college:string|null;year_level:string|null}, final:typeof finals[number]|undefined, studentKey?:string) {
      const values:FinalRow["event_details"]={};
      const c=normalizeCollegeKey(row.college), y=normalizeYearLevelKey(row.year_level);
      const detail=new Map((final?.event_details ?? []).map(d=>[d.id,d]));
      for(const event of events) {
        const d=detail.get(event.id);
        const observed=studentKey ? participation.get(normalizeAttendanceStudentKey(studentKey))?.has(event.id) === true : false;
        const applies=roster.has(`${c}|${event.id}`) || (!hasMasterlist && !!d) || observed;
        const exempt=exemptions.some(x=>x.event_id===event.id && (x.college_key===null || normalizeCollegeKey(x.college_key)===c) && (x.year_level_key===null || normalizeYearLevelKey(x.year_level_key)===y));
        if(exempt && (applies || (!!c && exemptions.some(x=>x.event_id===event.id && x.college_key!==null && normalizeCollegeKey(x.college_key)===c)))) values[event.id]="E";
        else if(hasMasterlist && observed) values[event.id]="P";
        else if(applies && hasMasterlist) values[event.id]="A";
        else if(d) values[event.id]=d.attended ? "P" : "A";
      }
      return values;
    }
    const rows:FinalRow[]=hasMasterlist ? pageMaster.map(m=>{
      const event_details=eventValues(m,undefined,m.student_number);
      const values=Object.values(event_details);
      const attended_events=values.filter(value=>value==="P").length;
      const total_absences=values.filter(value=>value==="A").length;
      const expected_events=attended_events+total_absences;
      return {student_number:m.student_number,name:m.full_name,last_name:m.last_name,given_name:m.given_name,middle_initial:m.middle_initial,program:m.program,year_level:m.year_level,college:m.college,attended_events,expected_events,total_absences,attendance_status:expected_events===0 ? "No attendance record" : total_absences>0 ? "with_absences" : "perfect_attendance",event_details};
    }) : pageFinals.map(r=>({student_number:r.student_id,name:r.name,last_name:null,given_name:null,middle_initial:null,program:r.program,year_level:r.year_level,college:r.college,attended_events:r.attended_events,expected_events:r.expected_events,total_absences:r.total_absences,attendance_status:r.attendance_status,event_details:eventValues(r,finalByUuid.get(r.id))}));
    const includeUnmatched=exportAll || f.includeUnmatched === true;
    const unmatched=includeUnmatched ? await loadUnmatched(client,schoolYear.id,index,f) : [];
    if (includeUnmatched && exportAll) await scoreUnmatched(index,unmatched);
    const programRows=hasMasterlist ? index.rows : baseFinals;
    return {rows,total:hasMasterlist ? filteredMaster.length : filteredFinals.length,schoolYear,events,unmatched,unmatchedCount:includeUnmatched ? unmatched.length : null,hasMasterlist,programs:[...new Set(programRows.filter(r=>!f.college || normalizeCollegeKey(r.college)===normalizeCollegeKey(f.college)).map(r=>r.program).filter((p):p is string=>!!p))].sort()};
  }, exportAll);
}
export async function buildPartialNameIndex(index: MasterIndex) {
      const partialTokens = new Map<string, Set<StudentMasterlistRecord>>();
      let processed = 0;
      for (const master of index.rows) {
        if (++processed % 200 === 0) await yieldChunk();
        for (const token of nameTokens(normalizeNameKey(`${master.last_name} ${master.given_name}`))) {
          for (const signature of nameTokenSignatures(token)) {
            const candidates = partialTokens.get(signature) ?? new Set<StudentMasterlistRecord>();
            candidates.add(master);
            partialTokens.set(signature, candidates);
          }
        }
      }
  return partialTokens;
}
export function buildMasterlistSuggestions(index: MasterIndex, profile: Profile, partialTokens: Awaited<ReturnType<typeof buildPartialNameIndex>>) {
          const college = normalizeCollegeKey(collegeForProgram(profile.program) ?? profile.college);
          const year = normalizeYearLevelKey(profile.yearLevel);
          const program = normalizeProgram(profile.program);
          const initials = programInitials(profile.program);
          const placeholder = isPlaceholderStudentNumber(profile.studentId);
          const nameKey = normalizeNameKey(profile.name);
          const uploadedTokens = nameTokens(nameKey);
          const candidates = new Set(masterlistNameSignatures(profile.name).flatMap(signature => index.tokens.get(signature) ?? []));
          for (const token of uploadedTokens) {
            for (const signature of nameTokenSignatures(token)) {
              for (const master of partialTokens.get(signature) ?? []) candidates.add(master);
            }
          }
          const suggestions = [...candidates].flatMap(m => {
            const masterKey = normalizeNameKey(`${m.last_name} ${m.given_name}`);
            const shared = sharedNameTokenCount(nameKey, masterKey);
            if (!shared) return [];
            const rank = masterlistNameMatchRank(profile.name, m.last_name, m.given_name);
            const sameSurname = surnameTokensOverlap(profile.name, m.last_name);
            const sameGivenName = nameTokens(normalizeNameKey(m.given_name)).some(token => uploadedTokens.includes(token));
            const fuzzy = nameTokens(masterKey).some(token =>
              !uploadedTokens.includes(token) && uploadedTokens.some(other => nameTokensAgree(other, token)));
            const sameCollege = !!college && normalizeCollegeKey(m.college) === college;
            const sameYear = !!year && normalizeYearLevelKey(m.year_level) === year;
            const sameProgram = (!!program && normalizeProgram(m.program) === program) ||
              (!!initials && programInitials(m.program) === initials);
            const similarity = placeholder ? 0 : studentIdSimilarity(profile.studentId, m.student_number);
            const score = rank * 1000 + shared * 30 + Number(sameSurname) * 15 +
              Number(sameGivenName) * 10 + Number(sameCollege) * 5 + Number(sameProgram) * 5 +
              Number(sameYear) * 5 + similarity * 3;
            const confidence: "high" | "medium" | "low" = rank >= 3 ? "high" : rank >= 1 || shared >= 2 ? "medium" : "low";
            const match_reasons: string[] = [];
            if (sameSurname) match_reasons.push("Same surname");
            if (sameGivenName) match_reasons.push("Same given name");
            if (fuzzy) match_reasons.push("Name differs by one letter");
            if (sameCollege) match_reasons.push("Same college");
            if (sameProgram) match_reasons.push("Same program");
            if (sameYear) match_reasons.push("Same year level");
            if (similarity) match_reasons.push("Similar student ID");
            return [{m, score, confidence, match_reasons}];
          }).sort((a,b) => b.score - a.score || a.m.last_name.localeCompare(b.m.last_name) ||
            a.m.given_name.localeCompare(b.m.given_name) || a.m.student_number.localeCompare(b.m.student_number))
            .slice(0,20)
            .map(({m,score,confidence,match_reasons})=>({student_number:m.student_number,full_name:m.full_name,id:m.id,last_name:m.last_name,given_name:m.given_name,middle_initial:m.middle_initial,program:m.program,year_level:m.year_level,college:m.college,score,confidence,match_reasons}));
  return suggestions;
}
async function loadUnmatched(client: PoolClient, schoolYearId: string, index: MasterIndex, f: MasterlistFilters) {
    const unmatched:Array<{student_id:string;name:string;college:string|null;program:string|null;year_level:string|null;reason:string;is_placeholder:boolean;id_owner:{student_number:string;full_name:string}|null;suggestions:ReturnType<typeof buildMasterlistSuggestions>}>=[];
    if(index.rows.length) {
      const source=(await client.query<Existing & { reconciled_student_number: string | null; stored_unmatched: boolean }>(`SELECT DISTINCT ON (LOWER(TRIM(student_id)),name,reconciled_student_number) * FROM (SELECT ar.id,COALESCE(ar.masterlist_original->>'studentId',ar.student_id) AS student_id,COALESCE(ar.masterlist_original->>'name',ar.name) AS name,COALESCE(ar.masterlist_original->>'college',ar.college) AS college,COALESCE(ar.masterlist_original->>'program',ar.program) AS program,COALESCE(ar.masterlist_original->>'yearLevel',ar.year_level) AS year_level,ar.masterlist_original->>'reconciledStudentNumber' AS reconciled_student_number, ar.masterlist_status='unmatched' AS stored_unmatched FROM attendance_records ar WHERE ar.school_year_id=$1 AND ${getAttendanceRecordVisibilitySql("ar")} UNION ALL SELECT id,COALESCE(masterlist_original->>'studentId',student_id),COALESCE(masterlist_original->>'name',name),COALESCE(masterlist_original->>'college',college),COALESCE(masterlist_original->>'program',program),COALESCE(masterlist_original->>'yearLevel',year_level),masterlist_original->>'reconciledStudentNumber',masterlist_status='unmatched' FROM manual_attendance_records WHERE school_year_id=$1 UNION ALL SELECT id,student_id,name,college,program,year_level,NULL::text,false FROM attendance_final_results WHERE school_year_id=$1 AND import_id IS NULL UNION ALL SELECT id,student_id,name,college,program,year_level,NULL::text,false FROM attendance_requests WHERE school_year_id=$1 UNION ALL SELECT id,student_id,name,NULL::text,NULL::text,NULL::text,NULL::text,false FROM penalty_results WHERE school_year_id=$1 UNION ALL SELECT id,student_id,name,NULL::text,NULL::text,NULL::text,NULL::text,false FROM fines WHERE school_year_id=$1) q ORDER BY LOWER(TRIM(student_id)),name,reconciled_student_number,stored_unmatched DESC NULLS LAST,(college IS NOT NULL) DESC,(program IS NOT NULL) DESC`,[schoolYearId])).rows;
      for (const row of source) {
        const resolution = resolveMasterlistProfile(index, {studentId:row.student_id,name:row.name,college:row.college,program:row.program,yearLevel:row.year_level,reconciledStudentNumber:row.reconciled_student_number ?? undefined});
        if (row.stored_unmatched || resolution.status === "unmatched") {
          const owner = index.ids.get(normalizeStudentNumberKey(row.student_id));
          const suggestions: ReturnType<typeof buildMasterlistSuggestions> = [];
          unmatched.push({student_id:row.student_id,name:row.name,college:row.college,program:row.program,year_level:row.year_level,reason:resolution.reason ?? "Saved unmatched row; assign the correct student or reconcile again.",is_placeholder:isPlaceholderStudentNumber(row.student_id),id_owner:owner?{student_number:owner.student_number,full_name:owner.full_name}:null,suggestions});
        }
      }
    }
    const filteredUnmatched=unmatched.filter(r=>(!f.college || normalizeCollegeKey(r.college)===normalizeCollegeKey(f.college)) && (!f.yearLevel || normalizeYearLevelKey(r.year_level)===normalizeYearLevelKey(f.yearLevel)) && (!f.program || normalizeProgram(r.program)===normalizeProgram(f.program)) && matchesSearch(r.student_id,r.name,f.search));
    return filteredUnmatched;
}
async function scoreUnmatched(index: MasterIndex, rows: Awaited<ReturnType<typeof loadUnmatched>>) {
  const partialTokens=await buildPartialNameIndex(index);
  let processed=0;
  for(const row of rows) {
    if (++processed % 10 === 0) await yieldChunk();
    row.suggestions=buildMasterlistSuggestions(index,{studentId:row.student_id,name:row.name,college:row.college,program:row.program,yearLevel:row.year_level},partialTokens);
  }
  return rows;
}
export async function getFinalAttendanceUnmatched(f: MasterlistFilters) {
  return withFinalAttendanceSnapshot(async client => {
    const schoolYear=await finalAttendanceSchoolYear(client,f);
    const pending=await getUploadCheckpoint(client,schoolYear.id);
    if (pending && pending.phase!=="staged") throw Object.assign(new Error("Final attendance is being rebuilt. Resume the unfinished masterlist upload before viewing or exporting results."),{statusCode:409,expose:true});
    const index=await loadMasterlist(client,schoolYear.id);
    const rows=await loadUnmatched(client,schoolYear.id,index,f);
    const offset=f.offset ?? 0;
    return {rows:f.countOnly ? [] : await scoreUnmatched(index,rows.slice(offset,offset+(f.limit ?? 50))),total:rows.length};
  });
}
export async function exportFinalAttendance(f:MasterlistFilters) {
  const result=await getFinalAttendance(f,true);
  const headers=["Student Number","Last Name","Given Name","Middle Initial","Program","Year Level","College",...result.events.map(e=>e.name),"Attended Events","Expected Events","Total Absences","Status"];
  const sheet=XLSX.utils.aoa_to_sheet([headers,...result.rows.map(r=>[r.student_number,r.last_name ?? r.name,r.given_name,r.middle_initial,r.program,r.year_level,r.college,...result.events.map(e=>r.event_details[e.id] ?? ""),r.attended_events,r.expected_events,r.total_absences,r.attendance_status])]);
  sheet["!cols"]=headers.map((h,i)=>({wch:i===4?55:i===6?45:Math.max(14,Math.min(30,h.length+2))}));
  // SheetJS CE does not serialize freeze panes; modify the generated ZIP using its bundled CFB utility.
  const workbook=XLSX.utils.book_new(); XLSX.utils.book_append_sheet(workbook,sheet,"Final Attendance");
  if(result.hasMasterlist){const other=XLSX.utils.aoa_to_sheet([["Student ID","Name","College","Program","Reason"],...result.unmatched.map(r=>[r.student_id,r.name,r.college,r.program,r.reason])]); other["!cols"]=[{wch:22},{wch:36},{wch:45},{wch:55},{wch:35}]; XLSX.utils.book_append_sheet(workbook,other,"Unmatched");}
  const generated:Buffer=XLSX.write(workbook,{type:"buffer",bookType:"xlsx"});
  const cfb=(XLSX as unknown as {CFB:{read:(data:Buffer,options:{type:string})=>{FullPaths:string[];FileIndex:{content:Uint8Array;size:number}[]};write:(archive:unknown,options:{type:string;fileType:string;compression:boolean})=>Buffer}}).CFB;
  const archive=cfb.read(generated,{type:"buffer"});
  for(let i=0;i<archive.FullPaths.length;i++) {
    if(!/\/xl\/worksheets\/sheet\d+\.xml$/.test(archive.FullPaths[i])) continue;
    const entry=archive.FileIndex[i];
    const pane='<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/><selection pane="bottomLeft" activeCell="A2" sqref="A2"/>';
    let xml=Buffer.from(entry.content).toString("utf8");
    if(/<sheetView\b[^>]*\/>/.test(xml)) xml=xml.replace(/<sheetView\b([^>]*?)\/>/,`<sheetView$1>${pane}</sheetView>`);
    else if(/<sheetView\b[^>]*>/.test(xml)) xml=xml.replace(/<sheetView\b[^>]*>/,match=>match+pane);
    else xml=xml.replace(/<sheetData[ >]/,match=>`<sheetViews><sheetView workbookViewId="0">${pane}</sheetView></sheetViews>${match}`);
    entry.content=Buffer.from(xml);entry.size=entry.content.length;
  }
  const buffer=cfb.write(archive,{type:"buffer",fileType:"zip",compression:true});
  return {buffer,filename:`final-attendance-${result.schoolYear.name}-${result.schoolYear.semester}.xlsx`.replace(/[^a-zA-Z0-9._ -]/g,"-")};
}


export type ReassignStudentInput = {schoolYearId:string; originalStudentId:string; originalName:string; studentNumber:string};
export async function reassignStudentAttendanceWithClient(client: PoolClient,input: ReassignStudentInput,options: {index?:MasterIndex; requireSource?:boolean} = {}) {
  const {schoolYearId, originalStudentId, originalName, studentNumber} = input;
    const index = options.index ?? await loadMasterlist(client,schoolYearId);
    const master = index.ids.get(normalizeStudentNumberKey(studentNumber));
    if (!master) throw bad(`${studentNumber} is not in the masterlist for this school year.`);
    const previousKeys = new Set<string>([originalStudentId]);
    const previousNames = new Set<string>([normalizeNameKey(originalName)]);
    let recordsUpdated = 0;
    for (const table of ["attendance_records","manual_attendance_records"] as const) {
      const rows = (await client.query<Existing>(`SELECT a.id,a.student_id,a.name,a.year_level,a.program,a.college,a.masterlist_original,a.masterlist_status FROM ${table} a
        WHERE a.school_year_id=$1 AND public.masterlist_student_number_key(COALESCE(a.masterlist_original->>'studentId',a.student_id))=public.masterlist_student_number_key($2) ${table === "attendance_records" ? `AND ${getAttendanceRecordVisibilitySql("a")}` : ""} FOR UPDATE OF a`,[schoolYearId,originalStudentId])).rows
        .filter(r=>normalizeNameKey(r.masterlist_original?.name ?? r.name)===normalizeNameKey(originalName));
      for (const row of rows) {
        previousKeys.add(row.student_id);
        // Only the original name is safe for detached financial/request records.
        // A previous auto-correction may share the current name of an innocent student.
        if (table === "attendance_records" && row.masterlist_status === "unmatched") {
          await client.query("DELETE FROM fines WHERE school_year_id=$1 AND attendance_record_id=$2",[schoolYearId,row.id]);
        }
        const original = {...(row.masterlist_original ?? {studentId:row.student_id,name:row.name,college:row.college,program:row.program,yearLevel:row.year_level}),reconciledStudentNumber:master.student_number,discrepancyReopened:false};
        const updated = await client.query(`UPDATE ${table} SET student_id=$2,name=$3,year_level=$4,program=$5,college=$6,masterlist_status='matched_by_id',masterlist_original=$7::jsonb,updated_at=NOW() WHERE id=$1`,[row.id,master.student_number,master.full_name,master.year_level,master.program,master.college,JSON.stringify(original)]);
        recordsUpdated += updated.rowCount ?? 0;
        if (table === "attendance_records") await client.query("UPDATE fines SET student_id=$2,name=$3,updated_at=NOW() WHERE school_year_id=$4 AND attendance_record_id=$1",[row.id,master.student_number,master.full_name,schoolYearId]);
      }
    }
    if (options.requireSource && !recordsUpdated) return {studentNumber:master.student_number,name:master.full_name,recordsUpdated,studentIds:[] as string[]};
    const oldKeys = [...new Set([...previousKeys].map(normalizeStudentNumberKey))];
    const sameNameIds = async (table: string, keys: string[]) => (await client.query<{id:string;name:string}>(`SELECT id,name FROM ${table} WHERE school_year_id=$1 AND public.masterlist_student_number_key(student_id)=ANY($2::text[]) ${table === "fines" ? "AND attendance_record_id IS NULL" : ""} FOR UPDATE`,[schoolYearId,keys])).rows.filter(r=>previousNames.has(normalizeNameKey(r.name))).map(r=>r.id);
    const requests = await sameNameIds("attendance_requests",[normalizeStudentNumberKey(originalStudentId)]);
    await client.query("UPDATE attendance_requests SET student_id=$2,name=$3,year_level=$4,program=$5,college=$6,updated_at=NOW() WHERE id=ANY($1::uuid[])",[requests,master.student_number,master.full_name,master.year_level,master.program,master.college]);
    let derivedDeleted = 0;
    for (const table of ["attendance_final_results"]) {
      const ids = await sameNameIds(table,oldKeys);
      const deleted = await client.query(`DELETE FROM ${table} WHERE id=ANY($1::uuid[])`,[ids]);
      derivedDeleted += deleted.rowCount ?? 0;
    }
    const fineIds = await sameNameIds("fines",[normalizeStudentNumberKey(originalStudentId)]);
    await client.query("UPDATE fines SET student_id=$2,name=$3,updated_at=NOW() WHERE id=ANY($1::uuid[])",[fineIds,master.student_number,master.full_name]);
    const penaltyIds = await sameNameIds("penalty_results",[normalizeStudentNumberKey(originalStudentId)]);
    if (penaltyIds.length) {
      const ranked = `WITH ranked AS (SELECT id, ROW_NUMBER() OVER(ORDER BY CASE status WHEN 'paid' THEN 0 WHEN 'waived' THEN 1 ELSE 2 END,updated_at DESC,id DESC) AS rn FROM penalty_results WHERE school_year_id=$1 AND (id=ANY($2::uuid[]) OR public.masterlist_student_number_key(student_id)=public.masterlist_student_number_key($3)))`;
      await client.query(`${ranked} DELETE FROM penalty_results p USING ranked r WHERE p.id=r.id AND r.rn>1`,[schoolYearId,penaltyIds,master.student_number]);
      await client.query("UPDATE penalty_results SET student_id=$2,name=$3,updated_at=NOW() WHERE id=ANY($1::uuid[])",[penaltyIds,master.student_number,master.full_name]);
    }
    if (!recordsUpdated && !requests.length && !fineIds.length && !penaltyIds.length && !derivedDeleted) throw bad("No saved attendance or related records match this original ID and name.");
    await client.query("SELECT set_config('penalyze.masterlist_school_year',$1,true)",[schoolYearId]);
    await client.query(`INSERT INTO students(student_id,name,year_level,program,college) SELECT $1,$2,$3,$4,$5 WHERE NOT EXISTS (${otherTermReferences("$1::text", "$6::uuid")}) ON CONFLICT ((LOWER(TRIM(student_id)))) DO UPDATE SET name=EXCLUDED.name,year_level=EXCLUDED.year_level,program=EXCLUDED.program,college=EXCLUDED.college,updated_at=NOW()`,[master.student_number,master.full_name,master.year_level,master.program,master.college,schoolYearId]);
    await client.query(`DELETE FROM students s WHERE public.masterlist_student_number_key(s.student_id)=ANY($2::text[]) AND NOT EXISTS (SELECT 1 FROM student_masterlist m WHERE m.school_year_id=$1 AND m.student_number_key=public.masterlist_student_number_key(s.student_id)) AND NOT EXISTS (${scopedTables.map(t=>`SELECT 1 FROM ${t} WHERE public.masterlist_student_number_key(student_id)=public.masterlist_student_number_key(s.student_id)`).join(" UNION ALL ")} UNION ALL SELECT 1 FROM attendance_student_event_overrides WHERE public.masterlist_student_number_key(student_key)=public.masterlist_student_number_key(s.student_id))`,[schoolYearId,oldKeys]);
    await client.query("SELECT set_config('penalyze.masterlist_school_year','',true)");
    afterTransactionCommit(client, invalidateMasterlistStatusCache);
    return {studentNumber:master.student_number,name:master.full_name,recordsUpdated,studentIds:[...new Set([master.student_number,...previousKeys])].filter(id=>!isPlaceholderStudentNumber(id))};
}
export async function assertMasterlistReassignmentReady(client:PoolClient,schoolYearId:string) {
  const pending=await getUploadCheckpoint(client,schoolYearId);
  if(pending && pending.phase!=="staged") throw Object.assign(new Error("Resume the unfinished masterlist upload before resolving attendance."),{statusCode:409,expose:true});
}
export async function reassignStudentAttendance(input:ReassignStudentInput) {
  return withTransaction(async client=>{
    await lockAttendanceAbsenceSync(client);
    await assertMasterlistReassignmentReady(client,input.schoolYearId);
    const {studentIds,...result}=await reassignStudentAttendanceWithClient(client,input);
    await syncAbsencesForStudents(client,studentIds,input.schoolYearId,true,true);
    await processAttendanceChangeWithClient(client,{schoolYearIds:[input.schoolYearId],studentIds,reason:"masterlist_reassignment"});
    return result;
  });
}

type CorrectedStudent = {original_student_id:string;original_name:string;corrected_student_id:string;corrected_name:string;college:string|null;program:string|null;year_level:string|null;masterlist_status:string;record_count:number;latest_scanned_at:string|null};
export async function getAutoCorrectedStudents(f:MasterlistFilters) {
  return withFinalAttendanceSnapshot(async client=>{
    const schoolYear=await finalAttendanceSchoolYear(client,f);
    const pending=await getUploadCheckpoint(client,schoolYear.id);
    if (pending && pending.phase!=="staged") throw Object.assign(new Error("Final attendance is being rebuilt. Resume the unfinished masterlist upload before viewing results."),{statusCode:409,expose:true});
    const source = (table:string,visibility:string) => `SELECT COALESCE(a.masterlist_original->>'studentId',a.student_id) AS original_student_id,COALESCE(a.masterlist_original->>'name',a.name) AS original_name,a.student_id AS corrected_student_id,a.name AS corrected_name,a.college,a.program,a.year_level,a.masterlist_status,a.scanned_at FROM ${table} a WHERE a.school_year_id=$1 AND a.masterlist_status IN ('matched_by_name','matched_by_partial_id','id_name_mismatch') ${visibility}`;
    const rows=(await client.query<CorrectedStudent>(`WITH source AS (${source("attendance_records",`AND ${getAttendanceRecordVisibilitySql("a")}`)} UNION ALL ${source("manual_attendance_records","")}) SELECT original_student_id,original_name,corrected_student_id,MAX(corrected_name) AS corrected_name,MAX(college) AS college,MAX(program) AS program,MAX(year_level) AS year_level,MAX(masterlist_status) AS masterlist_status,COUNT(*)::int AS record_count,MAX(scanned_at) AS latest_scanned_at FROM source GROUP BY original_student_id,original_name,corrected_student_id ORDER BY MAX(scanned_at) DESC NULLS LAST,original_student_id,original_name,corrected_student_id`,[schoolYear.id])).rows.filter(r=>(!f.college || normalizeCollegeKey(r.college)===normalizeCollegeKey(f.college)) && (!f.yearLevel || normalizeYearLevelKey(r.year_level)===normalizeYearLevelKey(f.yearLevel)) && (!f.program || normalizeProgram(r.program)===normalizeProgram(f.program)) && (matchesSearch(r.original_student_id,r.original_name,f.search) || matchesSearch(r.corrected_student_id,r.corrected_name,f.search)));
    const offset=f.offset??0;
    return {rows:rows.slice(offset,offset+(f.limit??50)),total:rows.length};
  });
}
