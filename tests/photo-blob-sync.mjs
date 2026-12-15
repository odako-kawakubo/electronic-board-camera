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
const remote=new Map();
const PhotoStore={
  getPhotosByCaseId:async()=>[{...state}],
  getPhotoBlobEntry:async(id,variant)=>({blob:new Blob([variant]),revision:Number(state[variant+"Revision"])}),
  releaseOriginalIfUploaded:async()=>{released++;return true;}
};
const PhotoState={
  patchSyncById:async(id,patch,{expected}={})=>{
    if(expected && state[expected.variant+"Revision"]!==expected.revision)
      return {ok:false,errorMessage:"revision mismatch"};
    if(failReceipt && ("completedPendingItemId" in patch)){
      failReceipt=false;return {ok:false,errorMessage:"storage error after upload"};
    }
    state={...state,...patch};
    return {ok:true,syncState:{...state}};
  },
  patchById:async(id,patch)=>{state={...state,...patch};return {ok:true};},
  subscribe:()=>()=>{}
};
const client={
  listDriveChildren:async()=>[],
  uploadDriveFile:async(folder,name,blob)=>{
    assert.ok(blob instanceof Blob);
    uploadCount++;
    const item={driveId:"D",itemId:"item-"+uploadCount,name,file:true,webUrl:"https://example.invalid"};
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
const retried=await api.syncCaseNow("CASE");
assert.equal(retried.ok,false);
assert.equal(uploadCount,3,"unknown upload outcome is not blindly sent again");
state={...state,completedRevision:3,completedVerifiedRevision:0,completedUploadStatus:"pending",
  completedPendingFileName:"",completedPendingItemId:"",fileName:"completed-v3.jpg"};
mutateOnUpload=true;
const editedDuring=await api.syncCaseNow("CASE");
assert.equal(editedDuring.ok,false);
assert.equal(state.completedUploadStatus,"pending","old upload cannot complete newly edited revision");
assert.equal(state.completedRevision,4);
console.log("Blob OneDrive upload, revision checks, pending receipt recovery safety PASS");
