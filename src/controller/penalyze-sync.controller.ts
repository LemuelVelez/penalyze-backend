import { NextFunction, Response } from "express";
import type { AuthenticatedRequest } from "./auth.controller";
import { query } from "../lib/db";
import { previewAttendanceFileBase } from "../services/attendance.service";
import { runSubmittedJob } from "../services/maintenance-jobs.service";
import type { AttendanceImportRecord } from "../database/model/schema.model";

// The integration key is held exclusively by this backend, never the browser.
const REPOSITORY_BASE = (process.env.ATTENDANCE_REPOSITORY_URL || process.env.AttendanceRepository_URL || "")
  .trim().replace(/\/+$/, "").replace(/\/api$/i, "").replace(/\/+$/, "");
const INTEGRATION_KEY = (process.env.PENALYZE_INTEGRATION_KEY || process.env.Penalyze_Integration_Key || "").trim();
const MAX_BATCH = 200;
const MAX_DOWNLOAD_BYTES = Math.max(1024 * 1024, Math.min(50 * 1024 * 1024,
  Number(process.env.REPOSITORY_MAX_DOWNLOAD_BYTES) || 25 * 1024 * 1024));
const MAX_METADATA_BYTES = 2 * 1024 * 1024;

async function readBoundedResponse(response: globalThis.Response, maxBytes: number): Promise<Buffer> {
  const advertised = Number(response.headers.get("content-length") || 0);
  if (advertised > maxBytes) throw Object.assign(new Error("Repository file is too large."), { status: 413 });
  if (!response.body) throw Object.assign(new Error("Repository returned an empty response."), { status: 502 });
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw Object.assign(new Error("Repository response exceeded the allowed size."), { status: 413 });
      }
      chunks.push(Buffer.from(value));
    }
    return Buffer.concat(chunks, total);
  } finally { reader.releaseLock(); }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type SyncAction = "pending" | "uploaded" | "reset";
export type RepositoryImportSource = { uploadId: string; updatedAt: string; deltaImportId?: string };
export type RepositoryDeltaResult = { uploadId: string; penalyzeImportId: string; addedRows: number; syncWarnings: string[] };

type RepositoryUpload = {
  id: string;
  originalName: string;
  eventAt?: string | null;
  uploadedAt?: string;
  schoolYear?: string;
  schoolYearId?: string;
  semester?: string;
  updatedAt?: string;
  penalyzeStatus: "untracked" | "pending" | "uploaded" | "outdated";
  penalyzeImportId?: string | null;
};

function savedAttendanceFilenameKey(filename: string): string {
  // Must stay in sync with attendanceUpload's Multer fileFilter: it replaces
  // punctuation such as ':' before writing attendance_imports.file_name.
  return filename.normalize("NFC").split(/[\\/]/).pop()!
    .replace(/[^\p{L}\p{N}._() -]/gu, "_")
    .trim().toLowerCase();
}

function getActor(req: AuthenticatedRequest): string {
  return String(req.user?.name || req.user?.email || req.user?.sub || "").trim().slice(0, 255);
}

async function repositoryRequest(path: string, init: RequestInit = {}): Promise<globalThis.Response> {
  if (!REPOSITORY_BASE || !INTEGRATION_KEY) {
    throw Object.assign(new Error("AttendanceRepository integration is not configured."), { status: 503 });
  }
  let url: URL;
  try {
    url = new URL(REPOSITORY_BASE);
    if ((url.protocol !== "https:" && !(process.env.NODE_ENV !== "production" && url.hostname === "localhost")) || url.username || url.password || url.search || url.hash) {
      throw new Error("Unsafe repository origin");
    }
  } catch {
    throw Object.assign(new Error("AttendanceRepository URL is not configured securely."), { status: 503 });
  }
  let response: globalThis.Response;
  try {
    response = await fetch(`${REPOSITORY_BASE}/api/penalyze-sync${path}`, {
      ...init,
      headers: {
        "X-Integration-Key": INTEGRATION_KEY,
        ...(init.body ? { "Content-Type": "application/json" } : {}),
      },
      redirect: "error",
      signal: AbortSignal.timeout(45000),
    });
  } catch {
    throw Object.assign(new Error("AttendanceRepository is unavailable."), { status: 502 });
  }
  if (!response.ok) {
    // An invalid server-to-server key must not sign out an authenticated Penalyze user.
    const status = response.status === 401 || response.status === 403 ? 502 : response.status;
    throw Object.assign(new Error(response.status === 401 || response.status === 403
      ? "AttendanceRepository rejected the integration credentials."
      : `AttendanceRepository request failed (${response.status}).`), { status });
  }
  return response;
}

