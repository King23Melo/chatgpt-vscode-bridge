import { createHash } from "node:crypto";
import { invalidateDependents, validateDependencyGraph, type AssignmentState } from "./assignment-scheduler.js";

export interface DurableAssignment {
  schemaVersion: 1;
  assignmentId: string;
  issueNumber: number;
  taskId: string;
  dependsOn: string[];
  state: AssignmentState | "cancelled";
  revision: number;
  updatedAt: string;
  startedAt?: string;
  /** Last time the scheduler durably dispatched this assignment. */
  lastDispatchedAt?: string;
  completedStepIds: string[];
  nextStepIndex: number;
  slotHeld?: boolean;
  /** Durable test-only pause position; never inferred from an ordinary failure. */
  pausedAtCheckpoint?: number | undefined;
  failedStepId?: string | undefined;
  activeStepId?: string | undefined;
  /** SHA-256 of the immutable task envelope used to create this assignment. */
  planSha256?: string;
  /** Immutable identity copied from the current GitHub task envelope. */
  expectedWorkspaceRoot?: string;
  envelopeRevision?: number;
  error?: string;
  leadEngineer?: { decision: "accepted" | "rejected" | "resumed" | "cancelled"; actor: string; reason?: string; at: string };
}
export type LeadEngineerCommand =
  | { action: "accept"; assignmentId: string }
  | { action: "reject"; assignmentId: string; reason: string }
  | { action: "resolve"; assignmentId: string; resolution: "resume" | "cancel"; reason?: string };

export function parseLeadEngineerCommand(body: string): LeadEngineerCommand | undefined {
  const match = body.trim().match(/^\/(?:mqaphi|bridge)\s+(accept|reject|resolve)\s+([A-Za-z0-9._-]{1,80})(?:\s+(resume|cancel))?(?:\s+--([\s\S]{0,500}))?\s*$/i);
  if (!match) return undefined;
  const action = match[1]!.toLowerCase(), assignmentId = match[2]!;
  const reason = match[4]?.trim();
  if (action === "accept") return { action, assignmentId };
  if (action === "reject") {
    if (!reason) throw new Error("Reject requires a reason after --.");
    return { action: "reject", assignmentId, reason };
  }
  const resolution = match[3]?.toLowerCase();
  if (resolution !== "resume" && resolution !== "cancel") throw new Error("Resolve requires either resume or cancel.");
  return { action: "resolve", assignmentId, resolution, ...(reason ? { reason } : {}) };
}

export function validateDurableAssignment(value: unknown): DurableAssignment {
  if (!value || typeof value !== "object") throw new Error("Invalid durable assignment record.");
  const record = value as DurableAssignment;
  const validId = (id: unknown): id is string => typeof id === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(id);
  const validTimestamp = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
  const validLeadEngineer = record.leadEngineer === undefined ||
    (!!record.leadEngineer && typeof record.leadEngineer === "object" &&
      ["accepted","rejected","resumed","cancelled"].includes(record.leadEngineer.decision) &&
      typeof record.leadEngineer.actor === "string" && /^[A-Za-z0-9-]{1,39}$/.test(record.leadEngineer.actor) &&
      validTimestamp(record.leadEngineer.at) &&
      (record.leadEngineer.reason === undefined || typeof record.leadEngineer.reason === "string"));
  if (record.schemaVersion !== 1 || !validId(record.assignmentId) ||
      !Number.isInteger(record.issueNumber) || record.issueNumber < 1 ||
      !validId(record.taskId) || !Array.isArray(record.dependsOn) || !record.dependsOn.every(validId) ||
      new Set(record.dependsOn).size !== record.dependsOn.length ||
      !Array.isArray(record.completedStepIds) || !record.completedStepIds.every(validId) ||
      new Set(record.completedStepIds).size !== record.completedStepIds.length ||
      (record.activeStepId !== undefined && !validId(record.activeStepId)) ||
      (record.failedStepId !== undefined && !validId(record.failedStepId)) ||
      (record.pausedAtCheckpoint !== undefined && (!Number.isSafeInteger(record.pausedAtCheckpoint) || record.pausedAtCheckpoint < 1 || record.pausedAtCheckpoint !== record.nextStepIndex)) ||
      (record.slotHeld !== undefined && typeof record.slotHeld !== "boolean") ||
      (record.startedAt !== undefined && !validTimestamp(record.startedAt)) ||
      (record.lastDispatchedAt !== undefined && !validTimestamp(record.lastDispatchedAt)) ||
      (record.error !== undefined && typeof record.error !== "string") ||
      !validLeadEngineer ||
      (record.planSha256 !== undefined && !/^[a-f0-9]{64}$/.test(record.planSha256)) ||
      (record.expectedWorkspaceRoot !== undefined && (typeof record.expectedWorkspaceRoot !== "string" || !record.expectedWorkspaceRoot.trim())) ||
      (record.envelopeRevision !== undefined && (!Number.isSafeInteger(record.envelopeRevision) || record.envelopeRevision < 1)) ||
      !Number.isInteger(record.nextStepIndex) || record.nextStepIndex < 0 ||
      !Number.isInteger(record.revision) || record.revision < 1 ||
      !["queued","blocked","running","paused-at-checkpoint","agent-succeeded-awaiting-review","lead-engineer-accepted","failed-awaiting-resolution","reopened-ready-to-resume","invalidated-dependency-review","cancelled"].includes(record.state) ||
      !validTimestamp(record.updatedAt)) throw new Error("Durable assignment record failed schema validation.");
  return record;
}

function canonicalizePlanValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizePlanValue);
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return Object.fromEntries(Object.keys(object).sort().map(key => [key, canonicalizePlanValue(object[key])]));
  }
  return value;
}

export function assignmentPlanFingerprint(task: { taskId: string; operation: string; args: Record<string, unknown> }): string {
  // Canonicalize object keys so harmless JSON property reordering does not look
  // like a plan change. Arrays remain ordered because step/dependency order matters.
  return createHash("sha256").update(JSON.stringify(canonicalizePlanValue(task))).digest("hex");
}

export function assertAssignmentEnvelopeIdentity(
  record: DurableAssignment,
  expected: { assignmentId: string; issueNumber: number; taskId: string; dependsOn: string[]; expectedWorkspaceRoot: string; envelopeRevision: number }
): void {
  if (record.assignmentId !== expected.assignmentId ||
      record.issueNumber !== expected.issueNumber ||
      record.taskId !== expected.taskId ||
      JSON.stringify(record.dependsOn) !== JSON.stringify(expected.dependsOn) ||
      record.expectedWorkspaceRoot !== expected.expectedWorkspaceRoot ||
      record.envelopeRevision !== expected.envelopeRevision) {
    throw new Error("Assignment identity, workspace binding, dependency metadata, or envelope revision changed; refusing to reuse its durable state.");
  }
}

export function makeDurableAssignment(input: { assignmentId: string; issueNumber: number; taskId: string; dependsOn: string[]; planSha256: string; expectedWorkspaceRoot?: string; envelopeRevision?: number }): DurableAssignment {
  return { schemaVersion: 1, ...input, state: "queued", revision: 1, updatedAt: new Date().toISOString(), completedStepIds: [], nextStepIndex: 0 };
}

/** Bind an old, untouched queued record to its first observed immutable plan. */
export function bindAssignmentPlan(record: DurableAssignment, planSha256: string): DurableAssignment {
  if (!/^[a-f0-9]{64}$/.test(planSha256)) throw new Error("Invalid assignment plan fingerprint.");
  if (record.planSha256 !== undefined) {
    if (record.planSha256 !== planSha256) throw new Error("Assignment plan changed after its durable record was created; refusing to reuse its checkpoint.");
    return record;
  }
  if (record.state !== "queued" || record.nextStepIndex !== 0 || record.completedStepIds.length !== 0 || record.activeStepId !== undefined) {
    throw new Error("Legacy assignment has no plan fingerprint and has progressed; refusing to resume it because its original plan cannot be verified. Create a new assignment.");
  }
  return transitionAssignment(record, { planSha256 });
}

/**
 * Central durable-state transition graph. State-preserving revisions are allowed;
 * every state-changing edge must be explicitly listed here.
 */
const ASSIGNMENT_TRANSITIONS: Readonly<Record<DurableAssignment["state"], ReadonlySet<DurableAssignment["state"]>>> = {
  queued: new Set(["queued", "running", "failed-awaiting-resolution", "invalidated-dependency-review"]),
  blocked: new Set(["blocked", "failed-awaiting-resolution", "invalidated-dependency-review"]),
  running: new Set(["running", "paused-at-checkpoint", "agent-succeeded-awaiting-review", "failed-awaiting-resolution", "invalidated-dependency-review"]),
  "paused-at-checkpoint": new Set(["paused-at-checkpoint", "failed-awaiting-resolution", "invalidated-dependency-review", "reopened-ready-to-resume", "cancelled"]),
  "agent-succeeded-awaiting-review": new Set(["agent-succeeded-awaiting-review", "lead-engineer-accepted", "invalidated-dependency-review"]),
  "lead-engineer-accepted": new Set(["lead-engineer-accepted", "invalidated-dependency-review"]),
  "failed-awaiting-resolution": new Set(["failed-awaiting-resolution", "invalidated-dependency-review", "reopened-ready-to-resume", "cancelled"]),
  "reopened-ready-to-resume": new Set(["reopened-ready-to-resume", "running", "failed-awaiting-resolution", "invalidated-dependency-review"]),
  "invalidated-dependency-review": new Set(["invalidated-dependency-review", "reopened-ready-to-resume", "cancelled"]),
  cancelled: new Set(["cancelled"])
};

