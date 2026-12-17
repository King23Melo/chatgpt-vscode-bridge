import test from "node:test";
import assert from "node:assert/strict";
import { isAllowedAssignmentTransition, applyLeadEngineerCommand, assignmentPlanFingerprint, bindAssignmentPlan, countOccupiedSlots, invalidateDurableDependents, makeDurableAssignment, markAssignmentIntegrityFailure, checkpointAssignmentStep, parseLeadEngineerCommand, recoverInterruptedAssignment, transitionAssignment, validateDurableAssignment, validateAssignmentCollection, assertAssignmentCanInitialize, hasAssignmentProgressMarker, assertAssignmentEnvelopeIdentity } from "./assignment-lifecycle.js";

const record = (id: string, deps: string[] = []) => makeDurableAssignment({ assignmentId: id, issueNumber: id.charCodeAt(0), taskId: "task-" + id, dependsOn: deps, planSha256: "a".repeat(64) });

const persistedState = (base: ReturnType<typeof record>, state: ReturnType<typeof record>["state"], patch: Record<string, unknown> = {}) =>
  validateDurableAssignment({ ...base, ...patch, state, revision: base.revision + 1, updatedAt: new Date().toISOString() });


test("missing durable state cannot reinitialize an assignment with lifecycle evidence", () => {
  assert.doesNotThrow(() => assertAssignmentCanInitialize(false, false, ["bridge-task"]));
  assert.doesNotThrow(() => assertAssignmentCanInitialize(true, true, ["bridge-running"]));
  assert.throws(() => assertAssignmentCanInitialize(false, true, []), /Durable assignment state is missing/);
  for (const label of ["bridge-blocked", "bridge-running", "bridge-failed", "bridge-review", "bridge-complete", "bridge-invalidated"]) {
    assert.throws(() => assertAssignmentCanInitialize(false, false, [label]), /refusing to reinitialize/);
  }
});

test("durable records validate and reconstruct revisioned state", () => {
  const a = transitionAssignment(record("A"), { state: "running", startedAt: new Date().toISOString(), nextStepIndex: 2, completedStepIds: ["one","two"] });
  assert.equal(validateDurableAssignment(JSON.parse(JSON.stringify(a))).nextStepIndex, 2);
  assert.throws(() => validateDurableAssignment({ ...a, revision: 0 }));
  assert.throws(() => validateDurableAssignment({ ...a, planSha256: "not-a-sha256" }));
  assert.throws(() => validateDurableAssignment({ ...a, dependsOn: ["valid", 42] }));
  assert.throws(() => validateDurableAssignment({ ...a, completedStepIds: ["same", "same"] }));
  assert.throws(() => validateDurableAssignment({ ...a, slotHeld: "yes" }));
  assert.throws(() => validateDurableAssignment({ ...a, updatedAt: 123 }));
  assert.throws(() => validateAssignmentCollection([a, a]), /Duplicate durable assignment/);
});

test("Lead Engineer commands parse strictly and reject incomplete reject/resolve", () => {
  assert.deepEqual(parseLeadEngineerCommand("/mqaphi accept A"), { action: "accept", assignmentId: "A" });
  assert.deepEqual(parseLeadEngineerCommand("/bridge accept A"), { action: "accept", assignmentId: "A" }, "legacy /bridge alias remains supported");
  assert.deepEqual(parseLeadEngineerCommand("/bridge reject A -- evidence failed"), { action: "reject", assignmentId: "A", reason: "evidence failed" });
  assert.deepEqual(parseLeadEngineerCommand("/mqaphi resolve A resume"), { action: "resolve", assignmentId: "A", resolution: "resume" });
  assert.deepEqual(parseLeadEngineerCommand("/bridge resolve A resume"), { action: "resolve", assignmentId: "A", resolution: "resume" });
  assert.throws(() => parseLeadEngineerCommand("/bridge reject A"), /requires a reason/);
  assert.throws(() => parseLeadEngineerCommand("/bridge resolve A"), /requires either/);
  assert.equal(parseLeadEngineerCommand("ordinary comment"), undefined);
});

