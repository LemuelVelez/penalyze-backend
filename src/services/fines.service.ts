import { normalizeAttendanceStudentKey } from "./masterlist-normalize";
import { addResultSearch, resultSort, resultPageRows, type ResultPageOptions } from "../lib/result-page";
import {
  AttendanceRecord,
  FineRecord,
  PenaltyRecord,
  PenaltyResultRecord,
  SchoolYearRecord,
  StudentRecord,
} from "../database/model/schema.model";
import { DEFAULT_PENALTIES } from "../database/seeder/penalties.seeder";
import { isMasterlistActiveForSchoolYear, masterlistActiveError, ZERO_ATTENDANCE_MASTERLIST_MESSAGE } from "./masterlist.service";
import { query, withTransaction } from "../lib/db";
import type { PoolClient } from "pg";
import {
  getAttendanceFinalResultVisibilitySql,
  getAttendanceRecordVisibilitySql,
} from "./attendance-result-visibility";
import {
  ATTENDANCE_EVENT_ROSTER_SCOPE_CTE_SQL,
  getCanonicalCollegeKeySql,
  getEventStudentExemptionFilterSql,
  getEventYearLevelExemptionFilterSql,
  getResolvedStudentYearLevelKeySql,
  normalizeCollegeKey,
  normalizeYearLevelKey,
  processAttendanceChangeWithClient,
  bumpDerivedResultVersionWithClient,
  lockManualAttendanceTransaction,
  planScopedStudentRefreshKeys,
  refreshPenaltyResultsForSchoolYearWithClient,
} from "./attendance.service";

export const ZERO_ATTENDANCE_REMARK =
  "Zero attendance registration from landing page.";

type ZeroAttendanceFineInput = {
  schoolYearId?: string | null;
  studentId: string;
  name: string;
  yearLevel?: string | null;
  college?: string | null;
  program?: string | null;
  institution?: string | null;
};

function validatePenaltyInput(noOfAbsences: number, prescribedPenalty: string) {
  if (!Number.isInteger(noOfAbsences) || noOfAbsences <= 0) {
    throw new Error("No. of Absences must be a positive whole number.");
  }

  const cleanPenalty = String(prescribedPenalty ?? "").trim();
  if (!cleanPenalty) {
    throw new Error("Prescribed penalty is required.");
  }

  return cleanPenalty;
}

function cleanOptionalText(value: unknown) {
  const cleanValue = String(value ?? "").trim();
  return cleanValue || null;
}

