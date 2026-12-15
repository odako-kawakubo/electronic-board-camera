import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const photos = new Map([
  ["old", {id:"old", caseId:"OLD", createdAt:"2026-10-01", imageFormat:"blob-v1", originalRequired:false,
    completedRevision:1, completedVerifiedRevision:1, completedUploadStatus:"uploaded", completedItemId:"sent-old"}],
  ["current", {id:"current", caseId:"CURRENT", createdAt:"2026-12-01", imageFormat:"blob-v1", originalRequired:false,
    completedRevision:1, completedVerifiedRevision:1, completedUploadStatus:"uploaded", completedItemId:"sent-current"}]
]);
const storage = new Map([
  ["electronic-board-camera-case-session-map-v1", JSON.stringify({
    OLD:{id:"OLD",createdAt:"2026-10-01"},CURRENT:{id:"CURRENT",createdAt:"2026-12-01"}
  })],
  ["electronic-board-camera-sampling-name-history-v2", "{}"]
]);
const store = {
  getAllPhotos: async () => [...photos.values()].map(photo => ({...photo})),
  getPhoto: async id => photos.has(id) ? {...photos.get(id)} : null,
  getPhotoBlob: async () => new Blob(["image"]),
  inspectBlobInventory: async () => [...photos.values()].map(photo => ({
    id:photo.id,caseId:photo.caseId,key:photo.id+":completed",variant:"completed",validBlob:true,bytes:5
  })),
  savePhoto: async photo => {
    photos.set(photo.id, {...photo,imageFormat:"blob-v1"});
    return {ok:true};
  },
  deletePhoto: async id => { photos.delete(id); }
};
const counter = {textContent:""};
let selectedRefreshes = 0;
const el = {
  addEventListener() {},
  classList:{add() {},remove() {}},
  replaceChildren() {},
  appendChild() {},
  set textContent(value) {},
  get textContent() {return "";}
};
const ctx = vm.createContext({
  Blob, Date, console, Map, Set,
  window:{CaseSession:{getCurrentSession:()=>({id:"CURRENT"})}},
  document:{getElementById:id=>id==="photoCount"?counter:el},
  photoCount:counter,
  updateSelectAllButton:()=>{selectedRefreshes++;},
  PhotoStore:store,
  CaseSession:{getCurrentSession:()=>({id:"CURRENT"})},
  PhotoOneDriveSync:{beginLocalCleanup:()=>()=>{},getLiveState:()=>""},
  localStorage:{
    getItem:k=>storage.get(k)??null,
    setItem:(k,v)=>storage.set(k,String(v)),
    removeItem:k=>storage.delete(k)
  },
  AppDialog:{confirm:async()=>true},
  URL:{createObjectURL:()=> "blob:mock",revokeObjectURL() {}}
});
function run(relative) {
  vm.runInContext(readFileSync(new URL(relative,import.meta.url),"utf8"),ctx,{filename:relative});
}
run("../js/photo-state.js");
ctx.PhotoState=ctx.window.PhotoState;
run("../js/photo-utils.js");
run("../js/case-cleanup.js");
const state=ctx.window.PhotoState;
await state.reload();
assert.equal(counter.textContent,"撮影済み\n2枚","初回読込で全案件数を表示");
await ctx.window.CaseCleanup.deleteOne("OLD");
assert.equal(photos.has("old"),false,"案件整理で端末保存から写真が削除される");
assert.equal(counter.textContent,"撮影済み\n1枚","案件削除後すぐ撮影画面左上が更新される");
assert.ok(!JSON.parse(storage.get("electronic-board-camera-case-session-map-v1")).OLD);
const created=await state.addNew({id:"new",caseId:"CURRENT",createdAt:"2026-12-15",fileName:"new.jpg"});
assert.equal(created.ok,true);
assert.equal(counter.textContent,"撮影済み\n2枚","写真追加後すぐ更新");
await state.reload();
assert.equal(counter.textContent,"撮影済み\n2枚","再読込後も一致");
const remove=await state.deleteMany(state.items.filter(item=>item.id==="new"));
assert.equal(remove.ok,true);
assert.equal(counter.textContent,"撮影済み\n1枚","通常削除後すぐ更新");
state.setManySelected(state.items,true);
assert.ok(selectedRefreshes>=5,"選択欄もPhotoState通知で再描画");
assert.equal(counter.textContent,"撮影済み\n1枚","選択時に枚数は変わらない");
console.log("Photo count follows PhotoState on case cleanup, add, reload and delete PASS");