test("reject requires a non-empty reason and accepts the documented command envelope", () => {
  assert.throws(() => parseLeadEngineerCommand("/bridge reject root-assignment"), /requires a reason/);
  assert.throws(() => parseLeadEngineerCommand("/bridge reject root-assignment --   "), /requires a reason/);
  assert.deepEqual(
    parseLeadEngineerCommand("/bridge reject root-assignment -- Rejected during qualification testing"),
    { action: "reject", assignmentId: "root-assignment", reason: "Rejected during qualification testing" }
  );
});

test("accept is restricted to agent success and records authorized decision", () => {
  const done = persistedState(record("A"), "agent-succeeded-awaiting-review");
  assert.equal(applyLeadEngineerCommand(done, { action: "accept", assignmentId: "A" }, "King23Melo").state, "lead-engineer-accepted");
  assert.throws(() => applyLeadEngineerCommand(record("A"), { action: "accept", assignmentId: "A" }, "King23Melo"), /Only agent-succeeded/);
});

test("failed assignments retain a slot until explicit Lead Engineer resolution", () => {
  const failed = transitionAssignment(record("A"), { state: "failed-awaiting-resolution" });
  assert.equal(countOccupiedSlots([failed]), 1);
  const resumed = applyLeadEngineerCommand(failed, { action: "resolve", assignmentId: "A", resolution: "resume" }, "King23Melo");
  assert.equal(resumed.state, "reopened-ready-to-resume");
  assert.equal(countOccupiedSlots([resumed]), 0);
  const cancelled = applyLeadEngineerCommand(failed, { action: "resolve", assignmentId: "A", resolution: "cancel" }, "King23Melo");
  assert.equal(cancelled.state, "cancelled");
});

test("rejection invalidates all transitive dependents", () => {
  const a = persistedState(record("A"), "agent-succeeded-awaiting-review");
  const b = transitionAssignment(record("B", ["A"]), { state: "queued" });
  const c = transitionAssignment(record("C", ["B"]), { state: "running", slotHeld: true });
  const d = record("D");
  const result = invalidateDurableDependents([a,b,c,d], "A");
  assert.deepEqual(result.map(x => x.state), ["invalidated-dependency-review","invalidated-dependency-review","invalidated-dependency-review","queued"]);
  assert.equal(countOccupiedSlots(result), 1);
});

test("rejection propagation can resume idempotently after a partial durable write", () => {
  const reason = "Dependency evidence was rejected.";
  const command = { action: "reject" as const, assignmentId: "A", reason };
  const completed = persistedState(record("A"), "agent-succeeded-awaiting-review");
  const rejected = applyLeadEngineerCommand(completed, command, "King23Melo");
  const firstRevision = rejected.revision;

  // Simulate a crash after the root rejection was persisted but before its child.
  const resumed = invalidateDurableDependents([rejected, record("B", ["A"])], "A", "King23Melo", reason);
  assert.equal(resumed[0]!.revision, firstRevision, "already persisted root rejection is not rewritten");
  assert.equal(resumed[0]!.leadEngineer?.decision, "rejected");
  assert.equal(resumed[1]!.state, "invalidated-dependency-review");

  const replayed = applyLeadEngineerCommand(resumed[0]!, command, "King23Melo");
  assert.equal(replayed.revision, firstRevision);
  assert.throws(() => applyLeadEngineerCommand(resumed[0]!, { ...command, reason: "Different decision" }, "King23Melo"), /Only completed assignments/);
});

test("dependency rejection preserves already-cancelled downstream assignments", () => {
  const root = persistedState(record("A"), "agent-succeeded-awaiting-review");
  const cancelled = persistedState(record("B", ["A"]), "cancelled", { slotHeld: false });
  const child = transitionAssignment(record("C", ["B"]), { state: "queued" });
  const result = invalidateDurableDependents([root, cancelled, child], "A", "King23Melo", "Root rejected.");
  assert.equal(result[0]!.state, "invalidated-dependency-review");
  assert.equal(result[1]!.state, "cancelled");
  assert.equal(result[2]!.state, "invalidated-dependency-review");
  assert.equal(countOccupiedSlots(result), 0);
});

