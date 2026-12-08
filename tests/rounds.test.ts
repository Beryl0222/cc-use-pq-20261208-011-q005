import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { RequestError } from "../src/ledger/contracts.js";
import { createRound, deskPage, roundSummary } from "../src/shift/rounds.js";
import type { Ledger } from "../src/ledger/receive.js";
import { chunks, csv, fields, newLedger, TIMES } from "./support.js";

function requestCode(code: string) {
  return (error: unknown) => error instanceof RequestError && error.code === code;
}

/** Pages a round to the end, asserting the whole-round totals never shift. */
async function walk(ledger: Ledger, shift: string, round: string, limit: number) {
  const rows: Array<{ component: string; status: string }> = [];
  const totals = new Set<number>();
  const references = new Set<number>();
  let after: string | undefined;
  let next: string | null = null;
  do {
    const page = await deskPage(ledger, shift, round, { after, limit });
    rows.push(...page.components.map(row => ({ component: row.component, status: row.status })));
    totals.add(page.complete);
    references.add(page.references);
    next = page.next;
    after = next ?? undefined;
  } while (next !== null);
  assert.equal(totals.size, 1, "整轮完成数必须与分页大小无关");
  assert.equal(references.size, 1, "依据总数必须与分页大小无关");
  return { rows, complete: [...totals][0]!, references: [...references][0]! };
}

test("同一轮的续页看到同一份冻结材料，后来收件只影响新一轮", async t => {
  const { ledger } = await newLedger(t);
  const data = await readFile("fixtures/field.csv");
  const desk = await readFile("fixtures/desk.csv");
  await ledger.ingest("field", chunks(data));
  await ledger.ingest("desk", chunks(desk));

  const first = await createRound(ledger, "day");
  assert.equal(first.shift, "day");
  const firstSummary = await roundSummary(ledger, "day", first.round);
  assert.equal(firstSummary.complete, 1);
  assert.deepEqual(firstSummary.statuses, { complete: 1, incomplete: 2, blocked: 0 });

  // Late arrivals: a conflicting observe version, then a hold on B28.
  const late = csv([
    fields(1, { id: "OTHER", finding: "hold", note: "记录待核" }),
    fields(3, { id: "E28-HOLD", ticket: "T28", finding: "hold" }),
  ]);
  await ledger.ingest("field", chunks(late));

  const page = await deskPage(ledger, "day", first.round, { limit: 3 });
  assert.deepEqual(page.components.map(row => [row.component, row.status]), [
    ["A17", "complete"], ["B28", "incomplete"], ["C31", "incomplete"],
  ]);
  assert.equal(page.complete, 1);
  assert.equal(page.round, first.round);
  assert.equal(page.total, 3);
  const cursor = await deskPage(ledger, "day", first.round, { after: "A17", limit: 1 });
  assert.deepEqual(cursor.components.map(row => row.component), ["B28"]);
  assert.equal(cursor.complete, 1, "后段翻页仍报告整轮完成数");

  const second = await createRound(ledger, "day");
  assert.notEqual(second.round, first.round);
  assert.equal(second.complete, 0);
  assert.deepEqual(second.statuses, { complete: 0, incomplete: 2, blocked: 1 });
  const blocked = await deskPage(ledger, "day", second.round, { status: "blocked", limit: 100 });
  assert.deepEqual(blocked.components.map(row => row.component), ["A17"]);
  const a17 = blocked.components[0]!;
  // A17 already held all four stages in the first round; the late receipt
  // adds a conflicting observe version and a hold, nothing else.
  assert.deepEqual(a17.actions.map(action => action.reason), [
    "competing_records", "held",
  ]);
  // Every evidence version keeps its own original reference in the new round.
  const originals = a17.actions[0]!.references;
  assert.equal(originals.length, 2);
  for (const reference of originals) {
    const raw = await ledger.documents.original(reference, reference.index, reference.span);
    assert.match(raw.bytes.toString("utf8"), /^(E17-O|OTHER),/, "每份原件都能回读");
  }

  // Re-querying the first round returns byte-identical results after uploads.
  assert.deepEqual(await deskPage(ledger, "day", first.round, { limit: 3 }),
    await deskPage(ledger, "day", first.round, { limit: 3 }));
});

