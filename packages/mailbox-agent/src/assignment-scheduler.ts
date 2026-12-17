export type AssignmentState = "queued" | "blocked" | "running" | "paused-at-checkpoint" | "agent-succeeded-awaiting-review" | "lead-engineer-accepted" | "failed-awaiting-resolution" | "reopened-ready-to-resume" | "invalidated-dependency-review";
export type AssignmentPriority = "critical" | "high" | "normal" | "low";
export interface AssignmentRecord {
  id: string;
  dependsOn: string[];
  state: AssignmentState;
  priority?: AssignmentPriority;
  criticalPathScore?: number;
  riskScore?: number;
  createdAt?: string;
  lastDispatchedAt?: string;
}
export interface AssignmentDecision { id: string; eligible: boolean; reason: string; blockedBy: string[]; }
export interface AssignmentRankingMetadata {
  priority?: AssignmentPriority;
  criticalPathScore?: number;
  riskScore?: number;
}

/** Parse operational ranking labels strictly; ambiguous metadata must never silently affect dispatch order. */
export function parseAssignmentRankingLabels(labels: readonly string[]): AssignmentRankingMetadata {
  const normalized = labels.map(label => label.trim().toLowerCase());
  const readSingle = (prefix: string): string | undefined => {
    const matches = normalized.filter(label => label.startsWith(prefix + ":"));
    if (matches.length > 1) throw new Error(`Duplicate ${prefix} ranking labels are ambiguous.`);
    return matches[0];
  };
  const priorityLabel = readSingle("priority");
  const criticalPathLabel = readSingle("critical-path");
  const riskLabel = readSingle("risk");
  const result: AssignmentRankingMetadata = {};
  if (priorityLabel !== undefined) {
    const match = priorityLabel.match(/^priority:(critical|high|normal|low)$/);
    if (!match) throw new Error("Malformed priority ranking label; expected priority:critical|high|normal|low.");
    result.priority = match[1] as AssignmentPriority;
  }
  const parseScore = (label: string | undefined, prefix: "critical-path" | "risk"): number | undefined => {
    if (label === undefined) return undefined;
    const match = label.match(new RegExp("^" + prefix + ":(\\d{1,3})$"));
    if (!match) throw new Error(`Malformed ${prefix} ranking label; expected an integer from 0 to 100.`);
    const score = Number(match[1]);
    if (!Number.isSafeInteger(score) || score < 0 || score > 100) {
      throw new Error(`Invalid ${prefix} ranking score; expected an integer from 0 to 100.`);
    }
    return score;
  };
  const criticalPathScore = parseScore(criticalPathLabel, "critical-path");
  const riskScore = parseScore(riskLabel, "risk");
  if (criticalPathScore !== undefined) result.criticalPathScore = criticalPathScore;
  if (riskScore !== undefined) result.riskScore = riskScore;
  return result;
}
// A dependency is a governance gate, not merely an execution-completion gate.
// Work is eligible only after every prerequisite has been explicitly accepted by the Lead Engineer.
const SUCCESS = new Set<AssignmentState>(["lead-engineer-accepted"]);

