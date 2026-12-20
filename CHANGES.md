# School-year clean slate on switch

- **1. Duplicate term creation:** `penalyze-backend/src/services/school-years.service.ts` rejects an existing name/semester with HTTP 409 instead of reusing the row; keeps active-term deactivation transactional and preserves the date-based upsert.
- **2. Active-term writes:** `penalyze-backend/src/services/attendance.service.ts` resolves missing school-year IDs to the active row first, retaining date-based fallback and existing explicit/event scopes. The fines resolver is unchanged.
- **3. Dashboard cache:** `penalyze-backend/src/services/attendance.service.ts` exports `clearDashboardOverviewCache`, clears both maps, and prevents invalidated in-flight computations from repopulating the cache or removing a newer computation. `penalyze-backend/src/services/school-years.service.ts` registers post-commit invalidation for create, update, activate, delete, delete-records, assign-current and transfer operations, including masterlist invalidation where the supplied code lacked it. Internal activation also invalidates the dashboard cache.
- **4. Active-term refresh:** `penalyze/src/api/schoolYears.ts` dispatches `penalyze:school-year-changed` after each of the seven successful mutations. The following components listen, clear term-specific state and reload the active scope; existing historical selection and omitted-scope API behavior are retained:
  - `penalyze/src/pages/main/attendance.tsx` — rows, events, imports, pagination and review state; recent saved imports now explicitly send the selected term rather than fetching all terms; repository review closes on a switch.
  - `penalyze/src/pages/main/events.tsx` — events, duplicates, exemptions, selections and pagination.
  - `penalyze/src/pages/main/manual-attendance.tsx` — records, event choices, selections and pagination.
  - `penalyze/src/pages/main/fines.tsx` — penalty results, colleges, detail state and pagination; shared penalty rules retained.
  - `penalyze/src/pages/main/dashboard.tsx` — attendance, imports, charts and fine summary.
  - `penalyze/src/pages/main/final-attendance.tsx` — year revision, final/unmatched/corrected rows and counts, pagination and detail state.
  - `penalyze/src/pages/main/masterlist.tsx` — active term discovery, rows, summary and pagination; wait for an active ID before querying.
  - `penalyze/src/pages/main/attendance-requests.tsx` — requests, selections, review state, pagination and year discovery.
  - `penalyze/src/pages/main/attendance-discrepancies.tsx` — saved rows, counts, pagination, scan and review state.
  - `penalyze/src/components/layout.tsx` — restart discrepancy and pending-request badge reads and refresh masterlist status. `penalyze/src/api/attendanceRequests.ts` adds optional school-year scope to the badge helper; the existing scoped list response is counted without changing the API response contract.
  - `penalyze-backend/src/services/masterlist.service.ts` honors the existing explicit schoolYearId filter when listing masterlist rows; the omitted-filter behavior and `isMasterlistSchoolYear` rule are unchanged. Attendance reconciliation searches pass their explicit term.
- **5. Attendance Requests default:** `penalyze/src/pages/main/attendance-requests.tsx` resolves school years before its first request fetch. An unresolved selection is distinct from explicit All; default to the active ID, or All only if no active term exists. Historical and All filters remain available.

No automatic record assignment, transfer or deletion; no changes to migrations, dependencies, routes, response shapes, public lookup, shared data or masterlist eligibility rules. Historical filters remain as provided by the existing pages, with History retaining historical data access. The notification is an in-window event, not cross-tab synchronization. No tests, builds, npm, tsc, vite or linters were run, as requested.

- [x] 1. Duplicate term creation — Done
- [x] 2. Active-term write resolution — Done
- [x] 3. Dashboard cache invalidation — Done
- [x] 4. School-year change event and page refresh — Done
- [x] 5. Attendance Requests active-term default — Done

Status: 100% complete execution.

---

# Attendance discrepancies and masterlist status availability

