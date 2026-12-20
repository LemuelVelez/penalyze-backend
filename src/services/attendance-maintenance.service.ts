import { savePreparedAttendanceFilesWithClient, saveAttendanceRowsWithClient, saveRepositoryDeltaWithClient, planCommittedImportMaintenance, finishCommittedImportMaintenance, type PreparedAttendanceFiles, type AttendanceBatchSaveResult } from "./attendance.service";
import type { AttendanceImportProgress, AttendancePreviewResult, SavedAttendanceImportResult, FineRecord } from "../database/model/schema.model";
import { reviewAttendanceRequest, reviewAttendanceRequestGroup, type AttendanceRequestReviewProgress } from "./attendance-requests.service";
import type { PoolClient } from "pg";
import type { MaintenanceJob } from "../database/model/schema.model";
import { createEventCollegeExemptions, createEventYearLevelExemptions, deleteEventExemptionsByIds, saveManualAttendanceRecords, writeStudentEventAttendancesWithClient, planStudentEventRefreshKeys, planScopedStudentRefreshKeys, isMasterlistDerivedRefreshScope, prepareMasterlistDerivedRefresh, finishMasterlistDerivedRefresh, readRefreshedAttendanceFinalResultsWithClient, refreshAttendanceFinalResultsWithClient, refreshPenaltyResultsForSchoolYearWithClient, bumpDerivedResultVersionWithClient, repairFinalResultConsistency, resolveUnattachedAttendanceEventIdsWithClient, syncAbsencesForStudents, type MaintenanceRefreshScope, type StudentEventAttendanceChange } from "./attendance.service";
import type { JobHandler } from "./maintenance-jobs.service";
import { finishRepositoryImportSource, verifyRepositoryImportSources, type RepositoryImportSource, type RepositoryDeltaResult } from "../controller/penalyze-sync.controller";

type DerivedOptions = Parameters<typeof refreshAttendanceFinalResultsWithClient>[1] & {importId?:string};
type RepairOptions = Parameters<typeof repairFinalResultConsistency>[0];
type Input = {operation:string;body:Record<string,unknown>;actor?:RepairOptions["actor"]; finalResultId?:string;requestId?:string;repositorySources?:RepositoryImportSource[]};
type State = { fines?:FineRecord[]; scopes:MaintenanceRefreshScope[]; result?:unknown; scopeIndex:number; offset:number; refreshKeys?:string[] | null; refreshOffset?:number; refreshPlanPending?:boolean;repositoryOffset?:number };
const EVENT_REFRESH_BATCH_SIZE = 50;
const EVENT_REFRESH_PHASES = ["refresh_final_results", "refresh_penalties"];
type EventRefreshCursor = { scopeIndex?:number; offset?:number; refreshBatchSize?:number };
const usesCheckpointedRefresh = (kind:string, operation?:string) =>
  ["final_result_event_batch", "attendance_import_save", "request_group_review", "manual_batch"].includes(kind) ||
  (kind === "derived_refresh" && operation === "final");