async function getRepositoryUploads(): Promise<RepositoryUpload[]> {
  const response = await repositoryRequest("/uploads?status=all");
  const payload = JSON.parse((await readBoundedResponse(response, MAX_METADATA_BYTES)).toString("utf8")) as { uploads?: RepositoryUpload[] };
  if (!Array.isArray(payload.uploads)) {
    throw Object.assign(new Error("AttendanceRepository returned invalid upload metadata."), { status: 502 });
  }
  return payload.uploads;
}

export async function verifyRepositoryImportSources(sources: RepositoryImportSource[], fileNames: string[]) {
  const uploads = await getRepositoryUploads();
  for (const [index, source] of sources.entries()) {
    const workbook = uploads.find(item => item.id === source.uploadId);
    if (!workbook || !workbook.updatedAt || Date.parse(workbook.updatedAt) !== Date.parse(source.updatedAt) ||
      savedAttendanceFilenameKey(workbook.originalName) !== savedAttendanceFilenameKey(fileNames[index] ?? "") ||
      (source.deltaImportId
        ? workbook.penalyzeStatus !== "outdated" || workbook.penalyzeImportId !== source.deltaImportId || workbook.updatedAt !== source.updatedAt
        : workbook.penalyzeStatus === "uploaded" || (workbook.penalyzeStatus === "outdated" && !!workbook.penalyzeImportId))) {
      throw Object.assign(new Error(`${fileNames[index]}: Workbook changed or is already uploaded. Discard this unsaved job and review its current status.`), {statusCode:409,expose:true});
    }
  }
}

// Verify the source revision before associating an import with a repository file.
// A status update can be replayed after a lost response or database rollback.
export async function finishRepositoryImportSource(source: RepositoryImportSource, fileName: string, importId: string, actor: string, note = "Reviewed and imported from Repository sync"): Promise<string | null> {
  const workbook = (await getRepositoryUploads()).find(item => item.id === source.uploadId);
  if (!workbook || savedAttendanceFilenameKey(workbook.originalName) !== savedAttendanceFilenameKey(fileName)) {
    return `${fileName}: Repository workbook was removed or renamed; saved attendance was not reimported.`;
  }
  if (source.deltaImportId && (source.deltaImportId !== importId || workbook.penalyzeImportId !== importId ||
    !["uploaded", "outdated"].includes(workbook.penalyzeStatus))) {
    return `${fileName}: Repository workbook is no longer linked to this import; its status was not updated.`;
  }
  if (workbook.penalyzeStatus === "uploaded" && workbook.penalyzeImportId === importId &&
    (!source.deltaImportId || workbook.updatedAt === source.updatedAt)) return null;
  if (!workbook.updatedAt || Date.parse(workbook.updatedAt) !== Date.parse(source.updatedAt) ||
    (source.deltaImportId && workbook.updatedAt !== source.updatedAt)) {
    return `${fileName}: Repository workbook changed since review; its status was not updated. Review the new revision separately.`;
  }
  if (workbook.penalyzeStatus === "uploaded") {
    if (!workbook.penalyzeImportId) return null;
    return `${fileName}: Repository workbook is already linked to a different import; verify its status manually.`;
  }
  if (workbook.penalyzeStatus === "outdated" && workbook.penalyzeImportId && workbook.penalyzeImportId !== importId) {
    return `${fileName}: Repository workbook is already linked to a different import; its status was not updated.`;
  }
  const response = await repositoryRequest("/uploaded", {
    method: "POST",
    body: JSON.stringify({ uploadIds: [source.uploadId], penalyzeImportId: importId, markedBy: actor,
      note, ...(source.deltaImportId ? { expectedUpdatedAt: source.updatedAt } : {}) }),
  });
  const payload = await response.json() as { uploadIds?: string[] };
  if (!payload.uploadIds?.includes(source.uploadId)) throw new Error("Repository did not confirm the uploaded status. Resume to retry this checkpoint.");
  return null;
}

