import { attendanceMaintenanceHandler, smallerEventRefreshCursor } from "./attendance-maintenance.service";
import { randomUUID } from "node:crypto";
import { setImmediate, setTimeout } from "node:timers/promises";
import type { PoolClient } from "pg";
import type { AttendanceImportProgress, MaintenanceJob } from "../database/model/schema.model";
import { jobPool, query, withJobTransaction, withTransaction } from "../lib/db";
import { tryLockAttendanceAbsenceSync, listAttendanceAbsenceSyncLockHolders } from "./attendance.service";
import { planMasterlistMaintenance, stepMasterlistMaintenance, smallerMasterlistRefreshCursor, reconciliationStage, type MasterlistProgress } from "./masterlist.service";

type JobPlan = { total: number; phase: string; cursor: object; state: object };
type JobStep = JobPlan & { done: boolean; processed: number; percent: number; message: string; result?: unknown };
export type JobProgress = MasterlistProgress & { attendance?: AttendanceImportProgress; reviewStage?: string };
export type JobHandler = { kind: string; plan(client: PoolClient, job: MaintenanceJob): Promise<JobPlan>; step(client: PoolClient, job: MaintenanceJob, onProgress?: (progress: JobProgress) => void): Promise<JobStep> };
const handlers = new Map<string, JobHandler>();
export function registerJobHandler(handler: JobHandler) { handlers.set(handler.kind, handler); }
for (const kind of ["masterlist_presence_rebuild", "masterlist_reconcile"]) {
  registerJobHandler({kind, plan:planMasterlistMaintenance, step:stepMasterlistMaintenance});
}
for (const kind of ["derived_refresh","event_exemptions","manual_batch","final_result_event_batch","request_group_review","attendance_import_save"]) registerJobHandler(attendanceMaintenanceHandler(kind));
const openStatus = "status IN ('pending','running','paused','failed')";
const conflict = () => Object.assign(new Error("This job is already running in another tab."), {statusCode:409,expose:true});
const bad = (message: string, statusCode = 400) => Object.assign(new Error(message),{statusCode,expose:true});
function requireHandler(kind: string) {
  const handler = handlers.get(kind);
  if (!handler) throw bad("Unsupported maintenance job kind.");
  return handler;
}
function normalized(job: MaintenanceJob): MaintenanceJob {
  return {...job,percent:Number(job.percent)};
}
export async function createOrGetJob(kind: string, schoolYearId: string | null, input: unknown = null, actor?: string) {
  requireHandler(kind);
  if (kind.startsWith("masterlist_") && !schoolYearId) throw bad("Choose a school year.");
  return withJobTransaction(async client => {
    // The partial unique index arbitrates simultaneous requests. A second
    // statement obtains the winner under READ COMMITTED after a conflict.
    const inserted = await client.query<MaintenanceJob>(`INSERT INTO maintenance_jobs(kind,school_year_id,input,created_by) VALUES($1,$2,$3::jsonb,$4) ON CONFLICT DO NOTHING RETURNING *`,[kind,schoolYearId,JSON.stringify(input ?? null),actor ?? null]);
    if (inserted.rows[0]) return normalized(inserted.rows[0]);
    const existing = await client.query<MaintenanceJob>(`SELECT * FROM maintenance_jobs WHERE kind=$1 AND school_year_id IS NOT DISTINCT FROM $2::uuid AND ${openStatus} FOR UPDATE`,[kind,schoolYearId]);
    if (!existing.rows[0]) throw bad("The previous job just finished. Try again.",409);
    if (input != null) {
      const same = await client.query<{same:boolean}>("SELECT input IS NOT DISTINCT FROM $2::jsonb AS same FROM maintenance_jobs WHERE id=$1",[existing.rows[0].id,JSON.stringify(input)]);
      if(!same.rows[0]?.same) {
        const old = existing.rows[0];
        if (kind === "request_group_review" && ["queued","primary"].includes(old.phase) && ["failed","paused","pending"].includes(old.status)) {
          // The primary transaction has not committed; abandoning it cannot lose approved attendance.
          await client.query("UPDATE maintenance_jobs SET status='cancelled',runner_token=NULL,updated_at=clock_timestamp() WHERE id=$1",[old.id]);
          const replacement = await client.query<MaintenanceJob>("INSERT INTO maintenance_jobs(kind,school_year_id,input,created_by) VALUES($1,$2,$3::jsonb,$4) RETURNING *",[kind,schoolYearId,JSON.stringify(input),actor ?? null]);
          return normalized(replacement.rows[0]);
        }
        throw bad("Another saved operation is open. Resume it before submitting a new operation.",409);
      }
    }
    return normalized(existing.rows[0]);
  });
}
export async function getJob(id: string) {
  const job = (await query<MaintenanceJob>("SELECT * FROM maintenance_jobs WHERE id=$1",[id])).rows[0];
  if (!job) throw bad("Maintenance job not found.",404);
  return normalized(job);
}
export async function listJobs(filters: { kind?: string; schoolYearId?: string; open?: boolean; summary?: boolean } = {}) {
  // Repository Sync only needs checkpoint metadata and workbook names, not
  // the entire saved workbook contents on every progress poll.
  const columns=filters.summary ? `id,kind,school_year_id,phase,processed,total,percent,message,last_error,heartbeat_at,
    jsonb_build_object('operation',input->'operation','repositorySources',input->'repositorySources',
      'body',jsonb_build_object('files',input->'body'->'files')) AS input,NULL::jsonb AS result` : "*";
  const {rows} = await query<MaintenanceJob>(`SELECT ${columns}, CASE WHEN status='running' AND heartbeat_at < clock_timestamp() - INTERVAL '5 minutes' THEN 'paused' ELSE status END AS status FROM maintenance_jobs WHERE ($1::text IS NULL OR kind=$1) AND ($2::uuid IS NULL OR school_year_id=$2) AND (NOT $3::boolean OR ${openStatus}) ORDER BY updated_at DESC`,[filters.kind ?? null,filters.schoolYearId ?? null,filters.open ?? false]);
  return rows.map(normalized);
}
export async function claimJob(id: string) {
  const token = randomUUID();
  const job = await withJobTransaction(async client => (await client.query<MaintenanceJob>(`WITH available AS (SELECT id FROM maintenance_jobs WHERE id=$1 AND (status IN ('pending','paused','failed') OR (status='running' AND heartbeat_at < clock_timestamp() - INTERVAL '5 minutes')) FOR UPDATE SKIP LOCKED) UPDATE maintenance_jobs j SET phase=CASE WHEN j.kind IN ('masterlist_reconcile','masterlist_presence_rebuild') AND j.phase<>'queued' AND j.state->>'version' IS DISTINCT FROM '4' THEN 'queued' ELSE j.phase END,
    state=CASE WHEN j.kind IN ('masterlist_reconcile','masterlist_presence_rebuild') AND j.state->>'version' IS DISTINCT FROM '4' THEN '{}'::jsonb ELSE j.state END,
    cursor=CASE WHEN j.kind IN ('masterlist_reconcile','masterlist_presence_rebuild') AND j.state->>'version' IS DISTINCT FROM '4' THEN '{}'::jsonb ELSE j.cursor END,
    status='running',runner_token=$2,heartbeat_at=clock_timestamp(),updated_at=clock_timestamp(),started_at=COALESCE(j.started_at,NOW()),attempts=j.attempts+1,last_error=NULL FROM available WHERE j.id=available.id RETURNING j.*`,[id,token])).rows[0]);
  if (!job) throw conflict();
  return normalized(job);
}
export function safeError(error: unknown) {
  const raw = error as {code?:string;expose?:boolean;message?:string};
  const code = typeof raw?.code === "string" && /^[0-9A-Z]{5}$/.test(raw.code) ? ` (${raw.code})` : "";
  return raw?.expose && raw.message ? `${raw.message}${code}` : `Maintenance step failed${code}. ${raw?.code === "57014" ? "Database statement timed out." : raw?.code === "55P03" ? "Another transaction holds a database lock." : "See API logs for the database error."} Press Resume to continue from the saved checkpoint.`;
}
export async function runJob(id: string, onProgress?: (progress: JobProgress) => void, isCancelled: () => boolean = () => false, claimed?: MaintenanceJob): Promise<MaintenanceJob> {
  let job = claimed ?? await claimJob(id);
  const token = job.runner_token;
  const handler = requireHandler(job.kind);
  const emit = (message: string, phase = job.phase, reviewStage?: string) => onProgress?.({stage:reconciliationStage(phase),percent:Number(job.percent),message,processed:job.processed,total:job.total,...(reviewStage ? {reviewStage} : {})});
  let lockRetries = 0;
  try {
    if(job.kind === "attendance_import_save") emit(job.message ?? "Resuming from the saved checkpoint.");
    while (!isCancelled()) {
      const previousPhase = job.phase;
      let checkpoint: MaintenanceJob | null | undefined;
      try {
        checkpoint = await withJobTransaction(async client => {
          const acquired = await tryLockAttendanceAbsenceSync(client);
          const current = (await client.query<MaintenanceJob>("SELECT * FROM maintenance_jobs WHERE id=$1 FOR UPDATE",[id])).rows[0];
          if (!current || current.runner_token !== token || current.status !== "running") throw conflict();
          if (!acquired) {
            if (lockRetries >= 14) {
              const holders = await listAttendanceAbsenceSyncLockHolders(client);
              const detail = holders.map(holder=>`${holder.application_name || "PostgreSQL session"} (PID ${holder.pid ?? "unknown"})`).join(", ");
              const cancelled = current.kind === "request_group_review" && ["queued","primary"].includes(current.phase);
              const message = `Attendance synchronization advisory lock is held by ${detail || "another attendance operation"}. ${cancelled ? "No changes were saved. Retry after it finishes." : "Resume after it finishes."}`;
              return (await client.query<MaintenanceJob>("UPDATE maintenance_jobs SET status=$4,last_error=$3,message=$3,runner_token=NULL,updated_at=clock_timestamp() WHERE id=$1 AND runner_token=$2 RETURNING *",[id,token,message,cancelled ? "cancelled" : "paused"])).rows[0];
            }
            await client.query("UPDATE maintenance_jobs SET heartbeat_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1 AND runner_token=$2",[id,token]);
            return null;
          }
          await client.query("SELECT set_config('application_name',$1,true)",[`penalyze: ${current.kind} ${current.phase}`]);
          // Plan has its own checkpoint; no plan or step is replayed after commit.
          const step: JobStep = current.phase === "queued"
            ? {...await handler.plan(client,current),done:false,processed:0,percent:0,message:"Maintenance planned."}
            : await handler.step(client,current,onProgress);
          return (await client.query<MaintenanceJob>(`UPDATE maintenance_jobs SET phase=$3,cursor=$4::jsonb,state=$5::jsonb,processed=$6,total=$7,percent=CASE WHEN $10 THEN 100 WHEN kind='attendance_import_save' THEN $8 ELSE GREATEST(percent,$8) END,message=$9,heartbeat_at=clock_timestamp(),updated_at=clock_timestamp(),status=CASE WHEN $10 THEN 'completed' ELSE 'running' END,completed_at=CASE WHEN $10 THEN NOW() ELSE completed_at END,runner_token=CASE WHEN $10 THEN NULL ELSE runner_token END,result=CASE WHEN $10 THEN $11::jsonb ELSE result END WHERE id=$1 AND runner_token=$2 RETURNING *`,[id,token,step.phase,JSON.stringify(step.cursor),JSON.stringify(step.state),step.processed,step.total,step.percent,step.message,step.done,JSON.stringify(step.result ?? null)])).rows[0];
        });
      } catch (error) {
        const code = (error as {code?:string})?.code;
        const smaller = code === "57014" ? (smallerMasterlistRefreshCursor(job) ?? smallerEventRefreshCursor(job)) : null;
        if (smaller && !isCancelled()) {
          const message = `Database query timed out. Retrying this checkpoint with ${smaller.refreshBatchSize} rows or student keys per batch.`;
          // The failed transaction was rolled back. Only save the reduced batch
          // size, leaving all previously committed data and offsets unchanged.
          const saved = await withJobTransaction(async client => (await client.query<MaintenanceJob>(
            `UPDATE maintenance_jobs SET cursor=$3::jsonb,message=$4,heartbeat_at=clock_timestamp(),updated_at=clock_timestamp() WHERE id=$1 AND runner_token=$2 AND status='running' RETURNING *`,
            [id,token,JSON.stringify(smaller),message],
          )).rows[0]);
          if (!saved) throw conflict();
          job = normalized(saved);
          console.warn(`[maintenance-job ${id}] ${job.phase}: ${message}`,error);
          emit(message);
          await setImmediate();
          continue;
        }
        if (code === "55P03" && lockRetries < 3 && !isCancelled()) {
          lockRetries++;
          emit("Waiting for another attendance operation…");
          await setTimeout(2000);
          continue;
        }
        if (isCancelled() && (code === "57014" || code === "55P03")) break;
        throw error;
      }
      if (!checkpoint) {
        if (++lockRetries >= 15) {
          const cancelled = job.kind === "request_group_review" && ["queued","primary"].includes(job.phase);
          const message = `Attendance synchronization advisory lock is held by another attendance operation. ${cancelled ? "No changes were saved. Retry after it finishes." : "Resume after it finishes."}`;
          const paused = (await jobPool.query<MaintenanceJob>("UPDATE maintenance_jobs SET status=$4,last_error=$3,message=$3,runner_token=NULL,updated_at=clock_timestamp() WHERE id=$1 AND runner_token=$2 RETURNING *",[id,token,message,cancelled ? "cancelled" : "paused"])).rows[0];
          return paused ? normalized(paused) : getJob(id);
        }
        emit("Waiting for another attendance operation…"); await setTimeout(2000); continue;
      }
      lockRetries = 0;
      job = normalized(checkpoint);
      if (job.status === "paused" || job.status === "cancelled") { emit(job.last_error ?? "Maintenance paused."); return job; }
      if (job.status === "completed") { emit(job.message ?? "Maintenance completed.","finalize"); return job; }
      if (job.kind === "request_group_review" && previousPhase !== job.phase) {
        const nextMessage: Record<string, string> = {
          primary: "Validating the attendance request review.",
          sync_absences: "Recalculating absences from the saved approval.",
          refresh_final_results: "Refreshing final attendance results.",
          refresh_calculations: "Refreshing attendance calculations.",
          refresh_penalties: "Refreshing fines and penalties.",
          finalize: "Finalizing the saved attendance request review.",
        };
        emit(`${job.message ?? "Checkpoint saved."} ${nextMessage[job.phase] ?? ""}`.trim(),job.phase,job.phase === "primary" ? "validating" : undefined);
      } else emit(job.message ?? "Checkpoint saved.",previousPhase === "queued" ? job.phase : previousPhase);
      await setImmediate();
    }
    const paused = (await jobPool.query<MaintenanceJob>("UPDATE maintenance_jobs SET status='paused',runner_token=NULL,updated_at=clock_timestamp() WHERE id=$1 AND runner_token=$2 RETURNING *",[id,token])).rows[0];
    return paused ? normalized(paused) : getJob(id);
  } catch (error) {
    console.error(`[maintenance-job ${id}] ${job.phase}`,error);
    let primaryCommitted = !["queued","primary"].includes(job.phase);
    const isReview = job.kind === "request_group_review";
    const message = safeError(error);
    try {
      // The persisted phase also covers a lost connection during COMMIT: never
      // cancel a review whose primary checkpoint actually reached the database.
      const saved = (await jobPool.query<MaintenanceJob>(
        "UPDATE maintenance_jobs SET status=CASE WHEN kind='request_group_review' AND phase IN ('queued','primary') THEN 'cancelled' ELSE 'failed' END,last_error=$3,runner_token=NULL,updated_at=clock_timestamp() WHERE id=$1 AND runner_token=$2 RETURNING *",
        [id,token,message],
      )).rows[0];
      if (saved) {
        job = normalized(saved);
        primaryCommitted = !["queued","primary"].includes(job.phase);
      }
    } catch (checkpointError) { console.error(`[maintenance-job ${id}] Unable to save failure`,checkpointError); }
    const raw = error as {statusCode?:number;expose?:boolean;code?:string};
    if(raw?.expose && raw.statusCode && raw.statusCode<500 && !(isReview && primaryCommitted)) {
      if (isReview) throw Object.assign(new Error((error as Error).message), {
        statusCode: raw.statusCode, expose: true, code: raw.code, cause: error, jobId: id, phase: job.phase, jobKind: job.kind, primaryCommitted,
      });
      throw error;
    }
    const dbCode = typeof raw?.code === "string" ? raw.code : undefined;
    throw Object.assign(new Error(message), {
      statusCode: 503, expose: true,
      code: primaryCommitted ? "MAINTENANCE_RESUME_REQUIRED" : (dbCode ?? "MAINTENANCE_JOB_FAILED"),
      dbCode, jobId: id, primaryCommitted, cause: error, phase: job.phase, jobKind: job.kind,
    });
  }
}
export async function cancelJob(id: string) {
  const job = (await jobPool.query<MaintenanceJob>(`UPDATE maintenance_jobs SET status='cancelled',runner_token=NULL,updated_at=clock_timestamp() WHERE id=$1 AND status IN ('pending','paused','failed') AND NOT (kind='attendance_import_save' AND phase NOT IN ('queued','primary')) RETURNING *`,[id])).rows[0];
  if (!job) throw bad("Only pending, paused or failed jobs can be cancelled; committed attendance imports must be resumed.",409);
  return normalized(job);
}
export async function recoverMaintenanceJobs() {
  await jobPool.query("WITH stale AS (SELECT id FROM maintenance_jobs WHERE status='running' AND heartbeat_at < clock_timestamp() - INTERVAL '5 minutes' FOR UPDATE SKIP LOCKED) UPDATE maintenance_jobs j SET status='paused',runner_token=NULL,updated_at=clock_timestamp() FROM stale WHERE j.id=stale.id");
}