function getFineTableColumnsSql(alias: string) {
  return [
    "id",
    "school_year_id",
    "attendance_record_id",
    "penalty_id",
    "student_id",
    "name",
    "prescribed_penalty",
    "status",
    "created_at",
    "updated_at",
  ]
    .map((column) => `${alias}.${column}`)
    .join(",\n        ");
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

async function ensureCurrentSchoolYear(client: PoolClient) {
  const active = await client.query<SchoolYearRecord>(
    `
      SELECT *
      FROM school_years
      WHERE is_active = TRUE
      ORDER BY starts_at DESC
      LIMIT 1
    `,
  );

  if (active.rows[0]) return active.rows[0];

  const range = getSchoolYearRangeFromDate();
  const existing = await client.query<SchoolYearRecord>(
    `
      SELECT *
      FROM school_years
      WHERE name = $1
      ORDER BY semester ASC
    `,
    [range.name],
  );

  if (existing.rows.length === 1) return existing.rows[0];
  if (existing.rows.length > 1) {
    throw new Error(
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

async function resolveSchoolYearId(client: PoolClient, schoolYearId?: string | null) {
  const cleanSchoolYearId = cleanOptionalText(schoolYearId);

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
      throw new Error("School year not found.");
    }

    return result.rows[0].id;
  }

  return (await ensureCurrentSchoolYear(client)).id;
}

function validateZeroAttendanceInput(input: ZeroAttendanceFineInput) {
  const studentId = String(input.studentId ?? "").trim();
  const name = String(input.name ?? "").trim();

  if (!studentId) {
    throw new Error("Student ID is required.");
  }

  if (!name) {
    throw new Error("Name is required.");
  }

  return {
    schoolYearId: cleanOptionalText(input.schoolYearId),
    studentId,
    name,
    yearLevel: cleanOptionalText(input.yearLevel),
    college: cleanOptionalText(input.college),
    program: cleanOptionalText(input.program),
    institution: cleanOptionalText(input.institution),
  };
}

export async function listPenalties() {
  const result = await query<PenaltyRecord>(
    `
      SELECT *
      FROM penalties
      ORDER BY no_of_absences ASC
    `,
  );

  return result.rows;
}

export async function getPenaltyByAbsences(noOfAbsences: number, client?: PoolClient) {
  const sql =
    `
      SELECT *
      FROM penalties
      WHERE no_of_absences <= $1
      ORDER BY no_of_absences DESC
      LIMIT 1
    `;
  const result = client ? await client.query<PenaltyRecord>(sql, [noOfAbsences]) : await query<PenaltyRecord>(sql, [noOfAbsences]);

  return result.rows[0] ?? null;
}

async function refreshActivePenaltyResults(client: PoolClient) {
  const { rows } = await client.query<{ id: string }>("SELECT id FROM school_years WHERE is_active = TRUE ORDER BY id");
  for (const { id } of rows) {
    await refreshPenaltyResultsForSchoolYearWithClient(client, id);
    await bumpDerivedResultVersionWithClient(client, id, false);
  }
}

async function upsertPenaltyWithClient(client: PoolClient, noOfAbsences: number, prescribedPenalty: string) {
  const cleanPenalty = validatePenaltyInput(noOfAbsences, prescribedPenalty);
  const result = await client.query<PenaltyRecord>(`
      INSERT INTO penalties (no_of_absences, prescribed_penalty)
      VALUES ($1, $2)
      ON CONFLICT (no_of_absences) DO UPDATE SET
        prescribed_penalty = EXCLUDED.prescribed_penalty, updated_at = NOW()
      RETURNING *
    `, [noOfAbsences, cleanPenalty]);
  await client.query("UPDATE fines SET prescribed_penalty = $2, updated_at = NOW() WHERE penalty_id = $1", [result.rows[0].id, cleanPenalty]);
  return result.rows[0];
}

export async function upsertPenalty(noOfAbsences: number, prescribedPenalty: string) {
  return withTransaction(async client => {
    await lockManualAttendanceTransaction(client);
    const row = await upsertPenaltyWithClient(client, noOfAbsences, prescribedPenalty);
    await refreshActivePenaltyResults(client);
    return row;
  });
}

export async function updatePenalty(id: string, noOfAbsences: number, prescribedPenalty: string) {
  const cleanPenalty = validatePenaltyInput(noOfAbsences, prescribedPenalty);
  return withTransaction(async client => {
    await lockManualAttendanceTransaction(client);
    const duplicate = await client.query<PenaltyRecord>("SELECT * FROM penalties WHERE no_of_absences = $1 AND id <> $2 LIMIT 1", [noOfAbsences, id]);
    if (duplicate.rows[0]) throw new Error("A penalty for this number of absences already exists.");
    const result = await client.query<PenaltyRecord>(`
      UPDATE penalties SET no_of_absences = $2, prescribed_penalty = $3, updated_at = NOW()
      WHERE id = $1 RETURNING *`, [id, noOfAbsences, cleanPenalty]);
    if (!result.rows[0]) throw new Error("Penalty not found.");
    await client.query("UPDATE fines SET prescribed_penalty = $2, updated_at = NOW() WHERE penalty_id = $1", [id, cleanPenalty]);
    await refreshActivePenaltyResults(client);
    return result.rows[0];
  });
}

export async function deletePenalty(id: string) {
  return withTransaction(async client => {
    await lockManualAttendanceTransaction(client);
    const existing = await client.query<PenaltyRecord>("SELECT * FROM penalties WHERE id = $1 LIMIT 1", [id]);
    if (!existing.rows[0]) throw new Error("Penalty not found.");
    await client.query("UPDATE fines SET penalty_id = NULL, updated_at = NOW() WHERE penalty_id = $1", [id]);
    // Existing foreign keys null deleted rule IDs without changing historical penalty text.
    const result = await client.query<PenaltyRecord>("DELETE FROM penalties WHERE id = $1 RETURNING *", [id]);
    await refreshActivePenaltyResults(client);
    return result.rows[0];
  });
}

export async function seedDefaultPenalties() {
  return withTransaction(async client => {
    await lockManualAttendanceTransaction(client);
    const rows: PenaltyRecord[] = [];
    for (const penalty of DEFAULT_PENALTIES) {
      rows.push(await upsertPenaltyWithClient(client, penalty.no_of_absences, penalty.prescribed_penalty));
    }
    await refreshActivePenaltyResults(client);
    return rows;
  });
}

export async function listFines(
  options: {
    schoolYearId?: string;
    studentId?: string;
    limit?: number;
    offset?: number;
  } = {},
) {
  const clauses: string[] = [
    "(f.attendance_record_id IS NULL OR ar.id IS NOT NULL)",
  ];
  const params: unknown[] = [];

  if (options.schoolYearId) {
    params.push(options.schoolYearId);
    clauses.push(`f.school_year_id = $${params.length}`);
  }

  if (options.studentId) {
    params.push(options.studentId);
    clauses.push(`NOT (COALESCE(ar.masterlist_status, '')='unmatched' AND public.is_masterlist_school_year(ar.school_year_id))`);
    clauses.push(/^tc-\d{2}-[a-z]-\d{5}$/.test(normalizeAttendanceStudentKey(options.studentId)) ? `public.masterlist_student_number_key(f.student_id) = public.masterlist_student_number_key($${params.length}::text)` : `LOWER(TRIM(f.student_id)) = LOWER(TRIM($${params.length}))`);
  }

  params.push(options.limit ?? 100);
  const limitPosition = params.length;

  params.push(options.offset ?? 0);
  const offsetPosition = params.length;

  const result = await query<FineRecord>(
    `
      SELECT
        ${getFineTableColumnsSql("f")},
        COALESCE(ar.no_of_absences, 0)::INT AS no_of_absences,
        ar.event_id AS attendance_event_id,
        ae.name AS attendance_event_name,
        ae.event_order AS attendance_event_order,
        ae.event_start_at AS attendance_event_start_at,
        ae.event_end_at AS attendance_event_end_at,
        ar.remarks AS attendance_remarks
      FROM fines f
      LEFT JOIN attendance_records ar
        ON ar.id = f.attendance_record_id
        AND ${getAttendanceRecordVisibilitySql("ar")}
      LEFT JOIN attendance_events ae ON ae.id = ar.event_id
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY
        ae.event_order ASC NULLS LAST,
        COALESCE(ae.event_start_at, ae.event_end_at, f.created_at) ASC,
        f.student_id ASC,
        f.created_at ASC
      LIMIT $${limitPosition} OFFSET $${offsetPosition}
    `,
    params,
  );

  return result.rows;
}

async function getAttendanceEventCount(
  client: PoolClient,
  input: ReturnType<typeof validateZeroAttendanceInput>,
  schoolYearId: string,
) {
  const collegeKey = normalizeCollegeKey(input.college);
  if (!collegeKey) return 0;

  const result = await client.query<{ total: number }>(
    `
      WITH ${ATTENDANCE_EVENT_ROSTER_SCOPE_CTE_SQL}
      SELECT COUNT(DISTINCT roster.event_id)::INT AS total
      FROM event_roster_scope roster
      WHERE roster.school_year_id = $1::uuid
        AND roster.college_key = $2::TEXT
        AND ${getEventYearLevelExemptionFilterSql(
          "roster.event_id",
          "$3::text",
          "$2::text",
        )}
    `,
    [schoolYearId, collegeKey, normalizeYearLevelKey(input.yearLevel)],
  );

  return Number(result.rows[0]?.total ?? 0);
}

async function upsertStudentRecord(
  client: PoolClient,
  input: ReturnType<typeof validateZeroAttendanceInput>,
) {
  const values = [
    input.studentId.trim(),
    input.name,
    input.yearLevel,
    input.college,
    input.program,
    input.institution,
  ];
  const updated = await client.query<StudentRecord>(
    `
      UPDATE students
      SET name = $2,
          year_level = $3,
          college = $4,
          program = $5,
          institution = $6,
          updated_at = NOW()
      WHERE id = (
        SELECT id
        FROM students
        WHERE LOWER(TRIM(student_id)) = LOWER(TRIM($1))
        ORDER BY updated_at DESC, created_at DESC, id DESC
        LIMIT 1
      )
      RETURNING *
    `,
    values,
  );

  if (updated.rows[0]) return updated.rows[0];

  const inserted = await client.query<StudentRecord>(
    `
      INSERT INTO students (student_id, name, year_level, college, program, institution)
      VALUES ($1, $2, $3, $4, $5, $6)
      ON CONFLICT ((LOWER(TRIM(student_id))))
      DO UPDATE SET
        name = EXCLUDED.name,
        year_level = EXCLUDED.year_level,
        college = EXCLUDED.college,
        program = EXCLUDED.program,
        institution = EXCLUDED.institution,
        updated_at = NOW()
      RETURNING *
    `,
    values,
  );

  return inserted.rows[0];
}

async function upsertZeroAttendanceRecord(
  client: PoolClient,
  input: ReturnType<typeof validateZeroAttendanceInput>,
  schoolYearId: string,
  noOfAbsences: number,
) {
  const existing = await client.query<AttendanceRecord>(
    `
      SELECT *
      FROM attendance_records
      WHERE event_id IS NULL
        AND deleted_at IS NULL
        AND school_year_id = $3::uuid
        AND LOWER(TRIM(student_id)) = LOWER(TRIM($1::TEXT))
        AND remarks = $2::TEXT
      ORDER BY created_at DESC
      LIMIT 1
    `,
    [input.studentId, ZERO_ATTENDANCE_REMARK, schoolYearId],
  );

  if (existing.rows[0]) {
    const result = await client.query<AttendanceRecord>(
      `
        UPDATE attendance_records
        SET name = $2,
            year_level = $3,
            college = $4,
            program = $5,
            institution = $6,
            school_year_id = $7,
            no_of_absences = $8,
            updated_at = NOW()
        WHERE id = $1
          AND deleted_at IS NULL
        RETURNING *
      `,
      [
        existing.rows[0].id,
        input.name,
        input.yearLevel,
        input.college,
        input.program,
        input.institution,
        schoolYearId,
        noOfAbsences,
      ],
    );

    return result.rows[0];
  }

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
        remarks,
        scanned_at
      )
      VALUES ($1::uuid, NULL, NULL, $2, $3, $4, $5, $6, $7, $8, $9, NULL)
      RETURNING *
    `,
    [
      schoolYearId,
      input.studentId,
      input.name,
      input.yearLevel,
      input.college,
      input.program,
      input.institution,
      noOfAbsences,
      ZERO_ATTENDANCE_REMARK,
    ],
  );

  return result.rows[0];
}

async function upsertFineForZeroAttendance(
  client: PoolClient,
  attendanceRecord: AttendanceRecord,
  penalty: PenaltyRecord | null,
) {
  const noOfAbsences = Number(attendanceRecord.no_of_absences || 0);

  if (noOfAbsences <= 0) {
    return null;
  }

  const prescribedPenalty =
    penalty?.prescribed_penalty ?? "No prescribed penalty configured.";

  const existing = await client.query<FineRecord>(
    `
      SELECT *
      FROM fines
      WHERE attendance_record_id = $1
      LIMIT 1
    `,
    [attendanceRecord.id],
  );

  if (existing.rows[0]) {
    const result = await client.query<FineRecord>(
      `
        UPDATE fines
        SET school_year_id = $2,
            penalty_id = $3,
            student_id = $4,
            name = $5,
            prescribed_penalty = $6,
            updated_at = NOW()
        WHERE id = $1
        RETURNING ${FINE_RETURNING_COLUMNS_SQL}, $7::INT AS no_of_absences
      `,
      [
        existing.rows[0].id,
        attendanceRecord.school_year_id,
        penalty?.id ?? null,
        attendanceRecord.student_id,
        attendanceRecord.name,
        prescribedPenalty,
        noOfAbsences,
      ],
    );

    return result.rows[0];
  }

  const result = await client.query<FineRecord>(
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
      attendanceRecord.school_year_id,
      attendanceRecord.id,
      penalty?.id ?? null,
      attendanceRecord.student_id,
      attendanceRecord.name,
      prescribedPenalty,
      noOfAbsences,
    ],
  );

  return result.rows[0];
}

export async function registerZeroAttendanceFine(
  input: ZeroAttendanceFineInput,
) {
  const cleanInput = validateZeroAttendanceInput(input);
  return withTransaction(async client => {
    await lockManualAttendanceTransaction(client);
    const schoolYearId = await resolveSchoolYearId(client, cleanInput.schoolYearId);
    if (await isMasterlistActiveForSchoolYear(client, schoolYearId)) throw masterlistActiveError(ZERO_ATTENDANCE_MASTERLIST_MESSAGE);
    const totalEvents = await getAttendanceEventCount(client, cleanInput, schoolYearId);
    await upsertStudentRecord(client, cleanInput);
    const attendanceRecord = await upsertZeroAttendanceRecord(client, cleanInput, schoolYearId, totalEvents);
    const penalty = totalEvents > 0 ? await getPenaltyByAbsences(totalEvents, client) : null;
    const fine = await upsertFineForZeroAttendance(client, attendanceRecord, penalty);
    await processAttendanceChangeWithClient(client, { schoolYearIds: [schoolYearId], studentIds: [cleanInput.studentId], reason: "legacy_zero_attendance" });
    return {
      attendanceRecord,
      fine: fine
        ? {
            ...fine,
            attendance_event_id: attendanceRecord.event_id ?? null,
            attendance_remarks: attendanceRecord.remarks ?? null,
          }
        : null,
      totalEvents,
      penalty,
    };
  });
}

export async function getFineSummary(schoolYearId?: string) {
  const result = await query<{ count: string }>(
    `
      SELECT COUNT(*)::TEXT AS count
      FROM fines f
      WHERE (
        f.attendance_record_id IS NULL
        OR EXISTS (
          SELECT 1
          FROM attendance_records ar
          WHERE ar.id = f.attendance_record_id
            AND ${getAttendanceRecordVisibilitySql("ar")}
        )
      )
      ${schoolYearId ? "AND f.school_year_id = $1" : ""}
    `,
    schoolYearId ? [schoolYearId] : [],
  );

  return { total: Number(result.rows[0]?.count ?? 0) };
}

type ListPenaltyResultsOptions = ResultPageOptions & {
  college?: string;
  schoolYearId?: string;
  studentId?: string;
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

function getCalculationScopeKey(importIds: string[]) {
  return importIds.length ? importIds.join(":") : "";
}

export async function listPenaltyResults(
  options: ListPenaltyResultsOptions = {},
): Promise<PenaltyResultRecord[]> {
  const clauses: string[] = [
    `EXISTS (
      SELECT 1
      FROM attendance_final_results current_result
      WHERE current_result.school_year_id IS NOT DISTINCT FROM pr.school_year_id
        AND LOWER(TRIM(current_result.student_id)) = LOWER(TRIM(pr.student_id))
        AND current_result.total_absences > 0
        AND ${getAttendanceFinalResultVisibilitySql("current_result")}
    )`,
    `(
      pr.source_table <> 'attendance_final_results'
      OR ${getAttendanceFinalResultVisibilitySql("afr")}
    )`,
  ];
  const params: unknown[] = [];

  if (options.schoolYearId) {
    params.push(options.schoolYearId);
    clauses.push(`pr.school_year_id = $${params.length}`);
  }

  if (options.studentId) {
    params.push(options.studentId);
    clauses.push(/^tc-\d{2}-[a-z]-\d{5}$/.test(normalizeAttendanceStudentKey(options.studentId)) ? `public.masterlist_student_number_key(pr.student_id) = public.masterlist_student_number_key($${params.length}::text)` : `LOWER(TRIM(pr.student_id)) = LOWER(TRIM($${params.length}))`);
  }

  addResultSearch(clauses, params, options.search, `pr.student_id`, `pr.name`);
  if (options.college) {
    params.push(options.college);
    clauses.push(`LOWER(TRIM(COALESCE(NULLIF(TRIM(afr.college), ''), NULLIF(TRIM(mar.college), ''), NULLIF(TRIM(scope_student.college), ''), ''))) = LOWER(TRIM($${params.length}))`);
  }
  params.push(options.limit ?? 5000);
  const limitPosition = params.length;

  params.push(options.offset ?? 0);
  const offsetPosition = params.length;

  const result = await query<PenaltyResultRecord & { __page_total?: string }>(
    `
      SELECT
        pr.*,
        adj.action AS adjustment_action,
        adj.reason AS adjustment_reason,
        COALESCE(
          NULLIF(TRIM(afr.college), ''),
          NULLIF(TRIM(mar.college), ''),
          NULLIF(TRIM(scope_student.college), '')
        ) AS college,
        COALESCE(
          NULLIF(TRIM(afr.program), ''),
          NULLIF(TRIM(mar.program), ''),
          NULLIF(TRIM(scope_student.program), '')
        ) AS program,
        manual_event.event_order AS event_order,
        COALESCE(manual_event.event_start_at, afr.latest_scanned_at) AS event_start_at,
        COALESCE(manual_event.event_end_at, afr.latest_scanned_at) AS event_end_at${options.onTotal ? ", COUNT(*) OVER() AS __page_total" : ""}
      FROM penalty_results pr
      LEFT JOIN penalty_result_adjustments adj ON adj.id = pr.adjustment_id AND adj.revoked_at IS NULL
      LEFT JOIN attendance_final_results afr
        ON pr.source_table = 'attendance_final_results'
        AND afr.id = pr.source_record_id
      LEFT JOIN manual_attendance_records mar
        ON pr.source_table = 'manual_attendance_records'
        AND mar.id = pr.source_record_id
      LEFT JOIN attendance_events manual_event ON manual_event.id = mar.event_id
      LEFT JOIN LATERAL (
        SELECT student.college, student.program
        FROM students student
        WHERE LOWER(TRIM(student.student_id)) = LOWER(TRIM(pr.student_id))
        LIMIT 1
      ) scope_student ON TRUE
      ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
      ORDER BY ${resultSort(options, { student_id: `pr.student_id`, name: `pr.name`, college: `COALESCE(NULLIF(TRIM(afr.college), ''), NULLIF(TRIM(mar.college), ''), NULLIF(TRIM(scope_student.college), ''))`, no_of_absences: `pr.no_of_absences`, updated_at: `pr.updated_at`, status: `pr.status` }, `manual_event.event_order ASC NULLS LAST,
        COALESCE(
          manual_event.event_start_at,
          manual_event.event_end_at,
          afr.latest_scanned_at,
          pr.updated_at,
          pr.created_at
        ) ASC,
        pr.student_id ASC`, "pr.id")}
      LIMIT $${limitPosition} OFFSET $${offsetPosition}
    `,
    params,
  );

  if (options.onTotal && !result.rows.length && options.offset) {
    await listPenaltyResults({ ...options, limit: 1, offset: 0 });
    return [];
  }
  return resultPageRows(result.rows, options);
}


export async function listPenaltyResultColleges(schoolYearId?: string) {
  const params: unknown[] = [];
  const clauses = [
    `EXISTS (
      SELECT 1
      FROM attendance_final_results current_result
      WHERE current_result.school_year_id IS NOT DISTINCT FROM pr.school_year_id
        AND LOWER(TRIM(current_result.student_id)) = LOWER(TRIM(pr.student_id))
        AND current_result.total_absences > 0
        AND ${getAttendanceFinalResultVisibilitySql("current_result")}
    )`,
    `(
      pr.source_table <> 'attendance_final_results'
      OR ${getAttendanceFinalResultVisibilitySql("afr")}
    )`,
  ];

  if (schoolYearId) {
    params.push(schoolYearId);
    clauses.push(`pr.school_year_id = $${params.length}`);
  }

  const result = await query<{ college: string | null }>(
    `
      SELECT DISTINCT resolved.college
      FROM penalty_results pr
      LEFT JOIN attendance_final_results afr
        ON pr.source_table = 'attendance_final_results'
        AND afr.id = pr.source_record_id
      LEFT JOIN manual_attendance_records mar
        ON pr.source_table = 'manual_attendance_records'
        AND mar.id = pr.source_record_id
      LEFT JOIN LATERAL (
        SELECT student.college
        FROM students student
        WHERE LOWER(TRIM(student.student_id)) = LOWER(TRIM(pr.student_id))
        LIMIT 1
      ) scope_student ON TRUE
      CROSS JOIN LATERAL (
        SELECT COALESCE(
          NULLIF(TRIM(afr.college), ''),
          NULLIF(TRIM(mar.college), ''),
          NULLIF(TRIM(scope_student.college), '')
        ) AS college
      ) resolved
      WHERE ${clauses.join(" AND ")}
      ORDER BY resolved.college ASC NULLS LAST
    `,
    params,
  );

  return result.rows.map((row) => row.college);
}

export type PenaltyResultAbsentEvents = {
  studentId: string;
  name: string;
  college: string | null;
  totalAbsences: number;
  absentEvents: Array<{
    eventId: string | null;
    eventName: string;
    eventOrder: number | null;
    eventStartAt: string | null;
    eventEndAt: string | null;
    source: "roster" | "manual" | "imported_count";
  }>;
  unattributedAbsences: number;
};

export async function getPenaltyResultAbsentEvents(
  penaltyResultId: string,
): Promise<PenaltyResultAbsentEvents | null> {
  const result = await query<{
    student_id: string;
    name: string;
    college: string | null;
    no_of_absences: number;
    event_id: string | null;
    event_name: string | null;
    event_order: number | null;
    event_start_at: Date | string | null;
    event_end_at: Date | string | null;
  }>(
    `
      WITH ${ATTENDANCE_EVENT_ROSTER_SCOPE_CTE_SQL},
      target AS (
        SELECT
          pr.school_year_id,
          pr.student_id,
          pr.name,
          pr.no_of_absences,
          afr.college AS college,
          afr.college_key AS college_key,
          EXISTS (SELECT 1 FROM student_masterlist ml
            WHERE ml.school_year_id = afr.school_year_id
              AND public.is_masterlist_school_year(ml.school_year_id)
              AND ml.student_number_key = public.masterlist_student_number_key(afr.student_id)) AS is_masterlist_student,
          ${getResolvedStudentYearLevelKeySql("pr.student_id", "pr.school_year_id")} AS year_level_key
        FROM penalty_results pr
        JOIN attendance_final_results afr
          ON afr.school_year_id IS NOT DISTINCT FROM pr.school_year_id
          AND LOWER(TRIM(afr.student_id)) = LOWER(TRIM(pr.student_id))
          AND ${getAttendanceFinalResultVisibilitySql("afr")}
        WHERE pr.id = $1
      ),
      event_attendance AS (
        SELECT DISTINCT
          ar.school_year_id,
          LOWER(TRIM(ar.student_id)) AS normalized_student_id,
          ar.event_id::TEXT AS event_key,
          ${getCanonicalCollegeKeySql("ar", "attendance_student")} AS college_key
        FROM attendance_records ar
        LEFT JOIN students attendance_student
          ON LOWER(TRIM(attendance_student.student_id)) = LOWER(TRIM(ar.student_id))
        WHERE ${getAttendanceRecordVisibilitySql("ar")}
          AND ar.event_id IS NOT NULL
          AND NULLIF(TRIM(ar.student_id), '') IS NOT NULL
          AND ${getEventStudentExemptionFilterSql(
            "ar.event_id",
            getResolvedStudentYearLevelKeySql("ar.student_id", "ar.school_year_id"),
            getCanonicalCollegeKeySql("ar", "attendance_student"),
          )}
        UNION
        SELECT DISTINCT
          mar.school_year_id,
          LOWER(TRIM(mar.student_id)) AS normalized_student_id,
          mar.event_id::TEXT AS event_key,
          ${getCanonicalCollegeKeySql("mar", "manual_attendance_student")} AS college_key
        FROM manual_attendance_records mar
        LEFT JOIN students manual_attendance_student
          ON LOWER(TRIM(manual_attendance_student.student_id)) = LOWER(TRIM(mar.student_id))
        WHERE mar.event_id IS NOT NULL
          AND NULLIF(TRIM(mar.student_id), '') IS NOT NULL
          AND COALESCE(mar.attendance_type, 'manual') <> 'zero_attendance'
          AND ${getEventStudentExemptionFilterSql(
            "mar.event_id",
            getResolvedStudentYearLevelKeySql("mar.student_id", "mar.school_year_id"),
            getCanonicalCollegeKeySql("mar", "manual_attendance_student"),
          )}
      ),
      absent_roster AS (
        SELECT DISTINCT roster.event_id
        FROM target t
        JOIN event_roster_scope roster
          ON roster.school_year_id IS NOT DISTINCT FROM t.school_year_id
          AND roster.college_key = t.college_key
          AND ${getEventYearLevelExemptionFilterSql(
            "roster.event_id",
            "t.year_level_key",
            "t.college_key",
          )}
        LEFT JOIN event_attendance attended
          ON attended.school_year_id IS NOT DISTINCT FROM t.school_year_id
          AND attended.normalized_student_id = LOWER(TRIM(t.student_id))
          AND attended.college_key IS NOT DISTINCT FROM t.college_key
          AND attended.event_key = roster.event_id::TEXT
        LEFT JOIN attendance_student_event_overrides correction
          ON t.is_masterlist_student
         AND correction.school_year_id IS NOT DISTINCT FROM t.school_year_id
         AND correction.student_key = LOWER(TRIM(t.student_id))
         AND correction.event_id = roster.event_id
        WHERE COALESCE(correction.attended, attended.event_key IS NOT NULL) = FALSE
      )
      SELECT
        t.student_id,
        t.name,
        t.college,
        t.no_of_absences,
        ae.id AS event_id,
        ae.name AS event_name,
        ae.event_order,
        ae.event_start_at,
        ae.event_end_at
      FROM target t
      LEFT JOIN absent_roster missing ON TRUE
      LEFT JOIN attendance_events ae ON ae.id = missing.event_id
      ORDER BY
        ae.event_order ASC NULLS LAST,
        ae.event_start_at ASC NULLS LAST,
        ae.name ASC
    `,
    [penaltyResultId],
  );

  if (!result.rows.length) return null;

  const first = result.rows[0];
  const absentEvents = result.rows
    .filter((row) => row.event_id)
    .map((row) => ({
      eventId: row.event_id,
      eventName: String(row.event_name ?? "Unnamed event"),
      eventOrder: row.event_order == null ? null : Number(row.event_order),
      eventStartAt: row.event_start_at
        ? new Date(row.event_start_at).toISOString()
        : null,
      eventEndAt: row.event_end_at
        ? new Date(row.event_end_at).toISOString()
        : null,
      source: "roster" as const,
    }));
  const totalAbsences = Number(first.no_of_absences ?? 0);

  return {
    studentId: first.student_id,
    name: first.name,
    college: first.college ?? null,
    totalAbsences,
    absentEvents,
    unattributedAbsences: Math.max(0, totalAbsences - absentEvents.length),
  };
}

export async function refreshPenaltyResults(
  options: {
    schoolYearId?: string;
    importIds?: string[];
  } = {},
) {
  const schoolYearId = cleanOptionalText(options.schoolYearId) ?? undefined;

  return withTransaction(async client => {
    await lockManualAttendanceTransaction(client);
    const rows = await refreshPenaltyResultsForSchoolYearWithClient(client, schoolYearId);
    await bumpDerivedResultVersionWithClient(client, schoolYearId, false);
    return rows;
  });
}

type PenaltyAdjustmentInput = { action: "waive" | "override_penalty"; prescribedPenalty?: string; reason: string };

function penaltyAdjustmentError(message: string, statusCode: number) {
  return Object.assign(new Error(message), { statusCode, expose: true });
}

async function lockPenaltyAdjustmentTarget(client: PoolClient, id: string) {
  await lockManualAttendanceTransaction(client);
  const { rows } = await client.query<PenaltyResultRecord>("SELECT * FROM penalty_results WHERE id = $1 FOR UPDATE", [id]);
  const row = rows[0];
  if (!row) throw penaltyAdjustmentError("Penalty result not found.", 404);
  if (!row.school_year_id) throw penaltyAdjustmentError("Assign the result to a school year before adjusting it.", 409);
  return { row, schoolYearId: row.school_year_id, studentKey: row.student_id.trim().toLowerCase() };
}

async function refreshAdjustedPenalty(client: PoolClient, schoolYearId: string, studentKey: string) {
  const keys = await planScopedStudentRefreshKeys(client, schoolYearId, [studentKey]);
  await refreshPenaltyResultsForSchoolYearWithClient(client, schoolYearId, undefined, keys ?? undefined);
  await bumpDerivedResultVersionWithClient(client, schoolYearId, false);
  const { rows } = await client.query<PenaltyResultRecord>(`
    SELECT pr.*, adj.action AS adjustment_action, adj.reason AS adjustment_reason
    FROM penalty_results pr
    LEFT JOIN penalty_result_adjustments adj ON adj.id = pr.adjustment_id AND adj.revoked_at IS NULL
    WHERE pr.school_year_id = $1 AND LOWER(TRIM(pr.student_id)) = $2`, [schoolYearId, studentKey]);
  if (!rows[0]) throw penaltyAdjustmentError("Penalty result no longer has a backing attendance result.", 409);
  return rows[0];
}

export async function createPenaltyResultAdjustment(id: string, input: PenaltyAdjustmentInput, actorId?: string) {
  return withTransaction(async client => {
    const { row, schoolYearId, studentKey } = await lockPenaltyAdjustmentTarget(client, id);
    const revoked = await client.query<{ action: string }>(`
      UPDATE penalty_result_adjustments SET revoked_at = NOW(), revoked_by = $3
      WHERE school_year_id = $1 AND student_key = $2 AND revoked_at IS NULL RETURNING action`,
      [schoolYearId, studentKey, actorId ?? null]);
    await client.query(`INSERT INTO penalty_result_adjustments (school_year_id, student_key, action, prescribed_penalty, reason, created_by)
      VALUES ($1, $2, $3, $4, $5, $6)`, [schoolYearId, studentKey, input.action,
      input.action === "override_penalty" ? input.prescribedPenalty?.trim() : null, input.reason.trim(), actorId ?? null]);
    if (input.action === "waive" || revoked.rows.some(item => item.action === "waive")) {
      await client.query("UPDATE penalty_results SET status = $2, updated_at = NOW() WHERE id = $1", [row.id, input.action === "waive" ? "waived" : "unpaid"]);
    }
    return refreshAdjustedPenalty(client, schoolYearId, studentKey);
  });
}

export async function revokePenaltyResultAdjustment(id: string, adjustmentId: string, actorId?: string) {
  return withTransaction(async client => {
    const { row, schoolYearId, studentKey } = await lockPenaltyAdjustmentTarget(client, id);
    const revoked = await client.query<{ action: string }>(`
      UPDATE penalty_result_adjustments SET revoked_at = NOW(), revoked_by = $4
      WHERE id = $1 AND school_year_id = $2 AND student_key = $3 AND revoked_at IS NULL RETURNING action`,
      [adjustmentId, schoolYearId, studentKey, actorId ?? null]);
    if (!revoked.rows[0]) throw penaltyAdjustmentError("Active adjustment not found.", 404);
    if (revoked.rows[0].action === "waive") {
      await client.query("UPDATE penalty_results SET status = 'unpaid', updated_at = NOW() WHERE id = $1", [row.id]);
    }
    return refreshAdjustedPenalty(client, schoolYearId, studentKey);
  });
}
