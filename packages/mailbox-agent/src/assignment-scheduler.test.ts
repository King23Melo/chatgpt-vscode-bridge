import test from "node:test";
import assert from "node:assert/strict";
import { evaluateAssignment, invalidateDependents, parseAssignmentRankingLabels, selectEligibleAssignments, validateDependencyGraph, type AssignmentRecord } from "./assignment-scheduler.js";

const item = (id: string, dependsOn: string[] = [], state: AssignmentRecord["state"] = "queued"): AssignmentRecord => ({ id, dependsOn, state });

test("scheduler fills three slots and never selects a fourth", () => {
  const records = [item("A"), item("B"), item("C"), item("D")];
  assert.deepEqual(selectEligibleAssignments(records, 3).map(x => x.id), ["A", "B", "C"]);
  assert.deepEqual(selectEligibleAssignments(records, 0), []);
});

test("dependent remains blocked while prerequisite is queued, running, or awaiting Lead Engineer review", () => {
  for (const state of ["queued", "running", "agent-succeeded-awaiting-review"] as const) {
    const records = [item("A", [], state), item("B", ["A"])];
    const decision = evaluateAssignment(records[1]!, records);
    assert.equal(decision.eligible, false, `unexpected eligibility with parent state ${state}`);
    assert.deepEqual(decision.blockedBy, ["A"]);
    assert.equal(selectEligibleAssignments(records, 1).some(record => record.id === "B"), false);
  }
});

test("dependency unlocks only after prerequisite is Lead Engineer accepted", () => {
  const records = [item("A", [], "lead-engineer-accepted"), item("B", ["A"])];
  assert.equal(evaluateAssignment(records[1]!, records).eligible, true);
  assert.deepEqual(selectEligibleAssignments(records, 1).map(x => x.id), ["B"]);
});

test("failed prerequisite blocks dependent work even with free capacity", () => {
  const records = [item("A", [], "failed-awaiting-resolution"), item("B", ["A"])];
  const decision = evaluateAssignment(records[1]!, records);
  assert.equal(decision.eligible, false);
  assert.deepEqual(decision.blockedBy, ["A"]);
});

test("transitive dependencies require every prerequisite to be Lead Engineer accepted", () => {
  const records = [item("A", [], "lead-engineer-accepted"), item("B", ["A"], "agent-succeeded-awaiting-review"), item("C", ["B"])];
  assert.equal(evaluateAssignment(records[2]!, records).eligible, false);
  records[1]!.state = "lead-engineer-accepted";
  assert.equal(evaluateAssignment(records[2]!, records).eligible, true);
});

test("Lead Engineer rejection invalidates all downstream dependents transitively", () => {
  const records = [item("A", [], "agent-succeeded-awaiting-review"), item("B", ["A"], "running"), item("C", ["B"], "queued"), item("D")];
  const result = invalidateDependents(records, "A");
  assert.deepEqual(result.map(x => x.state), ["invalidated-dependency-review", "invalidated-dependency-review", "invalidated-dependency-review", "queued"]);
});

test("unknown dependencies, self-dependencies, duplicate IDs and cycles are rejected", () => {
  assert.throws(() => validateDependencyGraph([item("A", ["missing"])]), /unknown dependency/);
  assert.throws(() => validateDependencyGraph([item("A", ["A"])]), /cannot depend on itself/);
  assert.throws(() => validateDependencyGraph([item("A"), item("A")]), /Duplicate assignment ID/);
  assert.throws(() => validateDependencyGraph([item("A", ["B"]), item("B", ["A"])]), /cycle detected/);
});


test("missing prerequisites block only the affected assignment and do not stop independent scheduling", () => {
  const records = [item("ORPHAN", ["identity-that-no-longer-exists"]), item("INDEPENDENT")];
  const decision = evaluateAssignment(records[0]!, records);
  assert.equal(decision.eligible, false);
  assert.deepEqual(decision.blockedBy, ["identity-that-no-longer-exists"]);
  assert.match(decision.reason, /must exist/);
  assert.deepEqual(selectEligibleAssignments(records, 1).map(record => record.id), ["INDEPENDENT"]);
});

test("agent success and Lead Engineer acceptance remain distinct lifecycle states", () => {
  const records = [item("A", [], "agent-succeeded-awaiting-review"), item("B", ["A"])];
  assert.equal(evaluateAssignment(records[1]!, records).eligible, false);
  records[0]!.state = "lead-engineer-accepted";
  assert.equal(evaluateAssignment(records[1]!, records).eligible, true);
});

test("failed assignment remains blocked until Lead Engineer resolution", () => {
  const failed = item("A", [], "failed-awaiting-resolution");
  assert.equal(evaluateAssignment(failed, [failed]).eligible, false);
  failed.state = "reopened-ready-to-resume";
  assert.equal(evaluateAssignment(failed, [failed]).eligible, true);
});

