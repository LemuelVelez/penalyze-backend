import { isPlaceholderStudentNumber, placeholderStudentNumberMessage } from "../services/masterlist-normalize";
import { runSubmittedJob } from "../services/maintenance-jobs.service";
import { randomUUID } from "crypto";
import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";

import type { AuthenticatedRequest } from "./auth.controller";
import {
  createAttendanceRequest,
  listAttendanceRequests,
  countPendingAttendanceRequests,
  listPublicAttendanceRequestsForStudent,
  lookupPublicStudentById,
  removeAttendanceRequestEvent,
  preflightAttendanceRequestReview,
  preflightAttendanceRequestGroupReview,
  reviewAttendanceRequestGroup,
  reviewAttendanceRequest,
} from "../services/attendance-requests.service";
import type { AttendanceRequestReviewProgress } from "../services/attendance-requests.service";
import { prepareProgressStream, writeProgressStreamMessage } from "../lib/progress-stream";

const RECEIPT_AUDIENCE = "penalyze-attendance-request-receipt";
const RECEIPT_ISSUER = process.env.JWT_ISSUER || "penalyze-api";
const RECEIPT_SECRET = process.env.JWT_SECRET!;
const RECEIPT_EXPIRY = "90d";

function getReceiptIds(receipts: unknown): string[] {
  if (!Array.isArray(receipts) || receipts.length > 20 ||
      receipts.some((receipt) => typeof receipt !== "string" || receipt.length > 1024)) {
    return [];
  }
  const ids = new Set<string>();
  for (const receipt of receipts) {
    try {
      const value = jwt.verify(receipt, RECEIPT_SECRET, {
        algorithms: ["HS256"], issuer: RECEIPT_ISSUER, audience: RECEIPT_AUDIENCE,
      });
      if (typeof value === "object" && value.purpose === "student-status" &&
          typeof value.requestId === "string" &&
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.requestId)) {
        ids.add(value.requestId);
      }
    } catch { /* Invalid or expired receipts grant no access. */ }
  }
  return [...ids];
}


export async function createRequest(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const request = await createAttendanceRequest(req.body ?? {});
    res.locals.auditAttendanceRequestType = request.request_type;
    const statusToken = jwt.sign(
      { purpose: "student-status", requestId: request.id },
      RECEIPT_SECRET,
      { algorithm: "HS256", audience: RECEIPT_AUDIENCE, issuer: RECEIPT_ISSUER, expiresIn: RECEIPT_EXPIRY },
    );
    // Never echo full student profile or evidence links to anonymous submitters.
    res.setHeader("Cache-Control", "no-store");
    res.status(201).json({
      message: "Request submitted for review. Track its status with your Student ID.",
      data: { id: request.id, statusToken },
    });
  } catch (error) {
    next(error);
  }
}


export async function publicStudentLookup(req: Request, res: Response, next: NextFunction) {
  try {
    const studentId = req.body?.studentId;
    if (typeof studentId !== "string" || !/^[A-Za-z0-9-]{4,36}$/.test(studentId.trim())) {
      res.status(400).json({ message: "Enter a valid Student ID." });
      return;
    }
    if (isPlaceholderStudentNumber(studentId)) { res.status(400).json({ message: placeholderStudentNumberMessage(studentId.trim()) }); return; }
    const data = await lookupPublicStudentById(studentId);
    res.setHeader("Cache-Control", "no-store");
    res.json({ data });
  } catch (error) { next(error); }
}

export async function publicStudentRequests(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    res.setHeader("Cache-Control", "no-store");
    const rawStudentId = req.body?.studentId;
    if (rawStudentId !== undefined && (
      typeof rawStudentId !== "string" ||
      !/^[A-Za-z0-9-]{4,36}$/.test(rawStudentId.trim())
    )) {
      res.status(400).json({ message: "Enter a valid Student ID." });
      return;
    }
    const studentId = typeof rawStudentId === "string" ? rawStudentId.trim() : undefined;
    if (studentId && isPlaceholderStudentNumber(studentId)) { res.status(400).json({ message: placeholderStudentNumberMessage(studentId) }); return; }
    const ids = getReceiptIds(req.body?.receipts);
    const rows = await listPublicAttendanceRequestsForStudent(ids, studentId);
    res.json({ data: rows });
  } catch (error) {
    next(error);
  }
}

