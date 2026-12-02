import type { PoolClient } from "pg";
import { pool, withTransaction } from "../lib/db";
import type { MasterlistStatus, StudentMasterlistRecord } from "../database/model/schema.model";
import { buildMasterlistSuggestions, buildPartialNameIndex, loadMasterlist, resolveMasterlistProfile, reassignStudentAttendanceWithClient, assertMasterlistReassignmentReady, type MasterIndex, type ReassignStudentInput } from "./masterlist.service";
import { normalizeStudentNumberKey, normalizeNameKey, isPlaceholderStudentNumber, masterlistNameMatchRank, nameTokens, nameTokensAgree, sharedNameTokenCount, surnameTokensOverlap, normalizeProgram, collegeForProgram, programInitials, masterlistNameSignatures, nameTokenSignatures } from "./masterlist-normalize";
import { getAttendanceRecordVisibilitySql } from "./attendance-result-visibility";
import { lockAttendanceAbsenceSync, syncAbsencesForStudents, processAttendanceChangeWithClient, previewAttendanceFiles, normalizeCollegeKey, type UploadedAttendanceFile } from "./attendance.service";

const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));
const bad = (message:string) => Object.assign(new Error(message),{statusCode:400,expose:true});
export type Issue = "WRONG_ID_NAME_MATCHED" | "PARTIAL_ID" | "ID_BELONGS_TO_OTHER" | "CORRECT_ID_WRONG_NAME" | "PLACEHOLDER_ID" | "AMBIGUOUS_NAME" | "NOT_IN_MASTERLIST" | "INCONSISTENT_ASSIGNMENT" | "SHARED_ID_MULTIPLE_NAMES" | "SHARED_NAME_MULTIPLE_IDS" | "UNMATCHED_NAME";
type Profile = {studentId:string;name:string;college?:string|null;program?:string|null;yearLevel?:string|null};
type Confidence = "high"|"medium"|"low";
type Suggestion = ReturnType<typeof buildMasterlistSuggestions>[number];
type Source = {original_id:string;original_name:string;original_college:string|null;original_program:string|null;original_year:string|null;student_id:string;name:string;college:string|null;program:string|null;year_level:string|null;masterlist_status:MasterlistStatus|null;reconciled:string|null;reopened:boolean;import_id:string|null;file_name:string|null;college_label:string|null;event_name:string|null;event_date:string|null;manual:boolean};
type Review = {original_student_key:string;original_name_key:string;decision:"confirmed"|"ignored";target_student_number:string|null;note:string|null};
type Filters = {schoolYearId:string;status?:string;issue?:string;importId?:string;college?:string;search?:string;limit?:number;offset?:number};
type AffectedImport = {importId:string;fileName:string;collegeLabel:string|null;eventName:string|null;eventDate:string|null;recordCount:number};
const key = (studentId:string,name:string) => JSON.stringify([normalizeStudentNumberKey(studentId),normalizeNameKey(name)]);
const profileOf = (r:Source):Profile => ({studentId:r.original_id,name:r.original_name,college:r.original_college,program:r.original_program,yearLevel:r.original_year});
const currentOf = (r:Source):Profile => ({studentId:r.student_id,name:r.name,college:r.college,program:r.program,yearLevel:r.year_level});
// Two different original names must resolve to different known students.
// A single inconsistent name group is not, by itself, a shared-ID issue.
function hasDistinctResolvedNames(names:Map<string,Set<string>>) {
  let nonempty=0;const targets=new Set<string>();
  for(const values of names.values()){if(values.size)nonempty++;for(const target of values)targets.add(target);if(nonempty>=2&&targets.size>=2)return true;}
  return false;
}
const blocked = new Set<Issue>(["ID_BELONGS_TO_OTHER","AMBIGUOUS_NAME","NOT_IN_MASTERLIST","INCONSISTENT_ASSIGNMENT","UNMATCHED_NAME"]);
function suggestionFor(m:StudentMasterlistRecord,confidence:Confidence,reason:string):Suggestion {return {id:m.id,student_number:m.student_number,full_name:m.full_name,last_name:m.last_name,given_name:m.given_name,middle_initial:m.middle_initial,program:m.program,year_level:m.year_level,college:m.college,score:0,confidence,match_reasons:[reason]};}
function detect(index:MasterIndex, original:Profile, current:Profile, statuses:(MasterlistStatus|null)[], assignments:Map<string,number>, extra:Issue[] = [], partial?:Awaited<ReturnType<typeof buildPartialNameIndex>>) {
  const issues=new Set<Issue>(extra);
  const resolution=resolveMasterlistProfile(index,original);
  const owner=index.ids.get(normalizeStudentNumberKey(original.studentId));
  const assigned=index.ids.get(normalizeStudentNumberKey(current.studentId));
  const rank=(m:StudentMasterlistRecord)=>masterlistNameMatchRank(original.name,m.last_name,m.given_name);
  // Use the same automatic name-signature candidates as resolve; partial-token scoring is deferred to the page.
  const candidates=new Set(masterlistNameSignatures(original.name).flatMap(signature=>index.tokens.get(signature)??[]));
  // Exact-name and fuzzy-name candidates share the resolver's signature index.
  for(const m of (resolution.master ? [resolution.master] : [])) candidates.add(m);
  if(owner)candidates.add(owner);
  let recommended:StudentMasterlistRecord|undefined;
  let confidence:Confidence|null=null;
  if(index.rows.length){
    const values=new Set([...statuses,resolution.status]);
    if(values.has("matched_by_name"))issues.add("WRONG_ID_NAME_MATCHED");
    if(values.has("matched_by_partial_id"))issues.add("PARTIAL_ID");
    if(values.has("id_name_mismatch") || (owner && assigned && owner.id!==assigned.id))issues.add("ID_BELONGS_TO_OTHER");
    if(values.has("unmatched") && owner)issues.add("CORRECT_ID_WRONG_NAME");
    if(isPlaceholderStudentNumber(original.studentId))issues.add("PLACEHOLDER_ID");
    if(resolution.reason?.startsWith("Ambiguous name"))issues.add("AMBIGUOUS_NAME");
    const nameKey=normalizeNameKey(original.name);
    const sharesName=(m:StudentMasterlistRecord)=>sharedNameTokenCount(nameKey,normalizeNameKey(`${m.last_name} ${m.given_name}`))>0;
    const hasPartial=[...candidates].some(sharesName)||!!partial&&nameTokens(nameKey).some(token=>nameTokenSignatures(token).some(signature=>[...(partial.get(signature)??[])].some(sharesName)));
    if(values.has("unmatched") && !owner && !resolution.master && !hasPartial && !issues.has("AMBIGUOUS_NAME"))issues.add("NOT_IN_MASTERLIST");
    if(values.has("unmatched") && !owner && !resolution.master && hasPartial && !issues.has("AMBIGUOUS_NAME"))issues.add("UNMATCHED_NAME");
    if(assignments.size>1)issues.add("INCONSISTENT_ASSIGNMENT");
    if(issues.has("WRONG_ID_NAME_MATCHED") || issues.has("PARTIAL_ID") || issues.has("ID_BELONGS_TO_OTHER") || issues.has("PLACEHOLDER_ID")){
      recommended=issues.has("ID_BELONGS_TO_OTHER") ? (resolution.master && rank(resolution.master)>0 ? resolution.master : undefined) : assigned ?? resolution.master;
      if(recommended && rank(recommended)>=3 && resolution.master?.id===recommended.id)confidence="high";
      else if(recommended)confidence="medium";
    }
    if(issues.has("CORRECT_ID_WRONG_NAME") && !issues.has("ID_BELONGS_TO_OTHER") && owner){
      recommended=owner;
      const originalTokens=nameTokens(normalizeNameKey(original.name)), targetTokens=nameTokens(normalizeNameKey(`${owner.last_name} ${owner.given_name}`));
      const sameName=surnameTokensOverlap(original.name,owner.last_name)||sharedNameTokenCount(normalizeNameKey(original.name),normalizeNameKey(owner.full_name))>=1||originalTokens.some(t=>targetTokens.some(u=>nameTokensAgree(t,u)));
      const college=normalizeCollegeKey(collegeForProgram(original.program)??original.college);
      const program=normalizeProgram(original.program);
      const compatible=(!college||!owner.college||normalizeCollegeKey(owner.college)===college)&&(!program||!owner.program||normalizeProgram(owner.program)===program||programInitials(original.program)===programInitials(owner.program));
      confidence=sameName&&compatible?"high":"medium";
    }
    if(issues.has("INCONSISTENT_ASSIGNMENT")){
      const sorted=[...assignments].sort((a,b)=>b[1]-a[1]);
      recommended=sorted[0]&&sorted[0][1]>(sorted[1]?.[1]??0)?index.ids.get(sorted[0][0]):undefined;confidence=recommended?"medium":null;
    }
    if(issues.has("AMBIGUOUS_NAME")||issues.has("NOT_IN_MASTERLIST")||issues.has("UNMATCHED_NAME")){recommended=undefined;confidence=null;}
    if(recommended && confidence==="high" && [...candidates].some(m=>m.id!==recommended!.id&&rank(m)>=rank(recommended!)))confidence="medium";
    if([...issues].some(i=>blocked.has(i)) && confidence==="high")confidence="medium";
    if(issues.has("PLACEHOLDER_ID")&&recommended&&(rank(recommended)<3||[...candidates].some(m=>m.id!==recommended!.id&&rank(m)>=rank(recommended!)))&&!issues.has("CORRECT_ID_WRONG_NAME")){recommended=undefined;confidence=null;}
  }
  return {issues:[...issues],severity:!index.rows.length?"info":([...issues].some(i=>blocked.has(i))?"high":"medium"),recommendedStudentNumber:recommended?.student_number??null,recommendationConfidence:confidence};
}
function suggestions(index:MasterIndex,original:Profile, recommendation:ReturnType<typeof detect>, partial:Awaited<ReturnType<typeof buildPartialNameIndex>>) {
  const rows=buildMasterlistSuggestions(index,original,partial);
  const owner=index.ids.get(normalizeStudentNumberKey(original.studentId));
  const target=index.ids.get(normalizeStudentNumberKey(recommendation.recommendedStudentNumber));
  const result:Suggestion[]=[];
  if(target)result.push(rows.find(r=>r.student_number===target.student_number)??suggestionFor(target,recommendation.recommendationConfidence??"medium","Recommended assignment"));
  if(owner && owner.id!==target?.id)result.push(rows.find(r=>r.student_number===owner.student_number)??suggestionFor(owner,"low","Original ID owner"));
  for(const row of rows)if(!result.some(r=>r.student_number===row.student_number))result.push(row);
  return result.slice(0,5);
}
async function collect(client:PoolClient,schoolYearId:string,index:MasterIndex,onReadsDone?:()=>void){
  const source=(await client.query<Source>(`SELECT COALESCE(a.masterlist_original->>'studentId',a.student_id) AS original_id,COALESCE(a.masterlist_original->>'name',a.name) AS original_name,COALESCE(a.masterlist_original->>'college',a.college) AS original_college,COALESCE(a.masterlist_original->>'program',a.program) AS original_program,COALESCE(a.masterlist_original->>'yearLevel',a.year_level) AS original_year,a.student_id,a.name,a.college,a.program,a.year_level,a.masterlist_status,a.masterlist_original->>'reconciledStudentNumber' AS reconciled,COALESCE(a.masterlist_original->>'discrepancyReopened','false')='true' AS reopened,a.import_id,i.file_name,i.college_label,COALESCE(e.name,i.event_name_snapshot) AS event_name,e.event_start_at::text AS event_date,false AS manual FROM attendance_records a LEFT JOIN attendance_imports i ON i.id=a.import_id LEFT JOIN attendance_events e ON e.id=a.event_id WHERE a.school_year_id=$1 AND ${getAttendanceRecordVisibilitySql("a")} UNION ALL SELECT COALESCE(a.masterlist_original->>'studentId',a.student_id),COALESCE(a.masterlist_original->>'name',a.name),COALESCE(a.masterlist_original->>'college',a.college),COALESCE(a.masterlist_original->>'program',a.program),COALESCE(a.masterlist_original->>'yearLevel',a.year_level),a.student_id,a.name,a.college,a.program,a.year_level,a.masterlist_status,a.masterlist_original->>'reconciledStudentNumber',COALESCE(a.masterlist_original->>'discrepancyReopened','false')='true',NULL::uuid,NULL::text,NULL::text,NULL::text,NULL::text,true FROM manual_attendance_records a WHERE a.school_year_id=$1`,[schoolYearId])).rows;
  const reviews=(await client.query<Review>("SELECT * FROM attendance_discrepancy_reviews WHERE school_year_id=$1",[schoolYearId])).rows;
  onReadsDone?.();
  const reviewMap=new Map(reviews.map(r=>[JSON.stringify([r.original_student_key,r.original_name_key]),r]));
  const partial=await buildPartialNameIndex(index);
  const groups=new Map<string,Source[]>(), names=new Map<string,Set<string>>(), ids=new Map<string,Map<string,Set<string>>>();
  const resolutions=new Map<string,ReturnType<typeof resolveMasterlistProfile>>();
  let processed=0;
  for(const row of source){if(++processed%200===0)await yieldToEventLoop();const k=key(row.original_id,row.original_name),id=normalizeStudentNumberKey(row.original_id),name=normalizeNameKey(row.original_name);const group=groups.get(k)??[];group.push(row);groups.set(k,group);const nameIds=names.get(name)??new Set<string>();nameIds.add(id);names.set(name,nameIds);const idNames=ids.get(id)??new Map<string,Set<string>>();const targets=idNames.get(name)??new Set<string>();const profile={...profileOf(row),reconciledStudentNumber:row.reconciled??undefined};const profileKey=JSON.stringify(profile);let resolution=resolutions.get(profileKey);if(!resolution){resolution=resolveMasterlistProfile(index,profile);resolutions.set(profileKey,resolution);}if(resolution.master)targets.add(normalizeStudentNumberKey(resolution.master.student_number));idNames.set(name,targets);ids.set(id,idNames);}
  const analyzeGroup=async ([k,records]:[string,Source[]])=>{
    const first=records[0],original=profileOf(first),current=currentOf(first),statuses=[...new Set(records.map(r=>r.masterlist_status))],assignments=new Map<string,number>();
    const imports=new Map<string,AffectedImport>();
    let processedRecords=0;
    for(const r of records){if(++processedRecords%200===0)await yieldToEventLoop();const id=normalizeStudentNumberKey(r.student_id);assignments.set(id,(assignments.get(id)??0)+1);if(r.import_id){const entry=imports.get(r.import_id)??{importId:r.import_id,fileName:r.file_name??"",collegeLabel:r.college_label,eventName:r.event_name,eventDate:r.event_date,recordCount:0};entry.recordCount++;imports.set(r.import_id,entry);}}
    const extra:Issue[]=[];const idNames=ids.get(normalizeStudentNumberKey(original.studentId));
    if(idNames&&idNames.size>=2&&(!index.rows.length||hasDistinctResolvedNames(idNames)))extra.push("SHARED_ID_MULTIPLE_NAMES");
    if(!index.rows.length&&(names.get(normalizeNameKey(original.name))?.size??0)>1)extra.push("SHARED_NAME_MULTIPLE_IDS");
    const detected=detect(index,original,current,statuses,assignments,extra,partial),review=reviewMap.get(k);
    if(records.some(r=>r.reopened)&&!detected.issues.length&&index.rows.length)detected.issues.push("UNMATCHED_NAME");
    const resolved=!!review||records.every(r=>r.masterlist_status==="matched_by_id"&&!!r.reconciled&&!r.reopened);
    return {key:k,schoolYearId,original,current,masterlistStatuses:statuses,recordCount:records.length,uploadedCount:records.filter(r=>!r.manual).length,manualCount:records.filter(r=>r.manual).length,imports:[...imports.values()],...detected,reviewStatus:resolved?"resolved" as const:"open" as const,decision:review?.decision??null,note:review?.note??null};
  };
  const analyzed:Awaited<ReturnType<typeof analyzeGroup>>[]=[];
  processed=0;
  for(const entry of groups){if(++processed%200===0)await yieldToEventLoop();analyzed.push(await analyzeGroup(entry));}
  return {groups:analyzed.filter(r=>r.issues.length>0||r.decision).sort((a,b)=>a.key.localeCompare(b.key)),partial};
}
type Group = Awaited<ReturnType<typeof collect>>["groups"][number];
function eligible(g:Group){return g.reviewStatus==="open"&&g.recommendationConfidence==="high"&&!!g.recommendedStudentNumber&&!g.issues.some(i=>blocked.has(i))&&g.issues.some(i=>["WRONG_ID_NAME_MATCHED","PARTIAL_ID","CORRECT_ID_WRONG_NAME","PLACEHOLDER_ID"].includes(i));}
function filtered(rows:Group[],f:Filters){const search=f.search?.trim().toLowerCase();return rows.filter(r=>(!f.status||f.status==="all"||r.reviewStatus===f.status)&&(!f.issue||r.issues.includes(f.issue as Issue))&&(!f.importId||r.imports.some(i=>i.importId===f.importId))&&(!f.college||normalizeCollegeKey(r.original.college??r.current.college)===normalizeCollegeKey(f.college))&&(!search||[r.original.studentId,r.original.name,r.current.studentId,r.current.name].some(v=>v.toLowerCase().includes(search))));}
export async function listAttendanceDiscrepancies(f:Filters,onStep?:(message:string)=>void){
  const client=await pool.connect();
  let released=false;
  const release=()=>{if(!released){released=true;client.release();}};
  const {index,groups,partial}=await (async()=>{
    try{
      await assertMasterlistReassignmentReady(client,f.schoolYearId);
      const index=await loadMasterlist(client,f.schoolYearId);
      onStep?.("Masterlist loaded");
      const collected=await collect(client,f.schoolYearId,index,release);
      return {index,...collected};
    }finally{release();}
  })();
  onStep?.("Saved identities analyzed");
  const open=groups.filter(g=>g.reviewStatus==="open");
  const byIssue:Record<string,number>={},imports=new Map<string,{importId:string;fileName:string;eventName:string|null;openCount:number}>();
  let processed=0;
  for(const g of groups){
    if(++processed%200===0)await yieldToEventLoop();
    for(const i of g.issues)if(g.reviewStatus==="open")byIssue[i]=(byIssue[i]??0)+1;
    for(const i of g.imports){const v=imports.get(i.importId)??{importId:i.importId,fileName:i.fileName,eventName:i.eventName,openCount:0};if(g.reviewStatus==="open")v.openCount++;imports.set(i.importId,v);}
  }
  const result=filtered(groups,{...f,status:f.status??"open"});
  const rows:Array<Group&{suggestions:Suggestion[]}>=[];
  for(const g of result.slice(f.offset??0,(f.offset??0)+(f.limit??50))){
    if(rows.length%10===0)await yieldToEventLoop();
    rows.push({...g,suggestions:suggestions(index,g.original,g,partial)});
  }
  return {hasMasterlist:!!index.rows.length,summary:{byIssue,open:open.length,resolved:groups.length-open.length,highConfidence:open.filter(eligible).length},imports:[...imports.values()],total:result.length,rows};
}
type Item=Omit<ReassignStudentInput,"schoolYearId">;
async function storeReview(client:PoolClient,schoolYearId:string,item:Omit<Item,"studentNumber">,decision:"confirmed"|"ignored",target:string|null,note:string|null,actor?:string){await client.query(`INSERT INTO attendance_discrepancy_reviews(school_year_id,original_student_key,original_name_key,decision,target_student_number,note,reviewed_by) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(school_year_id,original_student_key,original_name_key) DO UPDATE SET decision=EXCLUDED.decision,target_student_number=EXCLUDED.target_student_number,note=EXCLUDED.note,reviewed_by=EXCLUDED.reviewed_by,reviewed_at=now()`,[schoolYearId,normalizeStudentNumberKey(item.originalStudentId),normalizeNameKey(item.originalName),decision,target,note,actor??null]);}
async function apply(client:PoolClient,schoolYearId:string,items:Item[],index:MasterIndex,actor?:string,onStep?:(message:string)=>void){const studentIds=new Set<string>();const skipped:Array<Item&{reason:string}>=[];let resolved=0,recordsUpdated=0;const unique=new Map<string,Item>();for(const i of items){if(!index.ids.has(normalizeStudentNumberKey(i.studentNumber)))throw bad(`${i.studentNumber} is not in this school year's masterlist.`);const k=key(i.originalStudentId,i.originalName),prior=unique.get(k);if(prior&&normalizeStudentNumberKey(prior.studentNumber)!==normalizeStudentNumberKey(i.studentNumber))throw bad("Conflicting targets for the same original ID and name.");if(prior){skipped.push({...i,reason:"Duplicate identity in this batch."});continue;}unique.set(k,i);}for(const item of unique.values()){const r=await reassignStudentAttendanceWithClient(client,{schoolYearId,...item},{index,requireSource:true});if(!r.recordsUpdated){skipped.push({...item,reason:"No matching saved records."});continue;}await storeReview(client,schoolYearId,item,"confirmed",r.studentNumber,null,actor);resolved++;recordsUpdated+=r.recordsUpdated;for(const id of r.studentIds)studentIds.add(id);}onStep?.("Assignments and review decisions processed");if(studentIds.size){await syncAbsencesForStudents(client,[...studentIds],schoolYearId,true,true);}onStep?.("Absence changes synchronized");if(studentIds.size){await processAttendanceChangeWithClient(client,{schoolYearIds:[schoolYearId],studentIds:[...studentIds],reason:"discrepancy_resolution"});}onStep?.("Derived attendance results refreshed");return {resolved,skipped,recordsUpdated};}
export async function resolveAttendanceDiscrepancies(schoolYearId:string,items:Item[],actor?:string,onStep?:(message:string)=>void){return withTransaction(async client=>{await lockAttendanceAbsenceSync(client);await assertMasterlistReassignmentReady(client,schoolYearId);const index=await loadMasterlist(client,schoolYearId);onStep?.("Masterlist loaded");return apply(client,schoolYearId,items,index,actor,onStep);});}
export async function resolveRecommended(f:Filters,dryRun:boolean,actor?:string,approved?:Item[],onStep?:(message:string)=>void){return withTransaction(async client=>{await lockAttendanceAbsenceSync(client);await assertMasterlistReassignmentReady(client,f.schoolYearId);const index=await loadMasterlist(client,f.schoolYearId);onStep?.("Masterlist loaded");const plan=filtered((await collect(client,f.schoolYearId,index)).groups,{...f,status:"open"}).filter(eligible).map(g=>({originalStudentId:g.original.studentId,originalName:g.original.name,studentNumber:g.recommendedStudentNumber!,recordCount:g.recordCount}));onStep?.("Eligible recommendations identified");if(dryRun)return {plan,remaining:plan.length};if(approved){const byKey=new Map(plan.map(p=>[key(p.originalStudentId,p.originalName),p]));const valid:Item[]=[],skipped:Array<Item&{reason:string}>=[];for(const item of approved){const current=byKey.get(key(item.originalStudentId,item.originalName));if(current?.studentNumber===item.studentNumber)valid.push(item);else skipped.push({...item,reason:"Recommendation changed or is no longer eligible."});}const result=await apply(client,f.schoolYearId,valid,index,actor);return {...result,skipped:[...result.skipped,...skipped],remaining:0};}const result=await apply(client,f.schoolYearId,plan.slice(0,200),index,actor);return {...result,remaining:Math.max(0,plan.length-200)};});}
export async function reviewDiscrepancy(schoolYearId:string,item:Omit<Item,"studentNumber">,decision:"confirmed"|"ignored"|"reopen",note:string,actor?:string,onStep?:(message:string)=>void){return withTransaction(async client=>{await lockAttendanceAbsenceSync(client);await assertMasterlistReassignmentReady(client,schoolYearId);if(decision==="reopen"){
    // Reopen review without undoing the established student identity. Preserve
    // the reconciled target so a later masterlist refresh cannot undo it.
    for(const table of ["attendance_records","manual_attendance_records"]){
      const rows=(await client.query<{id:string;original_name:string}>(`SELECT a.id,COALESCE(a.masterlist_original->>'name',a.name) AS original_name FROM ${table} a WHERE a.school_year_id=$1 AND public.masterlist_student_number_key(COALESCE(a.masterlist_original->>'studentId',a.student_id))=public.masterlist_student_number_key($2) AND a.masterlist_original->>'reconciledStudentNumber' IS NOT NULL ${table==="attendance_records"?`AND ${getAttendanceRecordVisibilitySql("a")}`:""} FOR UPDATE OF a`,[schoolYearId,item.originalStudentId])).rows.filter(r=>normalizeNameKey(r.original_name)===normalizeNameKey(item.originalName));
      await client.query(`UPDATE ${table} SET masterlist_original=jsonb_set(masterlist_original,'{discrepancyReopened}','true'::jsonb),updated_at=now() WHERE id=ANY($1::uuid[])`,[rows.map(r=>r.id)]);onStep?.(table==="attendance_records"?"Imported records checked":"Manual records checked");
    }
    await client.query("DELETE FROM attendance_discrepancy_reviews WHERE school_year_id=$1 AND original_student_key=$2 AND original_name_key=$3",[schoolYearId,normalizeStudentNumberKey(item.originalStudentId),normalizeNameKey(item.originalName)]);onStep?.("Review decision removed");return {ok:true};}const index=await loadMasterlist(client,schoolYearId);onStep?.("Masterlist loaded");const group=(await collect(client,schoolYearId,index)).groups.find(g=>g.key===key(item.originalStudentId,item.originalName));if(!group)throw bad("No matching saved discrepancy.");if(!index.rows.length)throw bad("No masterlist is available for this term.");onStep?.("Saved discrepancy verified");if(decision==="ignored"){if(note.trim().length<3)throw bad("An ignore note of at least 3 characters is required.");await storeReview(client,schoolYearId,item,decision,null,note.trim(),actor);onStep?.("Ignore decision recorded");return {ok:true};}if(group.issues.includes("INCONSISTENT_ASSIGNMENT"))throw bad("Choose a student for this inconsistent assignment.");return apply(client,schoolYearId,[{...item,studentNumber:group.current.studentId}],index,actor,onStep);});}
