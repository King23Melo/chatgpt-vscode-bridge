import { describe, expect, it } from "vitest";
import {
  evaluateAssignment,
  invalidateDependents,
  parseAssignmentRankingLabels,
  selectEligibleAssignments,
  validateDependencyGraph,
  type AssignmentRecord,
  type AssignmentState
} from "../src/assignment-scheduler.js";

function assignment(id: string, state: AssignmentState = "queued", dependsOn: string[] = []): AssignmentRecord {
  return { id, state, dependsOn };
}

describe("Mqaphi assignment scheduler qualification", () => {
  it("keeps dependent work blocked until the prerequisite is Lead Engineer accepted", () => {
    const prerequisite = assignment("prerequisite", "agent-succeeded-awaiting-review");
    const dependent = assignment("dependent", "queued", ["prerequisite"]);

    expect(evaluateAssignment(dependent, [prerequisite, dependent])).toMatchObject({
      eligible: false,
      blockedBy: ["prerequisite"]
    });
    prerequisite.state = "lead-engineer-accepted";
    expect(evaluateAssignment(dependent, [prerequisite, dependent])).toMatchObject({
      eligible: true,
      blockedBy: []
    });
  });

  it("does not treat execution success, running or other non-accepted states as dependency acceptance", () => {
    const nonAccepted: AssignmentState[] = [
      "queued",
      "blocked",
      "running",
      "paused-at-checkpoint",
      "agent-succeeded-awaiting-review",
      "failed-awaiting-resolution",
      "reopened-ready-to-resume",
      "invalidated-dependency-review"
    ];
    for (const state of nonAccepted) {
      const prerequisite = assignment("prerequisite", state);
      const dependent = assignment("dependent", "queued", ["prerequisite"]);
      expect(evaluateAssignment(dependent, [prerequisite, dependent]).eligible).toBe(false);
    }
  });

  it("requires explicit resume for paused assignments and resolution for held failures", () => {
    expect(evaluateAssignment(assignment("paused", "paused-at-checkpoint"), []).reason).toMatch(/paused/);
    expect(evaluateAssignment(assignment("failed", "failed-awaiting-resolution"), []).reason).toMatch(/resolution/);
    expect(evaluateAssignment(assignment("invalidated", "invalidated-dependency-review"), []).reason).toMatch(/review/);
  });

  it("allows a reopened assignment only when all prerequisites are accepted", () => {
    const prerequisite = assignment("prerequisite", "lead-engineer-accepted");
    const reopened = assignment("reopened", "reopened-ready-to-resume", ["prerequisite"]);
    expect(evaluateAssignment(reopened, [prerequisite, reopened]).eligible).toBe(true);
    prerequisite.state = "agent-succeeded-awaiting-review";
    expect(evaluateAssignment(reopened, [prerequisite, reopened]).eligible).toBe(false);
  });

  it("blocks missing prerequisites without stopping unrelated eligible work", () => {
    const missing = assignment("missing-dependent", "queued", ["not-present"]);
    const independent = assignment("independent");
    expect(evaluateAssignment(missing, [missing, independent])).toMatchObject({
      eligible: false,
      blockedBy: ["not-present"]
    });
    expect(selectEligibleAssignments([missing, independent], 3).map(item => item.id)).toEqual(["independent"]);
  });

  it("selects no more than the available capacity with deterministic ID tie-breaking", () => {
    const prerequisite = assignment("prerequisite", "lead-engineer-accepted");
    const records = [
      assignment("blocked", "queued", ["unknown"]),
      assignment("one"),
      assignment("two", "reopened-ready-to-resume", ["prerequisite"]),
      assignment("three"),
      assignment("four")
    ];
    expect(selectEligibleAssignments(records, 0)).toEqual([]);
    expect(selectEligibleAssignments(records, 1).map(item => item.id)).toEqual(["four"]);
    expect(selectEligibleAssignments([prerequisite, ...records], 2).map(item => item.id)).toEqual(["four", "one"]);
    expect(selectEligibleAssignments([prerequisite, ...records], 3).map(item => item.id)).toEqual(["four", "one", "three"]);
  });

  it("rejects capacity outside the global three-slot limit", () => {
    for (const capacity of [-1, 1.5, 4, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => selectEligibleAssignments([], capacity)).toThrow(/integer from 0 to 3/);
    }
  });

  it("rejects malformed, duplicate and self-referencing assignment identities", () => {
    expect(() => validateDependencyGraph([assignment("../escape")])).toThrow(/Invalid assignment ID/);
    expect(() => validateDependencyGraph([assignment("same"), assignment("same")])).toThrow(/Duplicate assignment ID/);
    expect(() => validateDependencyGraph([assignment("self", "queued", ["self"])] )).toThrow(/cannot depend on itself/);
  });

  it("rejects unknown and repeated dependencies unless missing dependencies are explicitly allowed", () => {
    const unknown = assignment("child", "queued", ["missing"]);
    expect(() => validateDependencyGraph([unknown])).toThrow(/unknown dependency/);
    expect(() => validateDependencyGraph([unknown], { allowMissingDependencies: true })).not.toThrow();
    expect(() => validateDependencyGraph([assignment("child", "queued", ["parent", "parent"])], { allowMissingDependencies: true }))
      .toThrow(/repeats dependency/);
  });

  it("rejects dependency cycles", () => {
    const one = assignment("one", "queued", ["two"]);
    const two = assignment("two", "queued", ["three"]);
    const three = assignment("three", "queued", ["one"]);
    expect(() => validateDependencyGraph([one, two, three])).toThrow(/Dependency cycle detected/);
  });

  it("invalidates the complete transitive dependent chain and preserves unrelated records", () => {
    const records = [
      assignment("rejected", "failed-awaiting-resolution"),
      assignment("child", "queued", ["rejected"]),
      assignment("grandchild", "queued", ["child"]),
      assignment("unrelated")
    ];
    const result = invalidateDependents(records, "rejected");
    expect(result.map(item => [item.id, item.state])).toEqual([
      ["rejected", "invalidated-dependency-review"],
      ["child", "invalidated-dependency-review"],
      ["grandchild", "invalidated-dependency-review"],
      ["unrelated", "queued"]
    ]);
    expect(result[3]).not.toBe(records[3]);
    expect(records[1]?.state).toBe("queued");
  });

  it("rejects invalidation for an unknown assignment and validates the graph first", () => {
    expect(() => invalidateDependents([assignment("one")], "missing")).toThrow(/Unknown rejected assignment/);
    expect(() => invalidateDependents([
      assignment("one", "queued", ["two"]),
      assignment("two", "queued", ["one"])
    ], "one")).toThrow(/Dependency cycle detected/);
  });


  it("orders eligible assignments by critical path, risk and priority before fairness and age", () => {
    const ranked: AssignmentRecord[] = [
      { ...assignment("normal-old"), createdAt: "2026-01-01T00:00:00.000Z" },
      { ...assignment("low"), priority: "low", createdAt: "2026-01-02T00:00:00.000Z" },
      { ...assignment("critical-path"), criticalPathScore: 100, createdAt: "2026-01-03T00:00:00.000Z" },
      { ...assignment("high-risk"), riskScore: 99, createdAt: "2026-01-04T00:00:00.000Z" },
      { ...assignment("critical-priority"), priority: "critical", createdAt: "2026-01-05T00:00:00.000Z" }
    ];
    expect(selectEligibleAssignments(ranked, 3).map(item => item.id)).toEqual([
      "critical-path", "high-risk", "critical-priority"
    ]);
  });

  it("uses never-dispatched first, oldest dispatch, age and stable ID for ranking ties", () => {
    const records: AssignmentRecord[] = [
      { ...assignment("recent-dispatch"), lastDispatchedAt: "2026-12-10T00:00:00.000Z", createdAt: "2026-01-01T00:00:00.000Z" },
      { ...assignment("older"), createdAt: "2026-01-01T00:00:00.000Z" },
      { ...assignment("newer"), createdAt: "2026-02-01T00:00:00.000Z" },
      { ...assignment("same-age-b"), createdAt: "2026-03-01T00:00:00.000Z" },
      { ...assignment("same-age-a"), createdAt: "2026-03-01T00:00:00.000Z" }
    ];
    expect(selectEligibleAssignments(records, 3).map(item => item.id)).toEqual(["older", "newer", "same-age-a"]);
    expect(selectEligibleAssignments([...records].reverse(), 3).map(item => item.id)).toEqual(["older", "newer", "same-age-a"]);
  });
  it("rejects malformed ranking metadata, unsafe scores and invalid timestamps", () => {
    expect(() => validateDependencyGraph([{ ...assignment("bad-priority"), priority: "urgent" as any }])).toThrow(/priority/);
    for (const score of [-1, 101, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => validateDependencyGraph([{ ...assignment("bad-critical"), criticalPathScore: score }])).toThrow(/criticalPathScore/);
      expect(() => validateDependencyGraph([{ ...assignment("bad-risk"), riskScore: score }])).toThrow(/riskScore/);
    }
    for (const timestamp of ["not-a-date", ""]) {
      expect(() => validateDependencyGraph([{ ...assignment("bad-created"), createdAt: timestamp }])).toThrow(/createdAt/);
      expect(() => validateDependencyGraph([{ ...assignment("bad-dispatch"), lastDispatchedAt: timestamp }])).toThrow(/lastDispatchedAt/);
    }
  });

  it("parses one valid value for each ranking label and ignores unrelated labels", () => {
    expect(parseAssignmentRankingLabels([
      "priority:critical", "critical-path:100", "risk:0", "bug", "bridge-task"
    ])).toEqual({ priority: "critical", criticalPathScore: 100, riskScore: 0 });
    expect(parseAssignmentRankingLabels(["priority:low", "risk:42"])).toEqual({
      priority: "low", riskScore: 42
    });
    expect(parseAssignmentRankingLabels(["bug", "enhancement"])).toEqual({});
    expect(parseAssignmentRankingLabels([" PRIORITY:HIGH ", "RISK:5"])).toEqual({
      priority: "high", riskScore: 5
    });
  });

  it("rejects malformed, duplicate, conflicting and out-of-range ranking labels", () => {
    for (const labels of [
      ["priority:urgent"], ["priority:"], ["priority:critical", "priority:low"],
      ["critical-path:101"], ["critical-path:-1"], ["critical-path:1.5"],
      ["critical-path:abc"], ["critical-path:10", "critical-path:90"],
      ["risk:999"], ["risk: 10"], ["risk:5", "risk:5"]
    ]) {
      expect(() => parseAssignmentRankingLabels(labels)).toThrow();
    }
  });

  it("ranking never allows a dependent assignment to bypass Lead Engineer acceptance", () => {
    const records: AssignmentRecord[] = [
      { ...assignment("upstream", "agent-succeeded-awaiting-review"), priority: "low" },
      { ...assignment("dependent", "queued", ["upstream"]), priority: "critical", criticalPathScore: 100, riskScore: 100 },
      { ...assignment("independent"), priority: "normal" }
    ];
    expect(selectEligibleAssignments(records, 3).map(item => item.id)).toEqual(["independent"]);
    records[0]!.state = "lead-engineer-accepted";
    expect(selectEligibleAssignments(records, 3).map(item => item.id)).toEqual(["dependent", "independent"]);
  });

});
