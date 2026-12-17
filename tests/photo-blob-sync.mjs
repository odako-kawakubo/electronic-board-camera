import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
const base = {
  id:"p1", caseId:"CASE", fileName:"completed.jpg", originalFileName:"original.jpg",
  originalRequired:true, originalUploadStatus:"pending", completedUploadStatus:"pending",
  originalRevision:1, completedRevision:1, originalVerifiedRevision:0, completedVerifiedRevision:0,
  originalItemId:"", completedItemId:"", oneDriveDriveId:"", originalPendingFileName:"",
  completedPendingFileName:"", originalPendingItemId:"",completedPendingItemId:""
};
let state={...base};
let uploadCount=0, released=0, failReceipt=false, mutateOnUpload=false;
let failUploadBeforeSaveOnce=false, failRemoteLookupOnce=false, simulateConflictOnce=false;
let includePrimary=true;
let pauseNextUpload=false, uploadGateStarted=null, uploadGateRelease=null;
const extraStates=new Map();
const remote=new Map();
const PhotoStore={
  getPhotosByCaseId:async()=>[...(includePrimary?[{...state}]:[]), ...[...extraStates.values()].map(photo=>({...photo}))],
  getPhotoBlobEntry:async(id,variant)=>{
    const photo=id===state.id?state:extraStates.get(id);
    return {blob:new Blob([variant]),revision:Number(photo?.[variant+"Revision"]||0)};
  },
  releaseOriginalIfUploaded:async()=>{released++;return true;}
};
const PhotoState={
  patchSyncById:async(id,patch,{expected}={})=>{
    const record=id===state.id ? state : extraStates.get(id);
    if(!record)return {ok:false,errorMessage:"unknown photo"};
    if(expected && record[expected.variant+"Revision"]!==expected.revision)
      return {ok:false,errorMessage:"revision mismatch"};
    if(failReceipt && ("completedPendingItemId" in patch)){
      failReceipt=false;return {ok:false,errorMessage:"storage error after upload"};
    }
    const next={...record,...patch};
    if(id===state.id)state=next;else extraStates.set(id,next);
    return {ok:true,syncState:{...next}};
  },
  patchById:async(id,patch)=>{
    if(id===state.id)state={...state,...patch};
    else extraStates.set(id,{...extraStates.get(id),...patch});
    return {ok:true};
  },
  subscribe:()=>()=>{}
};
const client={
  listDriveChildren:async(folder)=>[...remote.values()].filter(item=>item.parentId===folder.itemId),
  findChildFile:async(folder,name)=>{
    if(failRemoteLookupOnce){failRemoteLookupOnce=false;throw new Error("network interrupted while reconciling");}
    return [...remote.values()].find(item=>item.parentId===folder.itemId && item.name===name)||null;
  },
  downloadDriveFile:async(item)=>remote.get(item.itemId)?.blob||null,
  uploadDriveFile:async(folder,name,blob)=>{
    assert.ok(blob instanceof Blob);
    uploadCount++;
    if(pauseNextUpload){
      pauseNextUpload=false;
      uploadGateStarted?.();
      await new Promise(resolve=>{uploadGateRelease=resolve;});
    }
    if(failUploadBeforeSaveOnce){failUploadBeforeSaveOnce=false;throw new Error("network lost before upload");}
    const item={driveId:"D",itemId:"item-"+uploadCount,parentId:folder.itemId,
      name,file:true,blob,webUrl:"https://example.invalid"};
    remote.set(item.itemId,item);
    if(simulateConflictOnce){simulateConflictOnce=false;const e=new Error("network response reported conflict");e.status=409;throw e;}
    if(mutateOnUpload && name.includes("completed")){
      state={...state,completedRevision:state.completedRevision+1,completedUploadStatus:"pending",
        completedPendingFileName:"",completedPendingItemId:"",completedVerifiedRevision:0};
    }
    return item;
  },
  getDriveItem:async(ref)=>remote.get(ref.itemId)||null
};
const sandbox={
  window:{dispatchEvent(){},setTimeout(){},addEventListener(){}},
  document:{addEventListener(){}},
  navigator:{onLine:true},
  CustomEvent:class {constructor(name,options){this.type=name;this.detail=options?.detail;}},
  PhotoStore,PhotoState,OneDriveClient:client,
  OneDriveConnection:{getState:()=>({connected:true}),subscribe:()=>()=>{}},
  CaseSession:{
    getCurrentSession:()=>({id:"CASE",kind:"temporary"}),
    getSessionById:()=>({id:"CASE",kind:"temporary"}),
    ensureTemporarySessionFolder:async()=>({driveId:"D",itemId:"F",originalFolder:{driveId:"D",itemId:"O"}}),
    subscribe:()=>()=>{}
  },
  Blob,console,Date,Map
};
vm.runInNewContext(readFileSync(new URL("../js/photo-onedrive-sync.js",import.meta.url),"utf8"),sandbox);
const api=sandbox.window.PhotoOneDriveSync;
const first=await api.syncCaseNow("CASE");
assert.equal(first.ok,true);
assert.equal(first.uploaded,2);
assert.equal(uploadCount,2);
assert.equal(state.originalUploadStatus,"uploaded");
assert.equal(state.completedUploadStatus,"uploaded");
for (const field of ["uploadStatus", "uploadedAt", "oneDriveItemId"]) {
  assert.equal(Object.hasOwn(state, field), false, field+" should not be written by OneDrive sync");
}
assert.equal(state.originalVerifiedRevision,1);
assert.equal(state.completedVerifiedRevision,1);
assert.equal(released,1);
const again=await api.syncCaseNow("CASE");
assert.equal(again.uploaded,0);
assert.equal(uploadCount,2,"already uploaded revisions are not sent again");
state={...state,completedRevision:2,completedVerifiedRevision:0,completedUploadStatus:"pending",
  completedPendingFileName:"",completedPendingItemId:"",fileName:"completed-v2.jpg"};
