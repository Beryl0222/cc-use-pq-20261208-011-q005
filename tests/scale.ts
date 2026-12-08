import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HEADER } from "../src/register/intake.js";
import { Registry } from "../src/register/registry.js";
import { Ledger } from "../src/ledger/receive.js";
import { createRound, deskPage } from "../src/shift/rounds.js";

/**
 * Scale harness: 100,000 material rows across 25,000 components.
 *
 * Run with a constrained JS heap to prove that neither receiving nor
 * reviewing retains the round in memory: only one page of components is ever
 * materialized, while round totals stay exact. Not part of `npm test`'s glob;
 * tests/rounds.test.ts spawns this file with --max-old-space-size.
 */
const COMPONENTS = 25_000;
const BLOCKED = 2_000;
const INCOMPLETE = 2_000;

const STAGES = ["lift", "observe", "align", "weld"] as const;
const ACTORS = ["lin", "meng", "qiao", "ren"] as const;
const ROLES = ["recorder", "observer", "inspector", "reviewer"] as const;
const TIMES = [
  "2026-12-08T08:01:00.000Z",
  "2026-12-08T08:02:00.000Z",
  "2026-12-08T08:03:00.000Z",
  "2026-12-08T08:04:00.000Z",
] as const;

function row(evidence: string, component: string, stage: number, extra = ""): string {
  return [
    evidence,
    "day",
    `K${component}`,
    STAGES[stage],
    ACTORS[stage],
    ROLES[stage],
    TIMES[stage],
    "clear",
    extra,
  ].join(",") + "\r\n";
}

async function* receipts(): AsyncIterableIterator<Uint8Array> {
  yield Buffer.from(HEADER.join(",") + "\r\n");
  let pending: string[] = [];
  let bytes = 0;
  for (let index = 0; index < COMPONENTS; index++) {
    const component = "C" + String(index).padStart(5, "0");
    for (let stage = 0; stage < 4; stage++) {
      // Incomplete components stop before weld; blocked components restate
      // observe under a second evidence id, producing a real conflict.
      if (index < INCOMPLETE && stage === 3) continue;
      pending.push(row(`${component}-${STAGES[stage]}`, component, stage));
    }
    if (index >= INCOMPLETE && index < INCOMPLETE + BLOCKED) {
      pending.push(row(`${component}-O2`, component, 1, "另记"));
    }
    if (pending.length >= 200) {
      const chunk = pending.join("");
      bytes += chunk.length;
      pending = [];
      if (bytes > 64 * 1024) {
        yield Buffer.from(chunk);
        bytes = 0;
      } else {
        pending = [chunk];
      }
    }
  }
  if (pending.length) yield Buffer.from(pending.join(""));
}

function registry(): Registry {
  const components = Array.from({ length: COMPONENTS }, (_, index) =>
    "C" + String(index).padStart(5, "0"));
  return new Registry({
    shifts: [{
      id: "day", area: "yard",
      start: "2026-12-08T08:00:00.000Z", end: "2026-12-08T16:00:00.000Z",
      components,
    }],
    registrations: components.map(component => ({
      shift: "day", ticket: `K${component}`, component,
    })),
    permissions: ACTORS.map((actor, index) => ({
      actor, role: ROLES[index], area: "yard",
      start: "2026-12-08T08:00:00.000Z", end: "2026-12-08T16:00:00.000Z",
    })),
    sources: [{
      id: "copies", stages: [...STAGES], areas: ["yard"],
    }],
  });
}

function settle(): number {
  const collect = (globalThis as { gc?: () => void }).gc;
  if (collect) collect();
  return process.memoryUsage().heapUsed;
}

async function main(): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "handover-scale-"));
  try {
    const ledger = new Ledger(registry(), root);
    await ledger.initialize();
    const arrival = await ledger.ingest("copies", receipts());
    const manifest = arrival.manifest;
    if (manifest.status !== "indexed" || manifest.counts.admitted !== 100_000) {
      throw new Error("规模夹具未被完整接收");
    }
    const baseline = settle();
    const summary = await createRound(ledger, "day");
    let components = 0;
    let complete = 0;
    let pages = 0;
    let after: string | undefined;
    let next: string | null = null;
    do {
      const page = await deskPage(ledger, "day", summary.round, { after, limit: 100 });
      components += page.components.length;
      if (page.complete !== summary.complete) throw new Error("整轮完成数随分页漂移");
      if (page.statuses.blocked !== summary.statuses.blocked) throw new Error("状态计数漂移");
      complete = page.complete;
      pages++;
      next = page.next;
      after = next ?? undefined;
    } while (next !== null);
    const result = {
      admitted: manifest.counts.admitted,
      components,
      complete,
      statuses: summary.statuses,
      widestGroup: summary.widestGroup,
      references: summary.references,
      pages,
      baselineHeap: baseline,
      heapAfterRound: settle(),
      heapAfterPages: 0,
    };
    result.heapAfterPages = settle();
    process.stdout.write(JSON.stringify(result) + "\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

main().catch(error => {
  process.stderr.write(String(error instanceof Error ? error.stack : error) + "\n");
  process.exitCode = 1;
});
