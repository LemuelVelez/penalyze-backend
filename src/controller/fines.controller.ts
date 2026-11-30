import { runSubmittedJob } from "../services/maintenance-jobs.service";
import type { AuthenticatedRequest } from "./auth.controller";
import { NextFunction, Request, Response } from "express";

import {
  deletePenalty as deletePenaltyRecord,
  getFineSummary,
  getPenaltyResultAbsentEvents,
  listPenaltyResultColleges,
  getPenaltyByAbsences,
  listFines,
  listPenalties,
  listPenaltyResults,
  refreshPenaltyResults,
  registerZeroAttendanceFine as registerZeroAttendanceFineRecord,
  seedDefaultPenalties,
  updatePenalty as updatePenaltyRecord,
  createPenaltyResultAdjustment,
  revokePenaltyResultAdjustment,
  upsertPenalty
} from "../services/fines.service";

function toPositiveInt(value: unknown, fallback: number) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

function getRouteParam(req: Request, key: string) {
  const value = req.params[key];
  return Array.isArray(value) ? value[0] : value;
}

function parseImportIds(value: unknown) {
  const values = Array.isArray(value) ? value : [value];

  return Array.from(
    new Set(
      values
        .flatMap((item) => String(item ?? "").split(","))
        .map((item) => item.trim())
        .filter(Boolean),
    ),
  );
}

function getPenaltyPayload(req: Request) {
  return {
    noOfAbsences: Number(req.body?.noOfAbsences ?? req.body?.no_of_absences),
    prescribedPenalty: String(req.body?.prescribedPenalty ?? req.body?.prescribed_penalty ?? "").trim()
  };
}

function getZeroAttendancePayload(req: Request) {
  return {
    schoolYearId: String(req.body?.schoolYearId ?? req.body?.school_year_id ?? "").trim(),
    studentId: String(req.body?.studentId ?? req.body?.student_id ?? "").trim(),
    name: String(req.body?.name ?? "").trim(),
    yearLevel: String(req.body?.yearLevel ?? req.body?.year_level ?? "").trim(),
    college: String(req.body?.college ?? "").trim(),
    program: String(req.body?.program ?? "").trim(),
    institution: String(req.body?.institution ?? "").trim()
  };
}

export async function penalties(_req: Request, res: Response, next: NextFunction) {
  try {
    const rows = await listPenalties();
    res.json({ data: rows });
  } catch (error) {
    next(error);
  }
}

export async function seedPenalties(_req: Request, res: Response, next: NextFunction) {
  try {
    const rows = await seedDefaultPenalties();
    res.json({ message: "Penalties seeded successfully.", data: rows });
  } catch (error) {
    next(error);
  }
}

export async function savePenalty(req: Request, res: Response, next: NextFunction) {
  try {
    const { noOfAbsences, prescribedPenalty } = getPenaltyPayload(req);
    const row = await upsertPenalty(noOfAbsences, prescribedPenalty);

    res.status(201).json({ message: "Penalty saved successfully.", data: row });
  } catch (error) {
    next(error);
  }
}

export async function updatePenalty(req: Request, res: Response, next: NextFunction) {
  try {
    const id = getRouteParam(req, "id");

    if (!id) {
      res.status(400).json({ message: "Penalty ID is required." });
      return;
    }

    const { noOfAbsences, prescribedPenalty } = getPenaltyPayload(req);
    const row = await updatePenaltyRecord(id, noOfAbsences, prescribedPenalty);

    res.json({ message: "Penalty updated successfully.", data: row });
  } catch (error) {
    next(error);
  }
}

export async function deletePenalty(req: Request, res: Response, next: NextFunction) {
  try {
    const id = getRouteParam(req, "id");

    if (!id) {
      res.status(400).json({ message: "Penalty ID is required." });
      return;
    }

    const row = await deletePenaltyRecord(id);
    res.json({ message: "Penalty deleted successfully.", data: row });
  } catch (error) {
    next(error);
  }
}

export async function matchPenalty(req: Request, res: Response, next: NextFunction) {
  try {
    const noOfAbsences = Number(getRouteParam(req, "noOfAbsences"));

    if (!Number.isInteger(noOfAbsences) || noOfAbsences <= 0) {
      res.status(400).json({ message: "No. of Absences must be a positive whole number." });
      return;
    }

    const row = await getPenaltyByAbsences(noOfAbsences);

    if (!row) {
      res.status(404).json({ message: "Penalty not found." });
      return;
    }

    res.json({ data: row });
  } catch (error) {
    next(error);
  }
}

export async function registerZeroAttendance(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await registerZeroAttendanceFineRecord(getZeroAttendancePayload(req));

    res.status(201).json({ message: "Zero attendance record and fine saved successfully.", data });
  } catch (error) {
    next(error);
  }
}

