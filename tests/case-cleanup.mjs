import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
const data = new Map();
const sessions = {
  OLD:{id:"OLD",createdAt:"2026-08-01T00:00:00Z"},
  CURRENT:{id:"CURRENT",createdAt:"2026-11-01T00:00:00Z"},
  PENDING:{id:"PENDING",createdAt:"2026-09-01T00:00:00Z"},
  UNKNOWN:{id:"UNKNOWN",createdAt:"2026-10-01T00:00:00Z"},
  EMPTY:{id:"EMPTY",createdAt:"2026-07-01T00:00:00Z"},
  LEGACY:{id:"LEGACY",createdAt:"2026-06-01T00:00:00Z"}
};
data.set("electronic-board-camera-case-session-map-v1",JSON.stringify(sessions));
data.set("electronic-board-camera-sampling-name-history-v2",JSON.stringify({OLD:["壁"],CURRENT:["天井"]}));
data.set("electronic-board-camera-board-form-v2:OLD","board");
const localStorage = {
  getItem:k=>data.has(k)?data.get(k):null,
  setItem:(k,v)=>data.set(k,String(v)),
  removeItem:k=>data.delete(k)
};
const photos = [
  {id:"1",caseId:"OLD",createdAt:"2026-08-01T10:00:00Z",imageFormat:"blob-v1",completedBytes:3,originalBytes:0,completedRevision:1,completedVerifiedRevision:1,originalRequired:false,completedUploadStatus:"uploaded",completedItemId:"verified-1"},
  {id:"2",caseId:"CURRENT",originalRequired:false,completedUploadStatus:"uploaded",completedItemId:"verified-2"},
  {id:"3",caseId:"PENDING",originalRequired:false,completedUploadStatus:"pending"},
  {id:"4",caseId:"UNKNOWN",originalRequired:true,originalUploadStatus:"uploaded",originalItemId:"",completedUploadStatus:"uploaded",completedItemId:"4"},
  {id:"legacy",subject:"OLD",legacyStorage:true,originalRequired:false,completedUploadStatus:"uploaded",completedItemId:"legacy"},
  {id:"legacy-case",caseId:"LEGACY",legacyStorage:true,originalRequired:true,originalUploadStatus:"pending",completedUploadStatus:"pending"}
];
const blobRows = [
  {key:"1:completed",id:"1",caseId:"OLD",variant:"completed",bytes:3,validBlob:true},
  {key:"2:completed",id:"2",caseId:"CURRENT",variant:"completed",bytes:4,validBlob:true},
  {key:"3:completed",id:"3",caseId:"PENDING",variant:"completed",bytes:4,validBlob:true},
  {key:"4:completed",id:"4",caseId:"UNKNOWN",variant:"completed",bytes:4,validBlob:true}
];
let locked=false, busy=false, fail=false, deleted=[];
const sync = {
  getLiveState:()=>"",
  beginLocalCleanup:()=>{
    if(busy||locked)return null;
    locked=true;return()=>{locked=false};
  }
};
const deleteOptions=[];
const PhotoState = {deleteMany:async(targets,options)=>{
  deleteOptions.push(options);
  const failed=[];
  for(const p of targets){
    if(fail && p.id==="1"){failed.push({photo:p,error:new Error("storage")});continue;}
    deleted.push(p.id);
    photos.splice(photos.indexOf(p),1);
  }
  return {ok:failed.length===0,failed};
}};
const mockEl={addEventListener(){},classList:{add(){},remove(){}},replaceChildren(){},appendChild(){},set textContent(v){},get textContent(){return""}};
const context={window:{},document:{getElementById:()=>mockEl},localStorage,PhotoStore:{getAllPhotos:async()=>photos.slice(),inspectBlobInventory:async()=>blobRows.slice()},PhotoState,PhotoOneDriveSync:sync,CaseSession:{getCurrentSession:()=>({id:"CURRENT"})},AppDialog:{confirm:async()=>true},console};
vm.runInNewContext(readFileSync(new URL("../js/case-cleanup.js",import.meta.url),"utf8"),context);
const api=context.window.CaseCleanup;
let list=await api.inspectCandidates();
const by=id=>list.find(x=>x.id===id);
assert.equal(by("OLD").canDelete,true);
assert.equal(by("LEGACY").canDelete,true,"紐付け確定済み旧形式写真は明示的整理の候補");
assert.equal(by("LEGACY").legacyCount,1);
assert.equal(by("LEGACY").photos.length,1);
assert.equal(by("EMPTY").canDelete,true);
for(const id of ["CURRENT","PENDING","UNKNOWN"])assert.equal(by(id).canDelete,false,id);
assert.equal(by("OLD").photos.length,1);
assert.equal(by("OLD").bytes,3);
blobRows.push({key:"orphan:completed",id:"orphan",caseId:"EMPTY",variant:"completed",bytes:8,validBlob:true});
list=await api.inspectCandidates();
assert.equal(list.find(x=>x.id==="EMPTY").canDelete,false,"orphan Blob must block cleanup");
blobRows.pop();
list=await api.inspectCandidates();
blobRows[0].caseId="WRONG";
list=await api.inspectCandidates();
assert.equal(list.find(x=>x.id==="OLD").canDelete,false,"Blob caseId mismatch must block cleanup");
blobRows[0].caseId="OLD";
list=await api.inspectCandidates();
assert.equal(list.find(x=>x.id==="OLD").canDelete,true);
assert.ok(!list.some(x=>x.id==="legacy"),"caseIdのない旧写真は件名推測で削除しない");
busy=true;await assert.rejects(api.deleteOne("OLD"));busy=false;
assert.equal(photos.length,6);
fail=true;await assert.rejects(api.deleteOne("OLD"));fail=false;
assert.ok(data.has("electronic-board-camera-board-form-v2:OLD"));
assert.ok(JSON.parse(data.get("electronic-board-camera-case-session-map-v1")).OLD);
await api.deleteOne("LEGACY");
assert.equal(JSON.parse(data.get("electronic-board-camera-case-session-map-v1")).LEGACY,undefined);
assert.ok(!photos.some(p=>p.id==="legacy-case"));
assert.equal(deleteOptions.at(-1).allowLegacyCaseCleanup,true,"案件整理だけ旧形式削除を明示許可");
assert.ok(!deleted.includes("legacy"),"紐付かない旧写真を残す");
await api.deleteOne("OLD");
assert.equal(locked,false);
assert.deepEqual(deleted,["legacy-case","1"]);
assert.ok(!photos.some(p=>p.id==="1"));
assert.ok(!JSON.parse(data.get("electronic-board-camera-case-session-map-v1")).OLD);
assert.ok(!data.has("electronic-board-camera-board-form-v2:OLD"));
assert.ok(!JSON.parse(data.get("electronic-board-camera-sampling-name-history-v2")).OLD);
assert.ok(JSON.parse(data.get("electronic-board-camera-sampling-name-history-v2")).CURRENT);
list=await api.inspectCandidates();
assert.ok(!list.some(x=>x.id==="OLD"));
assert.ok(!deleted.includes("legacy"));
console.log("Case cleanup guards, manual confirmed legacy deletion, local metadata PASS");