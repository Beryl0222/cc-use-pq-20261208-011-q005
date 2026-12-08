import { STAGES } from "../register/registry.js";
import type { Stage } from "../register/registry.js";
import type { Evidence, Reference, RejectionCode } from "../register/intake.js";

export interface EvidenceVersion {
  evidence: Evidence;
  originals: Reference[];
}

export interface Rejection {
  code: RejectionCode;
  component?: string;
  evidenceId?: string;
  original: Reference;
}

export type Finding =
  | { code: "missing"; stage: Stage }
  | { code: "competing_records"; stage: Stage; evidenceIds: string[] }
  | { code: "identity_conflict"; evidenceId: string }
  | { code: "held"; stage: Stage; evidenceId: string }
  | { code: "out_of_order"; earlier: Stage; later: Stage };

export interface ComponentReview {
  component: string;
  status: "complete" | "incomplete" | "blocked";
  findings: Finding[];
  stages: Record<Stage, EvidenceVersion[]>;
}

export interface ShiftReview {
  shift: string;
  area: string;
  start: string;
  end: string;
  complete: string[];
  components: ComponentReview[];
  rejected: Rejection[];
  quarantined: Array<{ source: string; digest: string; problem: string }>;
  duplicateOriginals: number;
}

export interface ReviewBudget {
  references: number;
  bytes: number;
}

export function emptyStages(): ComponentReview["stages"] {
  return { lift: [], observe: [], align: [], weld: [] };
}

/**
 * Derive findings from one component's four stage lists. Used both by the
 * all-in-memory review and by the paged review, which feeds it the stage
 * lists read back from the round store for a single component (at most one
 * page of components is ever materialized at a time).
 */
export function examine(
  component: string,
  stages: ComponentReview["stages"],
  identityConflicts: ReadonlySet<string>,
): ComponentReview {
  const findings: Finding[] = [];
  for (const evidenceId of identityConflicts) findings.push({ code: "identity_conflict", evidenceId });
  for (const stage of STAGES) {
    const values = stages[stage];
    if (values.length === 0) findings.push({ code: "missing", stage });
    if (values.length > 1) {
      findings.push({
        code: "competing_records",
        stage,
        evidenceIds: [...new Set(values.map(value => value.evidence.id))],
      });
    }
    for (const value of values) {
      if (value.evidence.finding === "hold") {
        findings.push({ code: "held", stage, evidenceId: value.evidence.id });
      }
    }
  }
  let previous: Evidence | undefined;
  for (const stage of STAGES) {
    const candidates = stages[stage];
    if (candidates.length !== 1) continue;
    const next = candidates[0]!.evidence;
    if (previous && previous.observedAt >= next.observedAt) {
      findings.push({ code: "out_of_order", earlier: previous.stage, later: next.stage });
    }
    previous = next;
  }
  let status: ComponentReview["status"] = "complete";
  if (findings.some(finding => finding.code !== "missing")) status = "blocked";
  else if (findings.length) status = "incomplete";
  return { component, status, findings, stages };
}