export async function requests(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    // The dashboard only needs a count, not evidence URLs or student profiles.
    if (req.query.countOnly === "true" && req.query.status === "pending" &&
        req.query.requestType === undefined && req.query.request_type === undefined &&
        req.query.schoolYearId === undefined && req.query.school_year_id === undefined &&
        req.query.studentId === undefined && req.query.student_id === undefined) {
      res.json({ data: await countPendingAttendanceRequests() });
      return;
    }
    const rows = await listAttendanceRequests({
      status: req.query.status,
      requestType: req.query.requestType ?? req.query.request_type,
      schoolYearId: req.query.schoolYearId ?? req.query.school_year_id,
      studentId: req.query.studentId ?? req.query.student_id,
    });
    res.json({ data: rows });
  } catch (error) {
    next(error);
  }
}

function sendReviewFailure(res: Response, error: unknown, fallback: string, stage?: string) {
  const raw = error as { statusCode?: number; message?: string; code?: string; expose?: boolean; dbCode?: string; primaryCommitted?: boolean } | null;
  const expected = raw?.expose === true && (!raw.code || raw.code === "MASTERLIST_ACTIVE") &&
    [400, 401, 403, 404, 409, 422].includes(raw.statusCode ?? 0) &&
    typeof raw.message === "string";
  let status = expected ? raw.statusCode! : 500;
  let message = expected ? raw.message! : fallback;
  let requestId: string | undefined;
  if (!expected) {
    requestId = randomUUID();
    const code = raw?.code ?? "";
    const dbCode = raw?.dbCode ?? code;
    if (code === "MAINTENANCE_RESUME_REQUIRED") {
      status = 503;
      message = `The approval was saved, but recalculating attendance results stopped${raw?.dbCode ? ` (database code ${raw.dbCode})` : ""}. Press Resume on the "Attendance request review" banner to finish. Do not cancel the saved operation.`;
    } else if (dbCode === "ATTENDANCE_REVIEW_LOCK_TIMEOUT") {
      status = 503;
      message = "Another attendance operation still holds the database lock. This approval was not saved. Finish the ongoing import, masterlist reconciliation, or other attendance update before retrying.";
    } else if (dbCode === "55P03") {
      status = 503;
      message = "A database lock blocked the approval. No changes were saved. Finish the other attendance operation before trying again.";
    } else if (["40P01", "40001", "53300", "57P03"].includes(dbCode)) {
      status = 503;
      message = "Attendance processing is busy. Refresh the request list and try again shortly.";
    } else if (dbCode === "57014") {
      status = 503;
      message = "Attendance processing exceeded its time limit. Refresh the request list before trying again.";
    }
    console.error(`[${requestId}] Attendance request review failed (${stage ?? "validating"}):`, error);
    message += ` Reference: ${requestId}.`;
  }
  res.locals.auditOutcome = "failed";
  if (res.destroyed) {
    console.error("Attendance review failed after the client connection closed:", error);
  }
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    writeProgressStreamMessage(res, { type: "error", message, ...(raw?.code === "MASTERLIST_ACTIVE" || raw?.code === "MAINTENANCE_RESUME_REQUIRED" ? { code: raw.code } : {}) });
    res.end();
  } else {
    if (requestId) res.setHeader("X-Request-ID", requestId);
    res.status(status).json({ message, ...(requestId ? { requestId } : {}), ...(raw?.code === "MASTERLIST_ACTIVE" || raw?.code === "MAINTENANCE_RESUME_REQUIRED" ? { code: raw.code } : {}) });
  }
}