function errorResponse(error: unknown, res: Response, next: NextFunction) {
  if (error instanceof Error && typeof (error as Error & {status?: number}).status === "number") {
    const status = (error as Error & { status: number }).status;
    res.status(status).json({ message: error.message });
    return;
  }
  next(error);
}

export async function listRepositoryUploads(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const status = String(req.query.status ?? "all");
  if (!["all", "untracked", "pending", "uploaded", "outdated"].includes(status)) {
    res.status(400).json({ message: "Invalid sync status." });
    return;
  }
  const schoolYearId = req.query.schoolYearId;
  if (schoolYearId !== undefined && (typeof schoolYearId !== "string" || !UUID.test(schoolYearId))) {
    res.status(400).json({ message: "Invalid school year." });
    return;
  }
  try {
    let schoolYear: { starts_at: string; ends_at: string } | undefined;
    if (schoolYearId !== undefined) {
      const result = await query<{ starts_at: string; ends_at: string }>(
        "SELECT to_char(starts_at,'YYYY-MM-DD') AS starts_at, to_char(ends_at,'YYYY-MM-DD') AS ends_at FROM school_years WHERE id = $1",
        [schoolYearId],
      );
      schoolYear = result.rows[0];
      if (!schoolYear) { res.status(404).json({ message: "School year not found." }); return; }
    }
    const response = await repositoryRequest(`/uploads?status=${encodeURIComponent(status)}`);
    const payload = JSON.parse((await readBoundedResponse(response, MAX_METADATA_BYTES)).toString("utf8")) as { uploads: RepositoryUpload[] };
    let uploads = payload.uploads;
    if (schoolYear) {
      const { starts_at, ends_at } = schoolYear;
      const formatter = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila", year: "numeric", month: "2-digit", day: "2-digit" });
      uploads = uploads.filter((upload) => {
        if (upload.schoolYearId) return upload.schoolYearId === schoolYearId;
        const value = upload.eventAt ?? upload.uploadedAt;
        if (!value) return false;
        const date = new Date(value);
        if (!Number.isFinite(date.getTime())) return false;
        const parts = formatter.formatToParts(date);
        const day = `${parts.find(part => part.type === "year")?.value}-${parts.find(part => part.type === "month")?.value}-${parts.find(part => part.type === "day")?.value}`;
        return day >= starts_at && day <= ends_at;
      });
    }
    res.json({ data: uploads, message: "Repository sync statuses loaded." });
  } catch (error) { errorResponse(error, res, next); }
}

export async function downloadRepositoryUploadBuffer(id:string) {
  if(!UUID.test(id))throw Object.assign(new Error("Invalid upload ID."),{statusCode:400,expose:true});
  return readBoundedResponse(await repositoryRequest(`/uploads/${encodeURIComponent(id)}/download`),MAX_DOWNLOAD_BYTES);
}
export async function downloadRepositoryScanFiles(ids:string[], onDownloaded?:()=>void) {
  const uploads=await getRepositoryUploads();
  const files=[];
  for(const id of ids){const upload=uploads.find(u=>u.id===id);if(!upload||!["untracked","outdated"].includes(upload.penalyzeStatus))throw Object.assign(new Error("Workbook is no longer eligible for review."),{statusCode:409,expose:true});files.push({originalname:upload.originalName,buffer:await downloadRepositoryUploadBuffer(id)});onDownloaded?.();}
  return files;
}
export async function downloadRepositoryUpload(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const id = String(req.params.id ?? "");
  if (!UUID.test(id)) { res.status(400).json({ message: "Invalid upload ID." }); return; }
  try {
    const data = await downloadRepositoryUploadBuffer(id);
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Disposition", `attachment; filename="repository-upload-${id}.xlsx"`);
    res.send(data);
  } catch (error) { errorResponse(error, res, next); }
}