export async function scanAttendanceDiscrepancyFiles(files:UploadedAttendanceFile[],college:string,schoolYearId:string,onStep?:(message:string)=>void){
  const client=await pool.connect();
  const index=await (async()=>{try{await assertMasterlistReassignmentReady(client,schoolYearId);return await loadMasterlist(client,schoolYearId);}finally{client.release();}})();
  const partial=await buildPartialNameIndex(index);
  onStep?.("Masterlist loaded");
  const previews=await previewAttendanceFiles(files,college,undefined,true,schoolYearId,true,new Map([[schoolYearId,index]]),onStep);
    const idNames=new Map<string,Map<string,Set<string>>>(),nameIds=new Map<string,Set<string>>(),assignments=new Map<string,Map<string,number>>();
    for(const p of previews){for(const r of p.rows){
      const original=r.masterlist_original??r,id=normalizeStudentNumberKey(original.studentId),name=normalizeNameKey(original.name),target=normalizeStudentNumberKey(r.studentId),group=key(original.studentId,original.name);
      const names=idNames.get(id)??new Map<string,Set<string>>(),targets=names.get(name)??new Set<string>();if(index.ids.has(target)&&r.masterlist_status!=="unmatched")targets.add(target);names.set(name,targets);idNames.set(id,names);
      const ids=nameIds.get(name)??new Set<string>();ids.add(id);nameIds.set(name,ids);
      const counts=assignments.get(group)??new Map<string,number>();counts.set(target,(counts.get(target)??0)+1);assignments.set(group,counts);
    } onStep?.("Workbook identities indexed"); }
    return previews.map(p=>{const result={fileName:p.fileName,previewError:p.previewError,schoolYearId,rows:p.rows.flatMap(r=>{
      const original:Profile=r.masterlist_original??r,current:Profile=r,extra:Issue[]=[];
      const names=idNames.get(normalizeStudentNumberKey(original.studentId));
      if(names&&names.size>=2&&(!index.rows.length||hasDistinctResolvedNames(names)))extra.push("SHARED_ID_MULTIPLE_NAMES");
      if(!index.rows.length&&(nameIds.get(normalizeNameKey(original.name))?.size??0)>1)extra.push("SHARED_NAME_MULTIPLE_IDS");
      const d=detect(index,original,current,[r.masterlist_status??null],assignments.get(key(original.studentId,original.name))??new Map(),extra,partial);
      if(!d.issues.length)return [];
      return [{rowNumber:r.rowNumber,original,current,masterlist_status:r.masterlist_status,...d,suggestions:suggestions(index,original,d,partial)}];
    })};onStep?.("Workbook discrepancies identified");return result;});
}