// A database statement or advisory lock can run without progress events for
// longer than a proxy's idle timeout. Send the current stage as NDJSON.
function startReviewHeartbeat(
  res: Response,
  getLastProgress: () => AttendanceRequestReviewProgress,
  getStageStarted: () => number,
) {
  const timer = setInterval(() => {
    if (!res.destroyed && !res.writableEnded && !res.writableNeedDrain) {
      const lastProgress = getLastProgress();
      const seconds = Math.floor((Date.now() - getStageStarted()) / 1000);
      writeProgressStreamMessage(res, {
        type: "progress",
        progress: { ...lastProgress, message: `${lastProgress.message} (${seconds}s in this stage)` },
      });
    }
  }, 5000);
  timer.unref();
  const stop = () => {
    clearInterval(timer);
    res.removeListener("close", stop);
  };
  res.once("close", stop);
  return stop;
}

function getReviewSuccessMessage(result: Awaited<ReturnType<typeof reviewAttendanceRequest>>) {
  if ("autoClosedByExemption" in result && result.autoClosedByExemption) {
    return "Attendance request closed automatically: all events are exempted.";
  }
  return result.request?.request_type === "details_correction"
    ? result.request.status === "approved"
      ? "Details correction request approved."
      : "Details correction request rejected."
    : result.request?.request_type === "zero_attendance"
      ? result.request.status === "approved"
        ? "No-participation declaration approved."
        : "No-participation declaration rejected."
      : result.request?.status === "approved"
        ? `Attendance request approved. ${result.appliedEventCount ?? 0} event(s) applied.`
        : "Attendance request rejected.";
}

export async function reviewRequest(
  req: AuthenticatedRequest,
  res: Response,
  _next: NextFunction,
) {
  try {
    const result = await reviewAttendanceRequest(
      req.params.id,
      req.user?.sub,
      req.body ?? {},
    );
    if (result.request) {
      res.locals.auditAttendanceRequestType = result.request.request_type;
    }
    res.json({
      message: getReviewSuccessMessage(result),
      data: result,
    });
  } catch (error) {
    sendReviewFailure(res, error, "Unable to review attendance request.");
  }
}

export async function reviewRequestWithProgress(
  req: AuthenticatedRequest,
  res: Response,
  _next: NextFunction,
) {
  let stopHeartbeat: (() => void) | undefined;
  let stage = "validating";
  let lastProgress: AttendanceRequestReviewProgress = { stage: "validating", percent: 0, message: "Preparing attendance request review." };
  let stageStarted = Date.now();
  try {
    const preflight = await preflightAttendanceRequestReview(
      req.params.id,
      req.user?.sub,
      req.body ?? {},
    );
    res.locals.auditAttendanceRequestType = preflight.request_type;

    prepareProgressStream(res, 200);
    stageStarted = Date.now();
    stopHeartbeat = startReviewHeartbeat(res, () => lastProgress, () => stageStarted);
    const result = await runSubmittedJob<Awaited<ReturnType<typeof reviewAttendanceRequest>>>("request_group_review",null,{operation:"single",body:req.body??{},requestId:req.params.id},req.user?.sub,progress=>{
        const mapped={...progress,stage:progress.stage === "finalizing" && progress.percent<50 ? "validating" : progress.stage} as AttendanceRequestReviewProgress;
        if(stage!==mapped.stage)stageStarted=Date.now();stage=mapped.stage;lastProgress=mapped;
        writeProgressStreamMessage(res,{type:"progress",progress:mapped});
      },()=>req.aborted||res.destroyed||res.writableEnded);

    if (result.request) {
      res.locals.auditAttendanceRequestType = result.request.request_type;
    }
    writeProgressStreamMessage(res, {
      type: "success",
      message: getReviewSuccessMessage(result),
      data: result,
    });
    res.end();
  } catch (error) {
    sendReviewFailure(res, error, "Unable to review attendance request.", stage);
  } finally {
    stopHeartbeat?.();
  }
}

