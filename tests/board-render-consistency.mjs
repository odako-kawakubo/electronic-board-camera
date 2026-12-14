import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";

// Canvasの文字の改行が描画倍率に依存しないことを確認する。
const source = readFileSync(new URL("../js/board.js", import.meta.url), "utf8");
const from = source.indexOf("    function drawBoardOnCanvas(");
const to = source.indexOf("    function syncBoardTextAreaVerticalCenter(", from);
assert.ok(from >= 0 && to > from);
const data = {
  subject: "改修工事の対象建物と看板内容の確認",
  address: "神奈川県横浜市〇〇区〇〇町１２３－４５６",
  roomNo: "1-1", sampleNo: "1-1", date: "2026年12月14日",
  status: "before", boardMode: "sampling",
  fieldTextSize: {subject:18,address:17,room:24,sample:24,date:24}
};
const context = {
  BOARD_TEXT_SIZE_MULTIPLIERS:{normal:1},
  boardTextSize:"normal",
  boardFieldTextSize:data.fieldTextSize,
  selectedStatus:"before",
  STATUS_LIST:[{value:"before",label:"施工前"},{value:"during",label:"施工中"},{value:"after",label:"施工後"}],
  getCurrentBoardData:()=>data
};
vm.runInNewContext(source.slice(from,to)+";globalThis.paint=drawBoardOnCanvas;", context);
function drawAt(width,height) {
  const text=[],transforms=[];
  const ctx={
    font:"900 10px sans-serif",
    save(){},restore(){},translate(x,y){transforms.push(["translate",x,y]);},
    scale(x,y){transforms.push(["scale",x,y]);},
    fillRect(){},beginPath(){},moveTo(){},lineTo(){},stroke(){},
    measureText(str){ const size=Number(this.font.match(/([0-9.]+)px/)?.[1]||10);return {width:Array.from(str).length*size*.93}; },
    fillText(value,x,y){text.push([value,x,y,Number(this.font.match(/([0-9.]+)px/)?.[1]||10)]);}
  };
  context.paint(ctx,5,12,width,height,data);
  return {text,transforms};
}
const small=drawAt(200,200*242/390);
const normal=drawAt(390,242);
const large=drawAt(1200,1200*242/390);
assert.deepEqual(small.text,normal.text,"小さい撮影画面でも文字と改行は同じ");
assert.deepEqual(large.text,normal.text,"高解像度の保存写真でも文字と改行は同じ");
assert.deepEqual(Array.from(small.transforms[1]).slice(0,1),["scale"]);
assert.ok(small.transforms[1][1] < 1);
assert.ok(large.transforms[1][1] > 1);
assert.ok(normal.text.filter(row=>row[0]&&data.address.includes(row[0])).length>=2,
  "長い住所は同一位置で複数行になる");
