import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, realpath, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assignmentPlanFingerprint, makeDurableAssignment, transitionAssignment, dispatchAssignment, applyLeadEngineerCommand, startAssignmentStep, checkpointAssignmentStep, failAssignmentStep, validateDurableAssignment } from "./assignment-lifecycle.js";

const repo = "King23Melo/chatgpt-vscode-bridge";
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const agentEntry = path.join(root, "packages/mailbox-agent/src/agent.ts");
const packagedAgentEntry = path.join(root, "packages/vscode-extension/agent/agent.js");

function persistedState(base: ReturnType<typeof makeDurableAssignment>, state: ReturnType<typeof makeDurableAssignment>["state"], patch: Record<string, unknown> = {}) {
  return validateDurableAssignment({ ...base, ...patch, state, revision: base.revision + 1, updatedAt: new Date().toISOString() });
}


type MockIssue = { number: number; body: string; user: { login: string }; labels: { name: string }[] };
type MockComment = { id: number; user: { login: string }; body: string };

function taskBody(taskId: string, operation: string, args: Record<string, unknown>): string {
  return "<!-- the-bridge-task:v1 -->\n" + JSON.stringify({ schemaVersion: 1, taskId, operation, args });
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(value));
}

async function readBody(request: IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

class AgentHarness {
  readonly comments = new Map<number, MockComment[]>();
  readonly issues: MockIssue[];
  readonly requests: string[] = [];
  private readonly processOutput = new WeakMap<ChildProcess, { stdout: string; stderr: string; events: string[] }>();
  private readonly failedStateWrites = new Map<number, number>();
  private readonly stateWriteSkips = new Map<number, number>();
  private readonly ambiguousStateWrites = new Map<number, number>();
  private readonly failedCommentReads = new Map<number, number>();
  private readonly failedLabelWrites = new Map<number, number>();
  private readonly pauseRules = new Map<number, { marker: string; wait: Promise<void>; release: () => void }>();
  private readonly reachedPauses = new Set<number>();
  readonly pauseArrivalOrder: number[] = [];
  private nextCommentId = 1;
  private readonly server = createServer((request, response) => { void this.handle(request, response); });
  endpoint = "";

  constructor(issues: MockIssue[], seededComments: Map<number, MockComment[]> = new Map()) {
    this.issues = issues;
    for (const [number, comments] of seededComments) this.comments.set(number, [...comments]);
  }

  async start(): Promise<void> {
    this.server.listen(0, "127.0.0.1");
    await once(this.server, "listening");
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("Mock API server did not bind to a TCP port.");
    this.endpoint = `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    this.server.close();
    await once(this.server, "close");
  }

  addComment(issueNumber: number, body: string): void {
    const list = this.comments.get(issueNumber) ?? [];
    list.push({ id: this.nextCommentId++, user: { login: "King23Melo" }, body });
    this.comments.set(issueNumber, list);
  }

  failNextDurableStateWrites(issueNumber: number, count = 1): void {
    this.failedStateWrites.set(issueNumber, count);
  }

  failDurableStateWriteAfter(issueNumber: number, successfulWritesBeforeFailure: number): void {
    this.stateWriteSkips.set(issueNumber, successfulWritesBeforeFailure);
    this.failedStateWrites.set(issueNumber, 1);
  }

  failNextCommentReads(issueNumber: number, count = 1): void {
    this.failedCommentReads.set(issueNumber, count);
  }

  clearCommentReadFailures(issueNumber: number): void {
    this.failedCommentReads.delete(issueNumber);
  }

  failAfterNextDurableStateWrite(issueNumber: number, count = 1): void {
    this.ambiguousStateWrites.set(issueNumber, count);
  }

  failNextLabelWrites(issueNumber: number, count = 1): void {
    this.failedLabelWrites.set(issueNumber, count);
  }

  get remainingLabelWriteFailures(): number {
    return [...this.failedLabelWrites.values()].reduce((sum, count) => sum + count, 0);
  }

  pauseComment(issueNumber: number, marker: string, failCommentReadsAfterRelease = 0): () => void {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    this.pauseRules.set(issueNumber, { marker, wait, release });
    this.reachedPauses.delete(issueNumber);
    return () => {
      // Arm the read fault atomically with releasing the paused POST. Polls
      // that occurred while the POST was blocked cannot consume this budget.
      if (failCommentReadsAfterRelease > 0) this.failedCommentReads.set(issueNumber, failCommentReadsAfterRelease);
      release();
    };
  }

  get isPauseReached(): boolean { return this.reachedPauses.size > 0; }
  isPauseReachedFor(issueNumber: number): boolean { return this.reachedPauses.has(issueNumber); }

  get remainingStateWriteFailures(): number {
    return [...this.failedStateWrites.values()].reduce((sum, count) => sum + count, 0);
  }

  get remainingCommentReadFailures(): number {
    return [...this.failedCommentReads.values()].reduce((sum, count) => sum + count, 0);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", this.endpoint);
    this.requests.push(`${request.method} ${url.pathname}${url.search}`);
    if (request.method === "POST" && /\/repos\/[^/]+\/[^/]+\/labels$/.test(url.pathname)) {
      await readBody(request); json(response, 201, { name: "bridge-task" }); return;
    }
    if (request.method === "GET" && url.pathname === `/repos/${repo}/issues`) {
      const page = Math.max(1, Number(url.searchParams.get("page") ?? "1"));
      const start = (page - 1) * 100;
      json(response, 200, this.issues.slice(start, start + 100)); return;
    }
    const issueMatch = url.pathname.match(new RegExp(`^/repos/${repo}/issues/(\\d+)$`));
    if (issueMatch && (request.method === "GET" || request.method === "PATCH")) {
      const number = Number(issueMatch[1]);
      const issue = this.issues.find(item => item.number === number);
      if (request.method === "PATCH") {
        const update = await readBody(request);
        const failures = this.failedLabelWrites.get(number) ?? 0;
        if (issue && Array.isArray(update.labels) && failures > 0) {
          this.failedLabelWrites.set(number, failures - 1);
          json(response, 503, { message: "simulated transient lifecycle-label persistence failure" });
          return;
        }
        if (issue && Array.isArray(update.labels)) issue.labels = update.labels.map((name: string) => ({ name }));
      }
      json(response, issue ? 200 : 404, issue ?? { message: "Issue not found" }); return;
    }
    const commentsMatch = url.pathname.match(new RegExp(`^/repos/${repo}/issues/(\\d+)/comments$`));
    if (commentsMatch) {
      const number = Number(commentsMatch[1]);
      const list = this.comments.get(number) ?? [];
      if (request.method === "GET") {
        const failures = this.failedCommentReads.get(number) ?? 0;
        if (failures > 0) {
          this.failedCommentReads.set(number, failures - 1);
          json(response, 503, { message: "simulated transient issue-comment read failure" });
          return;
        }
        json(response, 200, list); return;
      }
      if (request.method === "POST") {
        const body = await readBody(request);
        const commentBody = String(body.body ?? "");
        const pause = this.pauseRules.get(number);
        if (pause && commentBody.includes(pause.marker)) {
          this.reachedPauses.add(number);
          this.pauseArrivalOrder.push(number);
          await pause.wait;
          if (this.pauseRules.get(number) === pause) this.pauseRules.delete(number);
        }
        if (commentBody.includes("<!-- bridge-assignment-state:v1 -->")) {
          const skips = this.stateWriteSkips.get(number) ?? 0;
          if (skips > 0) {
            this.stateWriteSkips.set(number, skips - 1);
          } else {
            const failures = this.failedStateWrites.get(number) ?? 0;
            if (failures > 0) {
              this.failedStateWrites.set(number, failures - 1);
              json(response, 503, { message: "simulated transient durable-state persistence failure" });
              return;
            }
          }
        }
        const comment = { id: this.nextCommentId++, user: { login: "King23Melo" }, body: commentBody };
        list.push(comment);
        this.comments.set(number, list);
        if (commentBody.includes("<!-- bridge-assignment-state:v1 -->")) {
          const ambiguous = this.ambiguousStateWrites.get(number) ?? 0;
          if (ambiguous > 0) {
            this.ambiguousStateWrites.set(number, ambiguous - 1);
            json(response, 503, { message: "simulated response loss after durable state comment was stored" });
            return;
          }
        }
        json(response, 201, comment); return;
      }
    }
    json(response, 404, { message: `Unhandled mock route ${request.method} ${url.pathname}` });
  }

  diagnostics(child: ChildProcess): string {
    const output = this.processOutput.get(child);
    const comments = Object.fromEntries([...this.comments.entries()].map(([number, items]) => [
      number,
      items.map(item => item.body)
    ]));
    return JSON.stringify({ endpoint: this.endpoint, requests: this.requests, comments, child: output }, null, 2);
  }

  spawnAgent(workspace: string, localAppData?: string, maxConcurrentTasks = 2, maxConcurrentAssignments = 2, allowWorkspaceMutationsInTests = true, entrypoint = agentEntry): ChildProcess {
    // Bind each assignment fixture to the temporary workspace used by this
    // real child process, and keep seeded lifecycle records consistent.
    for (const issue of this.issues) {
      const marker = "<!-- the-bridge-task:v1 -->";
      const markerIndex = issue.body.indexOf(marker);
      if (markerIndex < 0) continue;
      try {
        const envelope = JSON.parse(issue.body.slice(markerIndex + marker.length).trim()) as {
          schemaVersion: number; taskId: string; operation: string; args: Record<string, unknown>;
        };
        if (envelope.operation !== "assignment.execute") continue;
        envelope.args.expectedWorkspaceRoot ??= workspace;
        envelope.args.assignmentRevision ??= 1;
        issue.body = marker + "\n" + JSON.stringify(envelope);
        const fingerprint = assignmentPlanFingerprint({ taskId: envelope.taskId, operation: envelope.operation, args: envelope.args });
        for (const comment of this.comments.get(issue.number) ?? []) {
          const stateMarker = "<!-- bridge-assignment-state:v1 -->";
          const stateIndex = comment.body.indexOf(stateMarker);
          if (stateIndex < 0) continue;
          const record = JSON.parse(comment.body.slice(stateIndex + stateMarker.length).trim()) as Record<string, unknown>;
          record.planSha256 = fingerprint;
          record.expectedWorkspaceRoot = envelope.args.expectedWorkspaceRoot;
          record.envelopeRevision = envelope.args.assignmentRevision;
          comment.body = stateMarker + "\n" + JSON.stringify(record);
        }
      } catch (error) {
        throw new Error("Invalid assignment fixture during workspace binding: " + (error instanceof Error ? error.message : "unknown"));
      }
    }
    const child = spawn(process.execPath, entrypoint === agentEntry ? ["--import", "tsx", entrypoint] : [entrypoint], {
      cwd: root,
      env: {
        ...process.env,
        BRIDGE_TEST_MODE: "1",
        BRIDGE_TEST_ALLOW_WORKSPACE_MUTATIONS: allowWorkspaceMutationsInTests ? "1" : "0",
        BRIDGE_TEST_API_URL: this.endpoint,
        BRIDGE_MAILBOX_REPO: repo,
        BRIDGE_MAILBOX_ACTOR: "King23Melo",
        BRIDGE_WORKSPACE_ROOT: workspace,
        BRIDGE_POLL_INTERVAL_MS: "40",
        BRIDGE_MAX_CONCURRENT_TASKS: String(maxConcurrentTasks),
        BRIDGE_MAX_CONCURRENT_ASSIGNMENTS: String(maxConcurrentAssignments),
        ...(localAppData ? { LOCALAPPDATA: localAppData } : {}),
        GITHUB_TOKEN: "integration-test-token"
      },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true
    });
    const output = { stdout: "", stderr: "", events: [] as string[] };
    this.processOutput.set(child, output);
    child.stdout?.on("data", chunk => { output.stdout += String(chunk); });
    child.stderr?.on("data", chunk => { output.stderr += String(chunk); });
    child.on("error", error => output.events.push("error: " + error.message));
    child.on("exit", (code, signal) => output.events.push("exit: " + String(code) + " signal: " + String(signal)));
    return child;
  }
}

async function waitFor(predicate: () => boolean, description: string, timeoutMs = 8_000, diagnostics?: () => string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${description}.${diagnostics ? "\n" + diagnostics() : ""}`);
}

function makeIssue(number: number, body: string): MockIssue {
  return { number, body, user: { login: "King23Melo" }, labels: [{ name: "bridge-task" }] };
}

function commentBodies(harness: AgentHarness, number: number): string[] {
  return (harness.comments.get(number) ?? []).map(comment => comment.body);
}

async function stopAgent(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Agent did not shut down within 5 seconds.")), 5_000);
    child.once("exit", () => { clearTimeout(timer); resolve(); });
    child.stdin?.write(JSON.stringify({ type: "shutdown" }) + "\n");
    child.stdin?.end();
  });
}

test("actual mailbox-agent process polls a local API and completes a read-only task", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "bridge-agent-integration-"));
  const issue = makeIssue(701, taskBody("integration-list", "workspace.list", { directory: "." }));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(() => commentBodies(harness, 701).some(body => body.includes("<!-- bridge-result:integration-list -->")), "agent result comment", 8_000, () => harness.diagnostics(child!));
    const result = commentBodies(harness, 701).find(body => body.includes("<!-- bridge-result:integration-list -->")) ?? "";
    assert.match(result, /"ok":true/);
    assert.ok(harness.requests.some(request => request.startsWith("GET ") && request.includes("/issues")));
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});