export function isAllowedAssignmentTransition(from: DurableAssignment["state"], to: DurableAssignment["state"]): boolean {
  return ASSIGNMENT_TRANSITIONS[from].has(to);
}

export function transitionAssignment(record: DurableAssignment, patch: Partial<DurableAssignment>): DurableAssignment {
  const nextState = patch.state ?? record.state;
  if (!isAllowedAssignmentTransition(record.state, nextState)) {
    throw new Error(`Illegal assignment lifecycle transition: ${record.state} -> ${nextState}.`);
  }
  const next = validateDurableAssignment({ ...record, ...patch, revision: record.revision + 1, updatedAt: new Date().toISOString() });
  return next;
}

/** Persist a completed in-flight step without undoing a concurrent Lead Engineer invalidation. */
export function checkpointAssignmentStep(record: DurableAssignment, stepId: string, nextStepIndex: number): DurableAssignment {
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(stepId) || !Number.isInteger(nextStepIndex) ||
      nextStepIndex !== record.nextStepIndex + 1) {
    throw new Error("Assignment step checkpoint must advance exactly one position.");
  }
  if (record.state !== "running" && record.state !== "invalidated-dependency-review" &&
      record.state !== "failed-awaiting-resolution") {
    throw new Error(`Cannot checkpoint a step while assignment state is ${record.state}.`);
  }
  const completedStepIds = record.completedStepIds.includes(stepId)
    ? record.completedStepIds
    : [...record.completedStepIds, stepId];
  const stopped = record.state === "invalidated-dependency-review" ||
    record.state === "failed-awaiting-resolution";
  return transitionAssignment(record, {
    state: stopped ? record.state : "running",
    slotHeld: stopped ? record.slotHeld === true : true,
    activeStepId: undefined,
    failedStepId: undefined,
    nextStepIndex,
    completedStepIds
  });
}

/** Fail closed when an assignment's issue identity or executable plan changes. */
export function markAssignmentIntegrityFailure(record: DurableAssignment, reason: string): DurableAssignment {
  if (record.state === "invalidated-dependency-review" || record.state === "cancelled") return record;
  const completed = record.state === "agent-succeeded-awaiting-review" || record.state === "lead-engineer-accepted";
  if (record.state === "queued" || record.state === "blocked" || record.state === "running" || record.state === "paused-at-checkpoint" || record.state === "reopened-ready-to-resume" ||
      record.state === "failed-awaiting-resolution" || completed) {
    if (record.state === "failed-awaiting-resolution" && record.error?.includes("integrity failure")) return record;
    return transitionAssignment(record, {
      state: completed ? "invalidated-dependency-review" : "failed-awaiting-resolution",
      slotHeld: completed ? false : true,
      activeStepId: undefined,
      pausedAtCheckpoint: undefined,
      error: `Assignment integrity failure: ${reason}`.slice(0, 3000)
    });
  }
  throw new Error(reason);
}

export function applyLeadEngineerCommand(record: DurableAssignment, command: LeadEngineerCommand, actor: string): DurableAssignment {
  if (record.assignmentId !== command.assignmentId) throw new Error("Command assignment ID does not match the record.");
  if (command.action === "accept") {
    if (record.state !== "agent-succeeded-awaiting-review") throw new Error("Only agent-succeeded assignments can be accepted.");
    return transitionAssignment(record, { state: "lead-engineer-accepted", leadEngineer: { decision: "accepted", actor, at: new Date().toISOString() } });
  }
  if (command.action === "reject") {
    if (record.state === "invalidated-dependency-review" &&
        record.leadEngineer?.decision === "rejected" &&
        record.leadEngineer.actor === actor &&
        record.leadEngineer.reason === command.reason) {
      return record; // Idempotent replay after restart or partial dependent-state persistence.
    }
    if (record.state !== "agent-succeeded-awaiting-review" && record.state !== "lead-engineer-accepted") {
      throw new Error("Only completed assignments can be rejected.");
    }
    return transitionAssignment(record, { state: "invalidated-dependency-review", error: command.reason, leadEngineer: { decision: "rejected", actor, reason: command.reason, at: new Date().toISOString() } });
  }
  if (record.state !== "failed-awaiting-resolution" && record.state !== "invalidated-dependency-review" && record.state !== "paused-at-checkpoint") throw new Error("Resolve applies only to failed, paused, or invalidated assignments.");
  if (command.resolution === "cancel") return transitionAssignment(record, { state: "cancelled", slotHeld: false, pausedAtCheckpoint: undefined, leadEngineer: { decision: "cancelled", actor, ...(command.reason ? { reason: command.reason } : {}), at: new Date().toISOString() } });
  return transitionAssignment(record, { state: "reopened-ready-to-resume", slotHeld: false, pausedAtCheckpoint: undefined, leadEngineer: { decision: "resumed", actor, ...(command.reason ? { reason: command.reason } : {}), at: new Date().toISOString() } });
}