test("resume only changes lifecycle state; checkpoints remain intact", () => {
  const failed = transitionAssignment(record("A"), { state: "failed-awaiting-resolution", nextStepIndex: 2, completedStepIds: ["s1","s2"], failedStepId: "s3" });
  const resumed = applyLeadEngineerCommand(failed, { action: "resolve", assignmentId: "A", resolution: "resume" }, "King23Melo");
  assert.equal(resumed.nextStepIndex, 2);
  assert.deepEqual(resumed.completedStepIds, ["s1","s2"]);
});

test("queued invalidated dependents do not consume execution slots", () => {
  const a = persistedState(record("A"), "agent-succeeded-awaiting-review");
  const b = record("B", ["A"]);
  const result = invalidateDurableDependents([a, b], "A");
  assert.equal(result[0]!.state, "invalidated-dependency-review");
  assert.equal(result[1]!.state, "invalidated-dependency-review");
  assert.equal(countOccupiedSlots(result), 0);
});

test("process restart converts running work to held failure without losing checkpoints", () => {
  const running = transitionAssignment(record("R"), {
    state: "running",
    slotHeld: true,
    startedAt: new Date().toISOString(),
    nextStepIndex: 2,
    completedStepIds: ["inspect", "prepare"],
  });

  const inFlight = transitionAssignment(running, { activeStepId: "write-config" });
  const recovered = recoverInterruptedAssignment(JSON.parse(JSON.stringify(inFlight)));
  assert.equal(recovered.state, "failed-awaiting-resolution");
  assert.equal(recovered.failedStepId, "write-config");
  assert.equal(recovered.activeStepId, undefined);
  assert.match(recovered.error ?? "", /write-config.*side effects may be partial/);
  assert.equal(recovered.slotHeld, true);
  assert.equal(recovered.nextStepIndex, 2);
  assert.deepEqual(recovered.completedStepIds, ["inspect", "prepare"]);
  assert.equal(countOccupiedSlots([recovered]), 1);

  // A repeated startup/poll pass must not create another transition.
  const recoveredAgain = recoverInterruptedAssignment(recovered);
  assert.equal(recoveredAgain.revision, recovered.revision);
  assert.equal(recoveredAgain.nextStepIndex, 2);
  assert.deepEqual(recoveredAgain.completedStepIds, ["inspect", "prepare"]);
});

test("active step is recorded before execution and cleared when checkpoint succeeds", () => {
  const running = transitionAssignment(record("I"), { state: "running", slotHeld: true });
  const inFlight = transitionAssignment(running, { activeStepId: "create-file" });
  assert.equal(inFlight.activeStepId, "create-file");
  const checkpointed = transitionAssignment(inFlight, {
    activeStepId: undefined,
    failedStepId: undefined,
    nextStepIndex: 1,
    completedStepIds: ["create-file"]
  });
  assert.equal(checkpointed.activeStepId, undefined);
  assert.equal(checkpointed.failedStepId, undefined);
  assert.equal(checkpointed.nextStepIndex, 1);
  assert.deepEqual(checkpointed.completedStepIds, ["create-file"]);
});

test("process restart leaves completed and queued assignments unchanged", () => {
  const queued = record("Q");
  const completed = persistedState(record("D"), "agent-succeeded-awaiting-review", { slotHeld: false });
  assert.equal(recoverInterruptedAssignment(queued), queued);
  assert.equal(recoverInterruptedAssignment(completed), completed);
});



test("durable collection tolerates missing prerequisites without making them executable", () => {
  const orphan = record("ORPHAN", ["identity-that-no-longer-exists"]);
  assert.doesNotThrow(() => validateAssignmentCollection([orphan]));
});