export async function fines(req: Request, res: Response, next: NextFunction) {
  try {
    const schoolYearId = req.query.schoolYearId ? String(req.query.schoolYearId) : undefined;
    const studentId = req.query.studentId ? String(req.query.studentId) : undefined;
    const limit = toPositiveInt(req.query.limit, 100);
    const offset = toPositiveInt(req.query.offset, 0);

    const rows = await listFines({ schoolYearId, studentId, limit, offset });
    res.json({ data: rows });
  } catch (error) {
    next(error);
  }
}

export async function penaltyResults(req: Request, res: Response, next: NextFunction) {
  try {
    let total = 0;
    const rows = await listPenaltyResults({
      schoolYearId: req.query.schoolYearId ? String(req.query.schoolYearId).trim() : undefined,
      studentId: req.query.studentId ? String(req.query.studentId).trim() : undefined,
      college: typeof req.query.college === "string" ? req.query.college : undefined,
      search: typeof req.query.search === "string" ? req.query.search : undefined,
      sort: typeof req.query.sort === "string" ? req.query.sort : undefined,
      order: typeof req.query.order === "string" ? req.query.order : undefined,
      onTotal: (value: number) => { total = value; },
      limit: Math.max(1, Math.min(200, toPositiveInt(req.query.limit, 50))),
      offset: toPositiveInt(req.query.offset, 0),
    });

    res.json({ data: rows, total });
  } catch (error) {
    next(error);
  }
}


export async function penaltyResultColleges(req: Request, res: Response, next: NextFunction) {
  try {
    const rows = await listPenaltyResultColleges(
      req.query.schoolYearId ? String(req.query.schoolYearId).trim() : undefined,
    );
    res.json({ data: rows });
  } catch (error) {
    next(error);
  }
}

export async function penaltyResultAbsentEvents(req: Request, res: Response, next: NextFunction) {
  try {
    const id = getRouteParam(req, "id");
    if (!id) {
      res.status(400).json({ message: "Penalty result ID is required." });
      return;
    }
    const row = await getPenaltyResultAbsentEvents(id);
    if (!row) {
      res.status(404).json({ message: "Penalty result not found." });
      return;
    }
    res.json({ data: row });
  } catch (error) {
    next(error);
  }
}

export async function refreshPenaltyResultRows(req: Request, res: Response, next: NextFunction) {
  try {
    const schoolYearId = req.body?.schoolYearId ?? req.body?.school_year_id ?? null;
    const rows = await runSubmittedJob<Awaited<ReturnType<typeof refreshPenaltyResults>>>("derived_refresh",schoolYearId,{operation:"penalties",body:{schoolYearId,importIds:parseImportIds(req.body?.importIds ?? req.body?.import_ids)}},(req as AuthenticatedRequest).user?.sub,undefined,()=>req.aborted||res.destroyed||res.writableEnded);

    res.json({ message: "Penalty results refreshed.", data: rows });
  } catch (error) {
    next(error);
  }
}


const adjustmentUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function createPenaltyAdjustment(req: Request, res: Response, next: NextFunction) {
  try {
    const id = getRouteParam(req, "id");
    const { action, prescribedPenalty, reason } = req.body ?? {};
    if (!id || !adjustmentUuid.test(id) || !["waive", "override_penalty"].includes(action) ||
      typeof reason !== "string" || reason.trim().length < 3 ||
      (action === "override_penalty" && (typeof prescribedPenalty !== "string" || !prescribedPenalty.trim()))) {
      res.status(400).json({ message: "Valid penalty result, action, reason and override text are required." });
      return;
    }
    const data = await createPenaltyResultAdjustment(id, { action, prescribedPenalty, reason }, (req as AuthenticatedRequest).user?.sub);
    res.json({ data });
  } catch (error) { next(error); }
}

export async function revokePenaltyAdjustment(req: Request, res: Response, next: NextFunction) {
  try {
    const id = getRouteParam(req, "id");
    const adjustmentId = getRouteParam(req, "adjustmentId");
    if (!id || !adjustmentId || !adjustmentUuid.test(id) || !adjustmentUuid.test(adjustmentId)) {
      res.status(400).json({ message: "Valid penalty result and adjustment IDs are required." });
      return;
    }
    const data = await revokePenaltyResultAdjustment(id, adjustmentId, (req as AuthenticatedRequest).user?.sub);
    res.json({ data });
  } catch (error) { next(error); }
}

export async function summary(req: Request, res: Response, next: NextFunction) {
  try {
    const schoolYearId = req.query.schoolYearId ? String(req.query.schoolYearId) : undefined;
    const data = await getFineSummary(schoolYearId);
    res.json({ data });
  } catch (error) {
    next(error);
  }
}