- Fall back to the deployed frontend origin when no valid origin is configured; preserve the existing credentialed CORS and request-origin checks. Configure reverse-proxy keep-alive and headers timeouts (65s and 66s defaults).
- Read masterlist status with one pooled query, a five-second in-memory cache and shared in-flight reads; invalidate after committed masterlist writes, reconciliation, reassignment, canonical profile edits and school-year changes. A shared post-commit callback in `src/lib/db.ts` covers both regular and maintenance transactions without caching uncommitted state. The cache is process-local; other backend instances or external database writers are bounded by the five-second TTL. Skip the admin rebuild-job lookup when there is no active school year.
- Release the discrepancy-list client once database reads finish, reuse its partial-name index and yield during masterlist indexing, group analysis, summary and paged suggestion scoring. Update final-attendance scoring and file scanning for the asynchronous index without changing discrepancy rules or response contracts.
- Clean up duplicate `FRONTEND_ORIGINS` in `.env.example` and document optional server timeout overrides. No new dependencies, routes or migrations; no tests or builds run, as requested.

---

# Attendance Discrepancy Resolver + redundant processing removal

## Follow-up changes in this overlay
- Follow-up against the supplied archive: `src/services/attendance-discrepancy.service.ts`, `src/services/masterlist.service.ts` and `src/services/attendance.service.ts` changed. The supplied archive already contained migration 057, the review table model, endpoint registration, controller and audit labels; those unchanged files are intentionally not included in this overlay. No new endpoints or migration numbers are introduced by this follow-up.
- Duplicate exact-group requests are skipped; conflicting targets for the same normalized group are rejected before writing. ID-owner conflicts recommend only an actual name match and remain excluded from bulk fixing. Shared-ID groups require different known resolved targets across different original names; unmatched raw IDs do not qualify. Group order is stable for paging, and file scanning reuses the same request-local masterlist cache as preview.
- Source-linked fines move only through their exact attendance record IDs. Detached fines and penalty rows are matched by original ID and original name, not by a previously assigned student's ID, to avoid moving unrelated financial records. Paid/waived target precedence remains unchanged. Detached records lacking original identity provenance cannot safely be attributed to a previously assigned student; those records are left in place.
- The supplied import code already removed the global reconcile and duplicate post-reconcile reads. The remaining `listRecordsByIds` query produces the existing enriched saved-record response (event metadata and effective student fields); it is retained to preserve that response. Existing scoped maintenance, zero-record event-change gating and shared count helper remain in place.

Separate increment; Phase 6–10 roadmap below is unchanged. No tests, builds, npm, tsc, vite, linters or verification passes were run, as requested.

## Scope
- Added admin-only saved, local-file and repository discrepancy review, exact original-ID/name grouped reassignment, review notes, guarded server-recomputed recommendation batches, focus review, and wizard hand-off.
- Migration: `057_create_attendance_discrepancy_reviews.sql` (apply before deploying the new API); adds the review table and unique group index.
- Endpoints under `/api/attendance/discrepancies`: GET list; POST `/resolve`, `/resolve-recommended`, `/review`, `/scan-files`, `/scan-repository`; DELETE `/review`. Existing final-attendance unmatched endpoint adds `countOnly=1`; existing reassign endpoint retains its response contract.
- Removed term-wide reconciliation from ordinary import saves and maintenance planning; student upserts occur on saved matched rows. Post-commit refresh uses maintenance scopes; count calculation is shared. New or changed events conservatively trigger term-wide masterlist refresh even if no rows were saved.
- Deleted `penalyze/src/pages/main/calculate.tsx`. A changed-files archive cannot encode deletion: remove this file manually after overlaying the archive.

## Decisions and limitations
- Reopening preserves the manually established student assignment, storing a `discrepancyReopened` marker in the original JSON; it does not undo the identity fix or financial records. The next explicit fix clears the marker.
- `UNMATCHED_NAME` distinguishes unresolved identities with partial name suggestions from ambiguous automatic matches or identities with no suggestions; it requires manual review and is not eligible for bulk fixing. `SHARED_NAME_MULTIPLE_IDS` is informational without a masterlist.
- Local/repository ignored notes are session-only; only explicit target choices are sent to the existing import wizard. The scan term is explicit; overrides are not applied when the wizard detects a different term. The wizard still requires its ordinary event, college, duplicate and repository revision checks.
- Focus review navigates the currently loaded server page (use pagination for additional saved groups). The navigation count is for the active year and refreshes on navigation, focus and discrepancy actions.
- No runtime or compilation validation was performed. Existing paused maintenance checkpoints were not migrated. Source changes are supplied as an overlay, not complete projects.