failReceipt=true;
const uncertain=await api.syncCaseNow("CASE");
assert.equal(uncertain.ok,false);
assert.equal(uploadCount,3);
assert.ok(state.completedPendingFileName,"pending remote name persisted before uploading");
assert.equal(state.completedPendingItemId,"");
failRemoteLookupOnce=true;
const unverified=await api.syncCaseNow("CASE");
assert.equal(unverified.ok,false,"network failure during remote verification must keep photo pending");
assert.equal(uploadCount,3,"no duplicate upload after verification failure");
assert.equal(state.completedPendingFileName,"completed-v2.jpg","receipt must survive network failure");
const retried=await api.syncCaseNow("CASE");
assert.equal(retried.ok,true,"matching remote bytes should recover a lost receipt");
assert.equal(retried.uploaded,1);
assert.equal(uploadCount,3,"confirmed existing photo must not upload again");
assert.equal(state.completedUploadStatus,"uploaded");
assert.equal(state.completedPendingFileName,"");
state={...state,completedRevision:3,completedVerifiedRevision:0,completedUploadStatus:"pending",
  completedPendingFileName:"",completedPendingItemId:"",fileName:"completed-v3.jpg"};
failUploadBeforeSaveOnce=true;
const missingRemote=await api.syncCaseNow("CASE");
assert.equal(missingRemote.ok,false);
assert.equal(state.completedPendingFileName,"completed-v3.jpg");
const beforeRetry=uploadCount;
const resent=await api.syncCaseNow("CASE");
assert.equal(resent.ok,true,"confirmed absent remote must be retried");
assert.equal(resent.uploaded,1);
assert.equal(uploadCount,beforeRetry+1);
assert.equal(state.completedUploadStatus,"uploaded");
state={...state,completedRevision:4,completedVerifiedRevision:0,completedUploadStatus:"pending",
  completedPendingFileName:"completed-v4.jpg",completedPendingItemId:"",fileName:"completed-v4.jpg"};
remote.set("other",{driveId:"D",itemId:"other",parentId:"F",name:"completed-v4.jpg",
  file:true,blob:new Blob(["otherimg!"]),webUrl:"https://example.invalid"});
const beforeCollision=uploadCount;
const collision=await api.syncCaseNow("CASE");
assert.equal(collision.ok,false,"different remote file must not be marked as uploaded");
assert.equal(uploadCount,beforeCollision,"a remote name collision must never overwrite");
assert.equal(state.completedPendingFileName,"completed-v4.jpg","keep evidence for later recovery");
remote.delete("other");
const afterCollision=await api.syncCaseNow("CASE");
assert.equal(afterCollision.ok,true,"missing previously conflicting file can safely be retried");
assert.equal(uploadCount,beforeCollision+1);
state={...state,completedRevision:5,completedVerifiedRevision:0,completedUploadStatus:"pending",
  completedPendingFileName:"",completedPendingItemId:"",fileName:"completed-v5.jpg"};
mutateOnUpload=true;
const editedDuring=await api.syncCaseNow("CASE");
assert.equal(editedDuring.ok,false);
assert.equal(state.completedUploadStatus,"pending","old upload cannot complete newly edited revision");
assert.equal(state.completedRevision,6);

// A 409 can mean that the same upload actually reached OneDrive before the response was lost.
mutateOnUpload=false;
includePrimary=false;
const conflictPhoto={...base,id:"conflict",createdAt:"2026-12-17T09:00:00Z",fileName:"race.jpg",
  originalRequired:false,originalUploadStatus:"not-applicable",completedRevision:1};
extraStates.set(conflictPhoto.id,conflictPhoto);
simulateConflictOnce=true;
const raced=await api.syncCaseNow("CASE");
assert.equal(raced.ok,true,"409 with matching bytes is a completed transfer, not a duplicate");
assert.equal(extraStates.get("conflict").completedUploadStatus,"uploaded");
assert.equal(extraStates.get("conflict").completedPendingFileName,"");
extraStates.clear();

