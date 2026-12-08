import { RequestError } from "../ledger/contracts.js";
import type { Ledger } from "../ledger/receive.js";
import { emptyStages, examine } from "./analysis.js";
import type {
  ComponentReview, EvidenceVersion, ShiftReview, Rejection, ReviewBudget,
} from "./analysis.js";
import type { Evidence, Reference } from "../register/intake.js";

export type {
  ComponentReview, Finding, Rejection, ReviewBudget, ShiftReview,
} from "./analysis.js";

const DEFAULT_BUDGET = { references: 8192, bytes: 8 * 1024 * 1024 };

type Versions = Map<string, Map<string, EvidenceVersion>>;

function addVersion(versions: Versions, evidence: Evidence, reference: Reference): void {
  let group = versions.get(evidence.id);
  if (!group) {
    group = new Map();
    versions.set(evidence.id, group);
  }
  const key = JSON.stringify(evidence);
  const existing = group.get(key);
  if (existing) existing.originals.push(reference);
  else group.set(key, { evidence, originals: [reference] });
}

function distribute(
  versions: Versions,
  components: Map<string, ComponentReview["stages"]>,
): { conflicts: Map<string, Set<string>>; duplicateOriginals: number } {
  let duplicateOriginals = 0;
  const conflicts = new Map<string, Set<string>>();
  for (const [id, group] of versions) {
    for (const value of group.values()) {
      const { component, stage } = value.evidence;
      const stages = components.get(component);
      if (!stages) throw new Error("登记构件与归档证据不一致");
      stages[stage].push(value);
      duplicateOriginals += value.originals.length - 1;
      if (group.size > 1) {
        const ids = conflicts.get(component) ?? new Set();
        ids.add(id);
        conflicts.set(component, ids);
      }
    }
  }
  return { conflicts, duplicateOriginals };
}

/**
 * Whole-shift review held entirely in memory. Retained for callers that can
 * afford it; it still refuses (review_limit) when the scope exceeds the
 * capacity budget. Paginated callers should use the round store instead.
 */
export async function reviewShift(
  ledger: Ledger,
  shiftId: string,
  budget: ReviewBudget = DEFAULT_BUDGET,
): Promise<ShiftReview> {
  const shift = ledger.registry.shift(shiftId);
  if (!shift) throw new RequestError(404, "shift_missing", "交班范围未登记");
  const versions: Versions = new Map();
  const rejected: Rejection[] = [];
  const quarantined: ShiftReview["quarantined"] = [];
  let referenceCount = 0;
  let referenceBytes = 0;
  const catalog = await ledger.documents.list();
  for (const id of catalog) {
    const source = ledger.registry.source(id.source);
    if (!source) throw new Error("档案来源未登记");
    const manifest = await ledger.documents.manifest(id);
    if (manifest.status === "quarantined") {
      if (source.areas.includes(shift.area)) {
        quarantined.push({ ...id, problem: manifest.problem ?? "archive_quarantine" });
      }
      continue;
    }
    for await (const row of ledger.documents.rows(id)) {
      if (row.kind !== "admitted" && row.kind !== "rejected") continue;
      const scope = row.kind === "admitted" ? row.evidence.shift : row.shift;
      if (scope !== shift.id) continue;
      referenceCount++;
      referenceBytes += row.span.end - row.span.start;
      if (referenceCount > budget.references || referenceBytes > budget.bytes) {
        throw new RequestError(422, "review_limit", "交班依据超过单次复核容量");
      }
      const reference: Reference = { ...id, index: row.index, span: row.span };
      if (row.kind === "admitted") addVersion(versions, row.evidence, reference);
      else rejected.push({
        code: row.code,
        ...(row.component ? { component: row.component } : {}),
        ...(row.evidenceId ? { evidenceId: row.evidenceId } : {}),
        original: reference,
      });
    }
  }
  const components = new Map(shift.components.map(component => [component, emptyStages()]));
  const { conflicts, duplicateOriginals } = distribute(versions, components);
  const results = Array.from(components, ([component, stages]) =>
    examine(component, stages, conflicts.get(component) ?? new Set()));
  return {
    shift: shift.id,
    area: shift.area,
    start: shift.start,
    end: shift.end,
    complete: results.filter(result => result.status === "complete").map(result => result.component),
    components: results,
    rejected,
    quarantined,
    duplicateOriginals,
  };
}