export function validateDependencyGraph(records: readonly AssignmentRecord[], options: { allowMissingDependencies?: boolean } = {}): void {
  const byId = new Map<string, AssignmentRecord>();
  for (const record of records) {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(record.id)) throw new Error(`Invalid assignment ID: ${record.id}`);
    if (byId.has(record.id)) throw new Error(`Duplicate assignment ID: ${record.id}`);
    if (record.priority !== undefined && !["critical", "high", "normal", "low"].includes(record.priority)) throw new Error(`Assignment ${record.id} has invalid priority metadata.`);
    for (const [name, score] of [["criticalPathScore", record.criticalPathScore], ["riskScore", record.riskScore]] as const) {
      if (score !== undefined && (!Number.isSafeInteger(score) || score < 0 || score > 100)) throw new Error(`Assignment ${record.id} has invalid ${name}; expected an integer from 0 to 100.`);
    }
    for (const [name, timestamp] of [["createdAt", record.createdAt], ["lastDispatchedAt", record.lastDispatchedAt]] as const) {
      if (timestamp !== undefined && (typeof timestamp !== "string" || !Number.isFinite(Date.parse(timestamp)))) throw new Error(`Assignment ${record.id} has invalid ${name} timestamp.`);
    }
    byId.set(record.id, record);
  }
  for (const record of records) {
    const seen = new Set<string>();
    for (const dependency of record.dependsOn) {
      if (dependency === record.id) throw new Error(`Assignment ${record.id} cannot depend on itself.`);
      if (!byId.has(dependency) && !options.allowMissingDependencies) throw new Error(`Assignment ${record.id} has unknown dependency ${dependency}.`);
      if (seen.has(dependency)) throw new Error(`Assignment ${record.id} repeats dependency ${dependency}.`);
      seen.add(dependency);
    }
  }
  const visiting = new Set<string>(), visited = new Set<string>();
  const visit = (id: string): void => {
    if (visiting.has(id)) throw new Error(`Dependency cycle detected at assignment ${id}.`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of byId.get(id)!.dependsOn) {
      // Missing dependencies are permitted only in fail-closed scheduling mode;
      // they are reported as blockers by evaluateAssignment, not traversed.
      if (byId.has(dependency)) visit(dependency);
    }
    visiting.delete(id); visited.add(id);
  };
  for (const id of byId.keys()) visit(id);
}
export function evaluateAssignment(record: AssignmentRecord, all: readonly AssignmentRecord[]): AssignmentDecision {
  const byId = new Map(all.map(item => [item.id, item]));
  if (record.state === "paused-at-checkpoint") return { id: record.id, eligible: false, reason: "Assignment is deliberately paused at a durable test checkpoint; explicit Lead Engineer resume is required.", blockedBy: [] };
  if (record.state === "failed-awaiting-resolution") return { id: record.id, eligible: false, reason: "Assignment failure requires Lead Engineer resolution; its slot remains blocked.", blockedBy: [] };
  if (record.state === "invalidated-dependency-review") return { id: record.id, eligible: false, reason: "Lead Engineer dependency review is required before this assignment can resume.", blockedBy: [] };
  if (record.state !== "queued" && record.state !== "reopened-ready-to-resume") return { id: record.id, eligible: false, reason: `Assignment is in state ${record.state}.`, blockedBy: [] };
  const blockedBy = record.dependsOn.filter(id => {
    const prerequisite = byId.get(id);
    return !prerequisite || !SUCCESS.has(prerequisite.state);
  });
  return blockedBy.length
    ? { id: record.id, eligible: false, reason: "Every prerequisite must exist and be Lead Engineer accepted before dependent work can start.", blockedBy }
    : { id: record.id, eligible: true, reason: "All prerequisites are Lead Engineer accepted.", blockedBy: [] };
}
export function selectEligibleAssignments(records: readonly AssignmentRecord[], availableSlots: number): AssignmentRecord[] {
  if (!Number.isInteger(availableSlots) || availableSlots < 0 || availableSlots > 3) throw new Error("Available assignment slots must be an integer from 0 to 3.");
  // A missing prerequisite is a local governance block, not a reason to stop
  // polling or scheduling unrelated assignments.
  validateDependencyGraph(records, { allowMissingDependencies: true });
  const eligible = records.filter(record => evaluateAssignment(record, records).eligible);
  const priorityRank: Record<AssignmentPriority, number> = { critical: 3, high: 2, normal: 1, low: 0 };
  const timestamp = (value: string | undefined): number => value === undefined ? 0 : Date.parse(value);
  eligible.sort((left, right) =>
    (right.criticalPathScore ?? 0) - (left.criticalPathScore ?? 0) ||
    (right.riskScore ?? 0) - (left.riskScore ?? 0) ||
    priorityRank[right.priority ?? "normal"] - priorityRank[left.priority ?? "normal"] ||
    timestamp(left.lastDispatchedAt) - timestamp(right.lastDispatchedAt) ||
    timestamp(left.createdAt) - timestamp(right.createdAt) ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
  return eligible.slice(0, availableSlots);
}
export function invalidateDependents(records: readonly AssignmentRecord[], rejectedId: string): AssignmentRecord[] {
  validateDependencyGraph(records, { allowMissingDependencies: true });
  if (!records.some(record => record.id === rejectedId)) throw new Error(`Unknown rejected assignment ${rejectedId}.`);
  const invalidated = new Set([rejectedId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const record of records) if (!invalidated.has(record.id) && record.dependsOn.some(id => invalidated.has(id))) { invalidated.add(record.id); changed = true; }
  }
  return records.map(record => invalidated.has(record.id) ? { ...record, state: "invalidated-dependency-review" } : { ...record });
}
