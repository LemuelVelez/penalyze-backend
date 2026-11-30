# Penalyze — incremental Phase 3 backend patch

**Incomplete; not production-ready.** The supplied archives already contained the previous Phase 1–2 patch, reported as 17% complete. This archive is a changed-files-only overlay against those supplied archives, not against the pre-Phase-1 source. No tests, new tests, builds or verification passes were run, as requested.

## Phase report (cumulative)

| Phase | Status | Key files changed |
|---|---|---|
| 1 — Single pipeline | Partial (inherited) | `attendance.service.ts`, `attendance-maintenance.service.ts`, `masterlist.service.ts`, `attendance-requests.service.ts`, `fines.service.ts`, `attendance.controller.ts`, `server.ts`, `055_derived_result_state.sql` |
| 2 — Automatic penalties and recovery | Partial (inherited) | `attendance.service.ts`, `fines.service.ts`, `maintenance-jobs.service.ts`, `attendance-maintenance.service.ts`, `server.ts` |
| 3 — Remove Calculation workflow | Done (implementation, unvalidated) | `attendance.service.ts`, `attendance-maintenance.service.ts`, `attendance.controller.ts`, `server.ts`, `attendance.service.test.ts`; frontend route, layout, API, preview/export |
| 4 — Prevent inconsistent edits/deletes | Not done | None |
| 5 — Affected-student processing | Not done | None |
| 6 — Server-side pagination | Not done | None |
| 7 — Polling and caching | Not done | None |
| 8 — Import staging and reconciliation | Not done | None |
| 9 — Maintenance interface | Not done | Final-only repair endpoint implemented early; UI and consolidation remain |
| 10 — Cleanup | Not done | Removed stale calculation workflow test assertions/imports as part of Phase 3; remaining cleanup not done |

## Changed backend files in this delivery

- `src/services/attendance.service.ts`: removes calculation saved-result CRUD, refresh and status/pending/acknowledgement workflow; retains private calculation engine for custom preview only. Full-scope preview reads consolidated final results and canonical penalties in a read-only snapshot. Custom-scope preview resolves event attachments and computes in a transaction that rolls back, with a temporary table and no fallback to the persistent calculation table. Final-only consistency repair uses final-result groups, persists existing expected-event group correction metadata, updates penalties, bumps version and records the existing style of audit log.
- `src/services/attendance-maintenance.service.ts`: removes calculation and old calculation-repair execution branches; handles new `repair_final` operation. Legacy saved operations map to final refresh or final-only repair; inherited checkpoint mapping from `refresh_calculations` to `refresh_penalties` remains.
- `src/controller/attendance.controller.ts`: removes the saved calculation workflow controllers; retains preview and exposes final consistency recovery via the existing job runner.
- `src/server.ts`: removes legacy calculation routes, retains authenticated/admin-only preview, and adds authenticated/admin-only maintenance repair route.
- `src/services/attendance.service.test.ts`: removes obsolete saved-calculation group repair assertion, updates existing repair validation assertion/import to the final-only service; no new tests written.
- `CHANGES.md`: status, decisions and limitations.

## Removed endpoints (this delivery)

- `GET /api/attendance/calculation-results`
- `GET /api/attendance/calculation-results/pending-summary`
- `POST /api/attendance/calculation-results/status`
- `DELETE /api/attendance/calculation-results`
- `POST /api/attendance/calculation-results/refresh`
- `POST /api/attendance/calculation-results/repair-consistency`

## Added and retained endpoints

- Added: `POST /api/maintenance/repair-final-consistency` (`requireAuth`, `requireAdmin`, body with explicit `schoolYearId`).
- Retained: `POST /api/attendance/calculation-results/preview` (`requireAuth`, `requireAdmin`), read-only in outcome.
- Retained from the previous patch: `GET /api/attendance/results-version?schoolYearId=<uuid>` (`requireAuth`). The Phase 7 frontend version poller is not yet implemented.

## Migrations

No new migration in this delivery. The supplied baseline includes `055_derived_result_state.sql`. Migrations 056 and 057 remain outstanding. No tables dropped.

## Decisions and limitations

- This patch continues from the uploaded partial baseline, rather than repeating or packaging its unchanged files. Phase 1 and 2 remain partial as reported in the supplied CHANGES.md; remaining caveats include the full post-commit recovery audit, unassigned legacy recovery, full roster-aware scoping and the same-year batch optimization.
- A changed-files-only ZIP cannot represent a deleted file, so the frontend's former Calculation page is replaced with a redirect-only module; the actual route independently redirects to Attendance and the old workflow is removed.
- Full-scope preview returns canonical totals and penalty text without recomputing source breakdowns. The existing response keys `imported_absences`, `manual_absences`, and `source_record_count` are null in this path because those values are not stored in the final table. Custom scopes retain their computed breakdowns. No fabricated zero values.
- A database role that cannot create a temporary table now receives a preview error rather than using rollback-only writes to the public deprecated table. This protects the canonical-only write rule. Event-attachment resolution performed during custom preview rolls back with the preview.
- Old persisted calculation jobs are interpreted as canonical final refreshes, not as requests to write deprecated rows. Old repair jobs become final-only repair jobs. Existing checkpoints remain, but old saved job result payloads may differ from the former calculation response.
- Final consistency repair is exposed through maintenance now, ahead of the Phase 9 UI. It uses the most frequent observed expected-event total (lower total on ties), preserves the original source records and aborts if consolidated consistency cannot be restored.
- The frontend preview requires a concrete semester to prevent an ambiguous all-years export. Export includes the displayed totals and uses the report component's spreadsheet-escaping helpers.
- Calculation-specific private SQL and consistency branches are retained where required for temporary custom previews. Direct final/penalty mutation routes, adjustment persistence, paging, frontend version updates and maintenance consolidation remain for future phases.
- No build, test or verification pass was run; compile/runtime compatibility is not established. Do not deploy this intermediate patch as the completed redesign.

Overall status: 27% complete
