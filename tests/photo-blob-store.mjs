import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

function memoryIndexedDB() {
  const stores=new Map();
  let version=0, failNextKey="";
  const db={
    objectStoreNames:{contains:name=>stores.has(name)},
    createObjectStore(name,{keyPath}){
      const store={keyPath,rows:new Map(),indexes:new Map()};
      stores.set(name,store);
      return schemaStore(store);
    },
    transaction(names,mode="readonly"){
      const selected=(Array.isArray(names)?names:[names]);
      const working=new Map(selected.map(name=>[name,new Map(stores.get(name).rows)]));
      let pending=0,ended=false,aborted=false,completeQueued=false;
      const tx={
        objectStore(name){
          if(!working.has(name))throw Error("Store not in transaction: "+name);
          const store=stores.get(name), rows=working.get(name);
          return {
            openCursor(){
              const entries=[...rows.values()];
              let pos=0;
              const req={result:null,error:null,onsuccess:null,onerror:null};
              pending++;
              const finish=()=>{pending--;finalize();};
              const drive=()=>queueMicrotask(()=>{
                if(aborted){finish();return;}
                const value=pos<entries.length?entries[pos++]:null;
                req.result=value===null?null:{value,continue:drive};
                req.onsuccess?.({target:req});
                if(value===null) finish();
              });
              drive();
              return req;
            },
            get(key){return request(()=>rows.get(key)||undefined);},
            getAll(){return request(()=>[...rows.values()]);},
            put(value){
              return request(()=>{
                const key=value[store.keyPath];
                if(failNextKey===key){failNextKey="";throw Error("QuotaExceededError simulated");}
                rows.set(key,value);return key;
              });
            },
            delete(key){return request(()=>{rows.delete(key);return undefined;});},
            index(field){return {
              getAll(range){return request(()=>[...rows.values()].filter(v=>v[field]===range.only));}
            };}
          };
        },
        abort(){
          if(ended||aborted)return;
          aborted=true;
          queueMicrotask(()=>{tx.onabort?.();});
        },
        oncomplete:null,onerror:null,onabort:null
      };
      function finalize(){
        if(completeQueued||ended||aborted)return;
        completeQueued=true;
        setTimeout(()=>{
          completeQueued=false;
          if(ended||aborted||pending)return;
          ended=true;
          if(mode==="readwrite")for(const [name,rows] of working)stores.get(name).rows=rows;
          tx.oncomplete?.();
        },0);
      }
      function request(operation){
        if(ended||aborted)throw Error("inactive transaction");
        pending++;
        const req={result:undefined,error:null,onsuccess:null,onerror:null};
        queueMicrotask(()=>{
          if(aborted){pending--;return;}
          try {
            req.result=operation();
            req.onsuccess?.({target:req});
          } catch(e) {
            req.error=e;
            req.onerror?.({target:req});
            tx.onerror?.({target:tx});
            tx.abort();
          } finally {
            pending--;
            if(!pending)finalize();
          }
        });
        return req;
      }
      return tx;
    }
  };
  function schemaStore(store){
    return {
      indexNames:{contains:name=>store.indexes.has(name)},
      createIndex(name,key){store.indexes.set(name,key);}
    };
  }
  const idb={
    open(name,nextVersion){
      const req={result:db,error:null,onupgradeneeded:null,onsuccess:null,onerror:null};
      queueMicrotask(()=>{
        if(nextVersion>version){
          version=nextVersion;
          req.onupgradeneeded?.({target:{
            result:db,
            transaction:{objectStore:name=>schemaStore(stores.get(name))}
          }});
        }
        req.onsuccess?.({target:req});
      });
      return req;
    }
  };
  return {idb,stores,setFail:key=>{failNextKey=key;}};
}
const fake=memoryIndexedDB();
const sandbox={window:{indexedDB:fake.idb},indexedDB:fake.idb,
  IDBKeyRange:{only:value=>({only:value})},Blob,atob,console,queueMicrotask,setTimeout};
vm.runInNewContext(readFileSync(new URL("../js/photo-store.js",import.meta.url),"utf8"),sandbox);
const api=sandbox.window.PhotoStore;
const initial={
  id:"p",caseId:"C",fileName:"photo.jpg",createdAt:"2026-12-11T00:00:00Z",
  dataUrl:"data:image/jpeg;base64,QUJD",baseDataUrl:"data:image/jpeg;base64,REVG",
  originalRequired:true,originalUploadStatus:"pending",completedUploadStatus:"pending"
};
assert.equal((await api.savePhoto(initial)).ok,true);
const record=await api.getPhoto("p");
assert.equal(record.imageFormat,"blob-v1");
assert.equal(record.dataUrl,undefined);
assert.equal(record.baseDataUrl,undefined);
assert.equal(record.completedBytes,3);
assert.equal(record.originalBytes,3);
assert.equal(record.completedRevision,1);
assert.equal(record.originalRevision,1);
assert.equal((await api.getPhotoBlob("p","completed")).size,3);
assert.equal((await api.getPhotoBlob("p","original")).size,3);
vm.runInNewContext(readFileSync(new URL("../js/photo-record.js",import.meta.url),"utf8"),sandbox);
const native=sandbox.window.PhotoRecord.create({
  caseSession:{id:"C",dateCode:"261214",branch:1,deviceName:"test",folderName:"test"},
  completedBlob:new Blob(["complete"],{type:"image/jpeg"}),
  originalBlob:new Blob(["original"],{type:"image/jpeg"}),
  fileName:"native.jpg"
});
assert.equal(native.originalRequired,true,"元画像Blobを送信必須として扱う");
for (const field of ["uploadStatus", "uploadedAt", "oneDriveItemId"]) {
  assert.equal(Object.hasOwn(native,field),false,field+" must not be initialized in new records");
}