## Changed and added files

- `src/services/masterlist.service.ts`
- `src/services/attendance-discrepancy.service.ts`
- `src/services/attendance.service.ts`
- `src/services/audit-log.service.ts`
- `src/controller/masterlist.controller.ts`
- `src/controller/attendance-discrepancy.controller.ts`
- `src/controller/penalyze-sync.controller.ts`
- `src/server.ts`
- `src/database/model/schema.model.ts`
- `src/database/migration/057_create_attendance_discrepancy_reviews.sql`
- `CHANGES.md`

---

# Penalyze — Phase 6 checkpoint (partial)

**Overall status: 50% complete (5 of 10 phases Done).** Resume at Phase 6, sub-step 3: convert Attendance, Fines, History and Manual Attendance to current-page server loading. The uploaded baseline already completed Phases 1–5; those implementations remain in place. This increment does not complete Phase 6. No tests, builds, npm, tsc, vite, linters or verification passes were run.

## Phase report

| Phase | Status | Key files / remaining work |
|---|---|---|
| 1 | Done (baseline) | attendance.service.ts, attendance-maintenance.service.ts, masterlist.service.ts; stale stages removed |
| 2 | Done (baseline) | attendance.service.ts; event/year caches and automatic recovery |
| 3 | Done (baseline) | Calculate stub deleted; read-only custom preview retained |
| 4 | Done (baseline) | 056_penalty_result_adjustments.sql; source-only profile edits and penalty adjustments |
| 5 | Done (baseline) | attendance.service.ts, attendance-maintenance.service.ts; scoped processing |
| 6 | Partial | BE attendance.service.ts, fines.service.ts, attendance.controller.ts, fines.controller.ts, server.ts, lib/result-page.ts; FE api/attendance.ts, api/fines.ts, pages/main/attendance.tsx, fines.tsx, history.tsx. Server paging contract, import names and FE page API functions implemented. Four frontend current-page/lazy loading conversions remain. |
| 7 | Not done | Results-version hook, school-year/penalty caches, polling, job filters, progress delays, optional masterlist count |
| 8 | Not done | 057 staging migration, staging save path, grouped counts, masterlist normalization cache |
| 9 | Not done | Centralized admin Maintenance page and relocation of recovery buttons |
| 10 | Not done | Dead-code cleanup, schema table-role documentation, final report |

## Endpoints

Added in this increment:
- GET /api/attendance/imports/names?schoolYearId= (authenticated admin; non-deleted saved filenames).

Changed in this increment (existing paths, additive `{ data, total }` contract):
- GET /api/attendance
- GET /api/attendance/final-results
- GET /api/attendance/manual-records
- GET /api/fines/penalty-results
- GET /api/attendance/imports (optional recentSavedOnly, existing default retained).

Removed in this increment: none. Baseline already removed DELETE /api/attendance/final-results and /:id; PUT/PATCH and DELETE /api/fines/penalty-results/:id; DELETE /api/fines/penalty-results. Baseline already added the penalty adjustment POST/DELETE routes.

## Migrations and deleted files

No new migrations or file deletions in this increment. Existing migrations 055 and 056 retained; 057 remains outstanding. The Calculate stub was already absent from the uploaded baseline.

## Decisions and limitations