export async function runSubmittedJob<T>(kind:string,schoolYearId:string|null,input:unknown,actor?:string,onProgress?:(progress:JobProgress)=>void,isCancelled?:()=>boolean):Promise<T> {
  const job=await createOrGetJob(kind,schoolYearId,input,actor);
  const result=await runJob(job.id,onProgress,kind === "request_group_review" ? () => false : isCancelled);
  if(result.status!=="completed") {
    if (kind === "request_group_review") {
      const primaryCommitted = !["queued","primary"].includes(result.phase);
      throw Object.assign(new Error(result.last_error ?? "Attendance review paused."), {
        statusCode: 503, expose: true,
        code: primaryCommitted ? "MAINTENANCE_RESUME_REQUIRED" : "ATTENDANCE_REVIEW_LOCK_TIMEOUT",
        jobId: result.id, phase: result.phase, jobKind: kind, primaryCommitted,
      });
    }
    throw bad(result.last_error ?? "Operation paused. Resume the saved job.",409);
  }
  return result.result as T;
}

export async function recoverCommittedRequestReview() {
  if (jobPool.waitingCount || jobPool.totalCount-jobPool.idleCount>0) return;
  const {rows} = await jobPool.query<{id:string}>(`SELECT j.id FROM maintenance_jobs j
    WHERE j.kind='request_group_review' AND j.phase NOT IN ('queued','primary')
      AND (j.status='paused' OR (j.status='running' AND j.heartbeat_at<clock_timestamp()-INTERVAL '5 minutes')
        OR (j.status='failed' AND j.updated_at<clock_timestamp()-INTERVAL '5 minutes'))
      AND NOT EXISTS (SELECT 1 FROM maintenance_jobs m WHERE m.kind IN ('masterlist_reconcile','masterlist_presence_rebuild') AND m.status IN ('pending','running','paused'))
    ORDER BY j.updated_at LIMIT 1`);
  if (rows[0]) await runJob(rows[0].id);
}


