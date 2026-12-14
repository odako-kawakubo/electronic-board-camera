import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const meta = new Map([
  ["a", { id:"a", caseId:"A", imageFormat:"blob-v1", fileName:"a.jpg", completedRevision:1, createdAt:"2026-12-01" }],
  ["b", { id:"b", caseId:"B", imageFormat:"blob-v1", fileName:"b.jpg", completedRevision:1, createdAt:"2026-12-02" }]
]);
const bytes = new Map([["a",new Blob(["a"])],["b",new Blob(["b"])]]);
const fetched = [];
const revoked = [];
let failSave = false, failReadOnce = false, serial = 0, active = "A";
const PhotoStore = {
  getAllPhotos: async()=>[...meta.values()].map(x=>({...x})),
  getPhoto: async(id)=>{if(failReadOnce){failReadOnce=false;throw Error("UI read failed");}return meta.has(id)?{...meta.get(id)}:null;},
  getPhotoBlob: async(id,variant)=>{ fetched.push(id+":"+variant); return bytes.get(id)||null; },
  savePhoto: async(photo)=>{
    if(failSave){failSave=false;return {ok:false,errorMessage:"quota"};}
    const existing=meta.get(photo.id)||{};
    meta.set(photo.id,{...existing,...photo, imageFormat:"blob-v1", dataUrl:undefined, baseDataUrl:undefined});
    if(String(photo.dataUrl||"").startsWith("data:"))bytes.set(photo.id,new Blob([photo.dataUrl]));
    return {ok:true};
  },
  patchSyncState: async(id,patch)=>{meta.set(id,{...meta.get(id),...patch});return {ok:true,syncState:patch};},
  deletePhoto: async(id)=>{meta.delete(id);bytes.delete(id);}
};
const sandbox = {
  window: {
    CaseSession:{getCurrentSession:()=>({id:active})},
  },
  PhotoStore,
  Blob,
  URL:{
    createObjectURL:()=> "blob:mock-" + (++serial),
    revokeObjectURL:(url)=>{revoked.push(url);}
  },
  console,
  Date,
};
vm.runInNewContext(readFileSync(new URL("../js/photo-state.js", import.meta.url),"utf8"),sandbox);
const state=sandbox.window.PhotoState;
const events=[];
state.subscribe(event=>events.push(event));
await state.reload();
assert.equal(state.items.length,2,"全案件のメタ情報を持つ");
assert.deepEqual(fetched,["a:completed"],"現在案件の画像だけBlob取得");
assert.match(state.items[0].dataUrl,/^blob:mock/);
assert.equal(state.items[1].dataUrl,undefined,"別案件画像を保持しない");
active="B";
await state.loadCaseImages("B");
assert.equal(state.items[0].dataUrl,undefined);
assert.match(state.items[1].dataUrl,/^blob:mock/);
assert.ok(revoked.includes("blob:mock-1"),"案件切り替え時にObjectURLを解放");
failReadOnce=true;
const fresh=await state.addNew({id:"new",caseId:"B",fileName:"new.jpg",createdAt:"2026-12-14"});
assert.equal(fresh.ok,true,"IndexedDB保存済みなら画面読込エラーでも保存成功");
assert.equal(fresh.uiPending,true,"表示復旧中であることを知らせる");
assert.ok(events.some(event=>event.photoId==="new" && event.persisted===true),
  "画面復元に失敗してもOneDrive同期へ永続保存を通知する");
assert.equal(meta.has("new"),true,"保存データは残る");
assert.ok(state.items.some(p=>p.id==="new"),"再読み込みで写真を復元");
const before=state.items[1].fileName;
failSave=true;
const failed=await state.update(state.items[1],draft=>{
  draft.fileName="edited.jpg";
  draft.dataUrl="data:image/jpeg;base64,QQ==";
});
assert.equal(failed.ok,false);
assert.equal(state.items[1].fileName,before,"保存失敗時にメタ情報を変更しない");
const edited=await state.update(state.items[1],draft=>{
  draft.fileName="edited.jpg";
  draft.dataUrl="data:image/jpeg;base64,QQ==";
});
assert.equal(edited.ok,true);
assert.equal(state.items[1].fileName,"edited.jpg");
assert.match(state.items[1].dataUrl,/^blob:mock/);
assert.ok(revoked.includes("blob:mock-2"),"編集後に古いURLを解放");
await state.loadCaseImages("A");
assert.equal(state.items[1].dataUrl,undefined,"前案件の参照を解放");
const removed=await state.deleteMany([state.items[0]]);
assert.equal(removed.ok,true);
assert.equal(meta.has("a"),false);
meta.set("legacy", { id:"legacy", caseId:"OLD", legacyStorage:true, createdAt:"2026-01-01" });
await state.reload();
const legacy=state.items.find(p=>p.id==="legacy");
const ordinaryDelete=await state.deleteMany([legacy]);
assert.equal(ordinaryDelete.ok,false,"通常の写真削除では旧形式を拒否");
assert.equal(meta.has("legacy"),true);
const manualCleanup=await state.deleteMany([legacy], {allowLegacyCaseCleanup:true});
assert.equal(manualCleanup.ok,true,"明示的な案件整理では旧形式を削除");
assert.equal(meta.has("legacy"),false);
console.log("PhotoState case-scoped Blob URLs, editing rollback, cleanup PASS");