test("rejection of an accepted prerequisite invalidates a live dependent before its next scoped mutation", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "bridge-agent-reject-"));
  const rootArgs = {
    assignmentId: "root-assignment",
    objective: "Prerequisite already completed",
    guidelines: ["Do not rerun completed work"],
    steps: [{ id: "root-inspect", instruction: "Inspect workspace", operation: "workspace.list", args: { directory: "." } }]
  };
  const rootTask = { taskId: "root-task", operation: "assignment.execute", args: rootArgs };
  const dependentArgs = {
    assignmentId: "dependent-assignment",
    dependsOn: ["root-assignment"],
    objective: "Create a file only while prerequisite remains accepted",
    guidelines: ["Respect prerequisite rejection", "Do not begin a dependent mutation after prerequisite rejection"],
    steps: [
      { id: "inspect", instruction: "Inspect the isolated workspace before the dependent mutation", operation: "workspace.list", args: { directory: "." } },
      { id: "create", instruction: "Create a test file only if the prerequisite remains accepted", operation: "workspace.create", args: { path: "must-not-exist.txt", content: "must not be written" } }
    ]
  };
  const dependentTask = { taskId: "dependent-task", operation: "assignment.execute", args: dependentArgs };
  const rootIssue = makeIssue(703, taskBody(rootTask.taskId, rootTask.operation, rootArgs));
  const dependentIssue = makeIssue(704, taskBody(dependentTask.taskId, dependentTask.operation, dependentArgs));
  const rootBase = makeDurableAssignment({
    assignmentId: "root-assignment", issueNumber: 703, taskId: "root-task", dependsOn: [],
    planSha256: assignmentPlanFingerprint(rootTask), declaredStepIds: rootArgs.steps.map(step => step.id)
  });
  const rootRunning = dispatchAssignment(rootBase);
  const rootCheckpoint = checkpointAssignmentStep(startAssignmentStep(rootRunning, "root-inspect"), "root-inspect", 1);
  const rootSucceeded = persistedState(rootCheckpoint, "agent-succeeded-awaiting-review", { slotHeld: false });
  const rootAccepted = applyLeadEngineerCommand(rootSucceeded, { action: "accept", assignmentId: "root-assignment" }, "King23Melo");
  const rootSeed: MockComment = {
    id: 910, user: { login: "King23Melo" },
    body: `<!-- bridge-assignment-state:v1 -->\n${JSON.stringify(rootAccepted)}`
  };
  const harness = new AgentHarness([rootIssue, dependentIssue], new Map([[703, [rootSeed]]]));
  let child: ChildProcess | undefined;
  let stdout = "";
  try {
    await harness.start();
    const releaseStepResult = harness.pauseComment(704, "<!-- bridge-step-result:dependent-task:inspect -->");
    child = harness.spawnAgent(workspace);
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    await waitFor(() => harness.isPauseReached, "dependent checkpoint before its mutation", 8_000, () => harness.diagnostics(child!));
    // Inject the transient write failure only after the dependent has completed
    // its read-only checkpoint but before it can begin the mutation step.
    harness.failNextDurableStateWrites(704, 1);
    harness.addComment(703, "/bridge reject root-assignment -- prerequisite rejected during runtime qualification");
    await waitFor(() => harness.remainingStateWriteFailures === 0, "simulated dependent persistence failure", 8_000, () => harness.diagnostics(child!));
    await waitFor(() => commentBodies(harness, 704)
      .filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"))
      .some(body => {
        const record = JSON.parse(body.slice(body.indexOf("-->") + 3).trim());
        return record.state === "invalidated-dependency-review";
      }), "dependent durable invalidation after retry", 8_000, () => harness.diagnostics(child!));
    // Release the paused result post. The next-step boundary must observe the
    // durable/in-memory invalidation and prevent the scoped create operation.
    releaseStepResult();
    await new Promise(resolve => setTimeout(resolve, 250));
    await assert.rejects(import("node:fs/promises").then(fs => fs.access(path.join(workspace, "must-not-exist.txt"))));
    await waitFor(() => commentBodies(harness, 704)
      .filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"))
      .some(body => {
        const record = JSON.parse(body.slice(body.indexOf("-->") + 3).trim());
        return record.state === "invalidated-dependency-review";
      }), "dependent durable invalidation after retry", 8_000, () => harness.diagnostics(child!));
    await waitFor(() => commentBodies(harness, 704).some(body => body.includes("<!-- bridge-result:dependent-task -->")), "dependent terminal result", 8_000, () => harness.diagnostics(child!));
    const latest = commentBodies(harness, 704)
      .filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"))
      .map(body => JSON.parse(body.slice(body.indexOf("-->") + 3).trim())).at(-1);
    assert.equal(latest.state, "invalidated-dependency-review");
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("shutdown denies a pending approval and drains the actual mailbox-agent process", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "bridge-agent-shutdown-"));
  const issue = makeIssue(705, taskBody("shutdown-task", "workspace.create", { path: "should-not-exist.txt", content: "no write" }));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  let stdout = "";
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    await waitFor(() => stdout.includes('"type":"approval_required"'), "pending approval before shutdown", 8_000, () => harness.diagnostics(child!));
    await stopAgent(child);
    await waitFor(() => commentBodies(harness, 705).some(body => body.includes("<!-- bridge-result:shutdown-task -->")), "shutdown failure result", 8_000, () => harness.diagnostics(child!));
    const result = commentBodies(harness, 705).find(body => body.includes("<!-- bridge-result:shutdown-task -->")) ?? "";
    assert.match(result, /denied|did not approve/i);
    await assert.rejects(import("node:fs/promises").then(fs => fs.access(path.join(workspace, "should-not-exist.txt"))));
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("actual process restart converts persisted running work to held failure without replay", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "bridge-agent-restart-"));
  const args = {
    assignmentId: "restart-proof",
    objective: "Prove interrupted work is not replayed",
    guidelines: ["Do not replay uncertain work"],
    steps: [{ id: "inspect", instruction: "List the isolated workspace", operation: "workspace.list", args: { directory: "." } }]
  };
  const task = { taskId: "restart-task", operation: "assignment.execute", args };
  const body = taskBody(task.taskId, task.operation, args);
  const issue = makeIssue(702, body);
  const initial = makeDurableAssignment({
    assignmentId: "restart-proof",
    issueNumber: 702,
    taskId: "restart-task",
    dependsOn: [],
    planSha256: assignmentPlanFingerprint(task),
    declaredStepIds: args.steps.map(step => step.id)
  });
  const interrupted = startAssignmentStep(dispatchAssignment(initial), "inspect");
  const seed: MockComment = {
    id: 900,
    user: { login: "King23Melo" },
    body: `<!-- bridge-assignment-state:v1 -->\n${JSON.stringify(interrupted)}`
  };
  const harness = new AgentHarness([issue], new Map([[702, [seed]]]));
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(() => commentBodies(harness, 702).filter(body => body.includes("<!-- bridge-assignment-state:v1 -->")).length > 1, "recovered durable assignment state", 8_000, () => harness.diagnostics(child!));
    const states = commentBodies(harness, 702)
      .filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"))
      .map(body => JSON.parse(body.slice(body.indexOf("-->") + 3).trim()));
    const latest = states[states.length - 1];
    assert.equal(latest.state, "failed-awaiting-resolution");
    assert.equal(latest.slotHeld, true);
    assert.equal(latest.nextStepIndex, 0);
    assert.deepEqual(latest.completedStepIds, []);
    // Durable state is persisted before the dashboard snapshot and terminal
    // result publication. Wait for the externally observable result rather
    // than relying on a fixed sleep that can race on slower CI workers.
    await waitFor(
      () => commentBodies(harness, 702).some(body => body.includes("<!-- bridge-result:restart-task -->")),
      "held-failure result publication",
      8_000,
      () => harness.diagnostics(child!)
    );
    const bodies = commentBodies(harness, 702);
    assert.equal(bodies.some(body => body.includes("<!-- bridge-started:restart-task -->")), false);
    assert.equal(bodies.some(body => body.includes("<!-- bridge-step-started:restart-task:inspect -->")), false);
    const resultBody = bodies.find(body => body.includes("<!-- bridge-result:restart-task -->"));
    assert.ok(resultBody, "recovered interrupted assignments must publish their held-failure evidence");
    const resultMarker = resultBody.indexOf("Mqaphi result:");
    assert.notEqual(resultMarker, -1, "terminal result comment must contain its structured payload");
    const result = JSON.parse(resultBody.slice(resultMarker + "Mqaphi result:".length).trim());
    assert.equal(result.ok, false);
    assert.equal(result.executionState, "failed-awaiting-resolution");
    assert.equal(result.checkpoint, 0);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});