export function changeRepositorySync(action: SyncAction) {
  return async function (req: AuthenticatedRequest, res: Response, next: NextFunction) {
    const ids = req.body?.uploadIds;
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > MAX_BATCH || ids.some((id) => typeof id !== "string" || !UUID.test(id))) {
      res.status(400).json({ message: "Provide 1 to 200 valid upload IDs." });
      return;
    }
    const importId = req.body?.penalyzeImportId;
    const note = req.body?.note;
    if (importId != null && importId !== "" && (typeof importId !== "string" || !UUID.test(importId))) {
      res.status(400).json({ message: "penalyzeImportId must be a UUID." });
      return;
    }
    if (note != null && (typeof note !== "string" || note.length > 4000)) {
      res.status(400).json({ message: "note must be at most 4000 characters." });
      return;
    }
    try {
      if (action === "pending") {
        // A direct API request must not undo a completed upload, even if the
        // browser is stale or bypasses the disabled Pending button.
        const uploads = await getRepositoryUploads();
        if (ids.some((id) => uploads.some((item) => item.id === id && item.penalyzeStatus === "uploaded"))) {
          res.status(409).json({ message: "An already-uploaded workbook cannot be marked pending. Its saved attendance records are unchanged." });
          return;
        }
      }
      const response = await repositoryRequest(`/${action}`, {
        method: "POST",
        body: JSON.stringify({
          uploadIds: ids,
          markedBy: getActor(req),
          ...(action === "uploaded" ? { penalyzeImportId: importId || undefined, note: note || "" } : {}),
        }),
      });
      const payload = await response.json() as { uploadIds: string[] };
      res.json({ data: { uploadIds: payload.uploadIds }, message: `Repository records marked ${action}.` });
    } catch (error) { errorResponse(error, res, next); }
  };
}

// Append only previously unrecorded students to an explicitly linked import.
export async function importRepositoryDelta(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const uploadId = req.body?.uploadId;
  if (typeof uploadId !== "string" || !UUID.test(uploadId)) {
    res.status(400).json({ message: "Provide a valid repository upload ID." });
    return;
  }
  try {
    const workbook = (await getRepositoryUploads()).find(item => item.id === uploadId);
    if (!workbook || workbook.penalyzeStatus !== "outdated" || !workbook.penalyzeImportId ||
        !UUID.test(workbook.penalyzeImportId) || !workbook.updatedAt || !Number.isFinite(Date.parse(workbook.updatedAt))) {
      res.status(409).json({ message: "Only outdated workbooks linked to a saved Penalyze import can import new rows." });
      return;
    }
    const penalyzeImportId = workbook.penalyzeImportId;
    const existing = (await query<AttendanceImportRecord>(
      "SELECT * FROM attendance_imports WHERE id=$1 AND status='saved' AND deleted_at IS NULL", [penalyzeImportId],
    )).rows[0];
    if (!existing || !existing.college_label) {
      res.status(409).json({ message: "The linked saved import could not be found or has no assigned college." });
      return;
    }
    const openImport = await query<{ id: string }>(`SELECT id FROM maintenance_jobs
      WHERE kind='attendance_import_save' AND status IN ('pending','running','paused','failed')
      AND (state->'result'->>'importId'=$1 OR input->'body'->>'importId'=$1 OR input->'body'->'input'->>'resumeImportId'=$1
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(state->'result'->'files','[]'::jsonb)) f
          WHERE f->'result'->>'importId'=$1)) LIMIT 1`, [penalyzeImportId]);
    if (openImport.rows.length) {
      res.status(409).json({ message: "Attendance synchronization is unfinished. Resume the saved job in Repository Sync first." });
      return;
    }
    const buffer = await downloadRepositoryUploadBuffer(uploadId);
    if (buffer.length > 5 * 1024 * 1024) {
      res.status(413).json({ message: "Workbook exceeds the 5 MB attendance import limit." });
      return;
    }
    const preview = await previewAttendanceFileBase({ originalname: workbook.originalName, buffer });
    const source: RepositoryImportSource = { uploadId, updatedAt: workbook.updatedAt, deltaImportId: penalyzeImportId };
    const result = await runSubmittedJob<RepositoryDeltaResult>("attendance_import_save", null, {
      operation: "repository_delta", body: { importId: penalyzeImportId, preview, actor: getActor(req), files: [{ originalname: workbook.originalName }] }, repositorySources: [source],
    }, req.user?.sub);
    res.json({ data: result, message: result.syncWarnings.length ? "Attendance synchronized; repository status needs review."
      : result.addedRows ? `Appended ${result.addedRows} new rows from scanner re-sync.` : "No new rows; status reconfirmed." });
  } catch (error) { errorResponse(error, res, next); }
}

