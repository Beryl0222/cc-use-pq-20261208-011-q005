import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { evidenceService } from "../src/service/http.js";
import { Ledger } from "../src/ledger/receive.js";
import { readRegistry } from "../src/register/registry.js";

const tmp = await mkdtemp(join(tmpdir(), "offline-shift-accept-"));
const ledger = new Ledger(await readRegistry("fixtures/registry.json"), tmp);
await ledger.initialize();
const service = evidenceService(ledger);
service.listen(0, "127.0.0.1");
await once(service, "listening");
const address = service.address();
assert.ok(address && typeof address === "object");
const {port} = address;

async function upload(source: string, data: Buffer, width: number) {
  return await new Promise<{status:number;body:any}>((resolve,reject)=>{
    const client = request({port,host:"127.0.0.1",method:"POST",path:"/imports/"+source,
      headers:{"Content-Type":"text/csv"}}, response=>{
      const buffers:Buffer[]=[];
      response.on("data",chunk=>buffers.push(chunk));
      response.on("end",()=>resolve({status:response.statusCode ?? 0,body:JSON.parse(Buffer.concat(buffers).toString())}));
      response.on("error",reject);
    });
    client.on("error",reject);
    for(let index=0;index<data.length;index+=width) client.write(data.subarray(index,index+width));
    client.end();
  });
}

const get = (path: string) => fetch("http://127.0.0.1:"+port+path);
try {
  assert.equal((await (await get("/health")).json()).ready,true);
  const field = await readFile("fixtures/field.csv");
  const desk = await readFile("fixtures/desk.csv");
  const first = await upload("field",field,1);
  const second = await upload("desk",desk,11);
  assert.equal(first.status,201);
  assert.equal(second.status,201);
  assert.equal(first.body.manifest.status,"indexed");
  assert.deepEqual((await upload("field",field,4096)).body.manifest,first.body.manifest);
  const good = await (await get("/shifts/day")).json();
  assert.ok(good.complete.length);
  assert.ok(good.components.some((row:{status:string})=>row.status!=="complete"));
  const group = "/imports/field/"+first.body.manifest.digest;
  const entries = await (await get(group+"/rows?limit=2")).json();
  const row = entries.rows[1];
  const range = "/raw/"+row.index+"?start="+row.span.start+"&end="+row.span.end;
  const original = Buffer.from(await (await get(group+range)).arrayBuffer());
  assert.deepEqual(original,field.subarray(row.span.start,row.span.end));
  const audit = await (await get(group+"/verify")).json();
  assert.equal(audit.verified,true);
  const work = await (await get("/shifts/day/desk?limit=1")).json();
  assert.equal(work.components.length,1);

  // A frozen round pages over the same materials. Its totals and verdicts
  // stay fixed while later uploads are received into new rounds only.
  const created = await fetch("http://127.0.0.1:"+port+"/shifts/day/rounds", {method:"POST"});
  assert.equal(created.status,201);
  const round = await created.json();
  // Default scope is every source serving the shift's work area.
  assert.deepEqual(round.sources,["copies","desk","field"]);
  assert.equal(round.complete,good.complete.length);
  const roundPath = "/shifts/day/rounds/"+round.round;
  const firstPage = await (await get(roundPath+"/desk?limit=1")).json();
  assert.equal(firstPage.total,3);
  assert.equal(firstPage.complete,round.complete);
  assert.equal(firstPage.references,round.references);
  assert.equal(firstPage.documents,round.documents);
  assert.deepEqual(firstPage.statuses,round.statuses);
  const nextPage = await (await get(roundPath+"/desk?limit=2&after="+firstPage.next)).json();
  assert.equal(nextPage.complete,round.complete);
  assert.equal(nextPage.references,round.references);
  assert.equal(nextPage.documents,round.documents);
  assert.deepEqual(nextPage.statuses,round.statuses);
  const summary = await (await get(roundPath)).json();
  assert.deepEqual(summary,round);
  const scoped = await fetch("http://127.0.0.1:"+port+
    "/shifts/day/rounds?sources=field",{method:"POST"});
  const fieldOnly = await scoped.json();
  assert.deepEqual(fieldOnly.sources,["field"]);
  assert.equal(fieldOnly.complete,0);
  const scopeErr = await fetch("http://127.0.0.1:"+port+
    "/shifts/day/rounds?sources=annex",{method:"POST"});
  assert.equal(scopeErr.status,400);

  const broken = await upload("field",Buffer.concat([field,Buffer.from('"unfinished')]),2);
  assert.equal(broken.body.manifest.status,"quarantined");
  const after = await (await get("/shifts/day")).json();
  assert.deepEqual(after.complete,good.complete);
  assert.ok(after.quarantined.some((r:{digest:string})=>r.digest===broken.body.manifest.digest));
  const late = await fetch("http://127.0.0.1:"+port+"/shifts/day/rounds", {method:"POST"});
  const fresh = await late.json();
  assert.notEqual(fresh.round,round.round);
  assert.equal(fresh.quarantined,1);
  // The older round is untouched by the quarantined late arrival.
  assert.deepEqual(await (await get(roundPath)).json(),round);
  console.log("交班结果、独立收件、出处回读、分块一致性和损坏件隔离已通过");
  console.log("冻结轮次的分页、整轮计数、收件范围和后续收件隔离已通过");
} finally {
  service.close();
  await once(service,"close");
  await rm(tmp,{recursive:true,force:true});
}