export function invalidateDurableDependents(records: readonly DurableAssignment[], rejectedId: string, actor?: string, reason?: string): DurableAssignment[] {
  const graph = records.map(r => ({ id: r.assignmentId, dependsOn: r.dependsOn, state: r.state === "cancelled" ? "invalidated-dependency-review" as const : r.state as AssignmentState }));
  const invalidated = new Set(invalidateDependents(graph, rejectedId).filter(r => r.state === "invalidated-dependency-review").map(r => r.id));
  return records.map(record => {
    if (!invalidated.has(record.assignmentId) || record.state === "invalidated-dependency-review" || record.state === "cancelled") return record;
    return transitionAssignment(record, {
      state: "invalidated-dependency-review",
      slotHeld: record.state === "running" || record.state === "failed-awaiting-resolution" || record.slotHeld === true,
      error: reason ?? `Dependency ${rejectedId} was rejected; Lead Engineer review required.`,
      ...(record.assignmentId === rejectedId && actor
        ? { leadEngineer: { decision: "rejected" as const, actor, ...(reason ? { reason } : {}), at: new Date().toISOString() } }
        : {})
    });
  });
}

export function countOccupiedSlots(records: readonly DurableAssignment[]): number {
  return records.filter(r => r.state === "running" || r.state === "paused-at-checkpoint" || r.state === "failed-awaiting-resolution" || (r.state === "invalidated-dependency-review" && r.slotHeld === true)).length;
}

export function validateAssignmentCollection(records: readonly DurableAssignment[]): void {
  const ids = new Set<string>();
  for (const record of records) {
    validateDurableAssignment(record);
    if (ids.has(record.assignmentId)) throw new Error(`Duplicate durable assignment ${record.assignmentId}.`);
    ids.add(record.assignmentId);
  }
  // Dependencies may temporarily be absent when an upstream issue's identity
  // or assignment ID has drifted. Preserve the record but fail closed at the
  // scheduler: that assignment stays blocked while independent work proceeds.
  validateDependencyGraph(
    records.map(r => ({ id: r.assignmentId, dependsOn: r.dependsOn, state: r.state === "cancelled" ? "queued" : r.state as AssignmentState })),
    { allowMissingDependencies: true }
  );
}

/**
 * Convert work that was persisted as running when a new agent process starts
 * into a held failure. Never replay an uncertain in-flight operation
 * automatically; preserve the completed-step checkpoint for explicit review.
 */
export function recoverInterruptedAssignment(record: DurableAssignment): DurableAssignment {
  if (record.state !== "running") return record;
  const interruptedStep = record.activeStepId;
  return transitionAssignment(record, {
    state: "failed-awaiting-resolution",
    slotHeld: true,
    ...(interruptedStep ? { failedStepId: interruptedStep } : {}),
    activeStepId: undefined,
    error: interruptedStep
      ? `Agent restarted while step "${interruptedStep}" was in progress. Its side effects may be partial; inspect workspace state before issuing /mqaphi resolve <id> resume or cancel.`
      : "Agent restarted while this assignment was running. Inspect workspace effects, then issue /bridge resolve <id> resume or cancel."
  });
}

const ASSIGNMENT_LIFECYCLE_LABELS = new Set([
  "bridge-blocked", "bridge-running", "bridge-failed", "bridge-review",
  "bridge-complete", "bridge-invalidated"
]);

/**
 * A missing durable comment must not silently reset an assignment that has
 * already entered the lifecycle. Labels and the in-process cache are secondary
 * tamper/deletion indicators; if either exists, recovery fails closed.
 */
export function assertAssignmentCanInitialize(
  hasDurableRecord: boolean,
  hasCachedRecord: boolean,
  labels: readonly string[],
  hasProgressMarker = false
): void {
  if (hasDurableRecord) return;
  if (hasCachedRecord || hasProgressMarker || labels.some(label => ASSIGNMENT_LIFECYCLE_LABELS.has(label))) {
    throw new Error("Durable assignment state is missing despite an existing lifecycle marker; refusing to reinitialize and replay work.");
  }
}

/** Progress comments prove an assignment entered execution even if its state comment disappears. */
export function hasAssignmentProgressMarker(commentBodies: readonly string[]): boolean {
  const marker = /<!--\s*bridge-(?:started|assignment-started|step-started|step-result|result|assignment-report):/;
  return commentBodies.some(body => marker.test(body));
}