- Implemented opt-in totals at the service layer with COUNT(*) OVER() and a fallback first-page query only when a nonzero offset produces no rows. Existing array-returning service signatures and unbounded internal callers are retained. The HTTP endpoints default to 50 rows, with a 1–200 limit and stable ID tie-breakers. Only whitelisted SQL sort expressions are used. Unknown sorts use existing event order. Search escapes LIKE wildcards and backslashes; records search uses the same displayed student ID/name expressions as the list projection. Penalty college filtering matches its existing resolved college expression.
- New frontend page APIs return `{ rows, total }` with AbortSignal support; existing array APIs remain available to the current callers. The old penalty-list wrapper is capped at 200 per request and its loop adjusts the page count to preserve the former maximum number of records (including the student fines caller). This prevents the new server cap from silently dropping subsequent pages while UI conversion is pending. No changes to the public student portal.
- Duplicate filename lookup remains global, matching the prior behavior; the new endpoint optionally accepts a school year. Recent uploads now request one bounded page of saved uploads ordered by upload time; the existing import listing default sort remains unchanged for other callers.
- The UI conversion is unfinished. Existing client filters, totals, reports and manual student grouping are retained rather than silently changing their meaning to a single page. Phase 6 still needs server-side page state/debounced searches/abort cleanup/sorting across all four pages, lazy History/manual tab loading, and removal of unused full-list functions once their last callers are replaced. Date range filters, complete report output and group-wide deletion semantics must be preserved when converting. Phases 7–10 remain outstanding.
- Delivery follows the final instruction: one changed-files-only ZIP with the original project folder names. The full-tree checkpoint archives are generated locally for continuation, but not attached. The code is untested by request; do not treat this checkpoint as a completed or validated release.

## Files modified in this increment

### penalyze

- `CHANGES.md`
- `src/api/attendance.ts`
- `src/api/fines.ts`
- `src/pages/main/attendance.tsx`
- `src/pages/main/fines.tsx`
- `src/pages/main/history.tsx`

### penalyze-backend

- `CHANGES.md`
- `src/controller/attendance.controller.ts`
- `src/controller/fines.controller.ts`
- `src/lib/result-page.ts`
- `src/server.ts`
- `src/services/attendance.service.ts`
- `src/services/fines.service.ts`

---

## Previous baseline report (retained for historical decisions)

# Penalyze — phases 1–5 checkpoint

**Overall status: 50% complete.** Continue at Phase 6, sub-step 1 (server pagination/filtering/sorting). This is an incremental implementation, not a validated or production-ready release. No tests, new tests, builds, npm, tsc, vite, linters or verification passes were run, as requested. Existing baseline changes were retained.

## Phase report

| Phase | Status | Key files / remaining work |
|---|---|---|
| 1 | Done | BE attendance.service.ts, attendance-maintenance.service.ts, masterlist.service.ts, attendance-requests.service.ts, maintenance-jobs.service.ts, attendance-requests.controller.ts; FE attendance.ts, attendanceRequests.ts, masterlist.ts, attendance.tsx, events.tsx, attendance-requests.tsx, maintenance-jobs-notice.tsx |
| 2 | Done | BE attendance.service.ts (batch event/year caches, existing deferred penalty read and recovery audit) |
| 3 | Done | FE deleted src/pages/main/calculate.tsx, retained existing read-only custom preview and /calculate redirect |
| 4 | Done | BE 056_penalty_result_adjustments.sql, attendance.service.ts, fines.service.ts, schema.model.ts, attendance.controller.ts, fines.controller.ts, server.ts, audit-log.service.ts; FE api/attendance.ts, api/fines.ts, pages/main/attendance.tsx, fines.tsx, history.tsx |
| 5 | Done | BE attendance.service.ts, attendance-maintenance.service.ts |
| 6 | Not done | Server pagination/filter/sort, import names endpoint, four frontend paging conversions |
| 7 | Not done | Version hook, caching, job filters, polling, progress-clear delays, optional masterlist count |
| 8 | Not done | 057 staging migration, staged import parsing, grouped counts, masterlist normalization cache |
| 9 | Not done | Admin maintenance page and relocation of rebuild actions |
| 10 | Not done | Final dead-code cleanup, schema table-role comment, final change report |

## Removed endpoints (this increment)

- DELETE /api/attendance/final-results
- DELETE /api/attendance/final-results/:id
- PUT /api/fines/penalty-results/:id
- PATCH /api/fines/penalty-results/:id
- DELETE /api/fines/penalty-results
- DELETE /api/fines/penalty-results/:id

## Added endpoints

