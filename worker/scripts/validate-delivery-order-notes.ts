import assert from "node:assert/strict";
import { normalizeDeliveryOrderNote, processDeliveryOrderNoteJob, type DeliveryOrderNoteClient } from "../src/lib/deliveryOrderNote";

async function main() {
  const payload={orderType:"SO",orderNumber:"SO38056",reference:"test-42",note:"Automation: Contact: James Conte. Action: initial confirmation submitted."};
  let note="Existing salesperson note", puts=0, reads=0;
  const client:DeliveryOrderNoteClient={
    async fetchDeliveryOrderNote(number,type) { assert.equal(number,"SO38056");assert.equal(type,"SO");reads++;return {id:"record-id",orderType:type,orderNumber:number,note}; },
    async putDeliveryOrderNote(body) { assert.deepEqual(Object.keys(body).sort(),["OrderNbr","OrderType","id","note"]);puts++;note=(body.note as {value:string}).value; }
  };
  assert.equal((await processDeliveryOrderNoteJob(payload,client)).status,"written");
  assert.ok(note.startsWith("Existing salesperson note\n\nAutomation:"));
  assert.equal((await processDeliveryOrderNoteJob(payload,client)).status,"already_written");assert.equal(puts,1);
  await assert.rejects(processDeliveryOrderNoteJob({...payload,note:"Automation: conflicting text"},client),/content conflict/);
  await processDeliveryOrderNoteJob({...payload,reference:"second",note:"Automation: Contact: James Conte. Action: reminder."},client);
  assert.equal(puts,2);assert.ok(note.includes(payload.note));
  assert.throws(()=>normalizeDeliveryOrderNote({...payload,note:"Not automation"}));
  assert.throws(()=>normalizeDeliveryOrderNote({...payload,note:"Automation: valid\ninvalid second line"}));
  assert.throws(()=>normalizeDeliveryOrderNote({...payload,orderNumber:"SO38056' or true"}));
  const wrong={...client,async fetchDeliveryOrderNote(){return {id:"wrong",orderType:"SO",orderNumber:"OTHER",note:""};}};
  await assert.rejects(processDeliveryOrderNoteJob(payload,wrong),/identity mismatch/);
  let count=0;
  const changed={...client,async fetchDeliveryOrderNote(){return {id:"record-id",orderType:"SO",orderNumber:"SO38056",note:++count===1 ? "before" : "edited concurrently"};}};
  await assert.rejects(processDeliveryOrderNoteJob(payload,changed),/changed during append/);
  const capacity={...client,async fetchDeliveryOrderNote(){return {id:"record-id",orderType:"SO",orderNumber:"SO38056",note:"x".repeat(60000)};}};
  await assert.rejects(processDeliveryOrderNoteJob(payload,capacity),/capacity/);
  count=0;
  const unverified={...client,async fetchDeliveryOrderNote(){count++;return {id:"record-id",orderType:"SO",orderNumber:"SO38056",note:"original"};},async putDeliveryOrderNote(){}};
  await assert.rejects(processDeliveryOrderNoteJob(payload,unverified),/readback verification failed/);
  assert.equal(puts,2);
  console.log(JSON.stringify({ok:true,checks:["append preserves notes","retry idempotent","content conflict","append second entry","prefix validation","identity validation","concurrent edits fail closed","capacity fails without truncation","readback required","business fields absent from PUT"],reads,providerCalls:0,acumaticaCalls:0}));
}
main().catch(error=>{console.error(error);process.exitCode=1;});
