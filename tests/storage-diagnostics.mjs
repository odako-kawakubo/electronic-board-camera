import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const elements = new Map();
for (const id of ["storageUsageText","storagePersistenceText","storageCapacityNotice"]) {
  elements.set(id,{textContent:"",innerHTML:"",style:{display:"none"}});
}
let usage=250,quota=100000;
const photos=[
  {id:"p",caseId:"C",imageFormat:"blob-v1",completedBytes:500,originalBytes:700},
  {id:"old",caseId:"OLD",legacyStorage:true}
];
const blobRows=[
  {key:"p:completed",id:"p",caseId:"C",variant:"completed",bytes:10,validBlob:true},
  {key:"p:original",id:"p",caseId:"C",variant:"original",bytes:20,validBlob:true},
  {key:"orphan:completed",id:"orphan",caseId:"C",variant:"completed",bytes:5,validBlob:true}
];
const context={
  window:{PhotoStore:null},
  document:{
    getElementById:id=>elements.get(id)||null,
    addEventListener:()=>{}
  },
  navigator:{storage:{
    persisted:async()=>true,
    estimate:async()=>({usage,quota})
  }},
  PhotoStore:{
    getAllPhotos:async()=>photos,
    inspectBlobInventory:async()=>blobRows
  },
  console
};
vm.runInNewContext(readFileSync(new URL("../js/storage-manager.js",import.meta.url),"utf8"),context);
await context.refreshStorageStatusUI(true,true);
const display=()=>elements.get("storageUsageText").innerHTML;
assert.match(display(),/写真：1枚 \/ 35 B（Blob実測）/);
assert.match(display(),/完成画像：1件 \/ 10 B/);
assert.match(display(),/元画像：1件 \/ 20 B/);
assert.match(display(),/孤立・所属不一致1件（5 B）/);
assert.equal(elements.get("storageCapacityNotice").style.display,"none");
usage=90000;
await context.refreshStorageStatusUI(true,true);
assert.notEqual(elements.get("storageCapacityNotice").style.display,"none");
assert.match(display(),/過去案件を整理してください/);
blobRows.pop();
usage=100;
await context.refreshStorageStatusUI(true,true);
assert.match(display(),/写真：1枚 \/ 30 B（Blob実測）/);
assert.equal(elements.get("storageCapacityNotice").style.display,"none");
console.log("Camera actual Blob byte metrics and low-capacity cleanup prompt PASS");
