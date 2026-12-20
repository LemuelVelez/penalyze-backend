import { NextFunction, Request, Response } from "express";
import { createHash, timingSafeEqual } from "crypto";
import { query } from "../lib/db";

import {
  activateSchoolYear,
  assignCurrentRecordsToSchoolYear,
  createSchoolYear,
  deleteSchoolYear,
  deleteSchoolYearRecords,
  getSchoolYearDeleteImpact,
  listSchoolYears,
  transferSchoolYearRecords,
  updateSchoolYear,
} from "../services/school-years.service";

function getRouteParam(req: Request, key: string) {
  const value = req.params[key];
  return Array.isArray(value) ? value[0] : value;
}

function toStringArray(value: unknown) {
  if (Array.isArray(value)) return value.map((item) => String(item ?? "").trim()).filter(Boolean);
  const cleanValue = String(value ?? "").trim();
  return cleanValue ? [cleanValue] : [];
}

function toBoolean(value: unknown) {
  if (typeof value === "boolean") return value;
  const cleanValue = String(value ?? "").trim().toLowerCase();
  return cleanValue === "true" || cleanValue === "1" || cleanValue === "yes" || cleanValue === "on";
}

export async function index(req: Request, res: Response, next: NextFunction) {
  try {
    const rows = await listSchoolYears(toBoolean(req.query.activeOnly ?? req.query.active_only));
    res.json({ data: rows });
  } catch (error) {
    next(error);
  }
}

// Read-only calendar metadata for the AttendanceRepository integration.
export async function repositorySchoolYears(req: Request, res: Response, next: NextFunction) {
  const key = (process.env.PENALYZE_INTEGRATION_KEY || process.env.Penalyze_Integration_Key || "").trim();
  if (!key) {
    res.status(503).json({ message: "AttendanceRepository integration is not configured." });
    return;
  }

  const supplied = (req.get("X-Integration-Key") || "").trim();
  const digest = (value: string) => createHash("sha256").update(value).digest();
  if (!timingSafeEqual(digest(supplied), digest(key))) {
    res.status(401).json({ message: "Invalid integration key." });
    return;
  }

  try {
    const result = await query<{
      id: string;
      name: string;
      semester: "first_semester" | "second_semester";
      starts_at: string;
      ends_at: string;
      is_active: boolean;
    }>(`
      SELECT id, name, semester,
             to_char(starts_at, 'YYYY-MM-DD') AS starts_at,
             to_char(ends_at, 'YYYY-MM-DD') AS ends_at,
             is_active
      FROM school_years
      ORDER BY starts_at DESC, name DESC, semester DESC
    `);
    res.setHeader("Cache-Control", "no-store");
    res.json({ data: result.rows });
  } catch (error) {
    next(error);
  }
}

export async function save(req: Request, res: Response, next: NextFunction) {
  try {
    const row = await createSchoolYear({
      name: req.body?.name,
      semester: req.body?.semester,
      startsAt: req.body?.startsAt ?? req.body?.starts_at,
      endsAt: req.body?.endsAt ?? req.body?.ends_at,
      isActive: toBoolean(req.body?.isActive ?? req.body?.is_active),
    });

    res.status(201).json({ message: "School year saved successfully.", data: row });
  } catch (error) {
    next(error);
  }
}


export async function update(req: Request, res: Response, next: NextFunction) {
  try {
    const id = getRouteParam(req, "id");

    if (!id) {
      res.status(400).json({ message: "School year ID is required." });
      return;
    }

    const row = await updateSchoolYear(id, {
      name: req.body?.name,
      semester: req.body?.semester,
      startsAt: req.body?.startsAt ?? req.body?.starts_at,
      endsAt: req.body?.endsAt ?? req.body?.ends_at,
      isActive: toBoolean(req.body?.isActive ?? req.body?.is_active),
    });

    res.json({ message: "School year updated successfully.", data: row });
  } catch (error) {
    next(error);
  }
}

export async function remove(req: Request, res: Response, next: NextFunction) {
  try {
    const id = getRouteParam(req, "id");

    if (!id) {
      res.status(400).json({ message: "School year ID is required." });
      return;
    }

    const data = await deleteSchoolYear(id);
    res.json({ message: "School year deleted successfully.", data });
  } catch (error) {
    next(error);
  }
}

export async function activate(req: Request, res: Response, next: NextFunction) {
  try {
    const id = getRouteParam(req, "id");

    if (!id) {
      res.status(400).json({ message: "School year ID is required." });
      return;
    }

    const row = await activateSchoolYear(id);
    res.json({ message: "School year activated successfully.", data: row });
  } catch (error) {
    next(error);
  }
}

export async function assignCurrent(req: Request, res: Response, next: NextFunction) {
  try {
    const id = getRouteParam(req, "id");

    if (!id) {
      res.status(400).json({ message: "School year ID is required." });
      return;
    }

    const data = await assignCurrentRecordsToSchoolYear(id);
    res.json({ message: "Current records assigned to school year successfully.", data });
  } catch (error) {
    next(error);
  }
}

export async function deleteImpact(req: Request, res: Response, next: NextFunction) {
  try {
    const id = getRouteParam(req, "id");
    if (!id) {
      res.status(400).json({ message: "School year ID is required." });
      return;
    }
    const data = await getSchoolYearDeleteImpact(id);
    res.json({ data });
  } catch (error) {
    next(error);
  }
}

export async function deleteRecords(req: Request, res: Response, next: NextFunction) {
  try {
    const id = getRouteParam(req, "id");

    if (!id) {
      res.status(400).json({ message: "School year ID is required." });
      return;
    }

    const data = await deleteSchoolYearRecords(id);
    res.json({ message: "School-year records deleted successfully.", data });
  } catch (error) {
    next(error);
  }
}

export async function transfer(req: Request, res: Response, next: NextFunction) {
  try {
    const data = await transferSchoolYearRecords({
      targetSchoolYearId: String(req.body?.targetSchoolYearId ?? req.body?.target_school_year_id ?? "").trim(),
      eventIds: toStringArray(req.body?.eventIds ?? req.body?.event_ids),
      importIds: toStringArray(req.body?.importIds ?? req.body?.import_ids),
      attendanceRecordIds: toStringArray(req.body?.attendanceRecordIds ?? req.body?.attendance_record_ids),
      finalResultIds: toStringArray(req.body?.finalResultIds ?? req.body?.final_result_ids),
      manualRecordIds: toStringArray(req.body?.manualRecordIds ?? req.body?.manual_record_ids),
      fineIds: toStringArray(req.body?.fineIds ?? req.body?.fine_ids),
      penaltyResultIds: toStringArray(req.body?.penaltyResultIds ?? req.body?.penalty_result_ids),
    });

    res.json({ message: "Records transferred successfully.", data });
  } catch (error) {
    next(error);
  }
}