- POST /api/fines/penalty-results/:id/adjustments (authenticated admin)
- DELETE /api/fines/penalty-results/:id/adjustments/:adjustmentId (authenticated admin)

## Added migrations

- BE src/database/migration/056_penalty_result_adjustments.sql. No table drops. Existing 055 retained; 057 still outstanding.

## Decisions and limitations

- Phase 1: obsolete display stages removed; persisted `refresh_calculations` checkpoint names retained and mapped to penalties. Bulk attendance edits now use the common pipeline. Scoped planning does not resolve unattached events again.
- Phase 2: audited routine pipeline calls: no other swallowed post-commit refresh identified outside committed-import finalization; existing job checkpoint/recovery logic retained. Cache manual event lookups and year resolutions by explicit school year or scan date; retain the current penalty read in deferred work.
- Phase 3: custom scope preview remains preview/export-only. Existing route redirect remains; remove the redundant Calculate source stub.
- Phase 4: adjustment rows are durable, only one active adjustment per semester/student. Replacing a waiver with an override restores unpaid status; other status values are preserved. Revoke uses the existing browser confirmation interaction; adjustments use required reason dialogs. Status carryover for a student ID correction is handled inside the penalty refresh before stale-row deletion (paid takes precedence over waived, as before). Active adjustment keys move with identity changes. Conflicting active adjustments, duplicate event evidence, or a destination masterlist identity return 409 instead of deleting source evidence; use masterlist reassignment or correct the conflicting records first. Masterlist names must use Last name, Given name format when edited, since separate name fields drive reconciliation. Institution is not a masterlist column and must be corrected in a source record. Unmatched masterlist profiles require reassignment. Non-masterlist student profiles remain global in the legacy students table; attendance, manual evidence, request/fine identity references, overrides and adjustments are explicitly semester-scoped. The global legacy profile can still affect a future rebuild of a different semester; schema redesign is outside this increment. Missing refreshed results roll back instead of returning another semester’s result. Source profile changes involving college/year level use full refresh to avoid stale denominators.
- Phase 5: eligibility checked before writes. Semester, identity, college or year-level changes and event removals use a full refresh when scope cannot be guaranteed. Non-masterlist and unassigned records retain the existing full-refresh fallback. For event corrections, retained full-key checkpoint fallback for existing maintenance jobs; synchronous calls use a full-year fallback. Manual-batch checkpoints now accept scoped student IDs without reintroducing redundant legacy absence synchronization. Removed direct penalty-result deletes from manual record deletes.
- No new tests or verification run. Later phases and final cleanup remain outstanding. Apply migration 056 before deploying this increment. The changed-only delivery cannot encode a file deletion: remove `penalyze/src/pages/main/calculate.tsx` from your checkout manually (or use git rm). Full checkpoint archives retain the actual deletion for internal resumption.

## Files changed in this increment (relative to each original archive root)

### penalyze

Modified:
- `CHANGES.md`
- `src/api/attendance.ts`
- `src/api/attendanceRequests.ts`
- `src/api/fines.ts`
- `src/api/masterlist.ts`
- `src/components/maintenance-jobs-notice.tsx`
- `src/pages/main/attendance-requests.tsx`
- `src/pages/main/attendance.tsx`
- `src/pages/main/events.tsx`
- `src/pages/main/fines.tsx`
- `src/pages/main/history.tsx`

Added:
- None

Deleted:
- `src/pages/main/calculate.tsx`

### penalyze-backend

Modified:
- `CHANGES.md`
- `src/controller/attendance-requests.controller.ts`
- `src/controller/attendance.controller.ts`
- `src/controller/fines.controller.ts`
- `src/database/model/schema.model.ts`
- `src/server.ts`
- `src/services/attendance-maintenance.service.ts`
- `src/services/attendance-requests.service.ts`
- `src/services/attendance.service.ts`
- `src/services/audit-log.service.ts`
- `src/services/fines.service.ts`
- `src/services/maintenance-jobs.service.ts`
- `src/services/masterlist.service.ts`

Added:
- `src/database/migration/056_penalty_result_adjustments.sql`

Deleted:
- None
