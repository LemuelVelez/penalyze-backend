import "dotenv/config";
process.on("unhandledRejection", error => console.error("Unhandled rejection:", error));
process.on("uncaughtException", error => console.error("Uncaught exception:", error));

import * as maintenanceJobs from "./controller/maintenance-jobs.controller";
import { recoverMaintenanceJobs, recoverCommittedRequestReview, recoverPendingDerivedRefresh } from "./services/maintenance-jobs.service";
import { recoverApprovedAttendanceRequests } from "./services/attendance-requests.service";
import * as discrepancies from "./controller/attendance-discrepancy.controller";
import * as masterlist from "./controller/masterlist.controller";
import express, { NextFunction, Request, Response } from "express";
import multer from "multer";
import crypto from "crypto";
import helmet from "helmet";

import {
  attachAuthUser,
  changePassword,
  deleteUser,
  listUsers,
  login,
  logoutSession,
  logoutEverywhere,
  me,
  register,
  requireAdmin,
  requireAuth,
  updateUser,
} from "./controller/auth.controller";
import { listAuditLogCategories, listAuditLogs } from "./controller/audit-logs.controller";
import { publicStudentRecords } from "./controller/public-student.controller";
import {
  createRequest as createAttendanceRequest,
  requests as attendanceRequests,
  publicStudentRequests as publicAttendanceStudentRequests,
  publicStudentLookup as publicAttendanceStudentLookup,
  removeRequestEvent as removeAttendanceRequestEvent,
  reviewRequest as reviewAttendanceRequest,
  reviewRequestWithProgress as reviewAttendanceRequestWithProgress,
  reviewRequestGroup as reviewAttendanceRequestGroup,
  reviewRequestGroupWithProgress as reviewAttendanceRequestGroupWithProgress,
} from "./controller/attendance-requests.controller";
import {
  attendanceUpload,
  masterlistUpload,
  colleges as attendanceColleges,
  deleteEvent as deleteAttendanceEvent,
  deleteImport as deleteAttendanceImport,
  deleteImports as deleteAttendanceImports,
  deleteManualRecord as deleteAttendanceManualRecord,
  deleteManualRecords as deleteAttendanceManualRecords,
  deleteRecord as deleteAttendanceRecord,
  dashboardOverview as attendanceDashboardOverview,
  events as attendanceEvents,
  eventDuplicateGroups as attendanceEventDuplicateGroups,
  eventExemptions as attendanceEventExemptions,
  eventCollegeChecker as attendanceEventCollegeChecker,
  eventExemptionImpact as attendanceEventExemptionImpact,
  eventYearLevelExemptions as attendanceEventYearLevelExemptions,
  eventYearLevelExemptionImpact as attendanceEventYearLevelExemptionImpact,
  eventMergeImpact as attendanceEventMergeImpact,
  mergeEvents as mergeAttendanceEvents,
  removeEventExemption as removeAttendanceEventExemption,
  removeEventExemptionsBulk as removeAttendanceEventExemptionsBulk,
  removeSelectedEventExemptionsWithProgress as removeSelectedAttendanceEventExemptionsWithProgress,
  removeEventYearLevelExemption as removeAttendanceEventYearLevelExemption,
  removeEventYearLevelExemptionsBulk as removeAttendanceEventYearLevelExemptionsBulk,
  finalResults as attendanceFinalResults,
  resultsVersion as attendanceResultsVersion,
  imports as attendanceImports,
  importNames as attendanceImportNames,
  importDeleteImpact as attendanceImportDeleteImpact,
  index as attendanceIndex,
  manualRecords as attendanceManualRecords,
  manualSave,
  manualBatchSave,
  manualBatchSaveWithProgress,
  previewImport,
  previewCalculationResultRows as previewAttendanceCalculationResults,
  purgeImport as purgeAttendanceImport,
  repairFinalResultConsistencyRows as repairAttendanceFinalConsistency,
  refreshFinalResults as refreshAttendanceFinalResults,
  saveEvent as saveAttendanceEvent,
  saveEventExemptions as saveAttendanceEventExemptions,
  saveEventExemptionsWithProgress as saveAttendanceEventExemptionsWithProgress,
  saveEventYearLevelExemptions as saveAttendanceEventYearLevelExemptions,
  saveEventYearLevelExemptionsWithProgress as saveAttendanceEventYearLevelExemptionsWithProgress,
  saveImport,
  saveImportWithProgress,
  showImport,
  restoreImport as restoreAttendanceImport,
  updateEvent as updateAttendanceEvent,
  updateFinalResultProfile as updateAttendanceFinalResultProfile,
  updateFinalResultProfileWithProgress,
  updateStudentEventAttendance,
  updateStudentEventAttendanceWithProgress,
  updateStudentEventAttendancesWithProgress,
  updateRecord as updateAttendanceRecord,
  updateRecordsBulk as updateAttendanceRecordsBulk,
} from "./controller/attendance.controller";
import {
  deletePenalty,
  fines,
  matchPenalty,
  penalties,
  penaltyResults,
  penaltyResultAbsentEvents,
  penaltyResultColleges,
  refreshPenaltyResultRows,
  createPenaltyAdjustment,
  revokePenaltyAdjustment,
  registerZeroAttendance,
  savePenalty,
  seedPenalties,
  summary,
  updatePenalty,
} from "./controller/fines.controller";
import {
  activate as activateSchoolYear,
  assignCurrent as assignCurrentSchoolYearRecords,
  deleteRecords as deleteSchoolYearRecords,
  deleteImpact as schoolYearDeleteImpact,
  index as schoolYears,
  repositorySchoolYears,
  remove as deleteSchoolYear,
  save as saveSchoolYear,
  transfer as transferSchoolYearRecords,
  update as updateSchoolYear,
} from "./controller/school-years.controller";
import {
  changeRepositorySync,
  downloadRepositoryUpload,
  listRepositoryUploads,
  restoreRepositoryUploadedStatus,
  importRepositoryDelta,
} from "./controller/penalyze-sync.controller";
import { query } from "./lib/db";
import { purgeExpiredAttendanceImports } from "./services/attendance.service";
import { auditMutation } from "./services/audit-log.service";
import { limitLoginTraffic } from "./services/login-protection.service";
import { rateLimit, limits, clientIp } from "./services/rate-limit.service";