test("收件范围只纳入指定来源，缺证与隔离件按范围计数", async t => {
  const { ledger } = await newLedger(t);
  await ledger.ingest("field", chunks(await readFile("fixtures/field.csv")));
  const desk = await readFile("fixtures/desk.csv");
  await ledger.ingest("desk", chunks(Buffer.concat([desk, Buffer.from('"unfinished')])));

  const fieldOnly = await createRound(ledger, "day", { sources: ["field"] });
  assert.deepEqual(fieldOnly.sources, ["field"]);
  assert.equal(fieldOnly.documents, 1);
  assert.equal(fieldOnly.quarantined, 0);
  assert.equal(fieldOnly.complete, 0);
  const page = await deskPage(ledger, "day", fieldOnly.round, { limit: 100 });
  // Without desk receipts A17 lacks align and weld; lift and observe remain.
  assert.deepEqual(page.components[0]!.actions.map(action => action.reason),
    ["missing", "missing"]);
  assert.equal(page.duplicateOriginals, 0);
  assert.equal(page.components[0]!.acceptedStages.join(","), "lift,observe");

  const both = await createRound(ledger, "day", { sources: ["desk", "field"] });
  assert.deepEqual(both.sources, ["desk", "field"]);
  assert.equal(both.documents, 2);
  assert.equal(both.quarantined, 1);
  const all = await deskPage(ledger, "day", both.round, { limit: 100 });
  assert.equal(all.quarantineCount, 1);
  // The quarantined desk package contributes nothing, so A17 stays incomplete.
  assert.equal(all.components[0]!.status, "incomplete");

  await assert.rejects(createRound(ledger, "day", { sources: ["annex"] }), requestCode("round_scope"));
  await assert.rejects(createRound(ledger, "day", { sources: ["ghost"] }), requestCode("round_scope"));
  await assert.rejects(createRound(ledger, "day", { sources: [] }), requestCode("round_scope"));
  // Night covers A17 only and has no receipts yet: nothing is complete,
  // while its single component is still missing three stages.
  const night = await createRound(ledger, "night");
  assert.equal(night.complete, 0);
  assert.deepEqual(night.statuses, { complete: 0, incomplete: 1, blocked: 0 });
  assert.equal(night.references, 0);
  const annex = await createRound(ledger, "annex", { sources: ["annex"] });
  assert.equal(annex.complete, 0);
  assert.deepEqual(annex.statuses, { complete: 0, incomplete: 1, blocked: 0 });
  assert.equal(annex.references, 0);

  await assert.rejects(deskPage(ledger, "day", "f".repeat(32), { limit: 10 }),
    requestCode("round_missing"));
  await assert.rejects(deskPage(ledger, "day", "not-a-round", { limit: 10 }),
    requestCode("round_id"));
  await assert.rejects(deskPage(ledger, "day", fieldOnly.round, { limit: 0 }),
    requestCode("desk_limit"));
  await assert.rejects(deskPage(ledger, "day", fieldOnly.round, { after: "ZZZ", limit: 10 }),
    requestCode("desk_cursor"));
  await assert.rejects(roundSummary(ledger, "night", fieldOnly.round), requestCode("round_missing"));
});

test("同一工序的大组材料在整页里逐份给出，顺序固定可回读", async t => {
  const { ledger } = await newLedger(t);
  const versions = Array.from({ length: 6 }, (_, index) => fields(1, {
    id: index === 0 ? "S-1" : `S-1-${index}`, note: `甲${index}`, at: TIMES[1],
  }));
  await ledger.ingest("copies", chunks(csv([fields(0), ...versions])));
  const round = await createRound(ledger, "day");
  assert.equal(round.widestGroup, 6);
  assert.equal(round.references, 7);
  const whole = await deskPage(ledger, "day", round.round, { limit: 100 });
  const action = whole.components[0]!.actions.find(item => item.reason === "competing_records")!;
  assert.deepEqual(action.references.map(reference => reference.index), [3, 4, 5, 6, 7, 8]);
  assert.deepEqual(action.references.map(reference => reference.source),
    Array.from({ length: 6 }, () => "copies"));
  const paged = await walk(ledger, "day", round.round, 1);
  assert.deepEqual(paged.rows.map(row => row.component), ["A17", "B28", "C31"]);
  assert.equal(paged.complete, 0);
  assert.equal(paged.references, 7);
  for (const reference of action.references) {
    const raw = await ledger.documents.original(reference, reference.index, reference.span);
    assert.match(raw.bytes.toString("utf8"), /^S-1/);
  }
});