test("accepted prerequisite automatically makes its dependent the next eligible refill", () => {
  const records = [item("A", [], "lead-engineer-accepted"), item("B", ["A"]), item("C")];
  assert.deepEqual(selectEligibleAssignments(records, 1).map(x => x.id), ["B"]);
});

test("a failed assignment consumes one logical slot while independent work can refill remaining capacity", () => {
  const records = [item("A", [], "failed-awaiting-resolution"), item("B"), item("C"), item("D")];
  assert.deepEqual(selectEligibleAssignments(records, 2).map(x => x.id), ["B", "C"]);
});


test("scheduler ranks eligible work deterministically by critical path, risk, priority, dispatch fairness and age", () => {
  const records: AssignmentRecord[] = [
    { ...item("old-normal"), createdAt: "2026-01-01T00:00:00.000Z" },
    { ...item("low-priority"), priority: "low", createdAt: "2026-01-02T00:00:00.000Z" },
    { ...item("critical-path"), criticalPathScore: 90, createdAt: "2026-01-03T00:00:00.000Z" },
    { ...item("high-risk"), riskScore: 80, createdAt: "2026-01-04T00:00:00.000Z" },
    { ...item("critical-priority"), priority: "critical", createdAt: "2026-01-05T00:00:00.000Z" },
    { ...item("already-dispatched"), lastDispatchedAt: "2026-12-01T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z" }
  ];
  const expected = ["critical-path", "high-risk", "critical-priority", "old-normal", "low-priority", "already-dispatched"];
  assert.deepEqual(selectEligibleAssignments(records, 3).map(record => record.id), expected.slice(0, 3));
  assert.deepEqual(selectEligibleAssignments([...records].reverse(), 3).map(record => record.id), expected.slice(0, 3));
});

test("scheduler uses never-dispatched first, then oldest dispatch, age and stable ID for ties", () => {
  const records: AssignmentRecord[] = [
    { ...item("recent-dispatch"), lastDispatchedAt: "2026-12-10T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z" },
    { ...item("older"), createdAt: "2026-01-01T00:00:00.000Z" },
    { ...item("newer"), createdAt: "2026-02-01T00:00:00.000Z" },
    { ...item("same-age-b"), createdAt: "2026-03-01T00:00:00.000Z" },
    { ...item("same-age-a"), createdAt: "2026-03-01T00:00:00.000Z" }
  ];
  assert.deepEqual(selectEligibleAssignments(records, 3).map(record => record.id), ["older", "newer", "same-age-a"]);
  const remaining = records.filter(record => !["older", "newer", "same-age-a"].includes(record.id));
  assert.deepEqual(selectEligibleAssignments(remaining, 2).map(record => record.id), ["same-age-b", "recent-dispatch"]);
});

test("scheduler validates optional ranking metadata and never lets ranking bypass dependency acceptance", () => {
  assert.throws(() => selectEligibleAssignments([{ ...item("bad"), criticalPathScore: 101 }], 1), /criticalPathScore/);
  assert.throws(() => selectEligibleAssignments([{ ...item("bad"), riskScore: -1 }], 1), /riskScore/);
  assert.throws(() => selectEligibleAssignments([{ ...item("bad"), priority: "urgent" as any }], 1), /priority/);
  const records: AssignmentRecord[] = [
    { ...item("blocked", ["missing"]), priority: "critical", criticalPathScore: 100, riskScore: 100 },
    { ...item("eligible"), priority: "low" }
  ];
  assert.deepEqual(selectEligibleAssignments(records, 1).map(record => record.id), ["eligible"]);
});


test("ranking label parser accepts valid single values and ignores unrelated labels", () => {
  assert.deepEqual(parseAssignmentRankingLabels([
    "priority:critical", "critical-path:100", "risk:0", "bug", "bridge-task"
  ]), { priority: "critical", criticalPathScore: 100, riskScore: 0 });
  assert.deepEqual(parseAssignmentRankingLabels(["priority:low", "risk:42"]), {
    priority: "low", riskScore: 42
  });
  assert.deepEqual(parseAssignmentRankingLabels(["bug", "enhancement"]), {});
});

test("ranking label parser rejects malformed and out-of-range values instead of silently defaulting", () => {
  for (const labels of [
    ["priority:urgent"],
    ["priority:"],
    ["critical-path:101"],
    ["critical-path:-1"],
    ["critical-path:1.5"],
    ["critical-path:abc"],
    ["risk:999"],
    ["risk: 10"]
  ]) {
    assert.throws(() => parseAssignmentRankingLabels(labels));
  }
});

test("ranking label parser rejects duplicate or conflicting labels", () => {
  for (const labels of [
    ["priority:high", "priority:low"],
    ["critical-path:10", "critical-path:90"],
    ["risk:5", "risk:5"]
  ]) {
    assert.throws(() => parseAssignmentRankingLabels(labels), /Duplicate/);
  }
});
