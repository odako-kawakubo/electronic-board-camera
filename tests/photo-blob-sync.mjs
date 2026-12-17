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
let failUploadBeforeSaveOnce=false, failRemoteLookupOnce=false;
const extraStates=new Map();
const remote=new Map();
const PhotoStore={
  getPhotosByCaseId:async()=>[{...state}, ...[...extraStates.values()].map(photo=>({...photo}))],
  getPhotoBlobEntry:async(id,variant)=>({blob:new Blob([variant]),revision:Number(state[variant+"Revision"])}),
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
    if(failUploadBeforeSaveOnce){failUploadBeforeSaveOnce=false;throw new Error("network lost before upload");}
    const item={driveId:"D",itemId:"item-"+uploadCount,parentId:folder.itemId,
      name,file:true,blob,webUrl:"https://example.invalid"};
    remote.set(item.itemId,item);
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
  file:true,blob:new Blob(["different bytes"]),webUrl:"https://example.invalid"});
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
assert.equal(state.completedRevision,4);
console.log("Blob OneDrive upload, offline-first receipt recovery, remote byte matching, missing/mismatched file, revision guard PASS");