// Two photos in one batch: first fails on interrupted connection while second uploads.
// On the next pass only the first photo is retried, and no completed photo is duplicated.
const firstPhoto={...base,id:"first",createdAt:"2026-12-17T10:00:00Z",fileName:"first.jpg",
  originalRequired:false,originalUploadStatus:"not-applicable",completedRevision:1};
const secondPhoto={...base,id:"second",createdAt:"2026-12-17T10:00:01Z",fileName:"second.jpg",
  originalRequired:false,originalUploadStatus:"not-applicable",completedRevision:1};
extraStates.set(firstPhoto.id,firstPhoto);
extraStates.set(secondPhoto.id,secondPhoto);
failUploadBeforeSaveOnce=true;
const partial=await api.syncCaseNow("CASE");
assert.equal(partial.ok,false,"partial failure must not be reported as all sent");
assert.equal(partial.failed,1);
assert.equal(extraStates.get("first").completedUploadStatus,"pending");
assert.equal(extraStates.get("second").completedUploadStatus,"uploaded");
const beforeRecover=uploadCount;
const recovered=await api.syncCaseNow("CASE");
assert.equal(recovered.ok,true);
assert.equal(recovered.uploaded,1,"only previously failed first photo should be uploaded");
assert.equal(uploadCount,beforeRecover+1,"second photo must not be resent");
assert.equal(extraStates.get("first").completedUploadStatus,"uploaded");
assert.equal(extraStates.get("second").completedUploadStatus,"uploaded");
// Manual retry must not touch unselected photos or count original/completed twice.
extraStates.clear();
const target={...base,id:"selected",createdAt:"2026-12-17T11:00:00Z",fileName:"selected.jpg",
  originalRequired:false,originalUploadStatus:"not-applicable",completedRevision:1};
const untouched={...base,id:"not-selected",createdAt:"2026-12-17T11:00:01Z",fileName:"not-selected.jpg",
  originalRequired:false,originalUploadStatus:"not-applicable",completedRevision:1};
extraStates.set(target.id,target);
extraStates.set(untouched.id,untouched);
const beforeSelected=uploadCount;
const selected=await api.syncSelectedPhotos("CASE",["selected"]);
assert.equal(selected.ok,true);
assert.equal(selected.succeededPhotos,1);
assert.equal(selected.failedPhotos,0);
assert.equal(selected.details.length,1);
assert.equal(selected.details[0].photoId,"selected");
assert.equal(uploadCount,beforeSelected+1);
assert.equal(extraStates.get("not-selected").completedUploadStatus,"pending");
const noop=await api.syncSelectedPhotos("CASE",["selected"]);
assert.equal(noop.succeededPhotos,1,"verified already-sent photo counts as success");
assert.equal(noop.uploaded,0);
assert.equal(uploadCount,beforeSelected+1,"manual repeat must not duplicate upload");
failUploadBeforeSaveOnce=true;
const failedSelected=await api.syncSelectedPhotos("CASE",["not-selected"]);
assert.equal(failedSelected.ok,false);
assert.equal(failedSelected.failedPhotos,1);
assert.ok(failedSelected.details[0].error);
const recoveredSelected=await api.syncSelectedPhotos("CASE",["not-selected"]);
assert.equal(recoveredSelected.ok,true,"selected failed photo can recover safely");
assert.equal(recoveredSelected.succeededPhotos,1);
assert.equal(extraStates.get("not-selected").completedUploadStatus,"uploaded");

// A manual retry requested while an automatic pass is active must wait for its
// actual selected-photo result, not resolve early as "already-running".
const delayed={...base,id:"delayed",createdAt:"2026-12-17T12:00:00Z",fileName:"delayed.jpg",
  originalRequired:false,originalUploadStatus:"not-applicable",completedRevision:1};
extraStates.set(delayed.id,delayed);
pauseNextUpload=true;
const gateStarted=new Promise(resolve=>{uploadGateStarted=resolve;});
const beforeGate=uploadCount;
const automatic=api.syncCaseNow("CASE");
await gateStarted;
let manualResolved=false;
const manual=api.syncSelectedPhotos("CASE",["delayed"]).then(result=>{manualResolved=true;return result;});
await Promise.resolve();
assert.equal(manualResolved,false,"manual selected retry must wait while auto upload is pending");
uploadGateRelease();
await automatic;
const manualAfterAuto=await manual;
assert.equal(manualAfterAuto.ok,true);
assert.equal(manualAfterAuto.succeededPhotos,1);
assert.equal(manualAfterAuto.uploaded,0,"automatic pass already verified the selected photo");
assert.equal(uploadCount,beforeGate+1,"manual retry must not double-upload while automatic transfer runs");

console.log("Blob OneDrive upload, selection-scoped manual retry, queued concurrency and revision guard PASS");