const app = express();
app.disable("x-powered-by");
app.use(helmet({
  contentSecurityPolicy: { directives: {
    defaultSrc: ["'none'"], baseUri: ["'none'"], frameAncestors: ["'none'"], formAction: ["'none'"],
  } },
}));
// Trust forwarded client IPs only when a known number of reverse proxies are
// enforced by the deployment. Never trust arbitrary X-Forwarded-For headers.
const trustedProxyHops = Number(process.env.TRUST_PROXY_HOPS ?? 0);
app.set("trust proxy", Number.isInteger(trustedProxyHops) && trustedProxyHops >= 0 ? trustedProxyHops : 0);
const attendanceBatchUpload = attendanceUpload.fields([
  { name: "files", maxCount: 10 },
  { name: "file", maxCount: 10 },
]);

const configuredPort = Number(process.env.PORT ?? 3000);
const PORT = Number.isInteger(configuredPort) && configuredPort > 0 && configuredPort <= 65535 ? configuredPort : 3000;
const DEFAULT_FRONTEND_ORIGINS = ["http://localhost:5173", "http://localhost:8081"];
function normalizeConfiguredOrigin(value: string): string {
  const parsed = new URL(value.trim());
  if (parsed.username || parsed.password || parsed.pathname !== "/" || parsed.search || parsed.hash ||
      !["http:", "https:"].includes(parsed.protocol) ||
      (process.env.NODE_ENV === "production" && parsed.protocol !== "https:")) throw new Error("Invalid origin");
  return parsed.origin.toLowerCase();
}
function parseAllowedOrigins(): string[] {
  const configured = [process.env.FRONTEND_ORIGINS, process.env.FRONTEND_URL, process.env.Frontend_URL];
  const list = configured.flatMap(value => (value ?? "").split(",")).map(value => value.trim()).filter(Boolean);
  const origins = new Set<string>();
  for (const value of list) {
    try { origins.add(normalizeConfiguredOrigin(value)); }
    catch { console.warn("Ignoring invalid configured frontend origin."); }
  }
  if (!origins.size) {
    const fallback = "https://penalyze.jrmsu-tc.online";
    origins.add(normalizeConfiguredOrigin(fallback));
    console.warn(`No valid frontend origins configured; using fallback origin ${fallback}.`);
  }
  if (process.env.NODE_ENV !== "production") {
    for (const value of DEFAULT_FRONTEND_ORIGINS) origins.add(normalizeConfiguredOrigin(value));
  }
  return [...origins];
}
const ALLOWED_ORIGINS = parseAllowedOrigins();
const configuredApiOrigin = process.env.BACKEND_URL?.trim() || process.env.Backend_URL?.trim() || "";
let API_ORIGIN = "";
if (configuredApiOrigin) {
  try { API_ORIGIN = normalizeConfiguredOrigin(configuredApiOrigin); }
  catch { console.warn("Ignoring an invalid backend origin for CORS."); }
}
const rejectedOrigins = new Set<string>();