test("test-only checkpoint pause survives process restart and resumes only after explicit Lead Engineer command", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-test-pause-"));
  const fixturePath = path.join(workspace, "checkpoint-fixture.txt");
  const args = {
    assignmentId: "pause-recovery-proof",
    objective: "Pause after a durable first checkpoint and prove explicit restart recovery",
    guidelines: ["Test-only pause must not run in production", "Do not replay the completed fixture creation"],
    testPauseAfterCheckpoint: 1,
    steps: [
      { id: "create-fixture", instruction: "Create the deterministic recovery fixture", operation: "workspace.create", args: { path: "checkpoint-fixture.txt", content: "created-once" } },
      { id: "read-fixture", instruction: "Read the existing fixture after explicit resume", operation: "workspace.read", args: { path: "checkpoint-fixture.txt", startLine: 1, maxLines: 10 } }
    ]
  };
  const issue = makeIssue(730, taskBody("pause-recovery-task", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(() => commentBodies(harness, 730).some(body => body.includes("<!-- bridge-assignment-state:v1 -->") &&
      body.includes('"state":"paused-at-checkpoint"')), "durable checkpoint pause", 10_000, () => harness.diagnostics(child!));
    const fs = await import("node:fs/promises");
    assert.equal(await fs.readFile(fixturePath, "utf8"), "created-once");
    let states = commentBodies(harness, 730)
      .filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"))
      .map(body => JSON.parse(body.slice(body.indexOf("-->") + 3).trim()));
    let latest = states[states.length - 1];
    assert.equal(latest.state, "paused-at-checkpoint");
    assert.equal(latest.pausedAtCheckpoint, 1);
    assert.equal(latest.nextStepIndex, 1);
    assert.deepEqual(latest.completedStepIds, ["create-fixture"]);
    assert.equal(latest.slotHeld, true);

    await stopAgent(child);
    child = harness.spawnAgent(workspace);
    await new Promise(resolve => setTimeout(resolve, 250));
    states = commentBodies(harness, 730)
      .filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"))
      .map(body => JSON.parse(body.slice(body.indexOf("-->") + 3).trim()));
    latest = states[states.length - 1];
    assert.equal(latest.state, "paused-at-checkpoint", "restart must preserve deliberate pause, not convert it into an ordinary failure");
    assert.equal(latest.nextStepIndex, 1);
    assert.equal(commentBodies(harness, 730).some(body => body.includes("<!-- bridge-step-started:pause-recovery-task:read-fixture -->")), false,
      "the next step must not execute automatically after restart");

    harness.addComment(730, "/mqaphi resolve pause-recovery-proof resume");
    await waitFor(() => commentBodies(harness, 730).some(body => body.includes("<!-- bridge-result:pause-recovery-task -->") && body.includes('"executionState":"agent-succeeded-awaiting-review"')),
      "completion after explicit resume", 10_000, () => harness.diagnostics(child!));
    const result = commentBodies(harness, 730).find(body => body.includes("<!-- bridge-result:pause-recovery-task -->") && body.includes('"executionState":"agent-succeeded-awaiting-review"'))!;
    assert.match(result, /created-once/);
    assert.equal(await fs.readFile(fixturePath, "utf8"), "created-once", "completed mutation must not be replayed during resume");
    states = commentBodies(harness, 730)
      .filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"))
      .map(body => JSON.parse(body.slice(body.indexOf("-->") + 3).trim()));
    latest = states[states.length - 1];
    assert.equal(latest.state, "agent-succeeded-awaiting-review", JSON.stringify(latest));
    assert.equal(latest.nextStepIndex, 2);
    assert.deepEqual(latest.completedStepIds, ["create-fixture", "read-fixture"]);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("actual agent restore preserves an external file replacement in a safety backup", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "bridge-agent-restore-race-"));
  const localAppData = await mkdtemp(path.join(os.tmpdir(), "bridge-agent-restore-appdata-"));
  const target = path.join(workspace, "target.txt");
  const original = "original content";
  const editedByAgent = "agent replacement";
  const external = "external replacement made after backup creation";
  await (await import("node:fs/promises")).writeFile(target, original);
  const digest = (await import("node:crypto")).createHash("sha256").update(original).digest("hex");
  const writeIssue = makeIssue(721, taskBody("restore-seed", "workspace.write", {
    path: "target.txt", content: editedByAgent, expectedSha256: digest
  }));
  const harness = new AgentHarness([writeIssue]);
  let child: ChildProcess | undefined;
  let stdout = "";
  try {
    await harness.start();
    child = harness.spawnAgent(workspace, localAppData);
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    await waitFor(() => stdout.split(/\r?\n/).some(line => {
      try { const event = JSON.parse(line); return event.type === "approval_required" && event.taskId === "restore-seed"; }
      catch { return false; }
    }), "initial write approval", 8_000, () => harness.diagnostics(child!));
    const writeApproval = stdout.split(/\r?\n/).map(line => {
      try { return JSON.parse(line); } catch { return undefined; }
    }).find(event => event?.type === "approval_required" && event.taskId === "restore-seed");
    assert.ok(writeApproval);
    child.stdin?.write(JSON.stringify({ type: "approval_response", approvalId: writeApproval.approvalId, approved: true }) + "\n");
    await waitFor(() => commentBodies(harness, 721).some(body => body.includes("<!-- bridge-result:restore-seed -->")), "initial write result", 8_000, () => harness.diagnostics(child!));
    const writeComment = commentBodies(harness, 721).find(body => body.includes("<!-- bridge-result:restore-seed -->") )!;
    const writePayload = JSON.parse(writeComment.slice(writeComment.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(writePayload.ok, true);
    const backupId = writePayload.result.backupId;
    assert.match(backupId, /^[0-9a-f-]{36}$/i);

    // Simulate a separate local process replacing the file after the Bridge
    // created its backup but before the user approves restoration.
    const fs = await import("node:fs/promises");
    await fs.writeFile(target, external);
    const restoreIssue = makeIssue(722, taskBody("restore-external", "workspace.restore", { backupId }));
    harness.issues.push(restoreIssue);
    await waitFor(() => stdout.split(/\r?\n/).some(line => {
      try { const event = JSON.parse(line); return event.type === "approval_required" && event.taskId === "restore-external"; }
      catch { return false; }
    }), "restore approval after external replacement", 8_000, () => harness.diagnostics(child!));
    const restoreApproval = stdout.split(/\r?\n/).map(line => {
      try { return JSON.parse(line); } catch { return undefined; }
    }).find(event => event?.type === "approval_required" && event.taskId === "restore-external");
    assert.ok(restoreApproval);
    child.stdin?.write(JSON.stringify({ type: "approval_response", approvalId: restoreApproval.approvalId, approved: true }) + "\n");
    await waitFor(() => commentBodies(harness, 722).some(body => body.includes("<!-- bridge-result:restore-external -->")), "restore result", 8_000, () => harness.diagnostics(child!));
    const restoreComment = commentBodies(harness, 722).find(body => body.includes("<!-- bridge-result:restore-external -->") )!;
    const restorePayload = JSON.parse(restoreComment.slice(restoreComment.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(restorePayload.ok, true);
    assert.equal(await fs.readFile(target, "utf8"), original);
    const safetyBackupId = restorePayload.result.safetyBackupId;
    assert.match(safetyBackupId, /^[0-9a-f-]{36}$/i);
    const safetyBackup = path.join(localAppData, "TheBridge", "backups", safetyBackupId + ".bak");
    assert.equal(await fs.readFile(safetyBackup, "utf8"), external);
    const audit = await fs.readFile(path.join(localAppData, "TheBridge", "audit.jsonl"), "utf8");
    assert.match(audit, new RegExp(safetyBackupId));
    assert.match(audit, /"action":"restore_file"/);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
    await rm(localAppData, { recursive: true, force: true });
  }
});


test("resuming a recovered assignment retries only the failed step and preserves completed checkpoints", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-agent-resume-"));
  const args = {
    assignmentId: "resume-proof",
    objective: "Prove restart recovery resumes at the failed step without replaying completed work",
    guidelines: ["Preserve completed checkpoints", "Retry the failed step before advancing"],
    steps: [
      { id: "already-completed", instruction: "This step was completed before restart", operation: "workspace.status", args: {} },
      { id: "retry-after-restart", instruction: "Retry this read-only step after restart", operation: "workspace.list", args: { directory: "." } },
      { id: "post-restart-sentinel", instruction: "Run the sentinel after the retry succeeds", operation: "workspace.list", args: { directory: "." } }
    ]
  };
  const task = { taskId: "resume-task", operation: "assignment.execute", args };
  const issue = makeIssue(706, taskBody(task.taskId, task.operation, args));
  const initial = makeDurableAssignment({
    assignmentId: "resume-proof",
    issueNumber: 706,
    taskId: "resume-task",
    dependsOn: [],
    planSha256: assignmentPlanFingerprint(task),
    declaredStepIds: args.steps.map(step => step.id)
  });
  const running = dispatchAssignment(initial);
  const firstCheckpoint = checkpointAssignmentStep(startAssignmentStep(running, "already-completed"), "already-completed", 1);
  const failed = failAssignmentStep(startAssignmentStep(firstCheckpoint, "retry-after-restart"), "retry-after-restart",
    "Simulated interrupted step; workspace was inspected and is safe to retry.");
  const stateComment: MockComment = {
    id: 900,
    user: { login: "King23Melo" },
    body: `<!-- bridge-assignment-state:v1 -->\n${JSON.stringify(failed)}`
  };
  const resumeCommand: MockComment = {
    id: 901,
    user: { login: "King23Melo" },
    body: "/bridge resolve resume-proof resume"
  };
  const harness = new AgentHarness([issue], new Map([[706, [stateComment, resumeCommand]]]));
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 706).some(body => body.includes("<!-- bridge-result:resume-task -->")),
      "resumed assignment result",
      8_000,
      () => harness.diagnostics(child!)
    );
    const bodies = commentBodies(harness, 706);
    assert.equal(bodies.some(body => body.includes("<!-- bridge-step-started:resume-task:already-completed -->")), false,
      "completed pre-restart step must not be replayed");
    assert.equal(bodies.some(body => body.includes("<!-- bridge-step-started:resume-task:retry-after-restart -->")), true,
      "failed step must be retried; mailbox evidence: " + JSON.stringify(bodies));
    assert.equal(bodies.some(body => body.includes("<!-- bridge-step-started:resume-task:post-restart-sentinel -->")), true,
      "sentinel must run after the retry succeeds");
    const states = bodies
      .filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"))
      .map(body => JSON.parse(body.slice(body.indexOf("-->") + 3).trim()));
    const latest = states.at(-1);
    assert.equal(latest.state, "agent-succeeded-awaiting-review");
    assert.equal(latest.slotHeld, false);
    assert.equal(latest.nextStepIndex, 3);
    assert.deepEqual(latest.completedStepIds, ["already-completed", "retry-after-restart", "post-restart-sentinel"]);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});


test("standalone npm dependency installation still requires interactive approval", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-agent-install-approval-"));
  const fs = await import("node:fs/promises");
  await fs.writeFile(path.join(workspace, "package.json"), JSON.stringify({
    name: "mqaphi-install-approval-fixture",
    version: "1.0.0",
    private: true
  }));
  const issue = makeIssue(710, taskBody("standalone-install-task", "workspace.install", {}));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  let stdout = "";
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    await waitFor(() => stdout.includes('"type":"approval_required"'), "standalone install approval prompt", 8_000, () => harness.diagnostics(child!));
    const event = stdout.split(/\r?\n/).map(line => {
      try { return JSON.parse(line); } catch { return undefined; }
    }).find(item => item?.type === "approval_required" && item.taskId === "standalone-install-task");
    assert.ok(event);
    child.stdin?.write(JSON.stringify({ type: "approval_response", approvalId: event.approvalId, approved: false }) + "\n");
    await waitFor(
      () => commentBodies(harness, 710).some(body => body.includes("<!-- bridge-result:standalone-install-task -->")),
      "standalone install denial result",
      8_000,
      () => harness.diagnostics(child!)
    );
    const resultComment = commentBodies(harness, 710).find(body => body.includes("<!-- bridge-result:standalone-install-task -->"))!;
    const payload = JSON.parse(resultComment.slice(resultComment.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(payload.ok, false);
    assert.match(JSON.stringify(payload), /denied|did not approve/i);
    assert.equal(await fs.stat(path.join(workspace, "package-lock.json")).then(() => true, () => false), false);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("user-authored assignment scope authorizes bounded npm dependency installation without a per-step approval prompt", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-agent-install-"));
  const fs = await import("node:fs/promises");
  await fs.writeFile(path.join(workspace, "package.json"), JSON.stringify({
    name: "mqaphi-install-fixture",
    version: "1.0.0",
    private: true
  }));
  const args = {
    assignmentId: "install-proof",
    objective: "Install dependencies using the fixed npm install operation",
    guidelines: ["Use only the fixed npm install operation", "Do not add or remove dependencies"],
    steps: [{
      id: "install-dependencies",
      instruction: "Run npm install without adding or removing packages",
      operation: "workspace.install",
      args: {}
    }]
  };
  const issue = makeIssue(709, taskBody("install-autonomy-task", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  let stdout = "";
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    await waitFor(
      () => commentBodies(harness, 709).some(body => body.includes("<!-- bridge-result:install-autonomy-task -->")),
      "task-scoped dependency install result",
      20_000,
      () => harness.diagnostics(child!)
    );
    const resultComment = commentBodies(harness, 709).find(body => body.includes("<!-- bridge-result:install-autonomy-task -->"))!;
    const payload = JSON.parse(resultComment.slice(resultComment.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(payload.ok, true, JSON.stringify(payload));
    assert.equal(payload.result.completed[0].result.exitCode, 0);
    assert.equal(stdout.includes('"type":"approval_required"'), false,
      "dependency installation explicitly listed in the immutable assignment must not request individual approval");
    assert.equal(await fs.stat(path.join(workspace, "package-lock.json")).then(() => true, () => false), true,
      "npm install must create the project lockfile even when the fixture has no external dependencies");
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("user-authored assignment scope authorizes the named project build without a per-step approval prompt", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-agent-build-"));
  const fs = await import("node:fs/promises");
  await fs.writeFile(path.join(workspace, "package.json"), JSON.stringify({
    name: "mqaphi-build-fixture",
    private: true,
    scripts: { build: "node -p 12345" }
  }));
  const args = {
    assignmentId: "build-proof",
    objective: "Run the project's explicitly named build script without an individual approval prompt",
    guidelines: ["Run only the named build script", "Do not modify project files"],
    steps: [{
      id: "build-project",
      instruction: "Run the package build script",
      operation: "workspace.validate",
      args: { script: "build" }
    }]
  };
  const issue = makeIssue(708, taskBody("build-autonomy-task", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  let stdout = "";
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    await waitFor(
      () => commentBodies(harness, 708).some(body => body.includes("<!-- bridge-result:build-autonomy-task -->")),
      "task-scoped autonomous build result",
      8_000,
      () => harness.diagnostics(child!)
    );
    const resultComment = commentBodies(harness, 708).find(body => body.includes("<!-- bridge-result:build-autonomy-task -->"))!;
    const payload = JSON.parse(resultComment.slice(resultComment.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(payload.ok, true);
    assert.equal(payload.result.completed[0].result.exitCode, 0);
    assert.match(payload.result.completed[0].result.stdout, /12345/);
    assert.equal(stdout.includes('"type":"approval_required"'), false,
      "a build explicitly named in the immutable assignment must not request individual approval");
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("user-authored assignment scope can run an explicitly named project-specific npm script", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-agent-custom-script-"));
  const fs = await import("node:fs/promises");
  await fs.writeFile(path.join(workspace, "package.json"), JSON.stringify({
    name: "mqaphi-custom-script-fixture",
    private: true,
    scripts: { "test:smoke": "node -p 24680" }
  }));
  const args = {
    assignmentId: "custom-script-proof",
    objective: "Run a project-specific npm script that is explicitly named in this assignment",
    guidelines: ["Run only test:smoke", "Do not modify project files"],
    steps: [{
      id: "run-project-specific-script",
      instruction: "Run the exact test:smoke script from package.json",
      operation: "workspace.validate",
      args: { script: "test:smoke" }
    }]
  };
  const issue = makeIssue(710, taskBody("custom-script-task", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  let stdout = "";
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    await waitFor(
      () => commentBodies(harness, 710).some(body => body.includes("<!-- bridge-result:custom-script-task -->")),
      "project-specific npm script result",
      8_000,
      () => harness.diagnostics(child!)
    );
    const resultComment = commentBodies(harness, 710).find(body => body.includes("<!-- bridge-result:custom-script-task -->"))!;
    const payload = JSON.parse(resultComment.slice(resultComment.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(payload.ok, true, JSON.stringify(payload));
    assert.equal(payload.result.completed[0].result.exitCode, 0);
    assert.match(payload.result.completed[0].result.stdout, /24680/);
    assert.equal(stdout.includes('"type":"approval_required"'), false,
      "the exact project-specific script in the immutable assignment must not request individual approval");
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("deployment scripts retain interactive approval inside an otherwise autonomous assignment", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-agent-deployment-gate-"));
  const fs = await import("node:fs/promises");
  await fs.writeFile(path.join(workspace, "package.json"), JSON.stringify({
    name: "mqaphi-deployment-gate-fixture",
    private: true,
    scripts: { "deploy:staging": "node -p 13579" }
  }));
  const args = {
    assignmentId: "deployment-gate-proof",
    objective: "Verify that deployment-named scripts retain a consequential-action approval gate",
    guidelines: ["Run only deploy:staging", "Do not change project files"],
    steps: [{
      id: "run-deploy-staging",
      instruction: "Run the explicitly named deployment script after interactive approval",
      operation: "workspace.validate",
      args: { script: "deploy:staging" }
    }]
  };
  const issue = makeIssue(712, taskBody("sensitive-script-task", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  let stdout = "";
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    await waitFor(
      () => stdout.split(/\r?\n/).some(line => {
        try { return JSON.parse(line).type === "approval_required"; } catch { return false; }
      }),
      "deployment script approval request",
      8_000,
      () => harness.diagnostics(child!)
    );
    const approvalEvent = stdout.split(/\r?\n/).map(line => {
      try { return JSON.parse(line); } catch { return undefined; }
    }).find(event => event?.type === "approval_required");
    assert.ok(approvalEvent);
    assert.equal(approvalEvent.taskId, "sensitive-script-task-run-deploy-staging");
    child.stdin?.write(JSON.stringify({
      type: "approval_response", approvalId: approvalEvent.approvalId, approved: true
    }) + "\n");
    await waitFor(
      () => commentBodies(harness, 712).some(body => body.includes("<!-- bridge-result:sensitive-script-task -->")),
      "approved deployment script result",
      8_000,
      () => harness.diagnostics(child!)
    );
    const resultComment = commentBodies(harness, 712).find(body => body.includes("<!-- bridge-result:sensitive-script-task -->"))!;
    const payload = JSON.parse(resultComment.slice(resultComment.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(payload.ok, true, JSON.stringify(payload));
    assert.match(payload.result.completed[0].result.stdout, /13579/);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("user-authored assignment scope authorizes routine file creation without a per-step approval prompt", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-agent-autonomy-"));
  const args = {
    assignmentId: "autonomy-proof",
    objective: "Create one explicitly scoped file without interrupting the user for per-file approval",
    guidelines: ["Stay within the selected workspace", "Create only the named file"],
    testPollDelayAfterStateReadMs: 3000,
    testWorkerCompletionDelayMs: 500,
    steps: [{
      id: "create-scoped-file",
      instruction: "Create the file explicitly named in this assignment",
      operation: "workspace.create",
      args: { path: "mqaphi-scoped-work.txt", content: "Created under task-scoped authorization.\\n" }
    }]
  };
  const issue = makeIssue(707, taskBody("autonomy-task", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  let stdout = "";
  try {
    await harness.start();
    const releaseWorker = harness.pauseComment(707, "<!-- bridge-assignment-started:autonomy-task -->");
    child = harness.spawnAgent(workspace);
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    await waitFor(
      () => stdout.includes('"type":"test_stale_running_snapshot_observed"'),
      "poll to capture the worker's durable running snapshot",
      8_000,
      () => harness.diagnostics(child!)
    );
    releaseWorker();
    await waitFor(
      () => commentBodies(harness, 707).some(body => body.includes("<!-- bridge-result:autonomy-task -->")),
      "task-scoped autonomous file creation result",
      8_000,
      () => harness.diagnostics(child!)
    );
    assert.equal(stdout.includes('"type":"approval_required"'), false,
      "routine assignment-scoped file creation must not request a separate approval");
    await waitFor(
      () => stdout.includes('"type":"test_stale_running_snapshot_reconciled"'),
      "poll to reconcile the stale running snapshot after worker completion",
      8_000,
      () => harness.diagnostics(child!)
    );
    assert.equal(stdout.includes('"type":"test_stale_running_snapshot_reconciled"'), true,
      "poll must re-read the durable terminal state rather than recover its stale running snapshot");
    const fs = await import("node:fs/promises");
    assert.equal(await fs.readFile(path.join(workspace, "mqaphi-scoped-work.txt"), "utf8"),
      "Created under task-scoped authorization.\\n");
    const states = commentBodies(harness, 707)
      .filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"))
      .map(body => JSON.parse(body.slice(body.indexOf("-->") + 3).trim()));
    assert.equal(states.at(-1).state, "agent-succeeded-awaiting-review", JSON.stringify(states.at(-1)));
    assert.equal(states.at(-1).slotHeld, false);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("wrong assignment workspace is rejected before the first operation and reported with identity evidence", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-agent-actual-root-"));
  const expectedWorkspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-agent-expected-root-"));
  const args = {
    assignmentId: "wrong-root-proof",
    expectedWorkspaceRoot: expectedWorkspace,
    assignmentRevision: 1,
    objective: "Reject execution when the selected workspace differs",
    guidelines: ["Do not create files in the wrong workspace"],
    steps: [{ id: "must-not-run", instruction: "Create a sentinel only if identity matches", operation: "workspace.create", args: { path: "must-not-exist.txt", content: "wrong workspace" } }]
  };
  const issue = makeIssue(730, taskBody("wrong-root-task", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 730).some(body => body.includes("<!-- bridge-result:wrong-root-task -->")),
      "wrong-workspace rejection result",
      8_000,
      () => harness.diagnostics(child!)
    );
    const result = commentBodies(harness, 730).find(body => body.includes("<!-- bridge-result:wrong-root-task -->"))!;
    const payload = JSON.parse(result.slice(result.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(payload.ok, false);
    assert.equal(payload.taskId, "wrong-root-task");
    assert.equal(payload.assignmentId, "wrong-root-proof");
    assert.equal(payload.assignmentRevision, 1);
    assert.equal(payload.executionState, "failed-awaiting-resolution");
    assert.match(payload.error, /Workspace identity mismatch/);
    await assert.rejects(import("node:fs/promises").then(fs => fs.access(path.join(workspace, "must-not-exist.txt"))));
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
    await rm(expectedWorkspace, { recursive: true, force: true });
  }
});

test("restart recovery refuses to resume when the active workspace differs from the assignment root", async () => {
  const activeWorkspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-agent-resume-active-"));
  const originalWorkspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-agent-resume-original-"));
  const args = {
    assignmentId: "restart-root-proof",
    expectedWorkspaceRoot: originalWorkspace,
    assignmentRevision: 2,
    objective: "Resume only in the original assigned workspace",
    guidelines: ["Never substitute the newly opened workspace"],
    steps: [{ id: "must-not-resume", instruction: "Create a sentinel only in the original workspace", operation: "workspace.create", args: { path: "resume-must-not-run.txt", content: "wrong workspace" } }]
  };
  const task = { taskId: "restart-root-task", operation: "assignment.execute", args };
  const issue = makeIssue(731, taskBody(task.taskId, task.operation, args));
  const initial = makeDurableAssignment({
    assignmentId: "restart-root-proof",
    issueNumber: 731,
    taskId: task.taskId,
    dependsOn: [],
    planSha256: assignmentPlanFingerprint(task),
    declaredStepIds: args.steps.map(step => step.id),
    expectedWorkspaceRoot: originalWorkspace,
    envelopeRevision: 2
  });
  const interrupted = startAssignmentStep(dispatchAssignment(initial), "must-not-resume");
  const seed: MockComment = {
    id: 930,
    user: { login: "King23Melo" },
    body: `<!-- bridge-assignment-state:v1 -->\n${JSON.stringify(interrupted)}`
  };
  const harness = new AgentHarness([issue], new Map([[731, [seed]]]));
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(activeWorkspace);
    await waitFor(
      () => commentBodies(harness, 731).some(body => body.includes("<!-- bridge-result:restart-root-task -->")),
      "workspace-bound restart rejection",
      8_000,
      () => harness.diagnostics(child!)
    );
    const result = commentBodies(harness, 731).find(body => body.includes("<!-- bridge-result:restart-root-task -->"))!;
    const payload = JSON.parse(result.slice(result.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(payload.ok, false);
    assert.equal(payload.executionState, "failed-awaiting-resolution");
    assert.equal(payload.checkpoint, 0);
    assert.match(payload.error, /Workspace identity mismatch/);
    await assert.rejects(import("node:fs/promises").then(fs => fs.access(path.join(activeWorkspace, "resume-must-not-run.txt"))));
    await assert.rejects(import("node:fs/promises").then(fs => fs.access(path.join(originalWorkspace, "resume-must-not-run.txt"))));
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(activeWorkspace, { recursive: true, force: true });
    await rm(originalWorkspace, { recursive: true, force: true });
  }
});


test("recovery inventory IPC verifies workspace identity and remains read-only", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-recovery-ipc-"));
  const localAppData = await mkdtemp(path.join(os.tmpdir(), "mqaphi-recovery-ipc-data-"));
  const issue = makeIssue(792, taskBody("recovery-ipc-idle", "workspace.status", {}));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  let stdout = "";
  try {
    await harness.start();
    child = harness.spawnAgent(workspace, localAppData);
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    child.stdin?.write(JSON.stringify({
      type: "workspace_backups_request",
      requestId: "recovery-inventory-test"
    }) + "\n");
    await waitFor(
      () => stdout.includes('"type":"workspace_backups_response"') && stdout.includes('"requestId":"recovery-inventory-test"'),
      "workspace recovery inventory response",
      8_000,
      () => harness.diagnostics(child!)
    );
    const responseLine = stdout.split(/\r?\n/).find(line =>
      line.includes('"type":"workspace_backups_response"') && line.includes('"requestId":"recovery-inventory-test"')
    );
    assert.ok(responseLine);
    const response = JSON.parse(responseLine) as {
      workspaceRoot: string; backups: unknown[]; truncated: boolean; error?: string
    };
    assert.equal(response.workspaceRoot, await realpath(workspace));
    assert.deepEqual(response.backups, []);
    assert.equal(response.truncated, false);
    assert.equal(response.error, undefined);
    await assert.rejects(
      import("node:fs/promises").then(fs => fs.readdir(path.join(localAppData, "TheBridge"))),
      { code: "ENOENT" }
    );
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
    await rm(localAppData, { recursive: true, force: true });
  }
});


test("actual mailbox-agent returns project health diagnostics without mutating the workspace", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-diagnostics-integration-"));
  const issue = makeIssue(790, taskBody("diagnostics-task", "workspace.diagnostics", {}));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 790).some(body => body.includes("<!-- bridge-result:diagnostics-task -->")),
      "diagnostics result",
      8_000,
      () => harness.diagnostics(child!)
    );
    const body = commentBodies(harness, 790).find(item => item.includes("<!-- bridge-result:diagnostics-task -->")) ?? "";
    const payloadText = body.slice(body.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim();
    const result = JSON.parse(payloadText) as { ok: boolean; result?: Record<string, unknown> };
    assert.equal(result.ok, true);
    assert.equal(typeof result.result?.workspacePath, "string");
    assert.equal(typeof (result.result?.runtime as Record<string, unknown>)?.node, "string");
    assert.equal(typeof (result.result?.runtime as Record<string, unknown>)?.npm, "string");
    assert.equal(typeof (result.result?.readiness as Record<string, unknown>)?.ready, "boolean");
    assert.equal((result.result?.project as Record<string, unknown>)?.nodeModulesPresent, false);
    const mailbox = result.result?.mailbox as Record<string, unknown>;
    assert.equal(mailbox?.available, true);
    assert.equal(typeof mailbox?.totalAssignments, "number");
    assert.equal(typeof mailbox?.occupiedSlots, "number");
    assert.equal(typeof mailbox?.availableSlots, "number");
    assert.ok(harness.requests.some(request => request.startsWith("GET ") && request.includes("/issues")));
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});



test("mailbox diagnostics inventory paginates beyond the first 100 issues", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-mailbox-pagination-"));
  const background = Array.from({ length: 100 }, (_, index) => ({
    number: 900 + index,
    body: taskBody("untrusted-" + index, "workspace.status", {}),
    user: { login: "untrusted-contributor" },
    labels: [{ name: "bridge-task" }]
  }));
  const diagnosticsIssue = makeIssue(1001, taskBody("mailbox-page-two", "workspace.diagnostics", {}));
  const harness = new AgentHarness([...background, diagnosticsIssue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 1001).some(body => body.includes("<!-- bridge-result:mailbox-page-two -->")),
      "second-page mailbox diagnostics result",
      10_000,
      () => harness.diagnostics(child!)
    );
    const body = commentBodies(harness, 1001).find(item => item.includes("<!-- bridge-result:mailbox-page-two -->")) ?? "";
    const payloadText = body.slice(body.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim();
    const result = JSON.parse(payloadText) as { result?: { mailbox?: { mailboxIssueCount?: number } } };
    assert.equal(result.result?.mailbox?.mailboxIssueCount, 101);
    assert.ok(harness.requests.some(request => request.includes("page=2")));
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("missing assignment identity is rejected before slot allocation or workspace execution", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-missing-identity-"));
  const invalid = makeIssue(793, taskBody("missing-identity-task", "assignment.execute", {
    objective: "This assignment must be rejected",
    guidelines: ["Do not execute any step."],
    expectedWorkspaceRoot: workspace,
    assignmentRevision: 1,
    steps: [{ id: "must-not-run", instruction: "Create a canary file.", operation: "workspace.create", args: { path: "must-not-exist.txt", content: "executed" } }]
  }));
  const valid = makeIssue(794, taskBody("valid-after-invalid-identity", "assignment.execute", {
    assignmentId: "valid-after-invalid-identity", objective: "Prove invalid identity did not consume a slot",
    guidelines: ["Read-only status check only."], expectedWorkspaceRoot: workspace, assignmentRevision: 1,
    steps: [{ id: "status", instruction: "Check workspace status.", operation: "workspace.status", args: {} }]
  }));
  const harness = new AgentHarness([invalid, valid]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(() => commentBodies(harness, 793).some(body => body.includes("<!-- bridge-result:793 -->")) &&
      commentBodies(harness, 794).some(body => body.includes("<!-- bridge-result:valid-after-invalid-identity -->")),
      "invalid identity rejection and subsequent valid assignment completion", 10_000, () => harness.diagnostics(child!));
    const rejected = commentBodies(harness, 793).find(body => body.includes("<!-- bridge-result:793 -->")) ?? "";
    const payload = rejected.slice(rejected.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim();
    const result = JSON.parse(payload) as { ok: boolean; outcome?: string; phase?: string; checkpoint?: number };
    assert.equal(result.ok, false);
    assert.equal(result.outcome, "expected-rejection");
    assert.equal(result.phase, "envelope-validation");
    assert.equal(result.checkpoint, 0);
    assert.equal(commentBodies(harness, 793).some(body => body.includes("bridge-assignment-state:v1") || body.includes("bridge-step-started:")), false);
    assert.equal(commentBodies(harness, 793).some(body => body.includes("bridge-started:missing-identity-task")), false);
    await assert.rejects(() => realpath(path.join(workspace, "must-not-exist.txt")));
    const validResult = commentBodies(harness, 794).find(body => body.includes("<!-- bridge-result:valid-after-invalid-identity -->")) ?? "";
    assert.match(validResult, /"ok":true/);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("expected envelope rejection is reported separately from execution failure", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-rejection-integration-"));
  const issue = makeIssue(795, taskBody("expected-rejection-task", "assignment.execute", { assignmentId: "expected-rejection-assignment", assignmentRevision: 1, expectedWorkspaceRoot: workspace, objective: "Reject an unsupported operation before execution", guidelines: ["Do not execute unsupported operations"], steps: [{ id: "invalid-step", instruction: "This operation must be rejected during envelope validation.", operation: "workspace.shell", args: { command: "must-not-run" } }] }));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 795).some(body => body.includes("<!-- bridge-result:795 -->")) &&
        (harness.issues.find(item => item.number === 795)?.labels ?? []).some((label: any) =>
          (typeof label === "string" ? label : label.name) === "bridge-rejected"
        ),
      "expected rejection result and lifecycle label",
      8_000,
      () => harness.diagnostics(child!)
    );
    const body = commentBodies(harness, 795).find(item => item.includes("<!-- bridge-result:795 -->")) ?? "";
    const payloadText = body.slice(body.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim();
    const result = JSON.parse(payloadText) as { ok: boolean; outcome?: string; executionState?: string; phase?: string };
    assert.equal(result.ok, false);
    assert.equal(result.outcome, "expected-rejection");
    assert.equal(result.executionState, "expected-rejection");
    assert.equal(result.phase, "envelope-validation");
    assert.ok((harness.issues.find(item => item.number === 795)?.labels ?? []).some((label: any) =>
      (typeof label === "string" ? label : label.name) === "bridge-rejected"
    ));
    assert.equal(commentBodies(harness, 795).some(body => body.includes("bridge-started:expected-rejection-task")), false);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("durable queued state removes stale lifecycle labels without scheduling untrusted work", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-label-reconcile-"));
  const args = {
    assignmentId: "queued-label-reconcile",
    assignmentRevision: 1,
    expectedWorkspaceRoot: workspace,
    objective: "Verify lifecycle labels are reconciled from durable state",
    guidelines: ["Do not execute work from an unauthorized actor"],
    steps: [{ id: "inspect", instruction: "Inspect the workspace status.", operation: "workspace.status", args: {} }]
  };
  const task = { taskId: "queued-label-task", operation: "assignment.execute", args };
  const issue = makeIssue(1002, taskBody(task.taskId, task.operation, args));
  issue.user = { login: "untrusted-contributor" };
  issue.labels.push({ name: "bridge-blocked" });
  const durable = makeDurableAssignment({
    assignmentId: args.assignmentId,
    issueNumber: 1002,
    taskId: task.taskId,
    dependsOn: [],
    planSha256: assignmentPlanFingerprint(task),
    declaredStepIds: args.steps.map(step => step.id),
    expectedWorkspaceRoot: workspace,
    envelopeRevision: 1
  });
  const seed: MockComment = {
    id: 1200,
    user: { login: "King23Melo" },
    body: `<!-- bridge-assignment-state:v1 -->\n${JSON.stringify(durable)}`
  };
  const harness = new AgentHarness([issue], new Map([[1002, [seed]]]));
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => !issue.labels.some(label => label.name === "bridge-blocked"),
      "stale queued lifecycle label removal",
      8_000,
      () => harness.diagnostics(child!)
    );
    assert.ok(issue.labels.some(label => label.name === "bridge-task"));
    assert.equal(issue.labels.some(label => label.name.startsWith("bridge-") && label.name !== "bridge-task"), false);
    assert.equal(commentBodies(harness, 1002).some(body => body.includes("bridge-started:queued-label-task")), false);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("durable accepted state retries lifecycle-label reconciliation after a transient GitHub failure", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-label-retry-"));
  const args = {
    assignmentId: "accepted-label-retry",
    assignmentRevision: 1,
    expectedWorkspaceRoot: workspace,
    objective: "Verify durable state repairs labels after a transient API failure",
    guidelines: ["Do not execute work from an unauthorized actor"],
    steps: [{ id: "inspect", instruction: "Inspect the workspace status.", operation: "workspace.status", args: {} }]
  };
  const task = { taskId: "accepted-label-task", operation: "assignment.execute", args };
  const issue = makeIssue(1003, taskBody(task.taskId, task.operation, args));
  issue.user = { login: "untrusted-contributor" };
  issue.labels.push({ name: "bridge-failed" });
  const queued = makeDurableAssignment({
    assignmentId: args.assignmentId,
    issueNumber: 1003,
    taskId: task.taskId,
    dependsOn: [],
    planSha256: assignmentPlanFingerprint(task),
    declaredStepIds: args.steps.map(step => step.id),
    expectedWorkspaceRoot: workspace,
    envelopeRevision: 1
  });
  const running = dispatchAssignment(queued);
  const checkpointed = checkpointAssignmentStep(startAssignmentStep(running, "inspect"), "inspect", 1);
  const succeeded = persistedState(checkpointed, "agent-succeeded-awaiting-review", { slotHeld: false });
  const accepted = applyLeadEngineerCommand(succeeded, { action: "accept", assignmentId: args.assignmentId }, "King23Melo");
  const seed: MockComment = {
    id: 1300,
    user: { login: "King23Melo" },
    body: `<!-- bridge-assignment-state:v1 -->\n${JSON.stringify(accepted)}`
  };
  const harness = new AgentHarness([issue], new Map([[1003, [seed]]]));
  harness.failNextLabelWrites(1003, 1);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => issue.labels.some(label => label.name === "bridge-complete") && harness.remainingLabelWriteFailures === 0,
      "durable accepted-state label reconciliation retry",
      8_000,
      () => harness.diagnostics(child!)
    );
    assert.equal(issue.labels.some(label => label.name === "bridge-failed"), false);
    assert.equal(commentBodies(harness, 1003).some(body => body.includes("bridge-started:accepted-label-task")), false);
    assert.equal(harness.requests.filter(request => request.startsWith("PATCH ") && request.includes("/issues/1003")).length >= 2, true);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("completed assignment report includes immutable plan and Git/validation evidence", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-evidence-integration-"));
  const args = {
    assignmentId: "evidence-assignment",
    objective: "Produce a structured completion evidence record",
    guidelines: ["Do not modify workspace files"],
    steps: [{ id: "inspect", instruction: "List workspace root", operation: "workspace.list", args: { directory: "." } }]
  };
  const issue = makeIssue(791, taskBody("evidence-task", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 791).some(body => body.includes("<!-- bridge-assignment-report:evidence-task -->")),
      "assignment evidence report",
      8_000,
      () => harness.diagnostics(child!)
    );
    const body = commentBodies(harness, 791).find(item => item.includes("<!-- bridge-assignment-report:evidence-task -->")) ?? "";
    const payloadText = body.slice(body.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim();
    const report = JSON.parse(payloadText) as Record<string, any>;
    assert.equal(report.evidenceVersion, 1);
    assert.match(report.planSha256, /^[a-f0-9]{64}$/);
    assert.deepEqual(report.completedStepIds, ["inspect"]);
    assert.equal(report.gitEvidence.comparisonAvailable, false, "non-Git workspace is reported honestly");
    assert.equal(report.gitEvidence.before.available, false);
    assert.equal(report.gitEvidence.after.available, false);
    assert.equal(report.completed[0].id, "inspect");
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("dashboard snapshot preserves canonical workspace identity and exposes completed checkpoint state", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-dashboard-integration-"));
  const args = {
    assignmentId: "dashboard-assignment",
    expectedWorkspaceRoot: workspace,
    assignmentRevision: 1,
    objective: "Publish dashboard progress evidence",
    guidelines: ["Perform only the supplied read-only status step"],
    steps: [{ id: "inspect", instruction: "List the workspace root", operation: "workspace.list", args: { directory: "." } }]
  };
  const issue = makeIssue(793, taskBody("dashboard-task", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  let stdout = "";
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    await waitFor(
      () => stdout.split(/\r?\n/).some(line => {
        if (!line.includes('"type":"dashboard_snapshot"')) return false;
        try {
          const snapshot = JSON.parse(line);
          return snapshot.assignments?.some((assignment: any) =>
            assignment.assignmentId === "dashboard-assignment" &&
            assignment.state === "agent-succeeded-awaiting-review"
          );
        } catch { return false; }
      }),
      "completed assignment dashboard snapshot",
      10_000,
      () => harness.diagnostics(child!)
    );
    const snapshotLine = stdout.split(/\r?\n/).filter(line => line.includes('"type":"dashboard_snapshot"')).at(-1);
    assert.ok(snapshotLine);
    const snapshot = JSON.parse(snapshotLine) as {
      workspaceRoot: string; maxSlots: number; occupiedSlots: number;
      assignments: Array<{ assignmentId: string; checkpoint: number; totalSteps: number; slotHeld: boolean }>
    };
    assert.equal(snapshot.workspaceRoot, await realpath(workspace));
    assert.equal(snapshot.maxSlots, 2);
    assert.ok(snapshot.occupiedSlots >= 0 && snapshot.occupiedSlots <= 2);
    const assignment = snapshot.assignments.find(item => item.assignmentId === "dashboard-assignment");
    assert.ok(assignment);
    assert.equal(assignment.checkpoint, 1);
    assert.equal(assignment.totalSteps, 1);
    assert.equal(assignment.slotHeld, false);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});


test("live mailbox diagnostics and dashboard track concurrent running and held assignments", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-live-mailbox-diagnostics-"));
  const makeAssignment = (assignmentId: string, taskId: string, extra: Record<string, unknown> = {}) => ({
    assignmentId,
    expectedWorkspaceRoot: workspace,
    assignmentRevision: 1,
    objective: "Exercise live mailbox lifecycle reporting",
    guidelines: ["Perform only the supplied read-only workspace listing."],
    steps: [
      {
        id: "inspect",
        instruction: "List the assigned workspace root.",
        operation: "workspace.list",
        args: { directory: "." }
      },
      {
        id: "inspect-again",
        instruction: "Repeat the read-only workspace listing after the first durable checkpoint.",
        operation: "workspace.list",
        args: { directory: "." }
      }
    ],
    ...extra
  });
  const liveIssue = makeIssue(794, taskBody("live-task", "assignment.execute", makeAssignment("live-assignment", "live-task")));
  const heldIssue = makeIssue(795, taskBody("held-task", "assignment.execute", makeAssignment("held-assignment", "held-task", { testPauseAfterCheckpoint: 1 })));
  const diagnosticsIssue = makeIssue(796, taskBody("live-diagnostics", "workspace.diagnostics", {}));
  const harness = new AgentHarness([liveIssue, heldIssue, diagnosticsIssue]);
  const releaseLive = harness.pauseComment(794, "bridge-step-started:live-task:inspect");
  const releaseDiagnostics = harness.pauseComment(796, "bridge-started:live-diagnostics");
  let child: ChildProcess | undefined;
  let stdout = "";
  try {
    await harness.start();
    child = harness.spawnAgent(workspace, undefined, 3);
    child.stdout?.on("data", chunk => { stdout += String(chunk); });

    await waitFor(
      () => harness.isPauseReachedFor(794) && harness.isPauseReachedFor(796) && commentBodies(harness, 795).some(body => {
        const marker = "<!-- bridge-assignment-state:v1 -->";
        if (!body.includes(marker)) return false;
        try {
          const record = JSON.parse(body.slice(body.indexOf(marker) + marker.length).trim());
          return record.state === "paused-at-checkpoint" && record.slotHeld === true;
        } catch { return false; }
      }),
      "one running and one checkpoint-held assignment",
      12_000,
      () => harness.diagnostics(child!)
    );

    releaseDiagnostics();
    await waitFor(
      () => commentBodies(harness, 796).some(body => body.includes("<!-- bridge-result:live-diagnostics -->")),
      "live mailbox diagnostics result",
      10_000,
      () => harness.diagnostics(child!)
    );
    const resultBody = commentBodies(harness, 796).find(body => body.includes("<!-- bridge-result:live-diagnostics -->")) ?? "";
    const result = JSON.parse(resultBody.slice(resultBody.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(result.ok, true);
    const mailbox = result.result.mailbox as {
      capturedAt: string; ageMs: number; freshness: string;
      maxSlots: number; occupiedSlots: number; availableSlots: number;
      assignments: Array<{ assignmentId: string; state: string; slotHeld: boolean }>
    };
    assert.equal(mailbox.maxSlots, 2);
    assert.equal(mailbox.freshness, "fresh");
    assert.ok(Number.isFinite(mailbox.ageMs) && mailbox.ageMs >= 0);
    assert.ok(Number.isFinite(Date.parse(mailbox.capturedAt)));
    assert.equal(mailbox.occupiedSlots, 2, "diagnostics must count both the running and held assignment");
    assert.equal(mailbox.availableSlots, 0, "diagnostics must not advertise slots already held by active work");
    assert.ok(mailbox.assignments.some(item => item.assignmentId === "live-assignment" && item.state === "running" && item.slotHeld));
    assert.ok(mailbox.assignments.some(item => item.assignmentId === "held-assignment" && item.state === "paused-at-checkpoint" && item.slotHeld));

    await waitFor(
      () => stdout.split(/\r?\n/).some(line => {
        if (!line.includes('"type":"dashboard_snapshot"')) return false;
        try {
          const snapshot = JSON.parse(line);
          return snapshot.occupiedSlots === 2 &&
            snapshot.assignments?.some((item: any) => item.assignmentId === "live-assignment" && item.state === "running") &&
            snapshot.assignments?.some((item: any) => item.assignmentId === "held-assignment" && item.state === "paused-at-checkpoint");
        } catch { return false; }
      }),
      "live dashboard snapshot for concurrent assignments",
      10_000,
      () => harness.diagnostics(child!)
    );
  } finally {
    releaseDiagnostics();
    releaseLive();
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});


test("mailbox dispatch preserves scheduler rank order when issue retrieval order is reversed", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-ranked-mailbox-dispatch-"));
  const makeAssignment = (assignmentId: string) => ({
    assignmentId,
    expectedWorkspaceRoot: workspace,
    assignmentRevision: 1,
    objective: "Verify ranked assignment dispatch order at the mailbox boundary.",
    guidelines: ["Read-only workspace listing only."],
    steps: [{ id: "inspect", instruction: "List the workspace root.", operation: "workspace.list", args: { directory: "." } }]
  });
  const low = makeIssue(851, taskBody("ranked-low", "assignment.execute", makeAssignment("ranked-low")));
  low.labels.push({ name: "critical-path:10" });
  const middle = makeIssue(852, taskBody("ranked-middle", "assignment.execute", makeAssignment("ranked-middle")));
  middle.labels.push({ name: "critical-path:50" });
  const high = makeIssue(853, taskBody("ranked-high", "assignment.execute", makeAssignment("ranked-high")));
  high.labels.push({ name: "critical-path:100" });
  const harness = new AgentHarness([low, middle, high]);
  const releaseHigh = harness.pauseComment(853, "<!-- bridge-assignment-started:ranked-high -->");
  const releaseMiddle = harness.pauseComment(852, "<!-- bridge-assignment-started:ranked-middle -->");
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace, undefined, 4, 2);
    await waitFor(
      () => harness.isPauseReachedFor(853) && harness.isPauseReachedFor(852),
      "the two highest-ranked assignments to reach the actual start boundary",
      12_000,
      () => harness.diagnostics(child!)
    );
    assert.deepEqual(harness.pauseArrivalOrder, [853, 852],
      "reservation/start order must follow scheduler ranking, not mailbox retrieval order");
    const diagnostic = JSON.parse(harness.diagnostics(child!)) as { child?: { stdout?: string } };
    const leaseTrace = (diagnostic.child?.stdout ?? "").split(/\r?\n/)
      .filter(line => line.includes("MQP-DISPATCH-LOCAL-LEASE"))
      .map(line => line.match(/assignmentId=([^ ]+)/)?.[1]);
    assert.deepEqual(leaseTrace, ["ranked-high", "ranked-middle"],
      "the local slot-acquisition trace must record ranked order; this is not a shared durable reservation");
    assert.equal(harness.isPauseReachedFor(851), false,
      "the lower-ranked assignment must remain queued while both higher-ranked slots are held");
    assert.equal(commentBodies(harness, 851).some(body => body.includes("<!-- bridge-assignment-started:ranked-low -->")), false);
    assert.equal(commentBodies(harness, 851).some(body => body.includes("<!-- bridge-step-started:ranked-low:inspect -->")), false);
  } finally {
    releaseHigh();
    releaseMiddle();
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});


test("mailbox scheduler holds exactly three concurrent assignment slots and leaves the fourth queued", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-three-slot-mailbox-"));
  const makeAssignment = (assignmentId: string) => ({
    assignmentId,
    expectedWorkspaceRoot: workspace,
    assignmentRevision: 1,
    objective: "Verify the global three-slot execution limit",
    guidelines: ["Perform only the supplied read-only workspace listing."],
    steps: [
      { id: "inspect", instruction: "List the workspace root.", operation: "workspace.list", args: { directory: "." } },
      { id: "inspect-again", instruction: "Repeat the read-only listing after the checkpoint.", operation: "workspace.list", args: { directory: "." } }
    ],
    testPauseAfterCheckpoint: 1
  });
  const assignments = [797, 798, 799].map((number, index) =>
    makeIssue(number, taskBody(`three-slot-task-${index + 1}`, "assignment.execute", makeAssignment(`three-slot-assignment-${index + 1}`)))
  );
  const fourth = makeIssue(800, taskBody("fourth-queued-task", "assignment.execute", makeAssignment("fourth-queued-assignment")));
  const diagnostics = makeIssue(801, taskBody("three-slot-diagnostics", "workspace.diagnostics", {}));
  const harness = new AgentHarness([...assignments, fourth, diagnostics]);
  const releaseDiagnostics = harness.pauseComment(801, "bridge-started:three-slot-diagnostics");
  let child: ChildProcess | undefined;
  let stdout = "";
  try {
    await harness.start();
    child = harness.spawnAgent(workspace, undefined, 4, 3);
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    const readState = (number: number): Record<string, unknown> | undefined => {
      const marker = "<!-- bridge-assignment-state:v1 -->";
      const bodies = commentBodies(harness, number).filter(body => body.includes(marker));
      const latest = bodies.at(-1);
      if (!latest) return undefined;
      try { return JSON.parse(latest.slice(latest.indexOf(marker) + marker.length).trim()); }
      catch { return undefined; }
    };
    await waitFor(
      () => harness.isPauseReachedFor(801) &&
        assignments.every(issue => readState(issue.number)?.state === "paused-at-checkpoint" && readState(issue.number)?.slotHeld === true) &&
        readState(800)?.state === "queued",
      "three held assignments and a fourth queued assignment",
      15_000,
      () => harness.diagnostics(child!)
    );
    releaseDiagnostics();
    await waitFor(
      () => commentBodies(harness, 801).some(body => body.includes("<!-- bridge-result:three-slot-diagnostics -->")),
      "three-slot diagnostics result",
      10_000,
      () => harness.diagnostics(child!)
    );
    const resultBody = commentBodies(harness, 801).find(body => body.includes("<!-- bridge-result:three-slot-diagnostics -->")) ?? "";
    const result = JSON.parse(resultBody.slice(resultBody.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(result.ok, true);
    const mailbox = result.result.mailbox as {
      maxSlots: number; occupiedSlots: number; availableSlots: number;
      assignments: Array<{ assignmentId: string; state: string; slotHeld: boolean }>
    };
    assert.equal(mailbox.maxSlots, 3);
    assert.equal(mailbox.occupiedSlots, 3);
    assert.equal(mailbox.availableSlots, 0);
    for (let index = 1; index <= 3; index++) {
      assert.ok(mailbox.assignments.some(item => item.assignmentId === `three-slot-assignment-${index}` && item.state === "paused-at-checkpoint" && item.slotHeld));
    }
    assert.ok(mailbox.assignments.some(item => item.assignmentId === "fourth-queued-assignment" && item.state === "queued" && !item.slotHeld));
    await waitFor(
      () => stdout.split(/\r?\n/).some(line => {
        if (!line.includes('"type":"dashboard_snapshot"')) return false;
        try {
          const snapshot = JSON.parse(line);
          return snapshot.maxSlots === 3 && snapshot.occupiedSlots === 3 &&
            snapshot.assignments?.some((item: any) => item.assignmentId === "fourth-queued-assignment" && item.state === "queued");
        } catch { return false; }
      }),
      "dashboard snapshot proving the fourth assignment remains queued",
      10_000,
      () => harness.diagnostics(child!)
    );
  } finally {
    releaseDiagnostics();
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});


test("dependency acceptance survives a stale running poll without duplicate recovery or dependent dispatch", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-dependency-stale-poll-"));
  const prerequisiteArgs = {
    assignmentId: "dependency-prerequisite",
    expectedWorkspaceRoot: workspace,
    assignmentRevision: 1,
    objective: "Complete prerequisite work while a poll retains a stale running snapshot.",
    guidelines: ["Read-only workspace listing only."],
    dependsOn: [],
    testPollDelayAfterStateReadMs: 2500,
    steps: [{ id: "inspect", instruction: "List the workspace root.", operation: "workspace.list", args: { directory: "." } }]
  };
  const dependentArgs = {
    assignmentId: "dependency-dependent",
    expectedWorkspaceRoot: workspace,
    assignmentRevision: 1,
    objective: "Remain blocked until explicit Lead Engineer acceptance.",
    guidelines: ["Do not execute before prerequisite acceptance."],
    dependsOn: ["dependency-prerequisite"],
    steps: [{ id: "must-wait", instruction: "List the workspace root after acceptance.", operation: "workspace.list", args: { directory: "." } }]
  };
  const prerequisite = makeIssue(802, taskBody("dependency-prerequisite-task", "assignment.execute", prerequisiteArgs));
  prerequisite.labels.push({ name: "critical-path:10" });
  const dependent = makeIssue(803, taskBody("dependency-dependent-task", "assignment.execute", dependentArgs));
  dependent.labels.push({ name: "critical-path:100" });
  const harness = new AgentHarness([prerequisite, dependent]);
  const releaseWorker = harness.pauseComment(802, "<!-- bridge-assignment-started:dependency-prerequisite-task -->");
  let child: ChildProcess | undefined;
  let stdout = "";
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    child.stdout?.on("data", chunk => { stdout += String(chunk); });
    await waitFor(
      () => harness.isPauseReachedFor(802) && stdout.includes('"type":"test_stale_running_snapshot_observed"'),
      "prerequisite worker barrier and stale running snapshot capture",
      12_000,
      () => harness.diagnostics(child!)
    );

    // The poll is now holding a running snapshot while the worker is prevented
    // from completing. Release it, then require terminal persistence before
    // issuing acceptance. The delayed poll must reconcile the newer revision.
    releaseWorker();
    await waitFor(
      () => commentBodies(harness, 802).some(body => body.includes("<!-- bridge-result:dependency-prerequisite-task -->")),
      "prerequisite result publication",
      10_000,
      () => harness.diagnostics(child!)
    );
    const readState = (number: number): Record<string, any> | undefined => {
      const marker = "<!-- bridge-assignment-state:v1 -->";
      const states = commentBodies(harness, number).filter(body => body.includes(marker));
      const last = states.at(-1);
      if (!last) return undefined;
      try { return JSON.parse(last.slice(last.indexOf(marker) + marker.length).trim()); }
      catch { return undefined; }
    };
    await waitFor(
      () => readState(802)?.state === "agent-succeeded-awaiting-review" &&
        readState(803)?.state === "queued" &&
        dependent.labels.some(label => label.name === "bridge-blocked"),
      "prerequisite awaiting review and dependent still blocked",
      10_000,
      () => harness.diagnostics(child!)
    );
    assert.equal(prerequisite.labels.some(label => label.name === "bridge-blocked"), false,
      "ordinary queued eligible prerequisite must not inherit the dependency-blocked label");
    assert.equal(dependent.labels.some(label => label.name === "bridge-blocked"), true,
      "higher critical-path score must not bypass Lead Engineer dependency acceptance");
    assert.equal(commentBodies(harness, 803).some(body => body.includes("<!-- bridge-started:dependency-dependent-task -->")), false);

    harness.addComment(802, "/bridge accept dependency-prerequisite");
    await waitFor(
      () => readState(802)?.state === "lead-engineer-accepted" &&
        commentBodies(harness, 803).some(body => body.includes("<!-- bridge-result:dependency-dependent-task -->")),
      "Lead Engineer acceptance and dependent completion",
      15_000,
      () => harness.diagnostics(child!)
    );
    await waitFor(
      () => stdout.includes('"type":"test_stale_running_snapshot_reconciled"'),
      "stale poll to reconcile the prerequisite's newer accepted/terminal state",
      10_000,
      () => harness.diagnostics(child!)
    );

    const prerequisiteStates = commentBodies(harness, 802)
      .filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"))
      .map(body => JSON.parse(body.slice(body.indexOf("-->") + 3).trim()));
    const dependentStates = commentBodies(harness, 803)
      .filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"))
      .map(body => JSON.parse(body.slice(body.indexOf("-->") + 3).trim()));
    assert.equal(prerequisiteStates.some(state => state.state === "failed-awaiting-resolution"), false,
      "stale running snapshot must not overwrite a newer successful prerequisite state");
    assert.equal(prerequisiteStates.at(-1).state, "lead-engineer-accepted");
    assert.equal(prerequisiteStates.at(-1).slotHeld, false);
    assert.equal(dependentStates.at(-1).state, "agent-succeeded-awaiting-review");
    assert.equal(dependentStates.at(-1).slotHeld, false);
    for (const states of [prerequisiteStates, dependentStates]) {
      const revisions = states.map(state => state.revision);
      assert.deepEqual(revisions, [...new Set(revisions)].sort((a, b) => a - b),
        "durable lifecycle revisions must be strictly increasing without duplicate writes");
    }
    assert.equal(
      commentBodies(harness, 803).filter(body => body.includes("<!-- bridge-started:dependency-dependent-task -->")).length,
      1,
      "dependent must be dispatched exactly once after acceptance"
    );
    assert.equal(
      commentBodies(harness, 803).filter(body => body.includes("<!-- bridge-step-started:dependency-dependent-task:must-wait -->")).length,
      1,
      "dependent operation must start exactly once"
    );
  } finally {
    releaseWorker();
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("dependent assignment stays blocked until its prerequisite is Lead Engineer accepted", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-dependency-acceptance-gate-"));
  const prerequisite = makeIssue(802, taskBody("dependency-prerequisite-task", "assignment.execute", {
    assignmentId: "dependency-prerequisite",
    expectedWorkspaceRoot: workspace,
    assignmentRevision: 1,
    objective: "Complete prerequisite work but leave it awaiting Lead Engineer review.",
    guidelines: ["Read-only workspace listing only."],
    dependsOn: [],
    steps: [{ id: "inspect", instruction: "List the workspace root.", operation: "workspace.list", args: { directory: "." } }]
  }));
  const dependent = makeIssue(803, taskBody("dependency-dependent-task", "assignment.execute", {
    assignmentId: "dependency-dependent",
    expectedWorkspaceRoot: workspace,
    assignmentRevision: 1,
    objective: "Remain blocked until the prerequisite is explicitly accepted.",
    guidelines: ["Do not execute until the scheduler confirms prerequisite acceptance."],
    dependsOn: ["dependency-prerequisite"],
    steps: [{ id: "must-wait", instruction: "This step must not run before Lead Engineer acceptance.", operation: "workspace.list", args: { directory: "." } }]
  }));
  const harness = new AgentHarness([prerequisite, dependent]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 802).some(body => body.includes("<!-- bridge-result:dependency-prerequisite-task -->")),
      "prerequisite completion awaiting review",
      10_000,
      () => harness.diagnostics(child!)
    );
    const readState = (issueNumber: number): Record<string, unknown> | undefined => {
      const marker = "<!-- bridge-assignment-state:v1 -->";
      const bodies = commentBodies(harness, issueNumber).filter(body => body.includes(marker));
      const latest = bodies.at(-1);
      if (!latest) return undefined;
      try { return JSON.parse(latest.slice(latest.indexOf(marker) + marker.length).trim()); }
      catch { return undefined; }
    };
    await waitFor(
      () => readState(802)?.state === "agent-succeeded-awaiting-review" &&
        readState(803)?.state === "queued" &&
        dependent.labels.some(label => label.name === "bridge-blocked"),
      "dependent blocked behind prerequisite awaiting review",
      10_000,
      () => harness.diagnostics(child!)
    );
    const pollsAfterPrerequisite = harness.requests.filter(request =>
      request.startsWith("GET ") && request.includes("/issues?state=open&labels=bridge-task")
    ).length;
    await waitFor(
      () => harness.requests.filter(request =>
        request.startsWith("GET ") && request.includes("/issues?state=open&labels=bridge-task")
      ).length >= pollsAfterPrerequisite + 3,
      "three additional scheduler polls while prerequisite remains unaccepted",
      8_000,
      () => harness.diagnostics(child!)
    );
    assert.equal(readState(802)?.state, "agent-succeeded-awaiting-review");
    assert.equal(readState(803)?.state, "queued");
    assert.equal(commentBodies(harness, 803).some(body => body.includes("<!-- bridge-started:dependency-dependent-task -->")), false);
    assert.equal(commentBodies(harness, 803).some(body => body.includes("<!-- bridge-step-started:dependency-dependent-task:must-wait -->")), false);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});


test("workspace.status reports a non-Git workspace without failing the read-only operation", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-status-nongit-"));
  const issue = makeIssue(1101, taskBody("status-nongit", "workspace.status", {}));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 1101).some(body => body.includes("<!-- bridge-result:status-nongit -->")),
      "non-Git workspace status result",
      8_000,
      () => harness.diagnostics(child!)
    );
    const resultBody = commentBodies(harness, 1101).find(body => body.includes("<!-- bridge-result:status-nongit -->")) ?? "";
    const result = JSON.parse(resultBody.slice(resultBody.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(result.ok, true);
    assert.equal(result.result.gitAvailable, false);
    assert.equal(result.result.reason, "not-a-repository");
    assert.equal(result.result.workspacePath, await realpath(workspace));
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});






test("a present but broken Git metadata marker remains unavailable, not not-a-repository", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-broken-git-metadata-"));
  await writeFile(path.join(workspace, ".git"), "gitdir: ./.mqaphi-missing-gitdir");
  const issue = makeIssue(1103, taskBody("broken-git-metadata", "workspace.status", {}));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 1103).some(body => body.includes("<!-- bridge-result:broken-git-metadata -->")),
      "broken Git metadata classification",
      8_000,
      () => harness.diagnostics(child!)
    );
    const body = commentBodies(harness, 1103).find(item => item.includes("<!-- bridge-result:broken-git-metadata -->")) ?? "";
    const result = JSON.parse(body.slice(body.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(result.ok, true);
    assert.equal(result.result.gitAvailable, false);
    assert.equal(result.result.reason, "unavailable");
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("legacy persisted Git evidence receives a normalized reason without rewriting its original comment", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-legacy-git-evidence-"));
  const taskId = "legacy-git-evidence-task";
  const assignmentId = "legacy-git-evidence-assignment";
  const legacyBaseline = {
    capturedAt: "2026-12-15T15:32:18.137Z",
    available: false,
    error: "Git command failed (exit 128): Command failed: git status --short --branch"
  };
  const originalBody = `<!-- bridge-assignment-inventory-before:${taskId} -->\nMqaphi result:\n\n${JSON.stringify(legacyBaseline)}`;
  const seeded = new Map<number, MockComment[]>([[1104, [{ id: 0, user: { login: "King23Melo" }, body: originalBody }]]]);
  const args = {
    assignmentId,
    objective: "Normalize a legacy non-Git evidence baseline without changing its historical record.",
    guidelines: ["Read-only status check only."],
    expectedWorkspaceRoot: workspace,
    assignmentRevision: 1,
    dependsOn: [],
    steps: [{ id: "status", instruction: "Check Git status.", operation: "workspace.status", args: {} }]
  };
  const issue = makeIssue(1104, taskBody(taskId, "assignment.execute", args));
  const harness = new AgentHarness([issue], seeded);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 1104).some(body => body.includes(`<!-- bridge-assignment-report:${taskId} -->`)),
      "legacy Git evidence normalization",
      12_000,
      () => harness.diagnostics(child!)
    );
    const reportBody = commentBodies(harness, 1104).find(body => body.includes(`<!-- bridge-assignment-report:${taskId} -->`)) ?? "";
    const report = JSON.parse(reportBody.slice(reportBody.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(report.gitEvidence.before.available, false);
    assert.equal(report.gitEvidence.before.reason, "not-a-repository");
    assert.equal(report.gitEvidence.after.reason, "not-a-repository");
    const persisted = commentBodies(harness, 1104).find(body => body.includes(`<!-- bridge-assignment-inventory-before:${taskId} -->`)) ?? "";
    assert.equal(persisted, originalBody);
    assert.equal(JSON.parse(persisted.slice(persisted.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim()).reason, undefined);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("non-Git classification is consistent across status, diagnostics and assignment evidence", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-nongit-consistency-"));
  const args = {
    assignmentId: "nongit-classification-consistency",
    objective: "Verify all Git evidence paths classify an ordinary non-Git workspace consistently.",
    guidelines: ["Read-only checks only.", "Do not create or modify workspace files."],
    expectedWorkspaceRoot: workspace,
    assignmentRevision: 1,
    dependsOn: [],
    steps: [
      { id: "status", instruction: "Inspect Git status.", operation: "workspace.status", args: {} },
      { id: "diagnostics", instruction: "Inspect workspace diagnostics.", operation: "workspace.diagnostics", args: {} }
    ]
  };
  const issue = makeIssue(1102, taskBody("nongit-classification-task", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 1102).some(body => body.includes("<!-- bridge-assignment-report:nongit-classification-task -->")),
      "non-Git classification assignment report",
      12_000,
      () => harness.diagnostics(child!)
    );
    const bodies = commentBodies(harness, 1102);
    const readResult = (marker: string) => {
      const body = bodies.find(item => item.includes(marker));
      assert.ok(body, `Missing result marker ${marker}`);
      return JSON.parse(body.slice(body.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    };
    const status = readResult("<!-- bridge-step-result:nongit-classification-task:status -->");
    const diagnostics = readResult("<!-- bridge-step-result:nongit-classification-task:diagnostics -->");
    const report = readResult("<!-- bridge-assignment-report:nongit-classification-task -->");
    assert.equal(status.ok, true);
    assert.equal(status.result.gitAvailable, false);
    assert.equal(status.result.reason, "not-a-repository");
    assert.equal(diagnostics.ok, true);
    assert.equal(diagnostics.result.git.available, false);
    assert.equal(diagnostics.result.git.reason, "not-a-repository");
    assert.equal(report.status, "completed");
    assert.equal(report.gitEvidence.before.available, false);
    assert.equal(report.gitEvidence.before.reason, "not-a-repository");
    assert.equal(report.gitEvidence.after.available, false);
    assert.equal(report.gitEvidence.after.reason, "not-a-repository");
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("finalizer comment-read failures retain the execution slot until a later authoritative poll", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-finalizer-slot-retention-"));
  const firstArgs = {
    assignmentId: "finalizer-slot-owner",
    objective: "Complete while the finalizer cannot read its durable state",
    guidelines: ["Read-only workspace listing only."],
    steps: [{ id: "inspect-first", instruction: "List the workspace root.", operation: "workspace.list", args: { directory: "." } }]
  };
  const secondArgs = {
    assignmentId: "finalizer-slot-waiter",
    objective: "Remain queued until the first assignment's slot is authoritatively reconciled",
    guidelines: ["Read-only workspace listing only."],
    steps: [{ id: "inspect-second", instruction: "List the workspace root.", operation: "workspace.list", args: { directory: "." } }]
  };
  const first = makeIssue(1112, taskBody("finalizer-slot-owner-task", "assignment.execute", firstArgs));
  const second = makeIssue(1113, taskBody("finalizer-slot-waiter-task", "assignment.execute", secondArgs));
  const harness = new AgentHarness([first, second]);
  const releaseResult = harness.pauseComment(1112, "<!-- bridge-result:finalizer-slot-owner-task -->", 1000);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace, undefined, 2, 1);
    await waitFor(
      () => harness.isPauseReachedFor(1112),
      "first assignment result publication barrier",
      10_000,
      () => harness.diagnostics(child!)
    );

    // Keep comment reads failing across the finalizer and subsequent scheduler
    // polls. The semaphore lease must remain held even though the durable record
    // already says the worker completed.
    releaseResult();

    await waitFor(
      () => harness.diagnostics(child!).includes("Could not reconcile final assignment state for issue #1112; retaining execution slot"),
      "worker finalizer to observe the injected durable-state read failure",
      10_000,
      () => harness.diagnostics(child!)
    );
    assert.ok(harness.remainingCommentReadFailures > 0, "read failures must remain armed while the lease-retention assertion is made");
    assert.equal(
      commentBodies(harness, 1113).some(body => body.includes("<!-- bridge-started:finalizer-slot-waiter-task -->")),
      false,
      "queued assignment must not start while the first assignment's authoritative state remains unreadable"
    );
    assert.equal(
      commentBodies(harness, 1113).some(body => body.includes("<!-- bridge-result:finalizer-slot-waiter-task -->")),
      false,
      "queued assignment must not complete while the first assignment retains the slot"
    );

    // Permit the next scheduler poll to read the durable terminal record. Only
    // that successful reconstruction is allowed to release the retained lease.
    harness.clearCommentReadFailures(1112);
    await waitFor(
      () => commentBodies(harness, 1113).some(body => body.includes("<!-- bridge-result:finalizer-slot-waiter-task -->")),
      "queued assignment dispatch after a successful authoritative poll releases the slot",
      10_000,
      () => harness.diagnostics(child!)
    );
    const ownerStates = commentBodies(harness, 1112)
      .filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"))
      .map(body => JSON.parse(body.slice(body.indexOf("-->") + 3).trim()));
    assert.equal(ownerStates.at(-1)?.state, "agent-succeeded-awaiting-review");
    assert.equal(ownerStates.at(-1)?.slotHeld, false);
  } finally {
    releaseResult();
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("transient durable comment write failure is reconciled and retried without failing the assignment", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-comment-retry-"));
  const args = {
    assignmentId: "comment-retry-assignment",
    objective: "Verify transient durable state persistence recovery",
    guidelines: ["Read-only workspace listing only."],
    steps: [{
      id: "list-root",
      instruction: "List the workspace root without modifying files.",
      operation: "workspace.list",
      args: { directory: "." }
    }]
  };
  const issue = makeIssue(1104, taskBody("comment-retry", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  harness.failNextDurableStateWrites(1104, 1);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 1104).some(body => body.includes("<!-- bridge-result:comment-retry -->")),
      "assignment completion after transient durable comment failure",
      10_000,
      () => harness.diagnostics(child!)
    );
    const resultBody = commentBodies(harness, 1104).find(body => body.includes("<!-- bridge-result:comment-retry -->")) ?? "";
    const result = JSON.parse(resultBody.slice(resultBody.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(result.ok, true);
    assert.equal(harness.remainingStateWriteFailures, 0);
    const durable = commentBodies(harness, 1104).filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"));
    assert.ok(durable.length >= 2, "initial state and completed checkpoint should both be persisted");
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test("workspace.list rejects missing directories without reporting a GitHub publication error", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-list-missing-"));
  const issue = makeIssue(1105, taskBody("list-missing", "workspace.list", { directory: "does-not-exist" }));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 1105).some(body => body.includes("<!-- bridge-result:list-missing -->")),
      "missing directory result",
      10_000,
      () => harness.diagnostics(child!)
    );
    const resultBody = commentBodies(harness, 1105).find(body => body.includes("<!-- bridge-result:list-missing -->")) ?? "";
    const result = JSON.parse(resultBody.slice(resultBody.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(result.ok, false);
    assert.match(result.error, /does not exist or is not a directory/);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});


test("transient GitHub issue-comment read failure is retried before assignment execution", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-comment-read-retry-"));
  const args = {
    assignmentId: "comment-read-retry-assignment",
    objective: "Verify safe retry of transient GitHub comment reads",
    guidelines: ["Read-only workspace listing only."],
    steps: [{
      id: "list-root",
      instruction: "List the workspace root without modifying files.",
      operation: "workspace.list",
      args: { directory: "." }
    }]
  };
  const issue = makeIssue(1106, taskBody("comment-read-retry", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  harness.failNextCommentReads(1106, 1);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 1106).some(body => body.includes("<!-- bridge-result:comment-read-retry -->")),
      "assignment completion after transient comment read failure",
      10_000,
      () => harness.diagnostics(child!)
    );
    const resultBody = commentBodies(harness, 1106).find(body => body.includes("<!-- bridge-result:comment-read-retry -->")) ?? "";
    const result = JSON.parse(resultBody.slice(resultBody.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(result.ok, true);
    assert.equal(harness.requests.filter(request => request.includes("/issues/1106/comments") && request.startsWith("GET ")).length >= 2, true);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});


test("workspace.list rejects a symbolic link that resolves outside the assigned workspace", async t => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-list-symlink-root-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "mqaphi-list-symlink-outside-"));
  try {
    try {
      await symlink(outside, path.join(workspace, "escape"), process.platform === "win32" ? "junction" : "dir");
    } catch (error) {
      t.skip(`Directory symlinks are unavailable in this environment: ${error instanceof Error ? error.message : "unknown error"}`);
      return;
    }
    const issue = makeIssue(1107, taskBody("list-symlink", "workspace.list", { directory: "escape" }));
    const harness = new AgentHarness([issue]);
    let child: ChildProcess | undefined;
    try {
      await harness.start();
      child = harness.spawnAgent(workspace);
      await waitFor(
        () => commentBodies(harness, 1107).some(body => body.includes("<!-- bridge-result:list-symlink -->")),
        "symlink escape rejection result",
        10_000,
        () => harness.diagnostics(child!)
      );
      const resultBody = commentBodies(harness, 1107).find(body => body.includes("<!-- bridge-result:list-symlink -->")) ?? "";
      const result = JSON.parse(resultBody.slice(resultBody.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
      assert.equal(result.ok, false);
      assert.match(result.error, /escapes the workspace through a symbolic link/);
    } finally {
      if (child) await stopAgent(child);
      await harness.close();
    }
  } finally {
    await rm(workspace, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});


test("ambiguous durable comment write is reconciled without duplicate checkpoint records", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-comment-ambiguous-"));
  const args = {
    assignmentId: "comment-ambiguous-assignment",
    objective: "Verify reconciliation when GitHub stores a comment but returns a transient error",
    guidelines: ["Read-only workspace listing only."],
    steps: [{
      id: "list-root",
      instruction: "List the workspace root without modifying files.",
      operation: "workspace.list",
      args: { directory: "." }
    }]
  };
  const issue = makeIssue(1108, taskBody("comment-ambiguous", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  harness.failAfterNextDurableStateWrite(1108, 1);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 1108).some(body => body.includes("<!-- bridge-result:comment-ambiguous -->")),
      "assignment completion after ambiguous durable comment response",
      10_000,
      () => harness.diagnostics(child!)
    );
    const resultBody = commentBodies(harness, 1108).find(body => body.includes("<!-- bridge-result:comment-ambiguous -->")) ?? "";
    const result = JSON.parse(resultBody.slice(resultBody.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(result.ok, true);
    const durable = commentBodies(harness, 1108).filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"));
    const revisions = durable.map(body => JSON.parse(body.slice(body.indexOf("-->") + 3).trim()).revision);
    assert.equal(
      new Set(revisions).size,
      revisions.length,
      `no duplicate durable revisions should be created; revisions=${JSON.stringify(revisions)}; comments=${JSON.stringify(durable)}`
    );
    assert.ok(durable.length >= 2);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});


test("transient later checkpoint write is retried despite earlier durable revisions sharing the marker", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-later-checkpoint-retry-"));
  const args = {
    assignmentId: "later-checkpoint-retry",
    objective: "Verify a later durable checkpoint retries after earlier revisions already exist",
    guidelines: ["Read-only workspace listing only."],
    steps: [{
      id: "list-root",
      instruction: "List the workspace root without modifying files.",
      operation: "workspace.list",
      args: { directory: "." }
    }]
  };
  const issue = makeIssue(1109, taskBody("later-checkpoint-retry", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  harness.failDurableStateWriteAfter(1109, 2);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 1109).some(body => body.includes("<!-- bridge-result:later-checkpoint-retry -->")),
      "assignment completion after transient later checkpoint write",
      10_000,
      () => harness.diagnostics(child!)
    );
    const resultBody = commentBodies(harness, 1109).find(body => body.includes("<!-- bridge-result:later-checkpoint-retry -->")) ?? "";
    const result = JSON.parse(resultBody.slice(resultBody.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(result.ok, true);
    const durable = commentBodies(harness, 1109).filter(body => body.includes("<!-- bridge-assignment-state:v1 -->"));
    const revisions = durable.map(body => JSON.parse(body.slice(body.indexOf("-->") + 3).trim()).revision);
    assert.ok(revisions.includes(3), "the checkpoint revision should be persisted");
    assert.ok(revisions.includes(4), "the terminal success revision should be persisted");
    assert.equal(new Set(revisions).size, revisions.length);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});


test("inherited GIT_DIR cannot redirect workspace status to an external repository", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-git-env-workspace-"));
  const externalRepository = await mkdtemp(path.join(os.tmpdir(), "mqaphi-git-env-external-"));
  const previousGitDir = process.env.GIT_DIR;
  execFileSync("git", ["init", externalRepository], { windowsHide: true, stdio: "ignore" });
  process.env.GIT_DIR = path.join(externalRepository, ".git");
  const issue = makeIssue(1110, taskBody("git-env-override", "workspace.status", {}));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 1110).some(body => body.includes("<!-- bridge-result:git-env-override -->")),
      "workspace status despite inherited GIT_DIR override",
      10_000,
      () => harness.diagnostics(child!)
    );
    const body = commentBodies(harness, 1110).find(item => item.includes("<!-- bridge-result:git-env-override -->")) ?? "";
    const result = JSON.parse(body.slice(body.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(result.ok, true);
    assert.equal(result.result.gitAvailable, false,
      "workspace status must not report the external repository selected by GIT_DIR");
    assert.equal(result.result.reason, "not-a-repository");
  } finally {
    if (previousGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = previousGitDir;
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
    await rm(externalRepository, { recursive: true, force: true });
  }
});

test("workspace.status reports credential-safe Git identity and filename-only secret inventory", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-status-identity-"));
  execFileSync("git", ["init"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Mqaphi Test"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "mqaphi-test@example.invalid"], { cwd: workspace, stdio: "ignore" });
  await writeFile(path.join(workspace, "tracked.txt"), "baseline", { flag: "wx" });
  execFileSync("git", ["add", "tracked.txt"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "baseline"], { cwd: workspace, stdio: "ignore" });
  execFileSync("git", ["remote", "add", "origin", "https://user:secret@example.invalid/ketoecrafts/Arvelo-testing.git?token=hidden"], { cwd: workspace, stdio: "ignore" });
  await writeFile(path.join(workspace, ".env.local"), "DO_NOT_READ=secret-value", { flag: "wx" });
  const expectedHead = execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace, encoding: "utf8" }).trim();
  const issue = makeIssue(1191, taskBody("status-repository-identity", "workspace.status", {}));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace);
    await waitFor(
      () => commentBodies(harness, 1191).some(body => body.includes("<!-- bridge-result:status-repository-identity -->")),
      "read-only repository identity result",
      8_000,
      () => harness.diagnostics(child!)
    );
    const body = commentBodies(harness, 1191).find(item => item.includes("<!-- bridge-result:status-repository-identity -->")) ?? "";
    const result = JSON.parse(body.slice(body.indexOf("Mqaphi result:") + "Mqaphi result:".length).trim());
    assert.equal(result.ok, true);
    const identity = result.result.repositoryIdentity;
    assert.equal(identity.available, true);
    assert.equal(identity.matchesWorkspaceRoot, true);
    assert.equal(identity.topLevel, await realpath(workspace));
    assert.equal(identity.headSha, expectedHead);
    assert.equal(identity.dirty, true);
    assert.equal(identity.origin, "https://example.invalid/ketoecrafts/Arvelo-testing.git");
    assert.deepEqual(identity.untrackedFiles, [".env.local"]);
    assert.deepEqual(identity.sensitiveFilenameCandidates, [".env.local"]);
    assert.equal(JSON.stringify(result).includes("secret-value"), false);
    assert.equal(JSON.stringify(result).includes("user:secret"), false);
    assert.equal(execFileSync("git", ["rev-parse", "HEAD"], { cwd: workspace, encoding: "utf8" }).trim(), expectedHead);
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});


test("mailbox blocks malformed and duplicate ranking labels without stalling independent assignments", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-invalid-ranking-labels-"));
  const malformed = makeIssue(840, taskBody("malformed-ranking-task", "assignment.execute", {
    assignmentId: "malformed-ranking-assignment",
    objective: "Must remain blocked because its ranking label is malformed.",
    guidelines: ["Do not execute this assignment."],
    steps: [{ id: "must-not-run", instruction: "This step must not execute.", operation: "workspace.list", args: { directory: "." } }]
  }));
  malformed.labels.push({ name: "critical-path:101" });

  const duplicate = makeIssue(841, taskBody("duplicate-ranking-task", "assignment.execute", {
    assignmentId: "duplicate-ranking-assignment",
    objective: "Must remain blocked because ranking labels conflict.",
    guidelines: ["Do not execute this assignment."],
    steps: [{ id: "must-not-run", instruction: "This step must not execute.", operation: "workspace.list", args: { directory: "." } }]
  }));
  duplicate.labels.push({ name: "risk:10" }, { name: "risk:90" });

  const independent = makeIssue(842, taskBody("independent-ranking-task", "assignment.execute", {
    assignmentId: "independent-ranking-assignment",
    objective: "Prove invalid ranking metadata blocks only its own assignment.",
    guidelines: ["Read-only workspace listing only."],
    steps: [{ id: "inspect", instruction: "List the workspace root.", operation: "workspace.list", args: { directory: "." } }]
  }));
  const harness = new AgentHarness([malformed, duplicate, independent]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace, undefined, 3, 3);
    await waitFor(
      () => commentBodies(harness, 842).some(body => body.includes("<!-- bridge-result:independent-ranking-task -->")),
      "independent assignment completes while malformed ranking assignments remain blocked",
      12_000,
      () => harness.diagnostics(child!)
    );
    const pollCount = () => harness.requests.filter(request =>
      request.startsWith("GET ") && request.includes("/issues?state=open&labels=bridge-task")
    ).length;
    const pollsAfterIndependent = pollCount();
    await waitFor(
      () => pollCount() >= pollsAfterIndependent + 3,
      "three further scheduler polls preserving malformed-ranking blocked labels",
      8_000,
      () => harness.diagnostics(child!)
    );
    const latestState = (number: number): Record<string, unknown> | undefined => {
      const marker = "<!-- bridge-assignment-state:v1 -->";
      const body = commentBodies(harness, number).filter(item => item.includes(marker)).at(-1);
      if (!body) return undefined;
      try { return JSON.parse(body.slice(body.indexOf(marker) + marker.length).trim()); }
      catch { return undefined; }
    };
    for (const issue of [malformed, duplicate]) {
      assert.equal(latestState(issue.number)?.state, "queued");
      assert.equal(commentBodies(harness, issue.number).some(body => body.includes("<!-- bridge-result:")), false);
      assert.ok(issue.labels.some(label => label.name === "bridge-blocked"));
    }
    assert.ok(commentBodies(harness, 842).some(body => body.includes("<!-- bridge-result:independent-ranking-task -->")));
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});


test("unqualified direct workspace mutations fail closed before approval and filesystem side effects", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-mutation-gate-"));
  const localAppData = await mkdtemp(path.join(os.tmpdir(), "mqaphi-mutation-gate-data-"));
  const existingPath = path.join(workspace, "existing.txt");
  await writeFile(existingPath, "preserve-this-content", { flag: "wx" });
  const createIssue = makeIssue(1301, taskBody("mutation-gate-create", "workspace.create", {
    path: "must-not-be-created.txt", content: "must-not-write"
  }));
  const writeIssue = makeIssue(1302, taskBody("mutation-gate-write", "workspace.write", {
    path: "existing.txt", content: "must-not-replace",
    expectedSha256: createHash("sha256").update("preserve-this-content").digest("hex")
  }));
  const harness = new AgentHarness([createIssue, writeIssue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace, localAppData, 2, 2, false);
    for (const [number, taskId] of [[1301, "mutation-gate-create"], [1302, "mutation-gate-write"]] as const) {
      await waitFor(
        () => commentBodies(harness, number).some(body => body.includes(`<!-- bridge-result:${taskId} -->`)),
        `fail-closed result for ${taskId}`,
        8_000,
        () => harness.diagnostics(child!)
      );
      const body = commentBodies(harness, number).find(item => item.includes(`<!-- bridge-result:${taskId} -->`)) ?? "";
      assert.match(body, /disabled pending verified native filesystem containment/);
    }
    await assert.rejects(import("node:fs/promises").then(fs => fs.access(path.join(workspace, "must-not-be-created.txt"))));
    assert.equal(await readFile(existingPath, "utf8"), "preserve-this-content");
    await assert.rejects(realpath(path.join(localAppData, "TheBridge")));
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
    await rm(localAppData, { recursive: true, force: true });
  }
});

test("assignment containing a mutation is rejected before its first step starts", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-assignment-mutation-gate-"));
  const args = {
    assignmentId: "mutation-gate-assignment",
    objective: "Prove a mixed assignment is rejected before any step executes while mutation containment is unqualified.",
    guidelines: ["No step may run when the immutable plan includes a blocked mutation."],
    steps: [
      { id: "read-first", instruction: "This read-only step must not start because a later mutation is blocked.", operation: "workspace.list", args: { directory: "." } },
      { id: "create-second", instruction: "This file must never be created.", operation: "workspace.create", args: { path: "must-not-exist.txt", content: "blocked" } }
    ]
  };
  const issue = makeIssue(1303, taskBody("assignment-mutation-gate", "assignment.execute", args));
  const harness = new AgentHarness([issue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    child = harness.spawnAgent(workspace, undefined, 2, 2, false);
    await waitFor(
      () => commentBodies(harness, 1303).some(body => body.includes("<!-- bridge-result:assignment-mutation-gate -->")),
      "blocked assignment terminal result",
      10_000,
      () => harness.diagnostics(child!)
    );
    const bodies = commentBodies(harness, 1303);
    const result = bodies.find(body => body.includes("<!-- bridge-result:assignment-mutation-gate -->")) ?? "";
    assert.match(result, /Assignment rejected before (?:execution|initialization)/);
    assert.equal(bodies.some(body => body.includes("<!-- bridge-assignment-started:assignment-mutation-gate -->")), false);
    assert.equal(bodies.some(body => body.includes("<!-- bridge-step-started:assignment-mutation-gate:")), false);
    await assert.rejects(import("node:fs/promises").then(fs => fs.access(path.join(workspace, "must-not-exist.txt"))));
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
  }
});


test("packaged VSIX mailbox-agent runtime rejects mutations even when every test override flag is populated", async () => {
  assert.equal(existsSync(packagedAgentEntry), true, "Packaged agent must be built before qualification.");
  const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-packaged-runtime-gate-"));
  const localAppData = await mkdtemp(path.join(os.tmpdir(), "mqaphi-packaged-runtime-data-"));
  const existingPath = path.join(workspace, "existing.txt");
  await writeFile(existingPath, "preserve-packaged-runtime-content", { flag: "wx" });
  const createIssue = makeIssue(1391, taskBody("packaged-runtime-create", "workspace.create", {
    path: "packaged-runtime-must-not-exist.txt", content: "must-not-write"
  }));
  const writeIssue = makeIssue(1392, taskBody("packaged-runtime-write", "workspace.write", {
    path: "existing.txt", content: "must-not-replace",
    expectedSha256: createHash("sha256").update("preserve-packaged-runtime-content").digest("hex")
  }));
  const harness = new AgentHarness([createIssue, writeIssue]);
  let child: ChildProcess | undefined;
  try {
    await harness.start();
    // Deliberately populate every test override. The exact compiled agent.js
    // copied into the extension package must still reject workspace mutation.
    child = harness.spawnAgent(workspace, localAppData, 2, 2, true, packagedAgentEntry);
    for (const [number, taskId] of [[1391, "packaged-runtime-create"], [1392, "packaged-runtime-write"]] as const) {
      await waitFor(
        () => commentBodies(harness, number).some(body => body.includes(`<!-- bridge-result:${taskId} -->`)),
        `packaged runtime fail-closed result for ${taskId}`,
        10_000,
        () => harness.diagnostics(child!)
      );
      const body = commentBodies(harness, number).find(item => item.includes(`<!-- bridge-result:${taskId} -->`)) ?? "";
      assert.match(body, /disabled pending verified native filesystem containment/);
    }
    await assert.rejects(import("node:fs/promises").then(fs => fs.access(path.join(workspace, "packaged-runtime-must-not-exist.txt"))));
    assert.equal(await readFile(existingPath, "utf8"), "preserve-packaged-runtime-content");
    await assert.rejects(realpath(path.join(localAppData, "TheBridge")));
  } finally {
    if (child) await stopAgent(child);
    await harness.close();
    await rm(workspace, { recursive: true, force: true });
    await rm(localAppData, { recursive: true, force: true });
  }
});