test("durable assignment plan fingerprint rejects edits and only migrates untouched legacy records", () => {
  const original = record("P");
  assert.equal(bindAssignmentPlan(original, "a".repeat(64)), original);
  assert.throws(() => bindAssignmentPlan(original, "b".repeat(64)), /plan changed/);

  const legacyQueued = JSON.parse(JSON.stringify(original)) as Record<string, unknown>;
  delete legacyQueued.planSha256;
  const migrated = bindAssignmentPlan(validateDurableAssignment(legacyQueued), "c".repeat(64));
  assert.equal(migrated.planSha256, "c".repeat(64));
  assert.equal(migrated.revision, original.revision + 1);

  const legacyProgressed = transitionAssignment(original, {
    state: "running", nextStepIndex: 1, completedStepIds: ["step-one"]
  });
  delete (legacyProgressed as { planSha256?: string }).planSha256;
  assert.throws(() => bindAssignmentPlan(legacyProgressed, "c".repeat(64)), /has progressed/);
});


test("assignment fingerprint covers the complete validated task envelope", () => {
  const original = {
    taskId: "task-plan",
    operation: "assignment.execute",
    args: { objective: "Prepare release", guidelines: ["Keep changes bounded"], steps: [
      { id: "inspect", instruction: "Inspect", operation: "workspace.status", args: {} },
      { id: "test", instruction: "Test", operation: "workspace.validate", args: { script: "test" } }
    ] }
  };
  const fingerprint = assignmentPlanFingerprint(original);
  assert.match(fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(assignmentPlanFingerprint(original), fingerprint);
  const reorderedKeys = {
    operation: original.operation,
    args: {
      steps: [
        { args: {}, operation: "workspace.status", instruction: "Inspect", id: "inspect" },
        { args: { script: "test" }, operation: "workspace.validate", instruction: "Test", id: "test" }
      ],
      guidelines: ["Keep changes bounded"],
      objective: "Prepare release"
    },
    taskId: original.taskId
  };
  assert.equal(assignmentPlanFingerprint(reorderedKeys), fingerprint, "object key order is not a semantic plan change");
  assert.notEqual(assignmentPlanFingerprint({ ...original, args: { ...original.args, objective: "Different objective" } }), fingerprint);
  assert.notEqual(assignmentPlanFingerprint({ ...original, args: { ...original.args, steps: [...original.args.steps].reverse() } }), fingerprint);
  assert.notEqual(assignmentPlanFingerprint({ ...original, args: { ...original.args, guidelines: ["Changed constraints"] } }), fingerprint);
});



test("an in-flight step checkpoint cannot overwrite Lead Engineer invalidation", () => {
  const running = transitionAssignment(record("RACE"), {
    state: "running", slotHeld: true, activeStepId: "write-file", nextStepIndex: 0
  });
  assert.throws(() => checkpointAssignmentStep(running, "write-file", 2), /advance exactly one position/);
  const accepted = persistedState(record("ACCEPTED"), "lead-engineer-accepted");
  assert.throws(() => checkpointAssignmentStep(accepted, "write-file", 1), /Cannot checkpoint/);
  const invalidated = transitionAssignment(running, {
    state: "invalidated-dependency-review", slotHeld: true,
    error: "Rejected while an approved step was already executing."
  });
  const checkpointed = checkpointAssignmentStep(invalidated, "write-file", 1);
  assert.equal(checkpointed.state, "invalidated-dependency-review");
  assert.equal(checkpointed.slotHeld, true);
  assert.equal(checkpointed.activeStepId, undefined);
  assert.equal(checkpointed.nextStepIndex, 1);
  assert.deepEqual(checkpointed.completedStepIds, ["write-file"]);
  assert.equal(countOccupiedSlots([checkpointed]), 1);

  const integrityFailure = transitionAssignment(running, {
    state: "failed-awaiting-resolution", slotHeld: true,
    error: "Assignment integrity failure: task envelope changed."
  });
  const failureCheckpoint = checkpointAssignmentStep(integrityFailure, "write-file", 1);
  assert.equal(failureCheckpoint.state, "failed-awaiting-resolution");
  assert.equal(failureCheckpoint.slotHeld, true);
  assert.equal(failureCheckpoint.nextStepIndex, 1);
  assert.deepEqual(failureCheckpoint.completedStepIds, ["write-file"]);
});

test("integrity drift holds executable assignments and sends completed assignments to review", () => {
  const blocked = persistedState(record("IB"), "blocked");
  const blockedHold = markAssignmentIntegrityFailure(blocked, "blocked task plan changed");
  assert.equal(blockedHold.state, "failed-awaiting-resolution");
  assert.equal(blockedHold.slotHeld, true);
  assert.equal(countOccupiedSlots([blockedHold]), 1);

  const queued = record("IQ");
  const held = markAssignmentIntegrityFailure(queued, "task plan changed");
  assert.equal(held.state, "failed-awaiting-resolution");
  assert.equal(held.slotHeld, true);
  assert.match(held.error ?? "", /integrity failure/);
  assert.equal(countOccupiedSlots([held]), 1);
  assert.equal(markAssignmentIntegrityFailure(held, "task plan changed"), held);

  const completed = persistedState(record("IC"), "lead-engineer-accepted", { slotHeld: false,
    leadEngineer: { decision: "accepted", actor: "King23Melo", at: new Date().toISOString() }
  });
  const review = markAssignmentIntegrityFailure(completed, "accepted task body was edited");
  assert.equal(review.state, "invalidated-dependency-review");
  assert.equal(review.slotHeld, false);
  assert.equal(countOccupiedSlots([review]), 0);
  assert.match(review.error ?? "", /integrity failure/);

  const cancelled = persistedState(record("IX"), "cancelled", { slotHeld: false });
  assert.equal(markAssignmentIntegrityFailure(cancelled, "edited after cancellation"), cancelled);
});

test("concurrent rejection and read-only checkpoint preserve whichever durable decision wins", async () => {
  const { MutationLock } = await import("./concurrency.js");
  const lock = new MutationLock();
  const running = transitionAssignment(record("READ-RACE"), {
    state: "running", slotHeld: true, activeStepId: "inspect", nextStepIndex: 0
  });
  let durable = running;
  let releaseRead!: () => void;
  const readGate = new Promise<void>(resolve => { releaseRead = resolve; });
  const readStep = (async () => {
    await readGate; // Read-only work runs outside the mutation lock.
    await lock.run(async () => {
      durable = checkpointAssignmentStep(durable, "inspect", 1);
    });
  })();

  // Rejection obtains the lock while the read-only operation is still running.
  await lock.run(async () => {
    durable = transitionAssignment(durable, {
      state: "invalidated-dependency-review", slotHeld: true,
      error: "Rejected while read-only step was active."
    });
  });
  releaseRead();
  await readStep;

  assert.equal(durable.state, "invalidated-dependency-review");
  assert.equal(durable.nextStepIndex, 1);
  assert.deepEqual(durable.completedStepIds, ["inspect"]);
  assert.equal(durable.slotHeld, true);
});

test("mutating side effect and checkpoint serialize against rejection", async () => {
  const { MutationLock } = await import("./concurrency.js");
  const lock = new MutationLock();
  const running = transitionAssignment(record("WRITE-RACE"), {
    state: "running", slotHeld: true, activeStepId: "write", nextStepIndex: 0
  });
  let durable = running;
  let releaseSideEffect!: () => void;
  const sideEffectGate = new Promise<void>(resolve => { releaseSideEffect = resolve; });
  const mutation = lock.run(async () => {
    await sideEffectGate; // The real agent holds this lock through the side effect.
  });
  const rejection = lock.run(async () => {
    durable = transitionAssignment(durable, {
      state: "invalidated-dependency-review", slotHeld: true,
      error: "Rejected while mutation was in flight."
    });
  });
  releaseSideEffect();
  await Promise.all([mutation, rejection]);
  await lock.run(async () => {
    durable = checkpointAssignmentStep(durable, "write", 1);
  });

  assert.equal(durable.state, "invalidated-dependency-review");
  assert.equal(durable.nextStepIndex, 1);
  assert.deepEqual(durable.completedStepIds, ["write"]);
  assert.equal(durable.slotHeld, true);
});

test("checkpoint wins the mutation lane first, then rejection preserves its completed-step evidence", async () => {
  const { MutationLock } = await import("./concurrency.js");
  const lock = new MutationLock();
  let durable = transitionAssignment(record("CHECKPOINT-FIRST"), {
    state: "running", slotHeld: true, activeStepId: "write", nextStepIndex: 0
  });
  await lock.run(async () => {
    durable = checkpointAssignmentStep(durable, "write", 1);
  });
  await lock.run(async () => {
    durable = transitionAssignment(durable, {
      state: "invalidated-dependency-review", slotHeld: true,
      error: "Prerequisite rejected after checkpoint."
    });
  });
  assert.equal(durable.state, "invalidated-dependency-review");
  assert.equal(durable.nextStepIndex, 1);
  assert.deepEqual(durable.completedStepIds, ["write"]);
  assert.equal(durable.activeStepId, undefined);
  assert.equal(countOccupiedSlots([durable]), 1);
});

test("rejection wins the mutation lane first and prevents a waiting mutation from starting", async () => {
  const { MutationLock } = await import("./concurrency.js");
  const lock = new MutationLock();
  let durable = transitionAssignment(record("REJECT-FIRST"), {
    state: "running", slotHeld: true, activeStepId: undefined, nextStepIndex: 0
  });
  let sideEffectStarted = false;
  await lock.run(async () => {
    durable = transitionAssignment(durable, {
      state: "invalidated-dependency-review", slotHeld: true,
      error: "Prerequisite rejected before mutation."
    });
  });
  await lock.run(async () => {
    if (durable.state !== "running") throw new Error("Assignment invalidated before mutation.");
    sideEffectStarted = true;
  }).catch(() => undefined);
  assert.equal(sideEffectStarted, false);
  assert.equal(durable.state, "invalidated-dependency-review");
  assert.equal(durable.nextStepIndex, 0);
  assert.deepEqual(durable.completedStepIds, []);
  assert.equal(countOccupiedSlots([durable]), 1);
});

test("terminal success publication and rejection have one serialized lifecycle order", async () => {
  const { MutationLock } = await import("./concurrency.js");
  const lock = new MutationLock();
  let durable = transitionAssignment(record("REPORT-RACE"), {
    state: "running", slotHeld: true, nextStepIndex: 1, completedStepIds: ["final"]
  });
  let reportPublished = false;
  let rejectionApplied = false;
  let releaseReport!: () => void;
  const reportGate = new Promise<void>(resolve => { releaseReport = resolve; });

  const terminal = lock.run(async () => {
    durable = transitionAssignment(durable, { state: "agent-succeeded-awaiting-review", slotHeld: false });
    await reportGate; // The final externally visible result is posted while holding the lane.
    reportPublished = true;
  });
  const rejection = lock.run(async () => {
    assert.equal(reportPublished, true, "rejection must wait for terminal result publication");
    durable = transitionAssignment(durable, {
      state: "invalidated-dependency-review", slotHeld: false,
      error: "Rejected after terminal result publication."
    });
    rejectionApplied = true;
  });
  releaseReport();
  await Promise.all([terminal, rejection]);
  assert.equal(reportPublished, true);
  assert.equal(rejectionApplied, true);
  assert.equal(durable.state, "invalidated-dependency-review");
  assert.equal(durable.nextStepIndex, 1);
  assert.deepEqual(durable.completedStepIds, ["final"]);
});


test("durable assignment identity rejects stale task IDs, assignment IDs, workspace roots and envelope revisions", () => {
  const bound = makeDurableAssignment({
    assignmentId: "identity-assignment",
    issueNumber: 44,
    taskId: "identity-task",
    dependsOn: [],
    planSha256: "d".repeat(64),
    expectedWorkspaceRoot: "C:\\Arvelo",
    envelopeRevision: 3
  });
  const expected = {
    assignmentId: "identity-assignment",
    issueNumber: 44,
    taskId: "identity-task",
    dependsOn: [],
    expectedWorkspaceRoot: "C:\\Arvelo",
    envelopeRevision: 3
  };
  assert.doesNotThrow(() => assertAssignmentEnvelopeIdentity(bound, expected));
  assert.throws(() => assertAssignmentEnvelopeIdentity(bound, { ...expected, taskId: "stale-task" }), /identity.*changed/);
  assert.throws(() => assertAssignmentEnvelopeIdentity(bound, { ...expected, assignmentId: "unrelated-assignment" }), /identity.*changed/);
  assert.throws(() => assertAssignmentEnvelopeIdentity(bound, { ...expected, expectedWorkspaceRoot: "C:\\Other" }), /identity.*changed/);
  assert.throws(() => assertAssignmentEnvelopeIdentity(bound, { ...expected, envelopeRevision: 4 }), /identity.*changed/);
});

test("missing durable state cannot be reinitialized after assignment progress markers", () => {
  assert.throws(
    () => assertAssignmentCanInitialize(false, false, [], true),
    /refusing to reinitialize/
  );
});

test("progress marker detection recognises persisted execution evidence", () => {
  assert.equal(hasAssignmentProgressMarker([
    "<!-- bridge-assignment-started:task-1 -->"
  ]), true);
  assert.equal(hasAssignmentProgressMarker([
    "<!-- bridge-step-result:task-1:inspect -->"
  ]), true);
  assert.equal(hasAssignmentProgressMarker([
    "ordinary discussion without a lifecycle marker"
  ]), false);
});


test("deliberate test checkpoint pause is durable, holds its slot, and requires explicit resolution", () => {
  const running = transitionAssignment(record("PAUSE"), {
    state: "running", slotHeld: true, nextStepIndex: 1, completedStepIds: ["step-one"]
  });
  const paused = transitionAssignment(running, {
    state: "paused-at-checkpoint", slotHeld: true, pausedAtCheckpoint: 1
  });
  assert.equal(validateDurableAssignment(JSON.parse(JSON.stringify(paused))).state, "paused-at-checkpoint");
  assert.equal(countOccupiedSlots([paused]), 1);
  assert.throws(() => applyLeadEngineerCommand(paused, { action: "accept", assignmentId: "PAUSE" }, "King23Melo"));
  const resumed = applyLeadEngineerCommand(paused, { action: "resolve", assignmentId: "PAUSE", resolution: "resume" }, "King23Melo");
  assert.equal(resumed.state, "reopened-ready-to-resume");
  assert.equal(resumed.pausedAtCheckpoint, undefined);
  assert.equal(resumed.nextStepIndex, 1);
  assert.deepEqual(resumed.completedStepIds, ["step-one"]);
  assert.equal(countOccupiedSlots([resumed]), 0);
  const cancelled = applyLeadEngineerCommand(paused, { action: "resolve", assignmentId: "PAUSE", resolution: "cancel" }, "King23Melo");
  assert.equal(cancelled.state, "cancelled");
  assert.equal(cancelled.slotHeld, false);
});

test("central transition graph rejects every unlisted state change and permits every declared edge", () => {
  const states = [
    "queued", "blocked", "running", "paused-at-checkpoint",
    "agent-succeeded-awaiting-review", "lead-engineer-accepted",
    "failed-awaiting-resolution", "reopened-ready-to-resume",
    "invalidated-dependency-review", "cancelled"
  ] as const;
  const source = (state: typeof states[number]) => validateDurableAssignment({
    ...record("GRAPH-" + state.replace(/[^A-Za-z0-9]/g, "-")),
    state,
    revision: 2,
    updatedAt: new Date().toISOString()
  });
  for (const from of states) {
    for (const to of states) {
      const allowed = isAllowedAssignmentTransition(from, to);
      assert.equal(allowed, (() => {
        try { transitionAssignment(source(from), { state: to }); return true; }
        catch { return false; }
      })(), `transition graph and enforcement disagree for ${from} -> ${to}`);
      if (!allowed) {
        assert.throws(
          () => transitionAssignment(source(from), { state: to }),
          new RegExp(`Illegal assignment lifecycle transition: ${from} -> ${to}`)
        );
      }
    }
  }
});

test("queued assignments cannot jump directly to agent success, Lead Engineer acceptance, or resume", () => {
  const queued = record("NO-SKIP");
  for (const state of ["agent-succeeded-awaiting-review", "lead-engineer-accepted", "reopened-ready-to-resume", "paused-at-checkpoint"] as const) {
    assert.throws(
      () => transitionAssignment(queued, { state }),
      /Illegal assignment lifecycle transition/
    );
  }
});