// 編集欄の完了操作は縮小CSSを解除した後にCanvasを再計測する。
const finishStart=source.indexOf("    function finishSingleBoardEditField()");
const finishEnd=source.indexOf("    function selectBoardEditField(",finishStart);
assert.ok(finishStart>=0 && finishEnd>finishStart);
const classes=new Set(["board-edit-single-field"]);
let redrawCount=0,blurCount=0;
const panel={
  dataset:{editingField:"address"},
  contains:()=>true,
  removeAttribute(key){if(key==="data-editing-field")delete this.dataset.editingField;},
  querySelectorAll:()=>[{classList:{remove(){}}}]
};
const finishContext={
  boardEditOverlay:{classList:{
    contains:value=>classes.has(value),
    remove:value=>classes.delete(value)
  }},
  document:{activeElement:{blur(){blurCount++;}}},
  boardEditFormPanel:panel,
  boardEditFieldDoneButton:{hidden:false},
  scheduleBoardEditCanvasRender(){redrawCount++;},
  requestAnimationFrame:callback=>{callback();}
};
vm.runInNewContext(source.slice(finishStart,finishEnd)+";globalThis.finish=finishSingleBoardEditField;",finishContext);
finishContext.finish();
assert.equal(classes.has("board-edit-single-field"),false);
assert.equal(finishContext.boardEditFieldDoneButton.hidden,true);
assert.equal(blurCount,1);
assert.ok(redrawCount>=1,"縮小状態解除後に右プレビューを再描画する");

 
// 文字サイズは全5項目で現在値が表示され、入力フォーカスを保持したまま変更できる。
const functionNames = [
  ["updateBoardEditTextSizeDisplay", "selectBoardEditField"],
  ["selectBoardEditField", "scheduleBoardEditCanvasRender"],
  ["adjustSelectedBoardEditTextSize", "resetSelectedBoardEditTextSize"],
  ["resetSelectedBoardEditTextSize", "toggleBoardEditModeFromForm"],
  ["setupReliableBoardEditControls", "forceFinishBoardEdit"]
];
const extracts = functionNames.map(([startName, endName]) => {
  const begin = source.indexOf("    function " + startName + "(");
  const end = source.indexOf("    " + (endName === "forceFinishBoardEdit" ? "let boardEditFinishRunning" : "function " + endName + "("), begin);
  assert.ok(begin >= 0 && end > begin, "function extract: " + startName);
  return source.slice(begin, end);
});
const sizeNames = ["subject", "address", "room", "sample", "date"];
const sizeDefaults = [18, 17, 24, 24, 24];
const sizeLimits = [[12,32],[12,32],[12,36],[12,36],[14,34]];
const buttonIds = ["boardEditSizeDownButton", "boardEditSizeUpButton", "boardEditSizeResetButton"];
const buttonEvents = {};
for (const id of buttonIds) buttonEvents[id] = {};
let focusLost = 0, drawRequests = 0;
const mockFieldSizes = Object.fromEntries(sizeNames.map((name, index) => [name, sizeDefaults[index]]));
const selectedLabel = {textContent:""};
const sizeDisplay = {textContent:""};
const sizeContext = {
  boardEditCurrentTextSize:sizeDisplay,
  boardEditSelectedFieldLabel:selectedLabel,
  boardEditSelectedField:"subject",
  boardEditDraft:{fieldTextSize:mockFieldSizes},
  boardFieldTextSize:mockFieldSizes,
  boardEditModeSelect:{value:"sampling"},
  scheduleBoardEditCanvasRender:()=>{drawRequests++;},
  pushBoardEditHistoryDebounced:()=>{},
  showToast:()=>{},
  undoBoardEdit:()=>{},
  redoBoardEdit:()=>{},
  resetBoardEdit:()=>{},
  toggleBoardEditModeFromForm:()=>{},
  clamp:(v,low,high)=>Math.min(Math.max(v,low),high),
  document:{
    activeElement:{blur:()=>{focusLost++;}},
    querySelectorAll:()=>[{dataset:{boardField:"room"},classList:{toggle(){}}}],
    getElementById:id=>buttonEvents[id]?{
      dataset:buttonEvents[id].dataset ||= {},
      addEventListener(type, fn){buttonEvents[id][type]=fn;}
    }:null
  }
};
vm.runInNewContext(extracts.join("\n")+";globalThis.choose=selectBoardEditField;globalThis.setup=setupReliableBoardEditControls;",sizeContext);
sizeContext.setup();
const tap = id => {
  const event={preventDefault(){},stopPropagation(){}};
  buttonEvents[id].pointerdown(event);
  buttonEvents[id].click(event);
};
for (let i=0;i<sizeNames.length;i++){
  const field=sizeNames[i];
  sizeContext.choose(field);
  assert.equal(selectedLabel.textContent,["件名","住所","採取箇所","試料No.","日付"][i]);
  assert.equal(sizeDisplay.textContent,String(sizeDefaults[i]));
  const downSteps=sizeDefaults[i]-sizeLimits[i][0];
  for(let count=0;count<downSteps;count++){
    tap(buttonIds[0]);
    assert.equal(sizeDisplay.textContent,String(sizeDefaults[i]-count-1),field+" A- "+count);
  }
  tap(buttonIds[0]);
  assert.equal(sizeDisplay.textContent,String(sizeLimits[i][0]),field+" min");
  tap(buttonIds[2]);
  assert.equal(sizeDisplay.textContent,String(sizeDefaults[i]),field+" reset");
  const upSteps=sizeLimits[i][1]-sizeDefaults[i];
  for(let count=0;count<upSteps;count++){
    tap(buttonIds[1]);
    assert.equal(sizeDisplay.textContent,String(sizeDefaults[i]+count+1),field+" A+ "+count);
  }
  tap(buttonIds[1]);
  assert.equal(sizeDisplay.textContent,String(sizeLimits[i][1]),field+" max");
  tap(buttonIds[2]);
}
assert.equal(focusLost,0,"文字サイズ操作中の入力フォーカスは維持される");
assert.ok(drawRequests > 50,"全サイズ変更でCanvas再描画が予約される");
assert.ok(!buttonEvents.boardEditSizeDownButton.pointerup,"pointerupとclickを二重登録しない");
data.roomNo="採取箇所ABC";
data.fieldTextSize.room=24;
const roomFontAt24=drawAt(390,242).text.find(item=>item[0]===data.roomNo)?.[3];
data.fieldTextSize.room=20;
const roomFontAt20=drawAt(390,242).text.find(item=>item[0]===data.roomNo)?.[3];
data.fieldTextSize.room=12;
const roomFontAt12=drawAt(390,242).text.find(item=>item[0]===data.roomNo)?.[3];
assert.ok(roomFontAt24>roomFontAt20 && roomFontAt20>roomFontAt12,
  "採取箇所の文字サイズは24から20、12へ段階的に小さくなる");

console.log("Board drawing, selected size display and editing text controls PASS");