app.use((req: Request, res: Response, next: NextFunction) => {
  const origin = req.get("origin") ?? "";
  let normalizedOrigin = "";
  try { normalizedOrigin = normalizeConfiguredOrigin(origin); } catch { /* reject invalid request origins */ }
  const allowed = ALLOWED_ORIGINS.includes(normalizedOrigin) || (API_ORIGIN !== "" && normalizedOrigin === API_ORIGIN);
  res.vary("Origin");
  if (origin && !allowed) {
    if (!rejectedOrigins.has(origin) && rejectedOrigins.size < 1000) {
      rejectedOrigins.add(origin);
      console.warn("Rejected CORS origin:", JSON.stringify(origin));
    }
    res.status(403).json({ message: "Origin not allowed." });
    return;
  }
  if (allowed) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Access-Control-Expose-Headers", "Retry-After, Content-Disposition, X-Request-ID");
  }
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,X-Penalyze-Request");
  if (req.method === "OPTIONS") { res.sendStatus(204); return; }
  if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && req.path.startsWith("/api/")) {
    if (!allowed || req.get("x-penalyze-request") !== "1") {
      res.status(403).json({ message: "Request origin verification failed." });
      return;
    }
  }
  next();
});

// Liveness must not depend on a busy database or an authenticated session.
// Keep /api/health as the database readiness endpoint.
app.get("/api/live", (_req: Request, res: Response) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ ok: true });
});

