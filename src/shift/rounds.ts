import { randomBytes } from "node:crypto";
import { mkdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { STAGES } from "../register/registry.js";
import type { Stage } from "../register/registry.js";
import { RequestError } from "../ledger/contracts.js";
import type { Ledger } from "../ledger/receive.js";
import type { Evidence, Reference } from "../register/intake.js";
import type { ComponentReview } from "./analysis.js";
import { emptyStages, examine } from "./analysis.js";
import { deskRow } from "./desk.js";

export type RoundStatus = ComponentReview["status"];
export type StatusCounts = { complete: number; incomplete: number; blocked: number };

export interface RoundSummary {
  round: string;
  shift: string;
  area: string;
  start: string;
  end: string;
  /** Sources whose documents feed this round (收件范围). */
  sources: string[];
  documents: number;
  /** Admitted plus rejected references inside the shift scope. */
  references: number;
  rejected: number;
  quarantined: number;
  components: number;
  complete: number;
  statuses: StatusCounts;
  /** Largest number of distinct versions a single component/stage holds. */
  widestGroup: number;
  createdAt: string;
}

export interface RoundOptions {
  /** Restrict the receipts considered by this round. Defaults to all sources. */
  sources?: string[];
  /** Clock used for metadata; injectable so rounds stay deterministic in tests. */
  now?: () => string;
  /**
   * Hard ceiling on in-scope references. Exceeding it rejects the round
   * rather than returning a truncated one; pages always describe the whole
   * round, so no partial round is ever served as complete.
   */
  referenceBudget?: number;
}

export interface DeskPageOptions {
  status?: RoundStatus;
  contains?: string;
  after?: string;
  limit: number;
}

export interface DeskPage {
  round: string;
  shift: string;
  area: string;
  start: string;
  end: string;
  sources: string[];
  /** Components matching the current filter, independent of the page size. */
  total: number;
  /** Whole-round completed components; independent of the page size. */
  complete: number;
  statuses: StatusCounts;
  references: number;
  documents: number;
  next: string | null;
  components: ReturnType<typeof deskRow>[];
  quarantineCount: number;
  duplicateOriginals: number;
}

const ROUND_ID = /^[0-9a-f]{32}$/;
const STATUSES: readonly RoundStatus[] = ["complete", "incomplete", "blocked"];
const DEFAULT_REFERENCE_BUDGET = 4_000_000;

function roundPath(ledger: Ledger, round: string): string {
  if (!ROUND_ID.test(round)) throw new RequestError(400, "round_id", "复核轮编号无效");
  return join(ledger.root, "rounds", round);
}

function openReadOnly(path: string): DatabaseSync {
  // Round stores are written once while a round is frozen, then only read.
  try {
    return new DatabaseSync(path, { readOnly: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ERR_SQLITE_ERROR") {
      throw new RequestError(422, "round_store", "复核轮存储无法打开");
    }
    throw error;
  }
}

function summaryOf(db: DatabaseSync): RoundSummary {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'summary'").get() as
    { value: string } | undefined;
  if (!row) throw new Error("复核轮元数据不完整");
  return JSON.parse(row.value) as RoundSummary;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function checkSources(ledger: Ledger, shiftArea: string, requested: string[] | undefined): string[] {
  // The default receipt scope is every registered source that serves the
  // shift's work area; unrelated areas never leak into this round.
  const sources = requested ?? ledger.registry.sourceIds()
    .filter(id => ledger.registry.source(id)!.areas.includes(shiftArea));
  if (sources.length === 0) {
    throw new RequestError(400, "round_scope", "收件范围至少需要一个来源");
  }
  const unique = [...new Set(sources)].sort();
  for (const id of unique) {
    const source = ledger.registry.source(id);
    if (!source) throw new RequestError(400, "round_scope", "收件范围包含未登记来源");
    if (!source.areas.includes(shiftArea)) {
      throw new RequestError(400, "round_scope", "来源不覆盖该交班作业段");
    }
  }
  return unique;
}

/**
 * Freeze a review round over the requested receipts.
 *
 * Every in-scope reference is streamed into a round-local SQLite store; the
 * per-component verdicts and whole-round totals are computed once and stored
 * alongside it. Memory use is bounded by one document's index row plus a
 * single component's stage lists, never by the number of references, so a
 * shift of 100k rows materializes without retaining them in the process.
 */
export async function createRound(
  ledger: Ledger,
  shiftId: string,
  options: RoundOptions = {},
): Promise<RoundSummary> {
  const shift = ledger.registry.shift(shiftId);
  if (!shift) throw new RequestError(404, "shift_missing", "交班范围未登记");
  const sources = checkSources(ledger, shift.area, options.sources);
  const budget = options.referenceBudget ?? DEFAULT_REFERENCE_BUDGET;
  if (!Number.isSafeInteger(budget) || budget < 1) {
    throw new RequestError(400, "round_budget", "复核轮容量参数无效");
  }
  const included = new Set(sources);
  const round = randomBytes(16).toString("hex");
  const directory = roundPath(ledger, round);
  await mkdir(directory, { recursive: true });
  const db = new DatabaseSync(join(directory, "round.db"));
  try {
    // A round is built once into a private directory and then only read; a
    // small cache keeps the build bounded regardless of round size.
    db.exec("PRAGMA journal_mode = OFF");
    db.exec("PRAGMA synchronous = OFF");
    db.exec("PRAGMA temp_store = FILE");
    db.exec("PRAGMA cache_size = -4096");
    db.exec(String.raw`CREATE TABLE meta (
      key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID`);
    // `id_seq` is the first-appearance order of the evidence identity and
    // `seq` the first-appearance order of the exact content, reproducing the
    // ordering rules of the in-memory review regardless of upload timing.
    db.exec(String.raw`CREATE TABLE versions (
      component TEXT NOT NULL, stage TEXT NOT NULL, key TEXT NOT NULL,
      evidence_id TEXT NOT NULL, observed_at TEXT NOT NULL, held INTEGER NOT NULL,
      seq INTEGER NOT NULL, id_seq INTEGER NOT NULL, evidence_json TEXT NOT NULL,
      PRIMARY KEY (component, stage, key)) WITHOUT ROWID`);
    // Deliberately a rowid table: insertion order carries the order in which
    // originals were received, which the review output preserves.
    db.exec(String.raw`CREATE TABLE originals (
      component TEXT NOT NULL, stage TEXT NOT NULL, key TEXT NOT NULL,
      source TEXT NOT NULL, digest TEXT NOT NULL, row_index INTEGER NOT NULL,
      span_start INTEGER NOT NULL, span_end INTEGER NOT NULL)`);
    db.exec(String.raw`CREATE TABLE rejected (
      component TEXT NOT NULL, code TEXT NOT NULL, evidence_id TEXT,
      source TEXT NOT NULL, digest TEXT NOT NULL, row_index INTEGER NOT NULL,
      span_start INTEGER NOT NULL, span_end INTEGER NOT NULL)`);
    db.exec(String.raw`CREATE TABLE conflicts (
      evidence_id TEXT NOT NULL, component TEXT NOT NULL, seq INTEGER NOT NULL,
      PRIMARY KEY (evidence_id, component)) WITHOUT ROWID`);
    db.exec(String.raw`CREATE TABLE components (
      component TEXT PRIMARY KEY, status TEXT NOT NULL,
      findings TEXT NOT NULL, conflicts TEXT NOT NULL) WITHOUT ROWID`);
    db.exec(String.raw`CREATE TABLE quarantine (
      source TEXT NOT NULL, digest TEXT NOT NULL, problem TEXT NOT NULL)`);
    db.exec("CREATE INDEX versions_by_id ON versions (evidence_id)");
    db.exec("CREATE INDEX originals_by_component ON originals (component, key)");
    db.exec("CREATE INDEX conflicts_by_component ON conflicts (component, seq)");

    const insertVersion = db.prepare(String.raw`INSERT INTO versions
      (component, stage, key, evidence_id, observed_at, held, seq, id_seq, evidence_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`);
    const insertOriginal = db.prepare(String.raw`INSERT INTO originals
      (component, stage, key, source, digest, row_index, span_start, span_end)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertRejected = db.prepare(String.raw`INSERT INTO rejected
      (component, code, evidence_id, source, digest, row_index, span_start, span_end)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    const insertQuarantine = db.prepare(
      "INSERT INTO quarantine (source, digest, problem) VALUES (?, ?, ?)");

    let references = 0;
    let rejectedRows = 0;
    let quarantinedRows = 0;
    let seq = 0;
    let widestGroup = 0;
    let documents = 0;
    const catalog = await ledger.documents.list();
    for (const id of catalog) {
      if (!included.has(id.source)) continue;
      documents++;
      const manifest = await ledger.documents.manifest(id);
      if (manifest.status === "quarantined") {
        insertQuarantine.run(id.source, id.digest, manifest.problem ?? "archive_quarantine");
        quarantinedRows++;
        continue;
      }
      for await (const row of ledger.documents.rows(id)) {
        if (row.kind !== "admitted" && row.kind !== "rejected") continue;
        const scope = row.kind === "admitted" ? row.evidence.shift : row.shift;
        if (scope !== shift.id) continue;
        references++;
        if (references > budget) {
          throw new RequestError(422, "round_budget", "收件范围内的证据行超过单轮容量");
        }
        if (row.kind === "admitted") {
          const evidence = row.evidence;
          const key = JSON.stringify(evidence);
          // `seq` records the order in which each exact version first passed
          // through this scan. Re-stating a version consumes a sequence number
          // but inserts no row, so it still keeps its original position.
          insertVersion.run(
            evidence.component, evidence.stage, key, evidence.id, evidence.observedAt,
            evidence.finding === "hold" ? 1 : 0, seq + 1, 0, key,
          );
          seq++;
          // Track the largest same-stage version group incrementally. Re-read
          // only this component/stage, never the whole round.
          const size = Number((db.prepare(
            "SELECT COUNT(*) AS n FROM versions WHERE component = ? AND stage = ?")
            .get(evidence.component, evidence.stage) as { n: number }).n);
          if (size > widestGroup) widestGroup = size;
          // A re-stated (identity, content) pair is the same version; its bytes
          // are still recorded so every readable original stays linked.
          insertOriginal.run(
            evidence.component, evidence.stage, key,
            id.source, id.digest, row.index, row.span.start, row.span.end);
        } else {
          rejectedRows++;
          insertRejected.run(
            row.component ?? "", row.code, row.evidenceId ?? null,
            id.source, id.digest, row.index, row.span.start, row.span.end);
        }
      }
    }

    db.exec(String.raw`UPDATE versions SET id_seq =
      (SELECT MIN(seq) FROM versions AS first WHERE first.evidence_id = versions.evidence_id)`);
    db.exec(String.raw`INSERT INTO conflicts (evidence_id, component, seq)
      SELECT v.evidence_id, v.component, MIN(v.id_seq) AS seq FROM versions AS v
      WHERE (SELECT COUNT(DISTINCT key) FROM versions AS other
             WHERE other.evidence_id = v.evidence_id) > 1
      GROUP BY v.evidence_id, v.component`);

    const insertComponent = db.prepare(
      "INSERT INTO components (component, status, findings, conflicts) VALUES (?, ?, ?, ?)");
    const statuses: StatusCounts = { complete: 0, incomplete: 0, blocked: 0 };
    for (const component of shift.components) {
      // The freeze stores the verdict (and the findings that produced it) so
      // counts and status filters never rescan evidence; page reads recompute
      // from the stored versions for the components actually shown. Only one
      // component's versions are live at a time, whatever the round size.
      const conflicts = componentConflicts(db, component);
      const view = examine(component, stagesOf(db, component), conflicts);
      statuses[view.status]++;
      insertComponent.run(component, view.status,
        JSON.stringify(view.findings), JSON.stringify([...conflicts]));
    }

    const duplicateOriginals = Number((db.prepare(String.raw`SELECT
      (SELECT COUNT(*) FROM originals) - (SELECT COUNT(*) FROM versions) AS n`).get() as
      { n: number }).n);

    const summary: RoundSummary = {
      round,
      shift: shift.id,
      area: shift.area,
      start: shift.start,
      end: shift.end,
      sources,
      documents,
      references,
      rejected: rejectedRows,
      quarantined: quarantinedRows,
      components: shift.components.length,
      complete: statuses.complete,
      statuses,
      widestGroup,
      createdAt: (options.now ?? (() => new Date().toISOString()))(),
    };
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)")
      .run("summary", JSON.stringify(summary));
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)")
      .run("duplicateOriginals", String(duplicateOriginals));
    return summary;
  } catch (error) {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    db.close();
  }
}

function stagesOf(db: DatabaseSync, component: string): ComponentReview["stages"] {
  const stages = emptyStages();
  for (const row of db.prepare(String.raw`SELECT stage, evidence_json FROM versions
    WHERE component = ? ORDER BY id_seq, seq`).iterate(component)) {
    const stage = row.stage as Stage;
    if (!(STAGES as readonly string[]).includes(stage)) throw new Error("轮内工序记录损坏");
    stages[stage].push({
      evidence: JSON.parse(row.evidence_json as string) as Evidence,
      originals: [],
    });
  }
  return stages;
}

function componentConflicts(db: DatabaseSync, component: string): Set<string> {
  const conflicts = new Set<string>();
  for (const row of db.prepare(
    "SELECT evidence_id FROM conflicts WHERE component = ? ORDER BY seq").iterate(component)) {
    conflicts.add(row.evidence_id as string);
  }
  return conflicts;
}

function attachOriginals(
  db: DatabaseSync,
  component: string,
  stages: ComponentReview["stages"],
): void {
  for (const stage of STAGES) {
    const byKey = new Map<string, Reference[]>();
    for (const row of db.prepare(String.raw`SELECT key, source, digest, row_index,
      span_start, span_end FROM originals WHERE component = ? AND stage = ? ORDER BY rowid`)
      .iterate(component, stage)) {
      const reference: Reference = {
        source: row.source as string,
        digest: row.digest as string,
        index: Number(row.row_index),
        span: { start: Number(row.span_start), end: Number(row.span_end) },
      };
      const list = byKey.get(row.key as string) ?? [];
      list.push(reference);
      byKey.set(row.key as string, list);
    }
    for (const version of stages[stage]) {
      version.originals = byKey.get(JSON.stringify(version.evidence)) ?? [];
    }
  }
}

function filterSql(options: DeskPageOptions): { where: string; params: (string | number)[] } {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (options.status !== undefined) {
    clauses.push("status = ?");
    params.push(options.status);
  }
  if (options.contains !== undefined) {
    clauses.push("instr(component, ?) > 0");
    params.push(options.contains);
  }
  return { where: clauses.length ? " AND " + clauses.join(" AND ") : "", params };
}

async function openRound(ledger: Ledger, shiftId: string, round: string): Promise<DatabaseSync> {
  const path = join(roundPath(ledger, round), "round.db");
  if (!(await isFile(path))) throw new RequestError(404, "round_missing", "该复核轮不存在");
  const db = openReadOnly(path);
  try {
    if (summaryOf(db).shift !== shiftId) {
      throw new RequestError(404, "round_missing", "该复核轮不属于此交班");
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export async function roundSummary(
  ledger: Ledger,
  shiftId: string,
  round: string,
): Promise<RoundSummary> {
  const db = await openRound(ledger, shiftId, round);
  try {
    return summaryOf(db);
  } finally {
    db.close();
  }
}

/**
 * Read one page of a frozen round. Only the components on this page (at most
 * 100) have their versions and originals materialized; totals and status
 * filters are answered from the round store, so they do not vary with limit.
 */
export async function deskPage(
  ledger: Ledger,
  shiftId: string,
  round: string,
  options: DeskPageOptions,
): Promise<DeskPage> {
  if (!Number.isSafeInteger(options.limit) || options.limit < 1 || options.limit > 100) {
    throw new RequestError(400, "desk_limit", "交班待办一次查询 1 到 100 个构件");
  }
  if (options.status !== undefined && !STATUSES.includes(options.status)) {
    throw new RequestError(400, "desk_status", "未知的复核状态");
  }
  const db = await openRound(ledger, shiftId, round);
  try {
    const summary = summaryOf(db);
    const filter = filterSql(options);
    const count = Number((db.prepare(
      `SELECT COUNT(*) AS n FROM components WHERE 1 = 1${filter.where}`)
      .get(...filter.params) as { n: number }).n);
    if (options.after !== undefined) {
      const cursor = db.prepare(
        `SELECT 1 AS hit FROM components WHERE component = ?${filter.where}`)
        .get(options.after, ...filter.params);
      if (!cursor) throw new RequestError(400, "desk_cursor", "该续页位置不属于当前筛选条件");
    }
    const rows = db.prepare(String.raw`SELECT component FROM components
      WHERE 1 = 1${filter.where}
      ${options.after === undefined ? "" : "AND component > ?"}
      ORDER BY component LIMIT ?`).all(
      ...filter.params,
      ...(options.after === undefined ? [] : [options.after]),
      options.limit + 1,
    ) as Array<{ component: string }>;
    const hasMore = rows.length > options.limit;
    const page = rows.slice(0, options.limit).map(row => row.component);
    const components = page.map(component => {
      const stages = stagesOf(db, component);
      attachOriginals(db, component, stages);
      return deskRow(examine(component, stages, componentConflicts(db, component)));
    });
    return {
      round: summary.round,
      shift: summary.shift,
      area: summary.area,
      start: summary.start,
      end: summary.end,
      sources: summary.sources,
      total: count,
      complete: summary.complete,
      statuses: summary.statuses,
      references: summary.references,
      documents: summary.documents,
      next: hasMore ? page[page.length - 1]! : null,
      components,
      quarantineCount: summary.quarantined,
      duplicateOriginals: Number(metaValue(db, "duplicateOriginals")),
    };
  } finally {
    db.close();
  }
}

function metaValue(db: DatabaseSync, key: string): string {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as
    { value: string } | undefined;
  if (!row) throw new Error("复核轮元数据不完整");
  return row.value;
}
