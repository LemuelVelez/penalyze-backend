# Penalyze — incremental backend patch (Phases 1–2)

**Status: incomplete, not ready for deployment.** This patch ends at the Phase 2 boundary. Phases 3–10 have not been implemented. No tests, new tests, builds or verification passes were run, per the task instructions. The code has not been execution-validated. Apply this patch over the matching original source, not as a replacement for the entire project. The old Calculation workflow is still present; its data can be stale now that routine writes have been removed and migration 055 disables its change-tracking triggers. Do not deploy this intermediate state as the finished redesign.

## Phase report

| Phase | Status | Key files changed |
|---|---|---|
| 1 — Single pipeline | Partial | `attendance.service.ts`, `attendance-maintenance.service.ts`, `masterlist.service.ts`, `attendance-requests.service.ts`, `fines.service.ts`, `attendance.controller.ts`, `server.ts`, `055_derived_result_state.sql`; frontend progress maps |
| 2 — Automatic penalties and recovery | Partial | `attendance.service.ts`, `fines.service.ts`, `maintenance-jobs.service.ts`, `attendance-maintenance.service.ts`, `server.ts` |
| 3 — Remove Calculation page/workflow | Not done | None |
| 4 — Prevent inconsistent edits/deletes | Not done | None |
| 5 — Affected-student processing | Not done | None |
| 6 — Server-side pagination | Not done | None |
| 7 — Polling and caching | Not done | None |
| 8 — Import staging and reconciliation | Not done | None |
| 9 — Maintenance interface | Not done | None |
| 10 — Cleanup | Not done | None (these progress notes are included for handoff) |

## Changed backend files

- `src/services/attendance.service.ts`: central `processAttendanceChangeWithClient` and thin year/student wrappers, version bump helper, removed routine calculation writes from direct import/event refresh chains and profile/import cleanup paths. Full and scoped refresh use one event resolution in the shared pipeline. Manual save/update reads current canonical penalties by grouped student keys after refresh (or current rows for deferred jobs) instead of upserting intermediate derived penalties. Reuses the event/year selection in manual inserts. Schedules recovery on the committed-import failure path.
- `src/services/attendance-maintenance.service.ts`: final-to-penalty checkpoint chain; old calculation checkpoints map to penalties and restart that pass; chunked final/penalty processing and version bump on completion. Legacy explicit calculate/repair operations remain pending Phase 3.
- `src/services/masterlist.service.ts`: removed deprecated calculation results from reconciliation scopes, derived tables, source lookups and reassignment; removed calculation refresh stage and added version bumps. Old checkpoints with incompatible table-index arrays replan rather than risk applying the wrong table cursor.
- `src/services/attendance-requests.service.ts`: removed calculation-result profile/institution/year lookups and updates; simplified routine refresh progress maps.
- `src/services/fines.service.ts`: removed calculation-result joins in routine penalty listing; rule upsert/update/delete/default seed use locked transactions and active-semester-only penalty refresh; seed refreshes once after all rule changes. Legacy zero-attendance writes now use the same transaction and lock as canonical processing. Existing legacy fines writes remain.
- `src/services/maintenance-jobs.service.ts`: durable failure flag and scheduling helper; periodic recovery selects one pending school year, avoiding open masterlist jobs; retains existing checkpointed runner and conflict handling.
- `src/controller/attendance.controller.ts`: lightweight authenticated results-version handler.
- `src/server.ts`: results-version route and recovery call in the existing periodic sweep.
- `src/database/migration/055_derived_result_state.sql`: creates result-state table, comments deprecated calculation table, removes tracking triggers by function identity while retaining tables/functions.

## Endpoint and migration changes

- Added: `GET /api/attendance/results-version?schoolYearId=<uuid>` (`requireAuth`). Returns direct `{ schoolYearId, version, refreshedAt, needsRefresh, lastError }`; absent metadata returns version zero and null timestamps/errors.
- Removed endpoints: none yet (Phase 3/4 work).
- Added migration: `055_derived_result_state.sql`. Migrations 056 and 057 are not implemented. No tables dropped.

## Decisions and remaining limitations

- Retained old null/unscoped refresh semantics (all school years, including legacy unassigned source rows), rather than silently narrowing them to an active semester. The result-state table is keyed by existing school years; recovery for unassigned legacy rows needs additional handling.
- Existing explicit Calculation page, status, preview, repair and saved CRUD still exist. Shared calculation consistency helpers are retained because preview and those legacy routes call them; finish separating the preview-only SQL and remove the workflow in Phase 3. Old progress stage types remain for legacy checkpoint/UI compatibility even though routine progress no longer emits that stage.
- Chunked maintenance jobs keep their existing transactional checkpoint model; the version is bumped at completion, not for every chunk. A penalty-only rebuild increments version without clearing a previously recorded attendance recovery flag.
- Masterlist reassignment uses a conservative full-year refresh. Existing source-changing callers were not all proven student-local; full roster-aware affected-student gating remains Phase 5.
- Existing foreign keys set deleted rule IDs to null on historical records; inactive penalty text and totals are not rematched. Legacy `fines` text-copy updates are retained as requested.
- The recovery scheduler records flags before creating jobs; a conflicting saved job leaves the durable flag for the periodic sweep. The known committed-import catch is covered, but all other potential swallowed post-commit refresh errors and legacy source-absence recovery have not been comprehensively addressed. Failed job recovery uses the existing runner and retry interval. No new test or compile verification was performed.
- Phase 2 reuses each input's already selected event year, not a newly queried school-year record. Additional explicit same-year batch metadata optimization and the wider post-commit audit remain.
- Remaining work: finish the outstanding Phase 1/2 integration and recovery limitations, then Phase 3 (remove saved calculation workflow, retain read-only preview), Phase 4 (adjustments/source-only edits), Phase 5 (roster gating), Phase 6 (paging), Phase 7 (version polling/caching), Phase 8 (staging), Phase 9 (maintenance UI), and Phase 10 (cleanup and stale test imports/assertions).

Overall status: 17% complete