app.get(
  "/api/health",
  async (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Cache-Control", "no-store");
    try {
      await query("SELECT 1");
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  },
);

// Verify the cookie against the database before any large request body is parsed.
app.use(attachAuthUser);
app.use("/api/auth/login", limitLoginTraffic);
const smallJson = express.json({ limit: "100kb" });
const largeJson = express.json({ limit: "5mb" });
const smallForm = express.urlencoded({ extended: false, limit: "100kb", parameterLimit: 80 });
const largeRoutes = [
  /^\/api\/attendance\/bulk$/,
  /^\/api\/attendance\/calculation-results\/preview$/,
  /^\/api\/attendance\/events\/merge$/,
  /^\/api\/attendance\/final-results\/[^/]+\/events\/batch\/progress$/,
  /^\/api\/school-years\/transfer$/,
];
app.use((req: Request, res: Response, next: NextFunction) => {
  if (largeRoutes.some((pattern) => pattern.test(req.path))) {
    return requireAuth(req, res, () => largeJson(req, res, next));
  }
  smallJson(req, res, next);
});
app.use(smallForm);
app.use(auditMutation);

app.get("/", (_req: Request, res: Response) => {
  res.json({
    message: "Penalyze backend is running.",
    api: "/api",
  });
});




// Student record lookups are often performed from shared school networks. Keep
// a generous network-wide ceiling while limiting repeated checks of one ID.
const publicStudentRecordIdentity = (req: Request) =>
  `${clientIp(req)}:${String(req.body?.studentId ?? "").trim().toLowerCase()}`;
const publicStudentRecordsRateLimit = limits(
  ["student-records:ip-student:minute", 6, 60, publicStudentRecordIdentity],
  ["student-records:ip-student:day", 100, 86400, publicStudentRecordIdentity],
  ["student-records:ip:minute", 60, 60, clientIp],
  ["student-records:ip:day", 3000, 86400, clientIp],
);
// Status and lookup are independent read operations. Shared campus networks
// need a network ceiling as well as a smaller per-student ceiling.
const publicStudentStatusRateLimit = limits(
  ["student-status:ip-student:minute", 12, 60, publicStudentRecordIdentity],
  ["student-status:ip-student:day", 150, 86400, publicStudentRecordIdentity],
  ["student-status:ip:minute", 180, 60, clientIp],
  ["student-status:ip:day", 12000, 86400, clientIp],
);
const publicStudentLookupRateLimit = limits(
  ["student-lookup:ip-student:minute", 12, 60, publicStudentRecordIdentity],
  ["student-lookup:ip-student:day", 150, 86400, publicStudentRecordIdentity],
  ["student-lookup:ip:minute", 120, 60, clientIp],
  ["student-lookup:ip:day", 6000, 86400, clientIp],
);
const publicRequestRateLimit = limits(
  ["requests:ip", 5, 3600, clientIp],
  ["requests:id", 5, 3600, (req) => String(req.body?.studentId ?? "").slice(0, 50)],
);

app.post("/api/auth/register", requireAuth, requireAdmin, register);
app.post("/api/auth/login", login);
app.post("/api/auth/logout", requireAuth, logoutSession);
app.post("/api/auth/logout-everywhere", requireAuth, logoutEverywhere);
app.get("/api/auth/me", requireAuth, me);
app.post("/api/auth/change-password", requireAuth, changePassword);

app.get("/api/users", requireAuth, requireAdmin, listUsers);
app.patch("/api/users/:id", requireAuth, requireAdmin, updateUser);
app.put("/api/users/:id", requireAuth, requireAdmin, updateUser);
app.delete("/api/users/:id", requireAuth, requireAdmin, deleteUser);

app.get("/api/audit-logs", requireAuth, requireAdmin, listAuditLogs);
app.get("/api/audit-logs/categories", requireAuth, requireAdmin, listAuditLogCategories);

// Browser calls Penalyze only; the repository integration key stays server-side.
app.get("/api/repository-sync/uploads", requireAuth, requireAdmin, listRepositoryUploads);
app.get("/api/repository-sync/uploads/:id/download", requireAuth, requireAdmin, downloadRepositoryUpload);
app.post("/api/repository-sync/pending", requireAuth, requireAdmin, changeRepositorySync("pending"));
app.post("/api/repository-sync/uploaded", requireAuth, requireAdmin, changeRepositorySync("uploaded"));
app.post("/api/repository-sync/reset", requireAuth, requireAdmin, changeRepositorySync("reset"));
app.post("/api/repository-sync/restore", requireAuth, requireAdmin, restoreRepositoryUploadedStatus);
app.post("/api/repository-sync/import-delta", requireAuth, requireAdmin, importRepositoryDelta);

app.get("/api/repository-sync/school-years", repositorySchoolYears);
app.get("/api/school-years", requireAuth, schoolYears);
app.post("/api/school-years", requireAuth, requireAdmin, saveSchoolYear);
app.patch("/api/school-years/transfer", requireAuth, requireAdmin, transferSchoolYearRecords);
app.patch(
  "/api/school-years/:id/assign-current",
  requireAuth, requireAdmin, assignCurrentSchoolYearRecords,
);
app.get("/api/school-years/:id/delete-impact", requireAuth, requireAdmin, schoolYearDeleteImpact);
app.delete("/api/school-years/:id/records", requireAuth, requireAdmin, deleteSchoolYearRecords);
app.patch("/api/school-years/:id/activate", requireAuth, requireAdmin, activateSchoolYear);
app.patch("/api/school-years/:id", requireAuth, requireAdmin, updateSchoolYear);
app.put("/api/school-years/:id", requireAuth, requireAdmin, updateSchoolYear);
app.delete("/api/school-years/:id", requireAuth, requireAdmin, deleteSchoolYear);


app.post("/api/attendance/requests", publicRequestRateLimit, createAttendanceRequest);
app.post("/api/public/student-records", publicStudentRecordsRateLimit, publicStudentRecords);
app.post("/api/attendance/requests/student-status", publicStudentStatusRateLimit, publicAttendanceStudentRequests);
app.post("/api/attendance/requests/student-lookup", publicStudentLookupRateLimit, publicAttendanceStudentLookup);
app.get("/api/attendance/requests", requireAuth, requireAdmin, attendanceRequests);
app.patch("/api/attendance/requests/group-review", requireAuth, requireAdmin, reviewAttendanceRequestGroup);
app.patch("/api/attendance/requests/group-review/progress", requireAuth, requireAdmin, reviewAttendanceRequestGroupWithProgress);
app.patch(
  "/api/attendance/requests/:id/review",
  requireAuth, requireAdmin, reviewAttendanceRequest,
);
app.patch(
  "/api/attendance/requests/:id/review/progress",
  requireAuth, requireAdmin, reviewAttendanceRequestWithProgress,
);
app.delete(
  "/api/attendance/requests/:id/events/:eventId",
  requireAuth, requireAdmin, removeAttendanceRequestEvent,
);

app.get("/api/maintenance/jobs", requireAuth, requireAdmin, maintenanceJobs.list);
app.get("/api/maintenance/jobs/:id", requireAuth, requireAdmin, maintenanceJobs.get);
app.post("/api/maintenance/jobs", requireAuth, requireAdmin, maintenanceJobs.create);
app.post("/api/maintenance/jobs/:id/run/progress", requireAuth, requireAdmin, maintenanceJobs.run);
app.post("/api/maintenance/jobs/:id/cancel", requireAuth, requireAdmin, maintenanceJobs.cancel);
app.post("/api/masterlist/upload", requireAuth, requireAdmin, masterlistUpload.single("file"), masterlist.upload);
app.post("/api/masterlist/upload/progress", requireAuth, requireAdmin, masterlistUpload.single("file"), masterlist.uploadWithProgress);
app.post("/api/masterlist/upload/resume/progress", requireAuth, requireAdmin, masterlist.resumeUploadWithProgress);
app.delete("/api/masterlist/upload/pending", requireAuth, requireAdmin, masterlist.discardUpload);
app.get("/api/masterlist/status", requireAuth, masterlist.status);
app.get("/api/public/masterlist-status", limits(["masterlist-status:minute", 60, 60, clientIp]), masterlist.publicStatus);
app.get("/api/masterlist", requireAuth, requireAdmin, masterlist.list);
app.post("/api/masterlist/reconcile", requireAuth, requireAdmin, masterlist.reconcile);
app.post("/api/masterlist/reconcile/progress", requireAuth, requireAdmin, masterlist.reconcileWithProgress);
app.delete("/api/masterlist", requireAuth, requireAdmin, masterlist.remove);
app.get("/api/attendance/final-attendance", requireAuth, requireAdmin, masterlist.finalAttendance);
app.get("/api/attendance/discrepancies", requireAuth, requireAdmin, discrepancies.list);
app.post("/api/attendance/discrepancies/resolve", requireAuth, requireAdmin, discrepancies.resolve);
app.post("/api/attendance/discrepancies/resolve-recommended", requireAuth, requireAdmin, discrepancies.recommended);
app.post("/api/attendance/discrepancies/resolve-approved", requireAuth, requireAdmin, discrepancies.approvedRecommendations);
app.post("/api/attendance/discrepancies/review", requireAuth, requireAdmin, discrepancies.review);
app.delete("/api/attendance/discrepancies/review", requireAuth, requireAdmin, discrepancies.reopen);
app.post("/api/attendance/discrepancies/scan-files", requireAuth, requireAdmin, rateLimit("attendance:discrepancy-scan", 6, 60, (req) => (req as typeof req & { user?: { sub: string } }).user?.sub || clientIp(req)), attendanceBatchUpload, discrepancies.scanFiles);
app.post("/api/attendance/discrepancies/scan-repository", requireAuth, requireAdmin, rateLimit("attendance:discrepancy-scan", 6, 60, (req) => (req as typeof req & { user?: { sub: string } }).user?.sub || clientIp(req)), discrepancies.scanRepository);
app.get("/api/attendance/final-attendance/unmatched", requireAuth, requireAdmin, masterlist.finalAttendanceUnmatched);
app.get("/api/attendance/final-attendance/corrected", requireAuth, requireAdmin, masterlist.finalAttendanceCorrected);
app.post("/api/masterlist/reassign", requireAuth, requireAdmin, masterlist.reassign);
app.get("/api/attendance/final-attendance/export", requireAuth, requireAdmin, masterlist.download);
app.get("/api/attendance/colleges", requireAuth, attendanceColleges);
app.get("/api/attendance/event-exemptions", requireAuth, requireAdmin, attendanceEventExemptions);
app.get("/api/attendance/event-college-checker", requireAuth, requireAdmin, attendanceEventCollegeChecker);
app.post("/api/attendance/event-exemptions/impact", requireAuth, requireAdmin, attendanceEventExemptionImpact);
app.post("/api/attendance/event-exemptions", requireAuth, requireAdmin, saveAttendanceEventExemptions);
app.post(
  "/api/attendance/event-exemptions/progress",
  requireAuth, requireAdmin, saveAttendanceEventExemptionsWithProgress,
);
app.post("/api/attendance/event-exemptions/bulk-delete", requireAuth, requireAdmin, removeAttendanceEventExemptionsBulk);
app.post(
  "/api/attendance/event-exemptions/remove-selected/progress",
  requireAuth, requireAdmin, removeSelectedAttendanceEventExemptionsWithProgress,
);
app.delete("/api/attendance/event-exemptions/:id", requireAuth, requireAdmin, removeAttendanceEventExemption);

app.get("/api/attendance/event-year-level-exemptions", requireAuth, requireAdmin, attendanceEventYearLevelExemptions);
app.post("/api/attendance/event-year-level-exemptions/impact", requireAuth, requireAdmin, attendanceEventYearLevelExemptionImpact);
app.post("/api/attendance/event-year-level-exemptions", requireAuth, requireAdmin, saveAttendanceEventYearLevelExemptions);
app.post(
  "/api/attendance/event-year-level-exemptions/progress",
  requireAuth, requireAdmin, saveAttendanceEventYearLevelExemptionsWithProgress,
);
app.post("/api/attendance/event-year-level-exemptions/bulk-delete", requireAuth, requireAdmin, removeAttendanceEventYearLevelExemptionsBulk);
app.delete("/api/attendance/event-year-level-exemptions/:id", requireAuth, requireAdmin, removeAttendanceEventYearLevelExemption);

app.get("/api/attendance/events", requireAuth, attendanceEvents);
app.get(
  "/api/attendance/events/duplicates",
  requireAuth, requireAdmin, attendanceEventDuplicateGroups,
);
app.post(
  "/api/attendance/events/merge-impact",
  requireAuth, requireAdmin, attendanceEventMergeImpact,
);
app.post(
  "/api/attendance/events/merge",
  requireAuth, requireAdmin, mergeAttendanceEvents,
);
app.post("/api/attendance/events", requireAuth, requireAdmin, saveAttendanceEvent);
app.put("/api/attendance/events/:eventId", requireAuth, requireAdmin, updateAttendanceEvent);
app.patch("/api/attendance/events/:eventId", requireAuth, requireAdmin, updateAttendanceEvent);
app.delete("/api/attendance/events/:eventId", requireAuth, requireAdmin, deleteAttendanceEvent);
app.get("/api/attendance/dashboard-overview", requireAuth, requireAdmin, attendanceDashboardOverview);
app.get("/api/attendance/final-results", requireAuth, requireAdmin, attendanceFinalResults);
app.get("/api/attendance/results-version", requireAuth, attendanceResultsVersion);
app.patch(
  "/api/attendance/final-results/:id/events/batch/progress",
  requireAuth, requireAdmin, updateStudentEventAttendancesWithProgress,
);
app.patch(
  "/api/attendance/final-results/:id/events/:eventId",
  requireAuth, requireAdmin, updateStudentEventAttendance,
);
app.patch(
  "/api/attendance/final-results/:id/events/:eventId/progress",
  requireAuth, requireAdmin, updateStudentEventAttendanceWithProgress,
);
app.patch(
  "/api/attendance/final-results/:id/profile",
  requireAuth, requireAdmin, updateAttendanceFinalResultProfile,
);
app.patch(
  "/api/attendance/final-results/:id/profile/progress",
  requireAuth, requireAdmin, updateFinalResultProfileWithProgress,
);
app.post(
  "/api/attendance/final-results/refresh",
  requireAuth, requireAdmin, refreshAttendanceFinalResults,
);
app.post(
  "/api/attendance/calculation-results/preview",
  requireAuth, requireAdmin, previewAttendanceCalculationResults,
);
app.post(
  "/api/maintenance/repair-final-consistency",
  requireAuth, requireAdmin, repairAttendanceFinalConsistency,
);
app.get("/api/attendance/manual-records", requireAuth, requireAdmin, attendanceManualRecords);
app.delete("/api/attendance/manual-records", requireAuth, requireAdmin, deleteAttendanceManualRecords);
app.delete("/api/attendance/manual-records/:id", requireAuth, requireAdmin, deleteAttendanceManualRecord);
app.get("/api/attendance", requireAuth, requireAdmin, attendanceIndex);
app.get("/api/attendance/imports", requireAuth, requireAdmin, attendanceImports);
app.delete(
  "/api/attendance/imports",
  requireAuth, requireAdmin, deleteAttendanceImports,
);
app.get(
  "/api/attendance/imports/:importId/delete-impact",
  requireAuth, requireAdmin, attendanceImportDeleteImpact,
);
app.post(
  "/api/attendance/imports/:importId/restore",
  requireAuth, requireAdmin, restoreAttendanceImport,
);
app.delete(
  "/api/attendance/imports/:importId/purge",
  requireAuth, requireAdmin, purgeAttendanceImport,
);
app.get("/api/attendance/imports/names", requireAuth, requireAdmin, attendanceImportNames);
app.get("/api/attendance/imports/:importId", requireAuth, requireAdmin, showImport);
app.delete(
  "/api/attendance/imports/:importId",
  requireAuth, requireAdmin, deleteAttendanceImport,
);
app.post("/api/attendance/manual/batch/progress", requireAuth, requireAdmin, manualBatchSaveWithProgress);
app.post("/api/attendance/manual/batch", requireAuth, requireAdmin, manualBatchSave);
app.post("/api/attendance/manual", requireAuth, requireAdmin, manualSave);
app.post(
  "/api/attendance/import/preview",
  requireAuth, requireAdmin, rateLimit("attendance:preview", 3, 60, (req) => (req as typeof req & { user?: { sub: string } }).user?.sub || clientIp(req)), attendanceBatchUpload,
  previewImport,
);
app.post(
  "/api/attendance/import/save/progress",
  requireAuth, requireAdmin, rateLimit("attendance:save", 2, 60, (req) => (req as typeof req & { user?: { sub: string } }).user?.sub || clientIp(req)), attendanceBatchUpload,
  saveImportWithProgress,
);
app.post(
  "/api/attendance/import/save",
  requireAuth, requireAdmin, rateLimit("attendance:save", 2, 60, (req) => (req as typeof req & { user?: { sub: string } }).user?.sub || clientIp(req)), attendanceBatchUpload,
  saveImport,
);
app.put("/api/attendance/bulk", requireAuth, requireAdmin, updateAttendanceRecordsBulk);
app.patch("/api/attendance/bulk", requireAuth, requireAdmin, updateAttendanceRecordsBulk);
app.put("/api/attendance/:id", requireAuth, requireAdmin, updateAttendanceRecord);
app.patch("/api/attendance/:id", requireAuth, requireAdmin, updateAttendanceRecord);
app.delete("/api/attendance/:id", requireAuth, requireAdmin, deleteAttendanceRecord);

app.get("/api/fines", requireAuth, requireAdmin, fines);
app.get("/api/fines/summary", requireAuth, requireAdmin, summary);
app.get("/api/fines/penalty-results/colleges", requireAuth, requireAdmin, penaltyResultColleges);
app.get("/api/fines/penalty-results/:id/absent-events", requireAuth, requireAdmin, penaltyResultAbsentEvents);
app.get("/api/fines/penalty-results", requireAuth, requireAdmin, penaltyResults);
app.post("/api/fines/penalty-results/refresh", requireAuth, requireAdmin, refreshPenaltyResultRows);
app.post("/api/fines/penalty-results/:id/adjustments", requireAuth, requireAdmin, createPenaltyAdjustment);
app.delete("/api/fines/penalty-results/:id/adjustments/:adjustmentId", requireAuth, requireAdmin, revokePenaltyAdjustment);
app.post("/api/fines/zero-attendance", requireAuth, requireAdmin, registerZeroAttendance);
app.get("/api/fines/penalties", requireAuth, requireAdmin, penalties);
app.post("/api/fines/penalties", requireAuth, requireAdmin, savePenalty);
app.post("/api/fines/penalties/seed", requireAuth, requireAdmin, seedPenalties);
app.get("/api/fines/penalties/match/:noOfAbsences", requireAuth, requireAdmin, matchPenalty);
app.put("/api/fines/penalties/:id", requireAuth, requireAdmin, updatePenalty);
app.patch("/api/fines/penalties/:id", requireAuth, requireAdmin, updatePenalty);
app.delete("/api/fines/penalties/:id", requireAuth, requireAdmin, deletePenalty);

const auditRetentionDays = Number(process.env.AUDIT_LOG_RETENTION_DAYS ?? 365);
if (Number.isInteger(auditRetentionDays) && auditRetentionDays >= 30 && auditRetentionDays <= 3650) {
  const purgeOldAuditLogs = () => {
    void query("DELETE FROM public.audit_logs WHERE created_at < NOW() - ($1::integer * INTERVAL '1 day')", [auditRetentionDays])
      .catch((error) => console.error("Audit retention purge failed:", error));
  };
  const initialAuditPurge = setTimeout(purgeOldAuditLogs, 60_000);
  initialAuditPurge.unref();
  const auditPurgeInterval = setInterval(purgeOldAuditLogs, 24 * 60 * 60 * 1000);
  auditPurgeInterval.unref();
}

const configuredAttendanceRetentionSweepMs = Number(
  process.env.ATTENDANCE_IMPORT_RETENTION_SWEEP_MS ?? 6 * 60 * 60 * 1000,
);
const ATTENDANCE_RETENTION_SWEEP_MS =
  Number.isFinite(configuredAttendanceRetentionSweepMs) &&
  configuredAttendanceRetentionSweepMs > 0
    ? Math.max(60_000, configuredAttendanceRetentionSweepMs)
    : 6 * 60 * 60 * 1000;

if (process.env.ATTENDANCE_IMPORT_RETENTION_ENABLED !== "false") {
  const runAttendanceRetentionSweep = () => {
    void purgeExpiredAttendanceImports().catch((error) => {
      console.error("Attendance import retention purge failed:", error);
    });
  };

  const initialSweep = setTimeout(runAttendanceRetentionSweep, 10_000);
  initialSweep.unref();
  const retentionInterval = setInterval(
    runAttendanceRetentionSweep,
    ATTENDANCE_RETENTION_SWEEP_MS,
  );
  retentionInterval.unref();
}

app.use((_req: Request, res: Response) => {
  res.status(404).json({ message: "Route not found." });
});

app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
  if (res.headersSent) { next(error); return; }
  const requestId = crypto.randomUUID();
  const raw = error as { statusCode?: number; status?: number; message?: string; stack?: string; expose?: boolean; code?: string };
  const status = error instanceof multer.MulterError ? 400 : Number(raw?.statusCode ?? raw?.status ?? 500);
  const databaseStatuses: Record<string, number> = {
    "23505": 409,
    "23503": 409,
    "40P01": 409,
    "40001": 409,
    "55P03": 503,
    "57014": 503,
  };
  const transientDatabaseError = new Set(["53300", "57P01", "57P03", "08000", "08003", "08006", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT"]).has(raw?.code ?? "") || /timeout exceeded when trying to connect|connection terminated/i.test(raw?.message ?? "");
  const safeStatus = transientDatabaseError ? 503 : raw?.code && Object.prototype.hasOwnProperty.call(databaseStatuses, raw.code)
    ? databaseStatuses[raw.code]
    : status >= 400 && status < 500 ? status : status === 503 && raw?.expose ? 503 : 500;
  console.error(`[${requestId}] ${req.method} ${req.path} failed`, error);
  if (safeStatus === 503) res.setHeader("Retry-After", "15");
  res.setHeader("X-Request-ID", requestId);
  const response: { message: string; requestId: string; stack?: string; code?: string } = {
    message: safeStatus === 400 ? "Invalid request." : safeStatus === 404 ? "Resource not found." : "Request failed.",
    requestId,
  };
  const isReadRequest = req.method === "GET" || req.method === "HEAD" || req.path === "/api/public/student-records" || req.path === "/api/attendance/calculation-results/preview";
  const databaseMessages: Record<string, string> = {
    "57014": isReadRequest
      ? "The database read timed out. Attendance data may still be rebuilding. Try again shortly."
      : "The save took too long and was cancelled. Try again.",
    "55P03": "Another attendance update is still running. Try again in a moment.",
    "40P01": "The save conflicted with another update. Try again.",
    "40001": "The save conflicted with another update. Try again.",
    "23505": "A duplicate record blocked the save.",
    "23503": "A related record blocked the save. No changes were saved.",
  };
  if (transientDatabaseError) {
    response.message = "The database is busy. Attendance data may be rebuilding. Try again shortly.";
  } else if (raw?.code === "MASTERLIST_ACTIVE" && safeStatus === 409 && raw.expose) {
    response.message = raw.message || response.message;
    response.code = raw.code;
  } else if (raw?.code && Object.prototype.hasOwnProperty.call(databaseMessages, raw.code)) {
    response.message = databaseMessages[raw.code];
  } else if (error instanceof multer.MulterError) {
    response.message = error.code === "LIMIT_FILE_SIZE"
      ? "Attendance file exceeds the 5 MB upload limit."
      : error.code === "LIMIT_FILE_COUNT" || error.code === "LIMIT_UNEXPECTED_FILE"
        ? "Select at most 10 attendance files in one import."
        : "Invalid attendance upload.";
  } else if ((safeStatus < 500 || safeStatus === 503) && raw?.expose === true && !raw?.code) {
    response.message = raw.message || response.message;
  }
  // Internal stacks belong exclusively in server-side logs. Never send them to clients.
  res.status(safeStatus).json(response);
});

if (
  !(process.env.ATTENDANCE_REPOSITORY_URL?.trim() || process.env.AttendanceRepository_URL?.trim()) ||
  !(process.env.PENALYZE_INTEGRATION_KEY?.trim() || process.env.Penalyze_Integration_Key?.trim())
) {
  console.warn("AttendanceRepository sync is not configured: set ATTENDANCE_REPOSITORY_URL and PENALYZE_INTEGRATION_KEY on penalyze-backend.");
}

function positiveTimeoutEnv(key: string, fallback: number, maximum: number) {
  const value = Number(process.env[key] ?? fallback);
  if (Number.isSafeInteger(value) && value > 0 && value <= maximum) return value;
  console.warn(`Ignoring invalid ${key}; using ${fallback} ms.`);
  return fallback;
}
const keepAliveTimeout = positiveTimeoutEnv("SERVER_KEEP_ALIVE_TIMEOUT_MS", 65_000, 2_147_482_647);
const configuredHeadersTimeout = positiveTimeoutEnv("SERVER_HEADERS_TIMEOUT_MS", 66_000, 2_147_483_647);
const headersTimeout = configuredHeadersTimeout > keepAliveTimeout ? configuredHeadersTimeout : Math.max(66_000, keepAliveTimeout + 1_000);
if (configuredHeadersTimeout <= keepAliveTimeout) console.warn(`SERVER_HEADERS_TIMEOUT_MS must exceed SERVER_KEEP_ALIVE_TIMEOUT_MS; using ${headersTimeout} ms.`);
const server = app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  void recoverMaintenanceJobs()
    .catch(error => console.error("Maintenance recovery failed:", error));
  // Historical repairs are low-priority. Never start overlapping sweeps or
  // immediately compete with maintenance jobs as the API comes online.
  const sweepApprovedAttendance = async () => {
    try {
      await recoverCommittedRequestReview();
      await recoverPendingDerivedRefresh();
      await recoverApprovedAttendanceRequests();
    } catch (error) {
      console.error("Approved attendance recovery failed:", error);
    } finally {
      setTimeout(() => { void sweepApprovedAttendance(); }, 60_000).unref();
    }
  };
  setTimeout(() => { void sweepApprovedAttendance(); }, 60_000).unref();
});
server.keepAliveTimeout = keepAliveTimeout;
server.headersTimeout = headersTimeout;