test("同编号冲突按首次出现顺序稳定，重放同一材料不改变任何一轮", async t => {
  const { ledger } = await newLedger(t);
  const { ledger: reversed } = await newLedger(t);
  const base = csv([fields(0, { id: "SHARED" }), fields(1), fields(2), fields(3)]);
  const conflict = csv([fields(1, { id: "SHARED", ticket: "T28", note: "另一记录" })]);
  await ledger.ingest("copies", chunks(base));
  const first = await createRound(ledger, "day");
  await ledger.ingest("field", chunks(conflict));
  const second = await createRound(ledger, "day");

  await reversed.ingest("field", chunks(conflict));
  const third = await createRound(reversed, "day");
  await reversed.ingest("copies", chunks(base));
  const fourth = await createRound(reversed, "day");

  const order = async (target: Ledger, round: string) => {
    const page = await deskPage(target, "day", round, { limit: 100 });
    return page.components.find(row => row.component === "B28")!.actions.map(item => [
      item.reason, item.references.map(reference => reference.index),
    ]);
  };
  assert.deepEqual(await order(ledger, second.round), await order(reversed, fourth.round));
  // The conflicting identity surfaces once on each component it touches.
  // Indices are per document, so the same number appears in both receipts.
  const tagged = async (target: Ledger, round: string) => {
    const page = await deskPage(target, "day", round, { limit: 100 });
    return Object.fromEntries(page.components.map(row => [row.component,
      row.actions.map(item => [item.reason,
        item.references.map(reference => reference.source + ":" + reference.index)])]));
  };
  const diff = await tagged(ledger, second.round);
  // A17 was already complete, so the identity conflict is its only finding.
  assert.deepEqual(diff.A17, [["identity_conflict", ["copies:2"]]]);
  assert.deepEqual(diff.B28, [
    ["identity_conflict", ["field:2"]],
    ["missing", []], ["missing", []], ["missing", []],
  ]);
  // Both sides of the same-id conflict keep a readable original.
  for (const [component, expected] of [["A17", /^SHARED,day,T17,lift,/],
    ["B28", /^SHARED,day,T28,observe,/]] as const) {
    const page = await deskPage(ledger, "day", second.round, { limit: 100 });
    const reference = page.components.find(row => row.component === component)!
      .actions[0]!.references[0]!;
    const raw = await ledger.documents.original(reference, reference.index, reference.span);
    assert.match(raw.bytes.toString("utf8"), expected, component);
  }
  // Replaying a receipt leaves an existing round untouched.
  await ledger.ingest("copies", chunks(base));
  assert.deepEqual(await deskPage(ledger, "day", first.round, { limit: 100 }),
    await deskPage(ledger, "day", first.round, { limit: 100 }));
  assert.deepEqual(await deskPage(ledger, "day", second.round, { limit: 100 }),
    await deskPage(ledger, "day", second.round, { limit: 100 }));
});

test("超出单轮容量时整轮拒绝，不返回截断的页", async t => {
  const { ledger } = await newLedger(t);
  await ledger.ingest("field", chunks(csv([fields(0), fields(1)])));
  await assert.rejects(createRound(ledger, "day", { referenceBudget: 1 }),
    requestCode("round_budget"));
  await assert.rejects(createRound(ledger, "day", { referenceBudget: 0 }),
    requestCode("round_budget"));
  const ok = await createRound(ledger, "day", { referenceBudget: 2 });
  assert.equal(ok.references, 2);
  await assert.rejects(roundSummary(ledger, "day", "e".repeat(32)), requestCode("round_missing"));
});

test("超预算的轮失败时清掉半成品，不占用目录也不可被查询", async t => {
  const { ledger, root } = await newLedger(t, { catalogSize: 4096 });
  await ledger.ingest("field", chunks(csv([fields(0), fields(1)])));
  const rounds = async () => readdir(join(root, "rounds")).catch(() => [] as string[]);
  const before = await rounds();
  await assert.rejects(createRound(ledger, "day", { referenceBudget: 1 }),
    requestCode("round_budget"));
  assert.deepEqual(await rounds(), before, "失败的轮不应留下目录");
  const real = await createRound(ledger, "day");
  assert.equal(real.references, 2);
  await assert.rejects(roundSummary(ledger, "night", real.round), requestCode("round_missing"));
});

test("十万条材料在受限堆内存中翻页，整轮完成数正确", { timeout: 600_000 }, () => {
  // Run the harness in its own process with a hard heap ceiling; it fails
  // loudly if anything in the receiving or review path retains the round.
  const harness = fileURLToPath(new URL("./scale.js", import.meta.url));
  const run = spawnSync(process.execPath, [
    "--max-old-space-size=32", "--expose-gc", harness,
  ], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout.trim().split("\n").at(-1)!);
  assert.equal(result.admitted, 100_000);
  assert.equal(result.components, 25_000);
  assert.equal(result.complete, 21_000);
  assert.equal(result.statuses.complete + result.statuses.incomplete + result.statuses.blocked, 25_000);
  assert.equal(result.references, 100_000);
  assert.equal(result.pages, 250);
  // Round totals and per-page counts must not grow with the page walk.
  assert.ok(result.heapAfterPages < result.baselineHeap * 2, JSON.stringify(result));
});