// Recover an untracked or pending workbook after attendance was already saved.
// This only updates Repository Sync metadata; it never imports rows.
// Reject ambiguous filename matches and workbooks changed since an import.
export async function restoreRepositoryUploadedStatus(req: AuthenticatedRequest, res: Response, next: NextFunction) {
  const uploadId = req.body?.uploadId;
  if (typeof uploadId !== "string" || !UUID.test(uploadId)) {
    res.status(400).json({ message: "Provide a valid repository upload ID." });
    return;
  }

  try {
    const uploads = await getRepositoryUploads();
    const workbook = uploads.find((item) => item.id === uploadId);
    if (!workbook) {
      res.status(404).json({ message: "Repository workbook not found." });
      return;
    }
    if (workbook.penalyzeStatus === "uploaded") {
      res.json({ data: { uploadId, penalyzeImportId: "" }, message: "Workbook is already marked uploaded." });
      return;
    }
    if (workbook.penalyzeStatus !== "pending" && workbook.penalyzeStatus !== "untracked") {
      res.status(409).json({ message: "Only untracked or pending workbooks can be matched to a saved import. Outdated files must be reviewed separately." });
      return;
    }
    if (typeof workbook.originalName !== "string" || !workbook.originalName.trim()) {
      res.status(502).json({ message: "Repository workbook has no filename to match to a saved import." });
      return;
    }

    const imports = await query<{ id: string; created_at: string }>(
      `SELECT id, created_at FROM attendance_imports
       WHERE status = 'saved' AND deleted_at IS NULL
         AND LOWER(BTRIM(file_name)) = $1
       ORDER BY created_at DESC LIMIT 2`,
      [savedAttendanceFilenameKey(workbook.originalName)],
    );
    if (imports.rows.length === 0) {
      res.status(404).json({ message: "No saved Penalyze attendance import matches this workbook. Its status was not changed." });
      return;
    }
    if (imports.rows.length > 1) {
      res.status(409).json({ message: "Multiple saved imports have this filename. Restore the correct one manually using its Penalyze import UUID." });
      return;
    }

    // Do not mark a committed import uploaded until its derived results finish.
    const openImport = await query<{ id: string }>(`SELECT id FROM maintenance_jobs
      WHERE kind='attendance_import_save' AND status IN ('pending','running','paused','failed')
      AND EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(state->'result'->'files','[]'::jsonb)) f
        WHERE f->'result'->>'importId'=$1) LIMIT 1`, [imports.rows[0].id]);
    if (openImport.rows.length) {
      res.status(409).json({ message: "Attendance synchronization is unfinished. Resume the saved job in Repository Sync first." });
      return;
    }

    // A workbook modified after the saved import must be reviewed again.
    // Never mark a changed source as uploaded merely because its name matches.
    if (workbook.updatedAt) {
      const lastRepositoryChange = Date.parse(workbook.updatedAt);
      const savedAt = Date.parse(imports.rows[0].created_at);
      if (!Number.isFinite(lastRepositoryChange) || !Number.isFinite(savedAt)) {
        res.status(409).json({ message: "Could not verify workbook timestamps; status has not changed." });
        return;
      }
      if (lastRepositoryChange > savedAt + 60_000) {
        res.status(409).json({ message: "This workbook changed after the matching attendance import. Its status was not restored. Review the changed file separately." });
        return;
      }
    }

    const penalyzeImportId = imports.rows[0].id;
    await repositoryRequest("/uploaded", {
      method: "POST",
      body: JSON.stringify({
        uploadIds: [uploadId],
        penalyzeImportId,
        markedBy: getActor(req),
        note: "Restored status from an existing saved Penalyze import; no new attendance imported",
      }),
    });
    res.json({
      data: { uploadId, penalyzeImportId },
      message: "Repository uploaded status restored from the existing attendance import.",
    });
  } catch (error) { errorResponse(error, res, next); }
}