export async function schedulePendingDerivedRefresh(schoolYearIds: Array<string | null>, error: unknown) {
  if (!schoolYearIds.length) return;
  const allYears = schoolYearIds.includes(null);
  const message = safeError(error);
  const years = await withTransaction(async client => {
    const { rows } = await client.query<{ school_year_id: string }>(`
      INSERT INTO derived_result_state (school_year_id, needs_refresh, last_error, last_error_at)
      SELECT id, TRUE, $1, NOW() FROM school_years WHERE $2::boolean OR id = ANY($3::uuid[])
      ON CONFLICT (school_year_id) DO UPDATE SET needs_refresh = TRUE,
        last_error = EXCLUDED.last_error, last_error_at = EXCLUDED.last_error_at
      RETURNING school_year_id`, [message, allYears, schoolYearIds.filter(Boolean)]);
    return rows.map(row => row.school_year_id);
  });
  // Job creation is deliberately outside the short metadata transaction. If an
  // existing operation wins the unique-index race, the durable flag remains.
  for (const schoolYearId of years) {
    try {
      await createOrGetJob("derived_refresh", schoolYearId, { operation: "final", body: { schoolYearId } });
    } catch (jobError) {
      if ((jobError as { statusCode?: number }).statusCode !== 409) throw jobError;
    }
  }
}