function getGroupReviewSuccessMessage(
  result: Awaited<ReturnType<typeof reviewAttendanceRequestGroup>>,
  studentId: string,
  status: "approved" | "rejected",
) {
  const count = status === "approved" ? result.approvedCount : result.rejectedCount;
  const autoClosed = result.autoClosedCount
    ? ` ${result.autoClosedCount} request(s) auto-closed by exemption.`
    : "";
  return `${status === "approved" ? "Approved" : "Rejected"} ${count} request(s) for ${studentId}.${autoClosed}`;
}

export async function reviewRequestGroup(
  req: AuthenticatedRequest,
  res: Response,
  _next: NextFunction,
) {
  try {
    const result = await reviewAttendanceRequestGroup(req.user?.sub, req.body ?? {});
    res.locals.auditAttendanceRequestType = result.requests.every(
      (request) => request.request_type === "details_correction",
    ) ? "details_correction" : result.requests.every(
      (request) => request.request_type === "zero_attendance",
    ) ? "zero_attendance" : "event_review";
    res.json({
      message: getGroupReviewSuccessMessage(result, String(req.body.studentId).trim(), result.rejectedCount ? "rejected" : "approved"),
      data: result,
    });
  } catch (error) {
    sendReviewFailure(res, error, "Unable to review attendance request group.");
  }
}

export async function reviewRequestGroupWithProgress(
  req: AuthenticatedRequest,
  res: Response,
  _next: NextFunction,
) {
  let stopHeartbeat: (() => void) | undefined;
  let stage = "validating";
  let lastProgress: AttendanceRequestReviewProgress = { stage: "validating", percent: 0, message: "Preparing attendance request review." };
  let stageStarted = Date.now();
  try {
    const preflight = await preflightAttendanceRequestGroupReview(
      req.user?.sub,
      req.body ?? {},
    );
    res.locals.auditAttendanceRequestType = preflight.every(
      (request) => request.request_type === "details_correction",
    ) ? "details_correction" : preflight.every(
      (request) => request.request_type === "zero_attendance",
    ) ? "zero_attendance" : "event_review";
    prepareProgressStream(res, 200);
    stageStarted = Date.now();
    stopHeartbeat = startReviewHeartbeat(res, () => lastProgress, () => stageStarted);
    const result = await runSubmittedJob<Awaited<ReturnType<typeof reviewAttendanceRequestGroup>>>("request_group_review",null,{operation:"group",body:req.body??{},requestId:req.params.id},req.user?.sub,progress=>{
        const mapped={...progress,stage:progress.stage === "finalizing" && progress.percent<50 ? "validating" : progress.stage} as AttendanceRequestReviewProgress;
        if(stage!==mapped.stage)stageStarted=Date.now();stage=mapped.stage;lastProgress=mapped;
        writeProgressStreamMessage(res,{type:"progress",progress:mapped});
      },()=>req.aborted||res.destroyed||res.writableEnded);
    if (res.destroyed || res.writableEnded) {
      console.warn("Group review committed after the client connection closed", { requestIds: req.body?.requestIds });
    }
    writeProgressStreamMessage(res, {
      type: "success",
      message: getGroupReviewSuccessMessage(result, String(req.body.studentId).trim(), result.rejectedCount ? "rejected" : "approved"),
      data: {
        approvedCount: result.approvedCount,
        rejectedCount: result.rejectedCount,
        autoClosedCount: result.autoClosedCount,
        createdAttendanceCount: result.createdAttendanceCount,
        appliedEventCount: result.appliedEventCount,
        updatedRowCount: result.updatedRowCount,
        removedExemptedEventCount: result.removedExemptedEventCount,
        requestIds: result.requests.map((r) => r.id),
      },
    });
    res.end();
  } catch (error) {
    sendReviewFailure(res, error, "Unable to review attendance request group.", stage);
  } finally {
    stopHeartbeat?.();
  }
}

export async function removeRequestEvent(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction,
) {
  try {
    const request = await removeAttendanceRequestEvent(
      req.params.id,
      req.params.eventId,
      req.user?.sub,
    );
    res.json({
      message: "Event removed from attendance request.",
      data: request,
    });
  } catch (error) {
    next(error);
  }
}