export function smallerEventRefreshCursor(job: MaintenanceJob) {
  if (!usesCheckpointedRefresh(job.kind, (job.input as Input | null)?.operation)) return null;
  if (job.phase === "sync_absences") {
    const cursor = job.cursor as EventRefreshCursor;
    const size = cursor.refreshBatchSize ?? 25;
    return size > 1 ? {...cursor,refreshBatchSize:Math.max(1,Math.floor(size/2))} : null;
  }
  if (!EVENT_REFRESH_PHASES.includes(job.phase)) return null;
  const state = job.state as State;
  const cursor = job.cursor as EventRefreshCursor;
  const remaining = (state.refreshKeys?.length ?? 0) - (state.refreshOffset ?? 0);
  const size = Math.min(cursor.refreshBatchSize ?? EVENT_REFRESH_BATCH_SIZE, remaining);
  if (size <= 1) return null;
  return {...cursor,refreshBatchSize:Math.max(1,Math.floor(size/2))};
}
const validation = (message:string) => Object.assign(new Error(message),{statusCode:400,expose:true});
export function attendanceMaintenanceHandler(kind:string):JobHandler {
  return {kind, async plan(_client,job) {
    if (!job.input) throw validation("Missing saved operation input.");
    return {phase:"primary",total:0,cursor:{},state:{scopes:[],scopeIndex:0,offset:0}};
  }, async step(client:PoolClient,job:MaintenanceJob,onProgress) {
    const savedInput = job.input as Input;
    const input = kind === "derived_refresh" && savedInput.operation === "calculations"
      ? { ...savedInput, operation: "final" }
      : kind === "derived_refresh" && savedInput.operation === "repair"
        ? { ...savedInput, operation: "repair_final" } : savedInput;
    const state = job.state as State;
    const options = input.body as DerivedOptions;
    const finalRefresh = kind === "derived_refresh" && input.operation === "final";
    const checkpointedRefresh = usesCheckpointedRefresh(kind,input.operation);
    let phase = job.phase, percent=Number(job.percent), message="", done=false;
    if (phase === "refresh_calculations") {
      phase = "refresh_penalties";
      state.refreshOffset = 0;
    }
    const scopeAtStart=state.scopeIndex;
    let refreshProgress:{processed:number;total:number}|undefined;
    const primary = {client,defer:(scope:MaintenanceRefreshScope)=>state.scopes.push(scope)};
    if (phase === "primary") {
      if (kind === "event_exemptions") {
        if (input.operation === "college") state.result=await createEventCollegeExemptions(input.body,primary);
        else if(input.operation === "year_level") state.result=await createEventYearLevelExemptions(input.body,primary);
        else if(input.operation === "remove") state.result=await deleteEventExemptionsByIds(input.body,primary);
        else throw validation("Invalid exemption operation.");
      } else if(kind === "manual_batch") state.result=await saveManualAttendanceRecords(input.body,undefined,primary);
      else if(kind === "final_result_event_batch") {
        const {schoolYearId,...result}=await writeStudentEventAttendancesWithClient(client,input.finalResultId ?? "",input.body.changes as StudentEventAttendanceChange[],job.created_by ?? undefined);
        state.result=result;
        if(result.updatedCount) {
          state.scopes.push({schoolYearId});
          state.refreshPlanPending=true;
          state.refreshOffset=0;
        }
      } else if(kind === "attendance_import_save") {
        const report = (progress: AttendanceImportProgress) => {
          const percent = Math.min(20, 2 + Math.round(progress.percent * 0.18));
          onProgress?.({ stage: "reconciling_records", percent, message: progress.message,
            processed: progress.processedRows, total: progress.totalRows,
            attendance: { ...progress, stage: "saving", percent } });
        };
        onProgress?.({ stage: "reconciling_records", percent: 2, message: "Preparing attendance records for saving..." });
        if(input.operation === "files") {
          const prepared=input.body as unknown as PreparedAttendanceFiles;
          if(input.repositorySources?.length) await verifyRepositoryImportSources(input.repositorySources,prepared.files.map(file=>file.originalname));
          state.result=await savePreparedAttendanceFilesWithClient(client,prepared,report,true);
        }
        else if (input.operation === "repository_delta") {
          const body = input.body as unknown as {importId:string;preview:AttendancePreviewResult;actor:string};
          const source = input.repositorySources?.[0];
          if (!source || source.deltaImportId !== body.importId) throw validation("Saved repository source mapping is incomplete.");
          await verifyRepositoryImportSources([source], [body.preview.fileName]);
          state.result = await saveRepositoryDeltaWithClient(client, body.importId, body.preview, job.created_by ?? undefined, report);
        }
        else {
          const prepared=input.body as unknown as {input:Parameters<typeof saveAttendanceRowsWithClient>[1];preview:Parameters<typeof saveAttendanceRowsWithClient>[2]};
          state.result=await saveAttendanceRowsWithClient(client,{...prepared.input,deferDerivedRefresh:true,onProgress:report},prepared.preview,new Map(),true);
        }
        const imports=input.operation==="files"?(state.result as AttendanceBatchSaveResult).files.flatMap(file=>file.result?[file.result]:[]):state.result?[state.result as SavedAttendanceImportResult]:[];
        const savedRecords = imports.reduce((sum, item) => sum + item.savedRecords.length, 0);
        const totalRows = imports.reduce((sum, item) => sum + item.rowsTotal, 0);
        state.scopes=await planCommittedImportMaintenance(client,imports,progress => {
          const percent = Math.min(24, 21 + Math.floor(progress.percent / 25));
          onProgress?.({ ...progress, percent, attendance: {
            stage: "saving", percent, message: progress.message, processedRows: totalRows,
            totalRows, savedRecords, createdFines: 0,
          } });
        });state.fines=[];
      } else if(kind === "request_group_review") {
        const report = (progress: AttendanceRequestReviewProgress) => {
          const stage = progress.stage === "syncing_absences" || progress.stage === "refreshing_final_results" || progress.stage === "refreshing_penalties" || progress.stage === "finalizing" ? progress.stage : "reconciling_records";
          onProgress?.({stage,reviewStage:progress.stage,percent:Math.min(24,Math.floor(progress.percent*0.24)),message:progress.message,processed:progress.completed,total:progress.total});
        };
        if(input.operation === "single") state.result=await reviewAttendanceRequest(input.requestId,job.created_by,input.body as Parameters<typeof reviewAttendanceRequest>[2],report,undefined,primary);
        else state.result=await reviewAttendanceRequestGroup(job.created_by,input.body as Parameters<typeof reviewAttendanceRequestGroup>[1],report,undefined,primary);
      } else if(kind === "derived_refresh") {
        if(input.operation === "repair_final") {state.result=await repairFinalResultConsistency({...options,actor:input.actor},primary);done=true;}
        else if(input.operation === "final") state.scopes.push({schoolYearId:job.school_year_id});
        else if(input.operation === "penalties") state.scopes.push({schoolYearId:job.school_year_id});
        else throw validation("Invalid derived refresh operation.");
      } else throw validation("Unsupported saved operation.");
      phase=state.scopes.length ? (kind === "derived_refresh" && input.operation === "penalties" ? "refresh_penalties" : "sync_absences") : "finalize";
      percent=kind === "request_group_review" && !state.scopes.length ? 95 : 25;message="Primary changes saved.";
    } else if(phase === "finalize") {
      if(kind==="attendance_import_save"){
        const imports=input.operation==="files"?(state.result as AttendanceBatchSaveResult).files.flatMap(file=>file.result?[file.result]:[]):state.result?[state.result as SavedAttendanceImportResult]:[];
        await finishCommittedImportMaintenance(client,imports,state.fines??[]);
        if(input.operation==="files"){const batch=state.result as AttendanceBatchSaveResult;batch.finesCreated=imports.reduce((sum,item)=>sum+item.createdFines.length,0);batch.syncWarnings=[];}
        else if(state.result) (state.result as SavedAttendanceImportResult).syncWarnings=[];
      }
      if(kind === "final_result_event_batch" && state.result && typeof state.result === "object") {
        state.result={...state.result,requiresTableRefresh:state.scopes.length>0 && (state.refreshKeys === null || (state.refreshKeys?.length??0)>1)};
      }
      if(kind === "attendance_import_save" && ["files", "repository_delta"].includes(input.operation) && input.repositorySources?.length) {
        phase="repository_status";state.repositoryOffset=0;percent=95;
        message="Attendance results synchronized. Updating repository statuses.";
      } else {done=true;percent=100;message="Attendance operation completed.";}
    } else if(phase === "repository_status" && kind === "attendance_import_save" && input.operation === "repository_delta") {
      const body = input.body as unknown as {importId:string;preview:AttendancePreviewResult;actor:string};
      const source = input.repositorySources?.[0];
      if (!source || source.deltaImportId !== body.importId) throw validation("Saved repository source mapping is incomplete.");
      const linked = await client.query("SELECT id FROM attendance_imports WHERE id=$1 AND status='saved' AND deleted_at IS NULL FOR UPDATE", [body.importId]);
      const saved = state.result as SavedAttendanceImportResult | null;
      const addedRows = saved?.savedRecords.length ?? 0;
      const note = saved?.rowsTotal ? `Appended ${addedRows} new rows from scanner re-sync` : "Reconfirmed after scanner re-sync; no new rows";
      const warning = linked.rows.length
        ? await finishRepositoryImportSource(source, body.preview.fileName, body.importId, body.actor, note)
        : `${body.preview.fileName}: The linked saved import no longer exists; repository status was not updated.`;
      const result: RepositoryDeltaResult = { uploadId: source.uploadId, penalyzeImportId: body.importId, addedRows, syncWarnings: warning ? [warning] : [] };
      state.result = result;
      state.repositoryOffset = 1;
      done=true;percent=100;
      message=warning ? "Attendance synchronized; repository status needs review." : "Attendance and repository statuses synchronized.";
    } else if(phase === "repository_status" && kind === "attendance_import_save") {
      const sources=input.repositorySources ?? [];
      const batch=state.result as AttendanceBatchSaveResult;
      const index=state.repositoryOffset ?? 0;
      if(sources.length !== batch.files.length) throw validation("Saved repository source mapping is incomplete.");
      if(index < sources.length) {
        const saved=batch.files[index];
        if(saved.status === "saved") {
          if(!saved.result?.importId) throw validation("Saved attendance import ID is missing.");
          try {
            const warning=await finishRepositoryImportSource(sources[index],saved.fileName,saved.result.importId,job.created_by ?? "");
            if(warning) (batch.syncWarnings ??= []).push(warning);
          } catch (error) {
            throw Object.assign(new Error(`${error instanceof Error ? error.message : "Repository status update failed."} Resume to retry the saved status checkpoint.`), {statusCode:503,expose:true,cause:error});
          }
        }
        state.repositoryOffset=index+1;
      }
      percent=95+4*(state.repositoryOffset ?? 0)/Math.max(sources.length,1);
      message=`Repository workbooks checked: ${state.repositoryOffset ?? 0} / ${sources.length}`;
      if((state.repositoryOffset ?? 0)>=sources.length) {
        batch.repositorySyncCompleted=true;
        done=true;percent=100;
        message=batch.syncWarnings?.length ? "Attendance synchronized; some repository statuses need review." : "Attendance and repository statuses synchronized.";
      }
    }
    else {
      const scope=state.scopes[state.scopeIndex];
      const schoolYearId=scope.schoolYearId ?? undefined;
      if(phase === "sync_absences") {
        const ids=kind === "manual_batch" ? [] : scope.studentIds ?? [];
        const chunk=ids.slice(state.offset,state.offset+((job.cursor as EventRefreshCursor).refreshBatchSize ?? 25));
        if(chunk.length){const synced=await syncAbsencesForStudents(client,chunk,schoolYearId,scope.scopeFines,true);if(kind==="attendance_import_save"){const fines=new Map((state.fines??[]).map(fine=>[fine.id,fine]));for(const fine of synced.fines)fines.set(fine.id,fine);state.fines=[...fines.values()];}}
        state.offset+=chunk.length;
        percent=25+25*(ids.length ? state.offset/ids.length : 1);
        message=finalRefresh && !ids.length ? "No source absence changes to synchronize. Preparing final results." : `Absences synchronized for affected students: ${state.offset} / ${ids.length}`;
        if(state.offset>=ids.length){if(scope.skipRefresh){state.scopeIndex++;state.offset=0;phase=state.scopeIndex<state.scopes.length?"sync_absences":"finalize";}else phase="refresh_final_results";}
      } else if(checkpointedRefresh && schoolYearId && EVENT_REFRESH_PHASES.includes(phase) && state.refreshKeys !== null) {
        const final=phase === "refresh_final_results";
        const start=final?50:70;
        const end=final?70:95;
        const label=final?"final attendance results":"penalties";
        const passes=2;
        const passIndex=final?0:1;
        const reportRefresh=(count:number,offset:number,preparing=false)=>{
          refreshProgress={processed:passIndex*count+offset,total:passes*count};
          message=`${preparing?"Preparing results":"Updating results"} for ${count} affected student(s) — step ${passIndex+1} of ${passes} (${label}): ${offset} / ${count}.`;
        };
        if(state.refreshKeys === undefined) {
          if (final) await resolveUnattachedAttendanceEventIdsWithClient(client, schoolYearId);
          // Existing paused jobs already committed their overrides. Prepare a
          // full key list without reapplying the primary write.
          if(state.refreshPlanPending) {
            const saved=state.result as Awaited<ReturnType<typeof writeStudentEventAttendancesWithClient>>;
            state.refreshKeys=await planStudentEventRefreshKeys(client,schoolYearId,saved.studentId,saved.changes.filter(change=>change.updated));
            delete state.refreshPlanPending;
          } else if (["request_group_review","attendance_import_save","manual_batch"].includes(kind) && scope.studentKeysOnly && scope.studentIds?.length) {
            state.refreshKeys = await planScopedStudentRefreshKeys(client, schoolYearId, scope.studentIds);
            if(kind === "attendance_import_save" && state.refreshKeys === null && await isMasterlistDerivedRefreshScope(client,schoolYearId)) {
              state.refreshKeys=await prepareMasterlistDerivedRefresh(client,schoolYearId,false);
            }
          } else {
            // A standalone final-results refresh uses the same roster batches
            // as other maintenance jobs, including when resuming an old job.
            // Resolve events only before final results, not during penalties.
            if(finalRefresh) onProgress?.({stage:final?"refreshing_final_results":"refreshing_penalties",percent:Math.max(percent,start),message:`Preparing affected student batches — step ${passIndex+1} of ${passes} (${label})…`});
            state.refreshKeys=await isMasterlistDerivedRefreshScope(client,schoolYearId)
              ? await prepareMasterlistDerivedRefresh(client,schoolYearId,false) : null;
          }
          state.refreshOffset=0;
          if(state.refreshKeys === null) message="Preparing legacy attendance refresh.";
          else reportRefresh(state.refreshKeys.length,0,true);
          percent=start;
        } else {
          const keys=state.refreshKeys;
          const offset=state.refreshOffset??0;
          const batchSize=(job.cursor as EventRefreshCursor).refreshBatchSize??EVENT_REFRESH_BATCH_SIZE;
          const chunk=keys.slice(offset,offset+batchSize);
          if(chunk.length) {
            const opts={schoolYearId,masterlistStudentKeys:chunk,resolveUnattachedEvents:false,logConsistencyViolation:false};
            if(final) await refreshAttendanceFinalResultsWithClient(client,opts);
            else await refreshPenaltyResultsForSchoolYearWithClient(client,schoolYearId,undefined,chunk);
            state.refreshOffset=offset+chunk.length;
            percent=start+(end-start)*state.refreshOffset/Math.max(keys.length,1);
            reportRefresh(keys.length,state.refreshOffset);
          } else {
            if(final) await finishMasterlistDerivedRefresh(client,schoolYearId,"attendance_final_results");
            if(final && finalRefresh) {
              // Batch writers return no rows; preserve the existing API response
              // and consistency warnings with a read-only result collection.
              state.result=await readRefreshedAttendanceFinalResultsWithClient(client,schoolYearId);
            }
            phase=final?"refresh_penalties":"finalize";
            if (!final) await bumpDerivedResultVersionWithClient(client,schoolYearId);
            if (!final && (finalRefresh || ["attendance_import_save","request_group_review"].includes(kind))) {
              state.scopeIndex++; state.offset=0;
              delete state.refreshKeys;
              phase=state.scopeIndex<state.scopes.length?"sync_absences":"finalize";
            }
            state.refreshOffset=0;
            percent=end;reportRefresh(keys.length,keys.length);
          }
        }
      } else if(phase === "refresh_final_results") {
        const rows=await refreshAttendanceFinalResultsWithClient(client,{
          ...(kind==="derived_refresh"&&input.operation==="final"?options:{}), schoolYearId,
          resolveUnattachedEvents: !(checkpointedRefresh && schoolYearId && state.refreshKeys === null),
        });
        if(kind==="derived_refresh"&&input.operation==="final")state.result=rows;
        phase="refresh_penalties";percent=70;message="Final attendance results refreshed.";
      } else if(phase === "refresh_penalties") {
        const rows=await refreshPenaltyResultsForSchoolYearWithClient(client,schoolYearId);
        await bumpDerivedResultVersionWithClient(client,schoolYearId,!(kind === "derived_refresh" && input.operation === "penalties"));
        if(kind==="derived_refresh"&&input.operation==="penalties")state.result=rows;
        state.scopeIndex++;state.offset=0;delete state.refreshKeys;delete state.refreshOffset;phase=state.scopeIndex<state.scopes.length?"sync_absences":"finalize";percent=95;message="Penalties refreshed.";
      } else throw validation("Invalid maintenance checkpoint.");
    }
    // Each school-year scope owns its share of the synchronization range.
    // A later scope must not inherit the previous scope's 95% progress.
    if(kind === "attendance_import_save" && state.scopes.length &&
      ["sync_absences", ...EVENT_REFRESH_PHASES].includes(job.phase)) {
      const local = state.scopeIndex > scopeAtStart ? 95 : percent;
      percent=25+70*(scopeAtStart+Math.max(0,Math.min(1,(local-25)/70)))/state.scopes.length;
      if(state.scopes.length>1) message=`School year ${scopeAtStart+1}/${state.scopes.length}: ${message}`;
    }
    if(job.phase === "repository_status") return {done,phase,cursor:{repositoryOffset:state.repositoryOffset??0},state,processed:state.repositoryOffset??0,total:input.repositorySources?.length??0,percent,message,result:done?state.result:undefined};
    const refreshCursor=checkpointedRefresh && phase===job.phase ? {refreshBatchSize:(job.cursor as EventRefreshCursor).refreshBatchSize} : {};
    return {done,phase,cursor:{scopeIndex:state.scopeIndex,offset:state.offset,...refreshCursor},state,processed:refreshProgress?.processed??state.refreshOffset??state.offset,total:refreshProgress?.total??state.refreshKeys?.length??state.scopes[state.scopeIndex]?.studentIds?.length??0,percent,message,result:done?state.result:undefined};
  }};
}
