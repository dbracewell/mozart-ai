// Human approval gates (docs/04-workflow.md): G1 features, G2 design (high-risk or always), G3 sprint
// start. Gate state is derived from the event log.
import { createHash } from "node:crypto";
import type { ProjectConfig } from "../config/project.ts";
import { LAYOUT, type Ledger } from "../ledger/ledger.ts";
import type { MozartEvent } from "../ledger/schemas.ts";

export type GateName = "features" | "design" | "sprint";

export class GateError extends Error {}

export function featuresHash(ledger: Ledger): string | undefined {
  const text = ledger.readText(LAYOUT.features);
  return text === undefined ? undefined : createHash("sha256").update(text).digest("hex").slice(0, 16);
}

/** Index of the last event of `type`, or -1. */
function lastIndex(ledger: Ledger, type: string): number {
  return ledger.events().reduce((acc, e, i) => (e.type === type ? i : acc), -1);
}

export interface GateStatus {
  featuresDrafted: boolean;
  featuresApproved: boolean;
  /** features.md changed after it was approved. */
  featuresChangedSinceApproval: boolean;
  designDrafted: boolean;
  designApprovalRequired: boolean;
  designApproved: boolean;
  planReady: boolean;
  /** The current sprint was approved (G3) after it was last planned. Independent of later feature changes. */
  sprintApproved: boolean;
  sprintDone: boolean;
}

function sprintApproved(evs: MozartEvent[], id: string, project: ProjectConfig): boolean {
  if (project.workflow.gates.sprint_start === "auto") return true;
  let planned = -1;
  let approved = -1;
  evs.forEach((e, i) => {
    if (e.data?.sprint !== id) return;
    if (e.type === "plan.ready") planned = i;
    if (e.type === "sprint.approved") approved = i;
  });
  return approved > planned;
}

export function designApprovalRequired(ledger: Ledger, project: ProjectConfig): boolean {
  const mode = project.workflow.gates.design_approval;
  if (mode === "never") return false;
  if (mode === "always") return true;
  try {
    return ledger.epics().some((e) => e.risk === "high");
  } catch {
    return true; // unreadable epics: be conservative
  }
}

export function gateStatus(ledger: Ledger, project: ProjectConfig): GateStatus {
  const evs = ledger.events();
  const approved = [...evs].reverse().find((e) => e.type === "features.approved");
  const hash = featuresHash(ledger);
  const featuresApproved = !!approved && approved.data?.hash === hash;
  const iApproved = lastIndex(ledger, "features.approved");
  const iDesign = lastIndex(ledger, "design.drafted");
  const iPlan = lastIndex(ledger, "plan.ready");
  const designDrafted = featuresApproved && iDesign > iApproved;
  const planReady = designDrafted && iPlan > iDesign;
  const sprint = ledger.currentSprint();
  return {
    featuresDrafted: hash !== undefined,
    featuresApproved,
    featuresChangedSinceApproval: !!approved && !featuresApproved,
    designDrafted,
    designApprovalRequired: designDrafted && designApprovalRequired(ledger, project),
    designApproved: designDrafted && lastIndex(ledger, "design.approved") > iDesign,
    planReady,
    sprintApproved: !!sprint && sprintApproved(evs, sprint.id, project),
    sprintDone: sprint?.status === "done",
  };
}

/** Records a human approval. Throws GateError when the gate is not ready to approve. */
export function approve(ledger: Ledger, project: ProjectConfig, gate: GateName): string {
  const st = gateStatus(ledger, project);
  if (gate === "features") {
    const hash = featuresHash(ledger);
    if (!hash) throw new GateError("there is no .mozart/product/features.md yet: run `mozart chat pm` first");
    ledger.appendEvent("features.approved", { data: { hash } });
    ledger.appendEvent("human.approval", { data: { gate: "G1" } });
    return "Features approved (G1). Next: `mozart plan`.";
  }
  if (gate === "design") {
    if (!st.designDrafted)
      throw new GateError("there is no design for the approved features yet: run `mozart plan`");
    ledger.appendEvent("design.approved");
    ledger.appendEvent("human.approval", { data: { gate: "G2" } });
    return st.planReady
      ? "Design approved (G2). Next: `mozart approve sprint`, then `mozart run`."
      : "Design approved (G2). Next: `mozart plan` to write the backlog.";
  }
  if (!st.planReady) throw new GateError("there is no sprint plan yet: run `mozart plan`");
  if (st.sprintDone)
    throw new GateError("the current sprint is done: plan the next one with `mozart plan --next`");
  if (st.designApprovalRequired && !st.designApproved)
    throw new GateError("the design has high-risk epics and needs approval first: `mozart approve design`");
  const sprint = ledger.currentSprint()!;
  ledger.appendEvent("sprint.approved", { data: { sprint: sprint.id } });
  ledger.appendEvent("human.approval", { data: { gate: "G3" } });
  return `Sprint ${sprint.id} approved (G3). Next: \`mozart run\`.`;
}