export async function recoverPendingDerivedRefresh() {
  if (jobPool.waitingCount || jobPool.totalCount - jobPool.idleCount > 0) return;
  const { rows } = await jobPool.query<{ school_year_id: string; job_id: string | null }>(`
    SELECT d.school_year_id, j.id AS job_id
    FROM derived_result_state d
    LEFT JOIN maintenance_jobs j ON j.school_year_id = d.school_year_id
      AND j.kind = 'derived_refresh' AND j.status IN ('pending','running','paused','failed')
    WHERE d.needs_refresh = TRUE
      AND NOT EXISTS (SELECT 1 FROM maintenance_jobs m
        WHERE m.kind IN ('masterlist_reconcile','masterlist_presence_rebuild')
          AND m.status IN ('pending','running','paused','failed'))
      AND (j.id IS NULL OR (j.input->>'operation' = 'final' AND (
        j.status IN ('pending','paused') OR
        (j.status = 'failed' AND j.updated_at < clock_timestamp() - INTERVAL '5 minutes') OR
        (j.status = 'running' AND j.heartbeat_at < clock_timestamp() - INTERVAL '5 minutes'))))
    ORDER BY d.last_error_at NULLS FIRST, d.school_year_id LIMIT 1`);
  const pending = rows[0];
  if (!pending) return;
  const job = pending.job_id ? await getJob(pending.job_id) : await createOrGetJob(
    "derived_refresh", pending.school_year_id, { operation: "final", body: { schoolYearId: pending.school_year_id } });
  await runJob(job.id);
}
