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
console.log("Board normalized Canvas coordinates and stable text wrap PASS");
