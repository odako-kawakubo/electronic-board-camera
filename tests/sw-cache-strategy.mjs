import assert from "node:assert/strict";
import vm from "node:vm";
import fs from "node:fs";
const source=fs.readFileSync(new URL("../service-worker.js",import.meta.url),"utf8");
const handlers={};
const items=new Map();
const put=[];
let online=true;
let networkCount=0;
const cache={
  match:async key=>items.get(typeof key==="string"?key:key.url)||null,
  put:async(key,response)=>{const url=typeof key==="string"?key:key.url;put.push(url);items.set(url,response);}
};
const context={
  URL,Request:class Request{constructor(url){this.url=new URL(url,"https://example.test/review/").href;this.mode="navigate";this.method="GET";}},
  caches:{open:async()=>cache,keys:async()=>[]},
  fetch:async request=>{
    networkCount++;
    if(!online)throw Error("offline");
    return {ok:true,body:"online",clone(){return this;}};
  },
  self:{location:{origin:"https://example.test"},addEventListener:(type,cb)=>{handlers[type]=cb;},clients:{claim:async()=>{}}},
  Promise,console
};
vm.runInNewContext(source,context);
assert.ok(typeof handlers.fetch==="function");
const request=new context.Request("https://example.test/review/js/app-version.js");
request.mode="same-origin";
let pending;
handlers.fetch({request,respondWith(promise){pending=promise;}});
assert.equal((await pending).body,"online");
assert.equal(networkCount,1);
assert.ok(put.includes("https://example.test/review/js/app-version.js"));
online=false;
handlers.fetch({request,respondWith(promise){pending=promise;}});
assert.equal((await pending).body,"online","offline should fall back to cached asset");
assert.equal(networkCount,2,"online request should always attempt network");
const noStoreRequest=new context.Request("https://example.test/review/version.json");
noStoreRequest.cache="no-store";
handlers.fetch({request:noStoreRequest,respondWith(promise){pending=promise;}});
await assert.rejects(pending,/offline/,"offline no-store version checks must not use a stale cache");
assert.equal(networkCount,3);

const outside=new context.Request("https://other.test/file.js");
const prev=pending;
handlers.fetch({request:outside,respondWith(promise){pending=promise;}});
assert.equal(pending,prev,"external origin should not be intercepted");
const text=source;
assert.doesNotMatch(text,/cacheFirstAppRequest|shouldUseNetworkFirst/);
assert.match(text,/const CORE_FILES = \[/);
console.log("Network-first asset fetching, offline cache fallback, external scope PASS");