assert.equal((await api.savePhoto(native)).ok,true);
assert.equal((await api.getPhotoBlob(native.id,"completed")).size,8);
assert.equal((await api.getPhotoBlob(native.id,"original")).size,8);
assert.equal((await api.getPhoto(native.id)).dataUrl,undefined,"Base64を永続化しない");

const inventory = await api.inspectBlobInventory();
assert.equal(inventory.length,4);
assert.equal(inventory.filter(entry=>entry.caseId==="C").reduce((sum,entry)=>sum+entry.bytes,0),22);
assert.ok(inventory.every(entry=>entry.validBlob));
assert.equal((await api.getPhotosByCaseId("C")).length,2);
assert.equal((await api.getPhotosByCaseId("other")).length,0);

// Prior releases may have written the aggregate fields to the existing sync row.
fake.stores.get("photoSync").rows.set("p", {
  ...fake.stores.get("photoSync").rows.get("p"),
  uploadStatus:"uploaded", uploadedAt:"2026-01-01", oneDriveItemId:"old-item"
});
const edited={...record,uploadStatus:"uploaded",uploadedAt:"2026-01-01",oneDriveItemId:"old-item",dataUrl:"data:image/jpeg;base64,R0hJ",fileName:"photo-edited.jpg",
  completedUploadStatus:"pending",completedUploadedAt:"",completedItemId:""};
assert.equal((await api.savePhoto(edited)).ok,true);
const version2=await api.getPhoto("p");
assert.equal(version2.completedRevision,2);
assert.equal(version2.originalRevision,1,"編集時に元画像を変更しない");
assert.equal(version2.fileName,"photo-edited.jpg");
for (const field of ["uploadStatus", "uploadedAt", "oneDriveItemId"]) {
  assert.equal(Object.hasOwn(fake.stores.get("photos").rows.get("p"),field),false,
    "obsolete "+field+" must not leak back into photo metadata");
  assert.equal(Object.hasOwn(fake.stores.get("photoSync").rows.get("p"),field),false,
    "obsolete "+field+" must be dropped on sync rewrite");
}

const blocked=await api.patchSyncState("p",{completedUploadStatus:"uploaded"},{variant:"completed",revision:1});
assert.equal(blocked.ok,false,"古い版の送信結果を拒否");
assert.equal((await api.getPhoto("p")).completedUploadStatus,"pending");
fake.setFail("p:completed");
const failed=await api.savePhoto({...version2,fileName:"broken.jpg",dataUrl:"data:image/jpeg;base64,SktM"});
assert.equal(failed.ok,false);
assert.equal((await api.getPhoto("p")).fileName,"photo-edited.jpg","途中失敗時にメタを戻す");
assert.equal((await api.getPhotoBlob("p","completed")).size,3,"失敗時に前のBlobを残す");
assert.equal((await api.getPhoto("p")).completedRevision,2);

assert.equal((await api.patchSyncState("p",{
  originalUploadStatus:"uploaded",originalItemId:"item-orig",originalVerifiedRevision:1,
  completedUploadStatus:"uploaded",completedItemId:"item-done",completedVerifiedRevision:2
},{variant:"completed",revision:2})).ok,true);
assert.equal(await api.releaseOriginalIfUploaded("p"),true);
assert.equal(await api.getPhotoBlob("p","original"),null);
assert.equal((await api.getPhotoBlob("p","completed")).size,3);
fake.stores.get("photos").rows.set("damaged",{
  id:"damaged",caseId:"DAMAGED",fileName:"damaged.jpg",imageFormat:"blob-v1"
});
const damaged=await api.getPhoto("damaged");
assert.equal(damaged.dataUrl,undefined);
assert.equal((await api.savePhoto({...damaged,fileName:"do-not-change.jpg"})).ok,false,
  "a record with a missing completed Blob must not be overwritten");
assert.equal(fake.stores.get("photos").rows.get("damaged").fileName,"damaged.jpg");
await api.deletePhoto("p");
assert.equal(await api.getPhoto("p"),null);
assert.equal(await api.getPhotoBlob("p","completed"),null);
console.log("IndexedDB Blob atomic save/rollback, revision guard, missing-Blob overwrite protection PASS");
