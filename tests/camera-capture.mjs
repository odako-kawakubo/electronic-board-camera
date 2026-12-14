import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

const source=readFileSync(new URL("../js/camera.js",import.meta.url),"utf8");
const captureStart=source.indexOf("    async function takePhoto() {");
const captureEnd=source.indexOf("    function showCaptureReview(",captureStart);
const blobStart=source.indexOf("    function canvasToJpegBlob(");
const blobEnd=source.indexOf("    if (captureFrame &&",blobStart);
assert.ok(captureStart>=0 && captureEnd>captureStart && blobStart>=0 && blobEnd>blobStart);
let captureCount=0,composeCount=0,saveCount=0,previewCount=0,noticeCount=0;
const saved=[];
const boardData={subject:"現場看板",address:"神奈川県"};
let drawingSource=null;
function newCanvas(label) {
  return {
    width:1200,height:900,label,
    getContext(){return {drawImage(image){drawingSource=image;}};},
    toBlob(callback,type,quality) {
      assert.equal(type,"image/jpeg");
      assert.equal(quality,.82);
      queueMicrotask(()=>callback(new Blob(["jpeg-"+label],{type:"image/jpeg"})));
    }
  };
}
const sourceCanvas=newCanvas("source");
const fakeImage={removeAttribute(){}};
const sandbox={
  Blob,Promise,URL:{
    createObjectURL:blob=>{assert.ok(blob instanceof Blob);return "blob:preview";},
    revokeObjectURL:url=>{assert.equal(url,"blob:preview");}
  },
  isTakingPhoto:false,
  cameraLandscape:true,
  currentStream:{},
  video:{srcObject:{},readyState:4},
  syncCameraOrientation(){},
  syncShootButtonAvailability(){},
  confirmBoardInfoBeforeCapture:async()=>true,
  getCurrentPhotoType:()=>({value:"before",label:"施工前",code:"1"}),
  getCurrentBoardData:()=>boardData,
  scheduleBoardPreviewRender(){},
  requestAnimationFrame:callback=>{callback();},
  CaseSession:{getCurrentSession:()=>({id:"CASE",kind:"temporary",dateCode:"261214",branch:1})},
  isDateManuallyEdited:true,
  document:{
    fonts:{ready:Promise.resolve()},
    createElement:type=>{assert.equal(type,"canvas");composeCount++;return newCanvas("finished");}
  },
  window:{},
  captureBaseImage:async()=>{captureCount++;return sourceCanvas;},
  isSectionMode:false,
  drawCurrentBoardToCanvas:async(ctx,canvas,options)=>{assert.equal(options.sourceData,boardData);},
  runCameraFlash(){},
  showCaptureReview:async src=>{assert.equal(src,"blob:preview");previewCount++;return true;},
  PhotoRecord:{create:options=>({id:"photo-fixed",...options})},
  PhotoState:{addNew:async photo=>{
    saveCount++;saved.push(photo);
    return saveCount===1?{ok:false,errorName:"QuotaExceededError",errorMessage:"quota"}:{ok:true};
  }},
  AppDialog:{notice:async values=>{
    noticeCount++;
    assert.match(values.message,/再試行|保存し直し/);
  }},
  generatePhotoFileName:()=>"test.jpg",
  parseSampleAndPoint:()=>({sampleNo:"1",pointNo:"1"}),
  sampleNoInput:{value:"1-1"},roomNoInput:{value:"1-1"},
  getCurrentSubjectName:()=>"案件",
  SECTION_PHOTO_TYPE:{value:"section"},
  capturedPhotos:[{id:"photo-fixed"}],
  updatePhotoCount(){},
  saveBoardForm(){},
  boardMode:"sampling",
  saveSamplingNameHistoryForCurrentCase(){},
  showCapturedStill(){},hideCapturedStill(){},delay:async()=>{},
  captureReviewImage:fakeImage,captureFreezeImage:fakeImage,
  navigator:{vibrate(){}},
  showToast(){},
  showErrorToast:msg=>{throw Error("unexpected capture error: "+msg);},
  console,
  queueMicrotask
};
vm.runInNewContext(source.slice(captureStart,captureEnd)+"\n"+source.slice(blobStart,blobEnd)+"\nglobalThis.run=takePhoto;",sandbox);
await sandbox.run();
assert.equal(captureCount,1,"撮影元フレームは一度だけ取得する");
assert.equal(composeCount,1);
assert.equal(drawingSource,sourceCanvas,"完成画像は元フレームから合成する");
assert.equal(saveCount,2,"失敗後に同じ写真を再保存できる");
assert.equal(previewCount,2,"保存失敗時も撮影確認画像を保持する");
assert.equal(noticeCount,1);
assert.equal(saved[0],saved[1],"再試行で同じ写真IDとBlobを使用");
assert.equal(saved[0].caseSession.id,"CASE","撮影時の案件を固定する");
assert.ok(saved[0].completedBlob instanceof Blob);
assert.ok(saved[0].originalBlob instanceof Blob);
assert.equal(saved[0].dataUrl,undefined);
assert.equal(saved[0].baseDataUrl,undefined);
console.log("Camera single frozen frame, Blob JPEG, local save retry and preview retention PASS");
