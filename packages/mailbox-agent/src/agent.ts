import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { lstat, readdir, realpath, stat, statfs } from "node:fs/promises";
import path from "node:path";
import { readWorkspaceFile, createWorkspaceFile, replaceWorkspaceFile, restoreWorkspaceBackup, inspectWorkspaceBackup, listWorkspaceBackups, preflightAssignmentWorkspace, assertSafeRelativePath, resolveWorkspaceFile, type BackupMetadata } from "./policy.js";
import { parseTask, isAuthorizedActor, isMutatingOperation as isMutating } from "./protocol.js";
import { AssignmentSlots, MutationLock, ApprovalRegistry, PendingInvalidations, runCheckpointedSequentially } from "./concurrency.js";
import { parseGitNameOnlyResult, gitPushRefspec, gitAddArguments, gitDiffArguments, validateGitPushRemote, classifyGitFailure } from "./git-output.js";
import { makeDurableAssignment, dispatchAssignment, startAssignmentStep, pauseAssignmentAtCheckpoint, failAssignmentStep, failAssignment, markAssignmentSucceeded, transitionAssignment, recoverInterruptedAssignment, assignmentPlanFingerprint, bindAssignmentPlan, migrateLegacyDurableAssignment, markAssignmentIntegrityFailure, checkpointAssignmentStep, applyLeadEngineerCommand, invalidateDurableDependents, countOccupiedSlots, parseLeadEngineerCommand, validateDurableAssignment, validateAssignmentCollection, assertAssignmentCanInitialize, assertAssignmentEnvelopeIdentity, hasAssignmentProgressMarker, type DurableAssignment } from "./assignment-lifecycle.js";
import { assertWorkspaceIdentity, redactGitRemote, findSensitiveFilenameCandidates } from "./workspace-identity.js";
import { getIsolationReadiness } from "./isolation-readiness.js";
import { testMutationCapabilityEnabled } from "./mutation-capability.js";
import { classifyAssignmentFailure } from "./failure-classification.js";

const execFileAsync = promisify(execFile);

// A host-level Git environment must never be allowed to redirect Mqaphi's
// workspace-scoped Git/npm subprocesses into another repository or index.
// Preserve authentication variables such as GIT_SSH_COMMAND and SSH_AUTH_SOCK.
const GIT_REPOSITORY_OVERRIDE_ENV = new Set([
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_CEILING_DIRECTORIES",
  "GIT_DISCOVERY_ACROSS_FILESYSTEM",
  "GIT_NAMESPACE",
  "GIT_QUARANTINE_PATH",
  "GIT_PREFIX",
  "GIT_SUPER_PREFIX"
]);

function sanitizedWorkspaceEnvironment(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const normalizedKey = key.toUpperCase();
    if (GIT_REPOSITORY_OVERRIDE_ENV.has(normalizedKey) || /^GIT_CONFIG(?:_|$)/.test(normalizedKey)) {
      delete env[key];
    }
  }
  return env;
}

function hasGitRepositoryEnvironmentOverride(env: NodeJS.ProcessEnv): boolean {
  return Object.keys(env).some(key => {
    const normalizedKey = key.toUpperCase();
    return GIT_REPOSITORY_OVERRIDE_ENV.has(normalizedKey) || /^GIT_CONFIG(?:_|$)/.test(normalizedKey);
  });
}

const API = (() => {
  const configured = process.env.BRIDGE_TEST_API_URL;
  if (!configured) return "https://api.github.com";
  if (process.env.BRIDGE_TEST_MODE !== "1") {
    throw new Error("BRIDGE_TEST_API_URL is only accepted when BRIDGE_TEST_MODE=1.");
  }
  const endpoint = new URL(configured);
  const localHosts = new Set(["localhost", "127.0.0.1", "::1"]);
  if (endpoint.protocol !== "http:" || !localHosts.has(endpoint.hostname) ||
      endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("Test API endpoint must be an unauthenticated localhost HTTP URL without query or fragment.");
  }
  return endpoint.origin;
})();
const repo = process.env.BRIDGE_MAILBOX_REPO || "King23Melo/chatgpt-vscode-bridge";
const allowedActor = (process.env.BRIDGE_MAILBOX_ACTOR || "King23Melo").toLowerCase();
const workspace = process.env.BRIDGE_WORKSPACE_ROOT;
let activeWorkspaceRoot: string | undefined = workspace;
const token = process.env.GITHUB_TOKEN;
const requestedPollMs = Number(process.env.BRIDGE_POLL_INTERVAL_MS || 60_000);
const pollMs = process.env.BRIDGE_TEST_MODE === "1"
  ? Math.max(25, Math.min(5_000, requestedPollMs))
  : Math.max(30_000, requestedPollMs);
const maxResultChars = 48_000;
const pendingApprovals = new ApprovalRegistry();
const processed = new Set<number>();
let stopping = false;

if (!workspace || !token) {
  console.error("Mqaphi mailbox agent requires BRIDGE_WORKSPACE_ROOT and GITHUB_TOKEN.");
  process.exit(2);
}

const input = createInterface({ input: process.stdin });
input.on("line", line => {
  try {
    const message = JSON.parse(line) as {
      type?: string; approvalId?: string; approved?: boolean; workspaceRoot?: string | null; requestId?: string
    };
    if (message.type === "workspace_identity") {
      activeWorkspaceRoot = typeof message.workspaceRoot === "string" ? message.workspaceRoot : undefined;
    } else if (message.type === "workspace_backups_request" && typeof message.requestId === "string" &&
        /^[A-Za-z0-9._-]{1,80}$/.test(message.requestId)) {
      const requestId = message.requestId;
      void (async () => {
        const workspaceRoot = await assertWorkspaceIdentity(workspace!, workspace!, activeWorkspaceRoot);
        const inventory = await listWorkspaceBackups(workspaceRoot);
        process.stdout.write(JSON.stringify({
          type: "workspace_backups_response", requestId, workspaceRoot, ...inventory
        }) + "\n");
      })().catch(error => {
        process.stdout.write(JSON.stringify({
          type: "workspace_backups_response",
          requestId,
          workspaceRoot: null,
          backups: [],
          truncated: false,
          error: error instanceof Error ? error.message.slice(0, 500) : "Recovery inventory failed."
        }) + "\n");
      });
    } else if (message.type === "approval_response" && message.approvalId) {
      pendingApprovals.resolve(message.approvalId, message.approved === true);
    } else if (message.type === "shutdown") {
      // IPC shutdown is portable across Windows, where SIGTERM cannot be
      // handled gracefully by a child process. The extension uses this path
      // before falling back to a forced process termination.
      void shutdown();
    }
  } catch { /* Ignore malformed local IPC messages. */ }
});

function apiHeaders(extra: Record<string, string> = {}) {
  return {
    Authorization: "Bearer " + token,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "Content-Type": "application/json",
    ...extra
  };
}

async function github<T>(route: string, init: RequestInit = {}): Promise<T> {
  const method = (init.method ?? "GET").toUpperCase();
  const retryableStatus = (status: number) => status === 408 || status === 429 || status >= 500;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await fetch(API + route, {
        ...init,
        headers: apiHeaders((init.headers ?? {}) as Record<string, string>),
        signal: AbortSignal.timeout(20_000)
      });
      if (!response.ok) {
        const body = await response.text();
        const error = new Error(`GitHub API ${response.status}: ${body.slice(0, 1200)}`);
        // Only replay safe reads here. Comment POSTs use marker reconciliation;
        // label PATCHes are reconciled from durable state on the next poll.
        if (method !== "GET" || !retryableStatus(response.status) || attempt === 2) throw error;
      } else {
        if (response.status === 204) return undefined as T;
        return await response.json() as T;
      }
    } catch (error) {
      const transientNetwork = error instanceof Error &&
        /fetch failed|timed out|timeout|ECONN|EAI_AGAIN|ENOTFOUND|socket|network|aborted/i.test(error.message);
      if (method !== "GET" || !transientNetwork || attempt === 2) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, 200 * (attempt + 1)));
  }
  throw new Error("GitHub API read failed after bounded retries.");
}

async function ensureLabel(name: string, color: string) {
  try {
    await github(`/repos/${repo}/labels`, { method: "POST", body: JSON.stringify({ name, color, description: "Mqaphi local task mailbox state" }) });
  } catch (error) {
    if (!(error instanceof Error) || !error.message.includes("422")) throw error;
  }
}

async function postComment(number: number, marker: string, payload: unknown) {
  const json = JSON.stringify(payload);
  const safe = json.length > maxResultChars ? JSON.stringify({ truncated: true, preview: json.slice(0, maxResultChars - 200), note: "Result exceeded the mailbox comment limit. Request a smaller range." }) : json;
  await postIssueComment(number, marker, `<!-- ${marker} -->\nMqaphi result:\n\n${safe}`);
}

async function updateLabels(issue: any, state: "complete" | "failed" | "running" | "review" | "blocked" | "invalidated" | "rejected" | "queued") {
  const names = (issue.labels ?? []).map((label: any) => typeof label === "string" ? label : label.name)
    .filter((name: string) => !["bridge-complete","bridge-failed","bridge-running","bridge-review","bridge-blocked","bridge-invalidated","bridge-rejected"].includes(name));
  const label = state === "queued" ? undefined : ({ complete: "bridge-complete", failed: "bridge-failed", running: "bridge-running", review: "bridge-review", blocked: "bridge-blocked", invalidated: "bridge-invalidated", rejected: "bridge-rejected" } as const)[state];
  if (label) names.push(label);
  await github(`/repos/${repo}/issues/${issue.number}`, { method: "PATCH", body: JSON.stringify({ labels: names }) });
}

const STATE_MARKER = "bridge-assignment-state:v1";
const stateCache = new Map<string, DurableAssignment>();
const assignmentIssueCache = new Map<number, any>();
let mailboxDiagnosticsSnapshot: Record<string, unknown> | undefined;
let dashboardSnapshotQueue: Promise<void> = Promise.resolve();
const handledLeadCommands = new Set<number>();

async function fetchAllIssueComments(issueNumber: number): Promise<any[]> {
  const all: any[] = [];
  for (let page = 1; page <= 100; page++) {
    const batch = await github<any[]>(`/repos/${repo}/issues/${issueNumber}/comments?per_page=100&page=${page}`);
    all.push(...batch);
    if (batch.length < 100) return all;
  }
  // Never reconstruct from a silently truncated history: the newest durable
  // checkpoint or Lead Engineer command may be beyond the fetched range.
  throw new Error(`Issue #${issueNumber} exceeds the 10,000-comment recovery limit; refusing to use potentially stale assignment state.`);
}

async function postIssueComment(issueNumber: number, marker: string, commentBody: string): Promise<void> {
  const endpoint = `/repos/${repo}/issues/${issueNumber}/comments`;
  const retryable = (error: unknown): boolean =>
    error instanceof Error && /GitHub API (?:408|429|5\d\d)|fetch failed|timed out|timeout|ECONN|EAI_AGAIN|ENOTFOUND|socket|network|rate limit|aborted/i.test(error.message);
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await github(endpoint, { method: "POST", body: JSON.stringify({ body: commentBody }) });
      return;
    } catch (error) {
      lastError = error;
      if (!retryable(error)) throw error;
      let comments: any[];
      try {
        comments = await fetchAllIssueComments(issueNumber);
      } catch (reconcileError) {
        throw new Error(
          `Comment write failed and its outcome could not be reconciled safely (marker ${marker}): ${reconcileError instanceof Error ? reconcileError.message : "comment history unavailable"}`,
          { cause: error }
        );
      }
      const matching = comments.find(comment =>
        isAuthorizedActor(comment.user?.login, allowedActor) &&
        String(comment.body ?? "") === commentBody
      );
      if (matching) return;
      // Durable assignment state intentionally reuses one marker across
      // revisions. Earlier revisions are not conflicts; only an exact body
      // match proves that this particular revision was persisted.
      if (marker !== STATE_MARKER && comments.some(comment =>
        isAuthorizedActor(comment.user?.login, allowedActor) &&
        String(comment.body ?? "").includes(`<!-- ${marker} -->`)
      )) {
        throw new Error(`Comment marker conflict for ${marker}; refusing to create a duplicate or overwrite existing evidence.`);
      }
      if (attempt < 2) await new Promise(resolve => setTimeout(resolve, 200 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error("GitHub comment write failed after bounded retries.");
}

async function readAssignmentState(issueNumber: number, task: ReturnType<typeof parseTask>): Promise<DurableAssignment | undefined> {
  const comments = await fetchAllIssueComments(issueNumber);
  const currentRecords: DurableAssignment[] = [];
  const legacyRecords: Array<{ revision: number; value: unknown }> = [];
  for (const comment of comments) {
    if (!isAuthorizedActor(comment.user?.login, allowedActor)) continue;
    const body = String(comment.body ?? "");
    const markerText = "<!-- bridge-assignment-state:v1 -->";
    const markerIndex = body.indexOf(markerText);
    if (markerIndex < 0) continue;
    const stateJson = body.slice(markerIndex + markerText.length).trim();
    try {
      const raw = JSON.parse(stateJson) as { schemaVersion?: number; revision?: number };
      if (raw.schemaVersion === 1) {
        if (!Number.isSafeInteger(raw.revision) || Number(raw.revision) < 1) throw new Error("Invalid legacy revision.");
        legacyRecords.push({ revision: Number(raw.revision), value: raw });
      } else {
        currentRecords.push(validateDurableAssignment(raw));
      }
    } catch {
      throw new Error(`Corrupt durable assignment state on issue #${issueNumber}; refusing execution.`);
    }
  }
  // Once a v2 record exists, it supersedes every historical v1 comment. Never
  // re-migrate old comments on later polls or compare a fresh migration timestamp.
  if (currentRecords.length) {
    let latest: DurableAssignment | undefined;
    for (const parsed of currentRecords) {
      if (latest && parsed.revision === latest.revision && JSON.stringify(parsed) !== JSON.stringify(latest)) {
        throw new Error(`Conflicting durable assignment records share revision ${parsed.revision} on issue #${issueNumber}.`);
      }
      if (!latest || parsed.revision > latest.revision) latest = parsed;
    }
    const highestLegacyRevision = legacyRecords.reduce((highest, item) => Math.max(highest, item.revision), 0);
    if (highestLegacyRevision >= latest!.revision) {
      throw new Error(`Legacy and schema-v2 assignment records have conflicting revisions on issue #${issueNumber}; refusing to choose a potentially stale state.`);
    }
    return latest;
  }
  if (!legacyRecords.length) return undefined;
  let latestLegacy: { revision: number; value: unknown } | undefined;
  for (const item of legacyRecords) {
    if (latestLegacy && item.revision === latestLegacy.revision &&
        JSON.stringify(item.value) !== JSON.stringify(latestLegacy.value)) {
      throw new Error(`Conflicting legacy assignment records share revision ${item.revision} on issue #${issueNumber}.`);
    }
    if (!latestLegacy || item.revision > latestLegacy.revision) latestLegacy = item;
  }
  const declaredStepIds = task.operation === "assignment.execute" && Array.isArray(task.args.steps)
    ? (task.args.steps as Array<{ id: string }>).map(step => step.id)
    : [];
  const migrated = migrateLegacyDurableAssignment(latestLegacy!.value, declaredStepIds);
  // Persist schema v2 before the migrated record can be scheduled or resumed.
  await postIssueComment(issueNumber, STATE_MARKER, `<!-- ${STATE_MARKER} -->\n${JSON.stringify(migrated)}`);
  return migrated;
}

async function persistAssignmentState(issue: any, record: DurableAssignment): Promise<void> {
  // The revisioned issue comment is the durable source of truth. Do not expose
  // the new revision through the in-memory cache until GitHub confirms the write.
  await postIssueComment(issue.number, STATE_MARKER, `<!-- ${STATE_MARKER} -->\n${JSON.stringify(record)}`);
  stateCache.set(record.assignmentId, record);
  assignmentIssueCache.set(issue.number, issue);
  refreshMailboxDiagnosticsSnapshot(record);
  const label = record.state === "running" ? "running" :
    record.state === "failed-awaiting-resolution" ? "failed" :
    record.state === "paused-at-checkpoint" ? "blocked" :
    record.state === "agent-succeeded-awaiting-review" ? "review" : record.state === "lead-engineer-accepted" ? "complete" :
    record.state === "invalidated-dependency-review" ? "invalidated" :
    record.state === "blocked" ? "blocked" : record.state === "cancelled" ? "complete" : "queued";
  try { await updateLabels(issue, label === "queued" ? "blocked" : label); }
  catch (error) {
    // Labels are a convenience view; the revisioned comment remains authoritative.
    console.error(`Could not update lifecycle label for assignment ${record.assignmentId}: ${error instanceof Error ? error.message : "unknown"}`);
  }
  if (mailboxDiagnosticsSnapshot) queueDashboardSnapshot();
}

function refreshMailboxDiagnosticsSnapshot(record: DurableAssignment): void {
  if (!mailboxDiagnosticsSnapshot || mailboxDiagnosticsSnapshot.available !== true) return;
  const existing = Array.isArray(mailboxDiagnosticsSnapshot.assignments)
    ? mailboxDiagnosticsSnapshot.assignments as Array<Record<string, unknown>>
    : [];
  const nextRecord = {
    assignmentId: record.assignmentId,
    issueNumber: record.issueNumber,
    taskId: record.taskId,
    state: record.state,
    checkpoint: record.nextStepIndex,
    slotHeld: record.slotHeld === true,
    dependsOn: record.dependsOn
  };
  const index = existing.findIndex(item => item.assignmentId === record.assignmentId);
  const assignments = [...existing];
  if (index >= 0) assignments[index] = nextRecord;
  else assignments.push(nextRecord);
  const stateCounts: Record<string, number> = {};
  for (const item of assignments) {
    const state = String(item.state);
    stateCounts[state] = (stateCounts[state] ?? 0) + 1;
  }
  const occupiedSlots = assignments.filter(item =>
    item.state === "running" ||
    item.state === "paused-at-checkpoint" ||
    item.state === "failed-awaiting-resolution" ||
    (item.state === "invalidated-dependency-review" && item.slotHeld === true)
  ).length;
  mailboxDiagnosticsSnapshot = {
    ...mailboxDiagnosticsSnapshot,
    capturedAt: new Date().toISOString(),
    totalAssignments: assignments.length,
    stateCounts,
    occupiedSlots,
    availableSlots: Math.max(0, maxConcurrentAssignments - occupiedSlots),
    assignments
  };
}

function queueDashboardSnapshot(): void {
  const records = [...stateCache.values()].filter(record => assignmentIssueCache.has(record.issueNumber));
  const issues = [...assignmentIssueCache.values()];
  dashboardSnapshotQueue = dashboardSnapshotQueue
    .then(() => publishDashboardSnapshot(records, issues))
    .catch(error => {
      console.error(`Could not publish lifecycle dashboard update: ${error instanceof Error ? error.message : "unknown"}`);
    });
}

async function assertTaskWorkspaceIdentity(task: ReturnType<typeof parseTask>): Promise<string> {
  if (task.operation !== "assignment.execute") throw new Error("Workspace identity binding is required for assignment execution.");
  const expected = task.args.expectedWorkspaceRoot;
  if (typeof expected !== "string") throw new Error("Assignment expectedWorkspaceRoot is missing.");
  return await assertWorkspaceIdentity(expected, workspace!, activeWorkspaceRoot);
}

async function ensureAssignmentState(issue: any, task: ReturnType<typeof parseTask>): Promise<DurableAssignment> {
  // Serialize identity/fingerprint checks with execution checkpoints and Lead Engineer decisions.
  return await withMutationLock(async () => {
  const assignmentId = String(task.args.assignmentId);
  const dependsOn = Array.isArray(task.args.dependsOn) ? task.args.dependsOn as string[] : [];
  const planSha256 = assignmentPlanFingerprint(task);
  let record = await readAssignmentState(issue.number, task);
  if (!record) {
    const labels = (issue.labels ?? []).map((label: any) => typeof label === "string" ? label : String(label.name ?? ""));
    const priorComments = await fetchAllIssueComments(issue.number);
    const hasProgress = hasAssignmentProgressMarker(priorComments.map(comment => String(comment.body ?? "")));
    assertAssignmentCanInitialize(false, stateCache.has(assignmentId), labels, hasProgress);
    record = makeDurableAssignment({ assignmentId, issueNumber: issue.number, taskId: task.taskId, dependsOn, planSha256, declaredStepIds: (task.args.steps as Array<{ id: string }>).map(step => step.id), expectedWorkspaceRoot: String(task.args.expectedWorkspaceRoot), envelopeRevision: Number(task.args.assignmentRevision) });
    await persistAssignmentState(issue, record);
  } else {
    try {
      assertAssignmentEnvelopeIdentity(record, {
        assignmentId, issueNumber: issue.number, taskId: task.taskId, dependsOn,
        expectedWorkspaceRoot: String(task.args.expectedWorkspaceRoot),
        envelopeRevision: Number(task.args.assignmentRevision)
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Assignment identity validation failed.";
      const updated = markAssignmentIntegrityFailure(record, reason);
      if (updated !== record) {
        record = updated;
        await persistAssignmentState(issue, record);
      }
      return record;
    }
    try {
      const bound = bindAssignmentPlan(record, planSha256);
      if (bound !== record) {
        record = bound;
        await persistAssignmentState(issue, record);
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Assignment plan integrity check failed.";
      // Executable work becomes a held failure; already completed work is
      // moved to review without consuming a worker slot.
      const updated = markAssignmentIntegrityFailure(record, reason);
      if (updated !== record) {
        record = updated;
        await persistAssignmentState(issue, record);
      }
    }
  }
  stateCache.set(assignmentId, record);
  return record;
  });
}

async function applyLeadEngineerCommands(issues: any[], records: DurableAssignment[]): Promise<DurableAssignment[]> {
  const byId = new Map(records.map(record => [record.assignmentId, record]));
  for (const issue of issues) {
    const comments = await fetchAllIssueComments(issue.number);
    for (const comment of comments) {
      if (handledLeadCommands.has(comment.id) || !isAuthorizedActor(comment.user?.login, allowedActor)) continue;
      let command;
      const commandBody = String(comment.body ?? "").trim();
      try { command = parseLeadEngineerCommand(commandBody); }
      catch (error) {
        const message = error instanceof Error ? error.message : "Invalid command.";
        console.error(`Invalid Lead Engineer command on issue #${issue.number}: ${message}`);
        await postComment(issue.number, `bridge-command-error:${comment.id}`, {
          ok: false,
          command: commandBody.slice(0, 700),
          error: message,
          expectedSyntax: "/mqaphi reject <assignmentId> -- <reason> (legacy /bridge alias also accepted)",
          instruction: "Post a corrected command as a new issue comment. The original command was not applied."
        });
        handledLeadCommands.add(comment.id);
        continue;
      }
      if (!command) {
        if (/^\/(?:mqaphi|bridge)\b/i.test(commandBody)) {
          await postComment(issue.number, `bridge-command-error:${comment.id}`, {
            ok: false,
            command: commandBody.slice(0, 700),
            error: "Unrecognized Mqaphi command or invalid syntax.",
            expectedSyntax: "/mqaphi accept <assignmentId> | /mqaphi reject <assignmentId> -- <reason> | /mqaphi resolve <assignmentId> resume|cancel (legacy /bridge alias also accepted)",
            instruction: "Post a corrected command as a new issue comment. The original command was not applied."
          });
          handledLeadCommands.add(comment.id);
        }
        continue;
      }
      const target = byId.get(command.assignmentId);
      if (!target) continue;
      if (target.issueNumber !== issue.number) {
        console.error(`Ignoring Lead Engineer command for ${command.assignmentId}: command must be posted on its assignment issue.`);
        handledLeadCommands.add(comment.id); continue;
      }
      let rejectionPropagationPending = false;
      try {
        // Do not accept or reopen an assignment while its prior process is still unwinding.
        // Leave the command unhandled; the next poll will apply it after that task exits.
        if ((command.action === "resolve" || command.action === "accept") && activeTasks.has(issue.number)) continue;
        if (command.action === "reject") {
          // Serialize rejection with mutation execution and durable step checkpoints.
          // A rejection cannot race a side effect or be overwritten by its checkpoint.
          await withMutationLock(async () => {
            const latestRecords: DurableAssignment[] = [];
            for (const record of byId.values()) {
              const issueForRecord = issues.find(x => x.number === record.issueNumber);
              if (!issueForRecord) { latestRecords.push(record); continue; }
              const latest = await readAssignmentState(record.issueNumber, parseTask(issueForRecord.body));
              latestRecords.push(latest ?? record);
            }
            const latestTarget = latestRecords.find(record => record.assignmentId === command.assignmentId);
            if (!latestTarget) throw new Error("Assignment durable state is unavailable.");
            applyLeadEngineerCommand(latestTarget, command, comment.user.login);
            const affected = invalidateDurableDependents(latestRecords, command.assignmentId, comment.user.login, command.reason);
            const affectedIds = affected
              .filter(item => item.state === "invalidated-dependency-review")
              .map(item => item.assignmentId);
            // Hold all affected assignments in memory before the first remote write.
            // If persistence partially fails, active processes still stop before another step.
            pendingInvalidations.hold(affectedIds);
            rejectionPropagationPending = true;
            for (const item of affected) {
              const original = byId.get(item.assignmentId);
              if (original && item.revision > original.revision) {
                const issueForItem = issues.find(x => x.number === item.issueNumber);
                if (issueForItem) await persistAssignmentState(issueForItem, item);
                byId.set(item.assignmentId, item);
              } else if (original && item.revision === original.revision) {
                byId.set(item.assignmentId, item);
              }
            }
            pendingInvalidations.release(affectedIds);
            rejectionPropagationPending = false;
          });
        } else {
          await withMutationLock(async () => {
            const latest = await readAssignmentState(issue.number, parseTask(issue.body)) ?? target;
            const updated = applyLeadEngineerCommand(latest, command, comment.user.login);
            await persistAssignmentState(issue, updated);
            byId.set(command.assignmentId, updated);
          });
          if (command.action === "resolve") {
            assignmentReleases.get(issue.number)?.();
            assignmentReleases.delete(issue.number);
            processed.delete(issue.number);
          }
        }
        handledLeadCommands.add(comment.id);
      } catch (error) {
        const message = error instanceof Error ? error.message : "invalid transition";
        console.error(`Lead Engineer command processing failed on issue #${issue.number}: ${message}`);
        // A transient GitHub/network failure must not consume the command. In
        // particular, rejection propagation may have persisted only part of
        // its dependent chain; an idempotent replay completes the remaining writes.
        const retryable = /GitHub API (?:408|429|5\d\d)|fetch failed|timed out|timeout|ECONN|EAI_AGAIN|ENOTFOUND|socket|network|rate limit|aborted/i.test(message);
        // Once a rejection has begun propagating, never consume its command on
        // failure. The in-memory guard remains held and the next poll retries.
        if (!(command.action === "reject" && rejectionPropagationPending) && !retryable) {
          handledLeadCommands.add(comment.id);
        }
      }
    }
  }
  return [...byId.values()];
}

async function approval(issueNumber: number, taskId: string, action: string, details: string): Promise<boolean> {
  const approvalId = crypto.randomUUID();
  // Register before notifying the extension so even an immediate response cannot
  // arrive before the correlation ID is ready to resolve.
  const decision = pendingApprovals.request(approvalId, 5 * 60_000);
  process.stdout.write(JSON.stringify({ type: "approval_required", approvalId, issueNumber, taskId, action, details: details.slice(0, 3000) }) + "\n");
  return await decision;
}

async function runGitResult(args: string[], timeout = 30_000): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd: workspace, env: sanitizedWorkspaceEnvironment(), timeout, windowsHide: true, maxBuffer: 2 * 1024 * 1024
    });
    return { stdout: stdout.slice(0, maxResultChars), stderr: stderr.slice(0, 10_000) };
  } catch (error) {
    const failure = error as Error & { stdout?: string | Buffer; stderr?: string | Buffer; code?: string | number };
    const stderr = Buffer.isBuffer(failure.stderr) ? failure.stderr.toString("utf8") : String(failure.stderr ?? "");
    const detail = stderr.trim() || failure.message || "Git command failed.";
    throw new Error(`Git command failed (exit ${String(failure.code ?? "unknown")}): ${detail.slice(0, 1000)}`, { cause: error });
  }
}

async function runGit(args: string[], timeout = 30_000): Promise<string> {
  const result = await runGitResult(args, timeout);
  return result.stdout.slice(0, maxResultChars);
}

async function hasGitMetadataInAncestorChain(): Promise<boolean> {
  let current = path.resolve(workspace!);
  while (true) {
    try {
      await lstat(path.join(current, ".git"));
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // Missing metadata is normal; permission or I/O errors are ambiguous and
      // must fail closed as unavailable rather than being called non-repository.
      if (code !== "ENOENT" && code !== "ENOTDIR") return true;
      const parent = path.dirname(current);
      if (parent === current) return false;
      current = parent;
    }
  }
}

async function classifyGitInspectionError(error: unknown): Promise<"not-a-repository" | "unavailable"> {
  const failure = error as Error & { code?: string | number; stderr?: string | Buffer; stdout?: string | Buffer; cause?: unknown };
  const cause = failure.cause as { code?: string | number; stderr?: string | Buffer; stdout?: string | Buffer } | undefined;
  const stderr = Buffer.isBuffer(cause?.stderr ?? failure.stderr)
    ? (cause?.stderr ?? failure.stderr as Buffer).toString("utf8")
    : String(cause?.stderr ?? failure.stderr ?? "");
  const stdout = Buffer.isBuffer(cause?.stdout ?? failure.stdout)
    ? (cause?.stdout ?? failure.stdout as Buffer).toString("utf8")
    : String(cause?.stdout ?? failure.stdout ?? "");
  const message = [failure.message, stderr, stdout].filter(Boolean).join("\\n");
  const code = cause?.code ?? failure.code;
  const effectiveGitEnvironment = sanitizedWorkspaceEnvironment();
  const hasEnvironmentOverride = hasGitRepositoryEnvironmentOverride(effectiveGitEnvironment);
  const hasMetadata = hasEnvironmentOverride ? undefined : await hasGitMetadataInAncestorChain();
  return classifyGitFailure({
    message,
    ...(code !== undefined ? { exitCode: code } : {}),
    ...(hasMetadata !== undefined ? { hasGitMetadata: hasMetadata } : {}),
    gitEnvironmentOverride: hasEnvironmentOverride
  });
}

async function inspectGitStatus(): Promise<{ available: true; status: string } | { available: false; reason: "not-a-repository" | "unavailable"; error: string }> {
  try {
    return { available: true, status: await runGit(["status", "--short", "--branch"]) };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Git status could not be inspected.";
    const reason = await classifyGitInspectionError(error);
    return { available: false, reason, error: message.slice(0, 1000) };
  }
}

type GitPushTarget = { branch: string; remote: string; commitSha: string };

function displayGitRemote(remote: string): string {
  try {
    const parsed = new URL(remote);
    parsed.username = "";
    parsed.password = "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.toString();
  } catch {
    return remote.replace(/\/\/[^/@]+@/, "//[credentials-redacted]@");
  }
}

async function inspectGitPushTarget(): Promise<GitPushTarget> {
  const expectedRemote = process.env.BRIDGE_ALLOWED_GIT_REMOTE;
  if (!expectedRemote) throw new Error("Git push is disabled until an allowed origin URL is configured locally.");
  const remote = (await runGit(["remote", "get-url", "origin"])).trim();
  validateGitPushRemote(remote);
  if (remote !== expectedRemote) throw new Error("Origin does not exactly match the locally configured allowed repository.");
  const branch = (await runGit(["branch", "--show-current"])).trim();
  if (!branch || ["main", "master", "production"].includes(branch.toLowerCase())) {
    throw new Error("Push from protected branch is blocked.");
  }
  await runGit(["check-ref-format", "--branch", branch]);
  const commitSha = (await runGit(["rev-parse", "HEAD"])).trim();
  // Validate the exact branch/commit pair before asking for approval.
  gitPushRefspec(branch, commitSha);
  return { branch, remote, commitSha };
}

async function execute(issueNumber: number, task: ReturnType<typeof parseTask>, approvalGranted = false, approvedBackupSnapshot?: BackupMetadata, approvedGitPushTarget?: GitPushTarget, expectedWorkspaceRoot?: string) {
  if (isMutating(task.operation) && !testOnlyMutationCapabilityEnabled()) {
    throw new Error(`Workspace mutation capability is disabled pending verified native filesystem containment (#169). Operation "${task.operation}" was rejected before approval or side effects.`);
  }
  if (expectedWorkspaceRoot) await assertWorkspaceIdentity(expectedWorkspaceRoot, workspace!, activeWorkspaceRoot);
  const a = task.args;
  switch (task.operation) {
    case "workspace.status": {
      const workspacePath = await realpath(workspace!);
      const git = await inspectGitStatus();
      if (!git.available) {
        return { schemaVersion: 1, workspacePath, gitAvailable: false, reason: git.reason, error: git.error };
      }
      try {
        const [topLevelRaw, branchRaw, headShaRaw, remoteNamesRaw, trackedRaw, untrackedRaw, dirtyRaw] = await Promise.all([
          runGit(["rev-parse", "--show-toplevel"]),
          runGit(["branch", "--show-current"]),
          runGit(["rev-parse", "HEAD"]),
          runGit(["remote"]),
          runGit(["ls-files", "-z"]),
          runGit(["ls-files", "--others", "--exclude-standard", "-z"]),
          runGit(["status", "--porcelain=v1", "--untracked-files=all"])
        ]);
        const topLevel = await realpath(topLevelRaw.trim());
        const remoteNames = remoteNamesRaw.split(String.fromCharCode(10)).map(value => value.trim()).filter(Boolean);
        const remotes = await Promise.all(remoteNames.map(async name => ({
          name,
          urls: (await runGit(["remote", "get-url", "--all", name])).split(String.fromCharCode(10)).map(value => value.trim()).filter(Boolean).map(redactGitRemote)
        })));
        const tracked = trackedRaw.split(String.fromCharCode(0)).filter(Boolean);
        const untracked = untrackedRaw.split(String.fromCharCode(0)).filter(Boolean);
        const allKnownPaths = [...tracked, ...untracked];
        return {
          schemaVersion: 1,
          workspacePath,
          gitAvailable: true,
          status: git.status,
          repositoryIdentity: {
            available: true,
            topLevel,
            matchesWorkspaceRoot: process.platform === "win32"
              ? topLevel.toLowerCase() === workspacePath.toLowerCase()
              : topLevel === workspacePath,
            branch: branchRaw.trim() || null,
            headSha: headShaRaw.trim(),
            dirty: dirtyRaw.length > 0,
            remotes,
            origin: remotes.find(remote => remote.name === "origin")?.urls[0] ?? null,
            trackedFileCount: tracked.length,
            untrackedFiles: untracked,
            sensitiveFilenameCandidates: findSensitiveFilenameCandidates(allKnownPaths)
          }
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : "Git repository identity could not be inspected.";
        return {
          schemaVersion: 1,
          workspacePath,
          gitAvailable: true,
          status: git.status,
          repositoryIdentity: { available: false, reason: message.slice(0, 1000) }
        };
      }
    }
    case "workspace.backups": {
      return await listWorkspaceBackups(workspace!);
    }
    case "workspace.isolation.status": {
      // This is deliberately read-only. The mailbox cannot enable or execute worktrees.
      return getIsolationReadiness();
    }
    case "workspace.diagnostics": {
      const workspacePath = await realpath(workspace!);
      const readinessIssues: string[] = [];
      const [git, nodeModules, disk, manifest] = await Promise.all([
        (async () => {
          const status = await inspectGitStatus();
          if (!status.available) {
            readinessIssues.push("Git repository status could not be inspected.");
            return status;
          }
          try {
            const branch = await runGit(["branch", "--show-current"]);
            const commitSha = await runGit(["rev-parse", "HEAD"]);
            return { available: true, branch: branch.trim(), commitSha: commitSha.trim(), status: status.status };
          } catch (error) {
            readinessIssues.push("Git repository status could not be inspected.");
            const message = error instanceof Error ? error.message : "Git inspection failed.";
            return { available: false, reason: await classifyGitInspectionError(error), error: message.slice(0, 1000) };
          }
        })(),
        stat(path.join(workspace!, "node_modules")).then(info => info.isDirectory()).catch(() => false),
        statfs(workspace!).then(info => ({
          availableBytes: Number(info.bavail) * Number(info.bsize),
          totalBytes: Number(info.blocks) * Number(info.bsize)
        })).catch(() => undefined),
        readWorkspaceFile(workspace!, "package.json").then(file => {
          try { return JSON.parse(file.content) as { packageManager?: unknown; scripts?: Record<string, unknown> }; }
          catch { throw new Error("package.json contains invalid JSON."); }
        }).catch(error => {
          readinessIssues.push(error instanceof Error ? error.message : "package.json could not be read.");
          return undefined;
        })
      ]);
      const nodeVersion = process.version;
      let npmVersion = "unavailable";
      try {
        const npmCommand = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "npm";
        const npmArgs = process.platform === "win32" ? ["/d", "/s", "/c", "npm.cmd --version"] : ["--version"];
        const version = await execFileAsync(npmCommand, npmArgs, {
          cwd: workspace!, env: sanitizedWorkspaceEnvironment(), timeout: 10_000, windowsHide: true, maxBuffer: 64 * 1024
        });
        npmVersion = version.stdout.trim().slice(0, 80);
      } catch {
        readinessIssues.push("npm version could not be determined.");
      }
      if (!nodeModules) readinessIssues.push("node_modules is not present; dependencies may not be installed.");
      if (!git.available) readinessIssues.push("Workspace is not confirmed as a usable Git repository.");
      if (!disk) readinessIssues.push("Available disk space could not be determined.");
      const mailboxCapturedAt = typeof mailboxDiagnosticsSnapshot?.capturedAt === "string"
        ? Date.parse(String(mailboxDiagnosticsSnapshot.capturedAt))
        : Number.NaN;
      const mailboxAgeMs = Number.isFinite(mailboxCapturedAt)
        ? Math.max(0, Date.now() - mailboxCapturedAt)
        : null;
      const mailboxSnapshotMaxAgeMs = Math.max(60_000, pollMs * 2);
      const mailboxSnapshot = mailboxDiagnosticsSnapshot
        ? {
            ...mailboxDiagnosticsSnapshot,
            ageMs: mailboxAgeMs,
            freshness: mailboxAgeMs === null ? "unknown" : mailboxAgeMs <= mailboxSnapshotMaxAgeMs ? "fresh" : "stale"
          }
        : { available: false, reason: "Mailbox lifecycle snapshot has not been collected yet." };
      return {
        schemaVersion: 1,
        workspacePath,
        runtime: { node: nodeVersion, npm: npmVersion, platform: process.platform, architecture: process.arch },
        git,
        project: manifest ? {
          packageManager: typeof manifest.packageManager === "string" ? manifest.packageManager : "unspecified",
          scripts: Object.keys(manifest.scripts ?? {}).sort(),
          nodeModulesPresent: nodeModules
        } : { manifestAvailable: false, nodeModulesPresent: nodeModules },
        disk: disk ?? { available: false },
        readiness: { ready: readinessIssues.length === 0, issues: readinessIssues },
        mailbox: mailboxSnapshot
      };
    }
    case "workspace.list": {
      const requested = typeof a.directory === "string" ? a.directory : ".";
      if (requested !== ".") assertSafeRelativePath(requested);
      const canonicalRoot = await realpath(workspace!);
      const candidate = path.resolve(canonicalRoot, requested);
      const lexicalRelative = path.relative(canonicalRoot, candidate);
      if ((lexicalRelative && (lexicalRelative === ".." || lexicalRelative.startsWith(`..${path.sep}`))) ||
          path.isAbsolute(lexicalRelative)) {
        throw new Error("Directory escapes the workspace.");
      }
      let absolute: string;
      try {
        absolute = await realpath(candidate);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          throw new Error("Directory does not exist or is not a directory.");
        }
        throw error;
      }
      const relative = path.relative(canonicalRoot, absolute);
      if ((relative && (relative === ".." || relative.startsWith(`..${path.sep}`))) ||
          path.isAbsolute(relative)) {
        throw new Error("Directory escapes the workspace through a symbolic link.");
      }
      if (relative) assertSafeRelativePath(relative);
      let info;
      try {
        info = await stat(absolute);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ENOTDIR") {
          throw new Error("Directory does not exist or is not a directory.");
        }
        throw error;
      }
      if (!info.isDirectory()) throw new Error("Requested workspace path is not a directory.");
      const entries = await readdir(absolute, { withFileTypes: true });
      const blocked = new Set([".git", "node_modules", "dist", "out", "coverage", ".next", ".ssh", ".aws", ".azure", ".config", "secrets", "credentials"]);
      return {
        directory: requested,
        canonicalDirectory: absolute,
        entries: entries.filter(e => !e.name.startsWith(".") && !blocked.has(e.name.toLowerCase()))
          .map(e => ({ name: e.name, type: e.isDirectory() ? "directory" : e.isFile() ? "file" : "other" }))
      };
    }
    case "workspace.read": {
      if (typeof a.path !== "string") throw new Error("path is required.");
      const file = await readWorkspaceFile(workspace!, a.path);
      const lines = file.content.split(/\r?\n/);
      const startLine = Math.max(1, Number.isInteger(a.startLine) ? Number(a.startLine) : 1);
      const maxLines = Math.min(500, Math.max(1, Number.isInteger(a.maxLines) ? Number(a.maxLines) : 300));
      const selectedLines = lines.slice(startLine - 1, startLine - 1 + maxLines);
      let selected = selectedLines.join("\n");
      const wasCharTruncated = selected.length > 30_000;
      if (wasCharTruncated) selected = selected.slice(0, 30_000);
      const consumedLines = selected.split("\n").length;
      const nextStartLine = startLine - 1 + consumedLines < lines.length ? startLine + consumedLines : null;
      return { path: file.path, sha256: file.sha256, totalLines: lines.length, startLine, nextStartLine, content: selected, truncated: wasCharTruncated || nextStartLine !== null };
    }
    case "workspace.search": {
      if (typeof a.query !== "string" || !a.query.trim()) throw new Error("query is required.");
      const query = a.query.toLowerCase();
      const results: Array<{ path: string; line: number; text: string }> = [];
      const blocked = new Set([".git", "node_modules", "dist", "out", "coverage", ".next", ".ssh", ".aws", ".azure", ".config", "secrets", "credentials"]);
      async function walk(dir: string, rel: string, depth: number): Promise<void> {
        if (depth > 8 || results.length >= 100) return;
        for (const entry of await readdir(dir, { withFileTypes: true })) {
          if (entry.name.startsWith(".") || blocked.has(entry.name.toLowerCase())) continue;
          const childRel = rel ? path.join(rel, entry.name) : entry.name;
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) await walk(full, childRel, depth + 1);
          else if (entry.isFile()) {
            try {
              const file = await readWorkspaceFile(workspace!, childRel);
              const lines = file.content.split(/\r?\n/);
              for (let i = 0; i < lines.length && results.length < 100; i++) {
                const line = lines[i] ?? "";
                if (line.toLowerCase().includes(query)) results.push({ path: childRel, line: i + 1, text: line.slice(0, 300) });
              }
            } catch { /* Ignore binary, protected and oversized files. */ }
          }
        }
      }
      await walk(workspace!, "", 0);
      return { matches: results, truncated: results.length >= 100 };
    }
    case "workspace.install": {
      const manifest = await readWorkspaceFile(workspace!, "package.json");
      JSON.parse(manifest.content);
      const approved = approvalGranted || await approval(issueNumber, task.taskId, task.operation,
        "Run npm install --no-audit --no-fund in the selected workspace. This may update package-lock.json and node_modules and may execute package lifecycle scripts.");
      if (!approved) throw new Error("Local user denied or did not approve dependency installation.");
      try {
        const npmCommand = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "npm";
        const npmArgs = process.platform === "win32"
          ? ["/d", "/s", "/c", "npm.cmd install --no-audit --no-fund"]
          : ["install", "--no-audit", "--no-fund"];
        const { stdout, stderr } = await execFileAsync(npmCommand, npmArgs, {
          cwd: workspace, env: sanitizedWorkspaceEnvironment(), timeout: 15 * 60_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024
        });
        return { command: "npm install --no-audit --no-fund", exitCode: 0, stdout: stdout.slice(0, maxResultChars), stderr: stderr.slice(0, 10_000) };
      } catch (error) {
        const e = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
        return { command: "npm install --no-audit --no-fund", exitCode: e.code ?? 1, stdout: (e.stdout ?? "").slice(0, maxResultChars), stderr: (e.stderr ?? e.message ?? "").slice(0, 10_000) };
      }
    }
    case "workspace.validate": {
      const script = a.script;
      if (typeof script !== "string" || !/^[A-Za-z0-9][A-Za-z0-9:._-]{0,79}$/.test(script)) {
        throw new Error("A safe npm script name is required; the named script must exist in package.json.");
      }
      const manifest = await readWorkspaceFile(workspace!, "package.json");
      const packageJson = JSON.parse(manifest.content) as { scripts?: Record<string, unknown> };
      if (!packageJson.scripts || typeof packageJson.scripts[script] !== "string") {
        throw new Error(`The selected workspace package.json does not define the ${script} script.`);
      }
      const approved = approvalGranted || await approval(issueNumber, task.taskId, task.operation, `Run npm run ${script} in the selected workspace. Project scripts execute local code.`);
      if (!approved) throw new Error("Local user denied or did not approve validation execution.");
      try {
        const npmCommand = process.platform === "win32" ? (process.env.ComSpec || "cmd.exe") : "npm";
        const npmArgs = process.platform === "win32" ? ["/d", "/s", "/c", `npm.cmd run ${script}`] : ["run", script];
        const { stdout, stderr } = await execFileAsync(npmCommand, npmArgs, {
          cwd: workspace, env: sanitizedWorkspaceEnvironment(), timeout: 10 * 60_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024
        });
        return { script, exitCode: 0, stdout: stdout.slice(0, maxResultChars), stderr: stderr.slice(0, 10_000) };
      } catch (error) {
        const e = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
        return { script, exitCode: e.code ?? 1, stdout: (e.stdout ?? "").slice(0, maxResultChars), stderr: (e.stderr ?? e.message ?? "").slice(0, 10_000) };
      }
    }
    case "workspace.create": {
      if (typeof a.path !== "string" || typeof a.content !== "string") throw new Error("path and content are required.");
      const approved = approvalGranted || await approval(issueNumber, task.taskId, task.operation, `Create new workspace file ${a.path}; existing files will never be overwritten.`);
      if (!approved) throw new Error("Local user denied or did not approve the file creation.");
      return await createWorkspaceFile(workspace!, a.path, a.content);
    }
    case "workspace.write": {
      if (typeof a.path !== "string" || typeof a.content !== "string" || typeof a.expectedSha256 !== "string") throw new Error("path, content and expectedSha256 are required.");
      const approved = approvalGranted || await approval(issueNumber, task.taskId, task.operation, `Replace ${a.path} after verifying the current SHA-256.`);
      if (!approved) throw new Error("Local user denied or did not approve the file change.");
      return await replaceWorkspaceFile(workspace!, a.path, a.content, a.expectedSha256);
    }

    case "workspace.restore": {
      if (typeof a.backupId !== "string") throw new Error("backupId is required; arbitrary backup paths are not accepted.");
      const inspected = approvedBackupSnapshot ? undefined : await inspectWorkspaceBackup(workspace!, a.backupId);
      const snapshot = approvedBackupSnapshot ?? inspected!.metadata;
      const details = `Restore ${snapshot.relativePath} from backup ${a.backupId}; recorded SHA-256 ${snapshot.sha256}. The current file will first be preserved as a new safety backup.`;
      const approved = approvalGranted || await approval(issueNumber, task.taskId, task.operation, details);
      if (!approved) throw new Error("Local user denied or did not approve backup restoration.");
      return await restoreWorkspaceBackup(workspace!, a.backupId, snapshot);
    }
    case "git.diff": {
      const nameResult = parseGitNameOnlyResult(await runGitResult(["diff", "--name-only", "-z", "--"]));
      const names = nameResult.files;
      const safeNames = names.filter(name => {
        try { assertSafeRelativePath(name); return true; } catch { return false; }
      });
      const chunks: string[] = [];
      for (const name of safeNames.slice(0, 100)) {
        chunks.push(await runGit(gitDiffArguments(name)));
        if (chunks.join("\n").length > maxResultChars) break;
      }
      return { files: safeNames, diff: chunks.join("\n").slice(0, maxResultChars), omittedProtectedFiles: names.length - safeNames.length, diagnostics: nameResult.diagnostics };
    }
    case "git.create_branch": {
      const name = a.name;
      if (typeof name !== "string" || !/^[A-Za-z0-9._/-]{1,100}$/.test(name) || name.startsWith("-") || name.includes("..") || name.endsWith("/")) throw new Error("Invalid branch name.");
      const approved = approvalGranted || await approval(issueNumber, task.taskId, task.operation, `Create local Git branch ${name}.`);
      if (!approved) throw new Error("Local user denied or did not approve branch creation.");
      return { output: await runGit(["switch", "-c", name]) };
    }
    case "git.commit": {
      const paths = a.paths;
      const message = a.message;
      if (!Array.isArray(paths) || paths.length < 1 || paths.length > 50 || !paths.every(p => typeof p === "string") ||
          typeof message !== "string" || !message.trim() || message.length > 200) throw new Error("A bounded path list and commit message are required.");
      for (const p of paths as string[]) { assertSafeRelativePath(p); await resolveWorkspaceFile(workspace!, p); }
      const approved = approvalGranted || await approval(issueNumber, task.taskId, task.operation, `Stage ${paths.length} selected paths and create commit: ${message}`);
      if (!approved) throw new Error("Local user denied or did not approve the commit.");
      await runGit(gitAddArguments(paths as string[]));
      return { output: await runGit(["commit", "-m", message]) };
    }
    case "git.push": {
      const approvalTarget = approvedGitPushTarget ?? await inspectGitPushTarget();
      const currentTarget = await inspectGitPushTarget();
      if (currentTarget.branch !== approvalTarget.branch ||
          currentTarget.remote !== approvalTarget.remote ||
          currentTarget.commitSha !== approvalTarget.commitSha) {
        throw new Error("Git branch, origin or commit changed after approval; push was rejected. Review and approve the new target.");
      }
      const approved = approvalGranted || await approval(issueNumber, task.taskId, task.operation,
        `Push exact commit ${approvalTarget.commitSha} from local branch ${approvalTarget.branch} to ${displayGitRemote(approvalTarget.remote)}. Force push is not used.`);
      if (!approved) throw new Error("Local user denied or did not approve the push.");
      const refspec = gitPushRefspec(approvalTarget.branch, approvalTarget.commitSha);
      const output = await runGit(["push", "--", approvalTarget.remote, refspec], 5 * 60_000);
      // A credential-bearing remote URL must never be echoed into a GitHub issue result.
      return { output: output.split(approvalTarget.remote).join(displayGitRemote(approvalTarget.remote)) };
    }
    default:
      throw new Error("Unsupported Mqaphi operation.");
  }
}

async function assertAssignmentEnvelopeUnchanged(issue: any, task: ReturnType<typeof parseTask>): Promise<void> {
  const liveIssue = await github<any>(`/repos/${repo}/issues/${issue.number}`);
  const liveTask = parseTask(liveIssue.body);
  if (assignmentPlanFingerprint(liveTask) !== assignmentPlanFingerprint(task)) {
    throw new Error("Assignment task envelope changed after polling; refusing to start or continue work from a stale approval.");
  }
}

async function assertAssignmentNotInvalidated(issue: any, task: ReturnType<typeof parseTask>): Promise<void> {
  const assignmentId = String(task.args.assignmentId);
  if (pendingInvalidations.has(assignmentId)) {
    throw new Error("A prerequisite rejection is being persisted; dependent execution is held at a safe step boundary.");
  }
  await assertAssignmentEnvelopeUnchanged(issue, task);
  const latest = await readAssignmentState(issue.number, task);
  if (!latest) throw new Error("Assignment durable state is missing; refusing to execute without a checkpoint.");
  if (latest.state !== "running") {
    throw new Error(`Assignment is no longer executable (current state: ${latest.state}); execution stopped at a safe step boundary.`);
  }
  if (latest.planSha256 !== assignmentPlanFingerprint(task)) {
    throw new Error("Assignment plan fingerprint changed; refusing to execute another step.");
  }
}

async function captureAssignmentGitEvidence(): Promise<{
  capturedAt: string;
  available: boolean;
  reason?: "not-a-repository" | "unavailable";
  branch?: string;
  commitSha?: string;
  changedFiles?: string[];
  error?: string;
}> {
  const status = await inspectGitStatus();
  if (!status.available) {
    return {
      capturedAt: new Date().toISOString(),
      available: false,
      reason: status.reason,
      error: status.error
    };
  }
  try {
    const [branch, commitSha, tracked, untracked] = await Promise.all([
      runGit(["branch", "--show-current"]),
      runGit(["rev-parse", "HEAD"]),
      runGit(["diff", "--name-only", "-z", "HEAD", "--"]),
      runGit(["ls-files", "--others", "--exclude-standard", "-z"])
    ]);
    const changedFiles = [...new Set([...tracked.split("\0"), ...untracked.split("\0")].filter(Boolean))]
      .filter(file => {
        try { assertSafeRelativePath(file); return true; } catch { return false; }
      })
      .slice(0, 500)
      .sort();
    return {
      capturedAt: new Date().toISOString(),
      available: true,
      branch: branch.trim() || "(detached HEAD)",
      commitSha: commitSha.trim(),
      changedFiles
    };
  } catch (error) {
    return {
      capturedAt: new Date().toISOString(),
      available: false,
      reason: await classifyGitInspectionError(error),
      error: error instanceof Error ? error.message.slice(0, 500) : "Git evidence could not be collected."
    };
  }
}

async function getAssignmentBaselineGitEvidence(
  issue: any,
  task: ReturnType<typeof parseTask>
): Promise<Awaited<ReturnType<typeof captureAssignmentGitEvidence>>> {
  const marker = `bridge-assignment-inventory-before:${task.taskId}`;
  const comments = await fetchAllIssueComments(issue.number);
  const existing = comments.find(comment =>
    isAuthorizedActor(comment.user?.login, allowedActor) && String(comment.body ?? "").includes(`<!-- ${marker} -->`)
  );
  if (existing) {
    const body = String(existing.body ?? "");
    const payloadStart = body.indexOf("Mqaphi result:");
    if (payloadStart < 0) throw new Error("Persisted pre-assignment workspace inventory is malformed; refusing to replace the baseline.");
    try {
      const parsed = JSON.parse(body.slice(payloadStart + "Mqaphi result:".length).trim()) as Awaited<ReturnType<typeof captureAssignmentGitEvidence>>;
      if (typeof parsed.capturedAt !== "string" || typeof parsed.available !== "boolean" ||
          (parsed.reason !== undefined && parsed.reason !== "not-a-repository" && parsed.reason !== "unavailable") ||
          (parsed.error !== undefined && typeof parsed.error !== "string")) {
        throw new Error("Pre-assignment inventory schema is invalid.");
      }
      // Older 0.11.3 baselines did not persist a classification reason. Normalize
      // them in memory using the current classifier without rewriting historical evidence.
      if (!parsed.available && parsed.reason === undefined) {
        const legacyError = parsed.error ?? "Persisted Git evidence was unavailable.";
        const exitCode = legacyError.match(/Git command failed \(exit ([^)]+)\)/i)?.[1];
        const failure = new Error(legacyError) as Error & { code?: string };
        if (exitCode) failure.code = exitCode;
        parsed.reason = await classifyGitInspectionError(failure);
      }
      return parsed;
    } catch (error) {
      throw new Error(`Persisted pre-assignment workspace inventory is invalid: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }
  const baseline = await captureAssignmentGitEvidence();
  await postComment(issue.number, marker, baseline);
  return baseline;
}

async function runAssignment(issue: any, task: ReturnType<typeof parseTask>, durable: DurableAssignment) {
  const objective = String(task.args.objective);
  const guidelines = task.args.guidelines as string[];
  const steps = task.args.steps as Array<{ id: string; instruction: string; operation: string; args: Record<string, unknown> }>;
  const blockedMutation = testOnlyMutationCapabilityEnabled() ? undefined : steps.find(step => isMutating(step.operation));
  if (blockedMutation) {
    throw new Error(`Assignment rejected before execution: step "${blockedMutation.id}" requests "${blockedMutation.operation}", which is disabled pending verified native filesystem containment (#169). No assignment steps were started.`);
  }
  const completed: Array<{ id: string; operation: string; result: unknown }> = [];
  const startIndex = durable.nextStepIndex;
  const testPauseAfterCheckpoint = process.env.BRIDGE_TEST_MODE === "1" && Number.isSafeInteger(task.args.testPauseAfterCheckpoint)
    ? Number(task.args.testPauseAfterCheckpoint) : undefined;

  const expectedWorkspaceRoot = String(task.args.expectedWorkspaceRoot);
  const workspacePath = await assertTaskWorkspaceIdentity(task);
  const gitEvidenceBefore = await getAssignmentBaselineGitEvidence(issue, task);
  await postComment(issue.number, `bridge-assignment-started:${task.taskId}`, {
    status: "started", taskId: task.taskId, assignmentId: String(task.args.assignmentId), workspaceRoot: workspacePath,
    gitEvidenceBefore,
    assignmentRevision: task.args.assignmentRevision, checkpoint: startIndex, executionState: "running",
    objective, guidelines, totalSteps: steps.length,
    executionModel: "sequential; explicit instructions only; no autonomous step generation"
  });

  let failedStep: string | undefined;
  let failureMessage: string | undefined;
  const execution = await runCheckpointedSequentially(
    steps,
    startIndex,
    async (step, index) => {
      const verifiedWorkspace = await assertTaskWorkspaceIdentity(task);
      await assertAssignmentNotInvalidated(issue, task);
      await postComment(issue.number, `bridge-step-started:${task.taskId}:${step.id}`, {
        status: "started", taskId: task.taskId, assignmentId: String(task.args.assignmentId),
        workspaceRoot: verifiedWorkspace, assignmentRevision: task.args.assignmentRevision, checkpoint: index,
        executionState: "running", step: index + 1, totalSteps: steps.length,
        instruction: step.instruction, operation: step.operation
      });
      const childTask = {
        taskId: `${task.taskId}-${step.id}`.slice(0, 80),
        operation: step.operation,
        args: step.args
      } as ReturnType<typeof parseTask>;
      if (isMutating(childTask.operation)) {
        const restoreSnapshot = childTask.operation === "workspace.restore" && typeof childTask.args.backupId === "string"
          ? (await inspectWorkspaceBackup(workspace!, childTask.args.backupId)).metadata : undefined;
        const gitPushTarget = childTask.operation === "git.push" ? await inspectGitPushTarget() : undefined;
        const detail = restoreSnapshot
          ? `Restore ${restoreSnapshot.relativePath} from backup ${restoreSnapshot.backupId}; recorded SHA-256 ${restoreSnapshot.sha256}. The current file will first be preserved as a new safety backup.`
          : await approvalDetails(childTask, gitPushTarget);
        // The immutable, user-authored assignment envelope is the authorization
        // for routine, bounded engineering work inside the selected workspace.
        // Do not interrupt the user with per-file/per-command prompts. Keep
        // interactive approval for destructive backup restoration. A Git push
        // inside this immutable assignment is task-scoped, but remains restricted
        // to the exact locally allowlisted origin, a non-protected branch, and a
        // revalidated commit SHA; force-push is never used.
        const requiresInteractiveApproval = childTask.operation === "workspace.restore" ||
          (childTask.operation === "workspace.validate" && requiresInteractiveScriptApproval(childTask.args.script));
        const approved = requiresInteractiveApproval
          ? await approval(issue.number, childTask.taskId, childTask.operation,
              `Assignment step ${step.id}: ${step.instruction} ${detail} `)
          : true;
        if (!approved) throw new Error("Local user denied or did not approve the requested mutation.");
        // Approval is obtained before taking the mutation lane. Re-check invalidation
        // and persist the active-step boundary inside the lane so a queued rejection
        // cannot slip between approval and the side effect.
        return await withMutationLock(async () => {
          await assertTaskWorkspaceIdentity(task);
          await assertAssignmentNotInvalidated(issue, task);
          durable = startAssignmentStep(durable, step.id);
          await persistAssignmentState(issue, durable);
          return await execute(issue.number, childTask, true, restoreSnapshot, gitPushTarget, expectedWorkspaceRoot);
        });
      }
      // Even read-only steps persist their active boundary under the same short
      // state lock, preventing a stale write from overwriting a concurrent rejection.
      await withMutationLock(async () => {
        await assertTaskWorkspaceIdentity(task);
        await assertAssignmentNotInvalidated(issue, task);
        durable = startAssignmentStep(durable, step.id);
        await persistAssignmentState(issue, durable);
      });
      return await execute(issue.number, childTask, false, undefined, undefined, expectedWorkspaceRoot);
    },
    async (step, index, result) => {
      if (result && typeof result === "object" && "exitCode" in result && Number((result as { exitCode: unknown }).exitCode) !== 0) {
        throw new Error(`Validation step exited with code ${String((result as { exitCode: unknown }).exitCode)}.`);
      }
      await withMutationLock(async () => {
        // Revalidate after acquiring the checkpoint lock: a workspace switch
        // may arrive while this step waits behind another assignment's mutation.
        await assertTaskWorkspaceIdentity(task);
        const latest = await readAssignmentState(issue.number, task);
        if (latest) durable = latest;
        const checkpointed = checkpointAssignmentStep(durable, step.id, index + 1);
        // Advance the in-memory checkpoint only after durable persistence succeeds.
        // The helper preserves invalidation if Lead Engineer rejection won the lock.
        await persistAssignmentState(issue, checkpointed);
        durable = checkpointed;
        if (testPauseAfterCheckpoint === index + 1) {
          durable = pauseAssignmentAtCheckpoint(durable, index + 1);
          await persistAssignmentState(issue, durable);
          throw new Error("MQAPHI_TEST_PAUSED_AT_DURABLE_CHECKPOINT");
        }
      });
      completed.push({ id: step.id, operation: step.operation, result });
      try {
        await postComment(issue.number, `bridge-step-result:${task.taskId}:${step.id}`, {
          ok: true, taskId: task.taskId, assignmentId: String(task.args.assignmentId), workspaceRoot: workspacePath,
        assignmentRevision: task.args.assignmentRevision, checkpoint: index + 1, executionState: "step-completed",
        step: index + 1, totalSteps: steps.length, operation: step.operation, result
        });
      } catch (error) {
        // Progress comments are informational; the durable checkpoint is authoritative.
        console.error(`Could not post success result for assignment step ${step.id}: ${error instanceof Error ? error.message : "unknown"}`);
      }
    },
    async (step, index, error) => {
      if (durable.state === "paused-at-checkpoint") return;
      failureMessage = error instanceof Error ? error.message : "Unknown step failure.";
      failedStep = step.id;
      await withMutationLock(async () => {
        const latest = await readAssignmentState(issue.number, task);
        if (latest) durable = latest;
        if (durable.state === "invalidated-dependency-review" || durable.state === "cancelled" ||
            durable.state === "failed-awaiting-resolution") {
          // A concurrent integrity failure, rejection, or prior failure is authoritative.
        } else {
          durable = failAssignmentStep(durable, step.id, failureMessage!);
          await persistAssignmentState(issue, durable);
        }
      });
      await postComment(issue.number, `bridge-step-result:${task.taskId}:${step.id}`, {
        ok: false, taskId: task.taskId, assignmentId: String(task.args.assignmentId), workspaceRoot: workspacePath,
        assignmentRevision: task.args.assignmentRevision, checkpoint: index, executionState: "step-failed",
        step: index + 1, totalSteps: steps.length, operation: step.operation, error: failureMessage
      });
    }
  );
  const failedIndex = execution.failedIndex;
  if (durable.state === "paused-at-checkpoint") {
    return { status: "paused", objective, totalSteps: steps.length, completedSteps: durable.completedStepIds.length,
      checkpoint: durable.nextStepIndex, pausedAtCheckpoint: durable.pausedAtCheckpoint,
      instruction: "Test pause is durable. Restart the VS Code extension/agent, inspect the workspace, then explicitly resolve this assignment to resume or cancel." };
  }
  if (failedIndex >= 0) {
    return {
      status: "failed", objective, totalSteps: steps.length, completedSteps: durable.completedStepIds.length,
      failedStep, error: failureMessage, completed
    };
  }

  // Serialize the final lifecycle check and report with rejection propagation.
  // Without holding the lock, rejection could land after the check but before the
  // success report, producing a misleading completed report for invalidated work.
  return await withMutationLock(async () => {
    await assertAssignmentNotInvalidated(issue, task);
    const gitEvidenceAfter = await captureAssignmentGitEvidence();
    const beforePaths = new Set(gitEvidenceBefore.changedFiles ?? []);
    const afterPaths = new Set(gitEvidenceAfter.changedFiles ?? []);
    const gitEvidence = {
      before: gitEvidenceBefore,
      after: gitEvidenceAfter,
      comparisonAvailable: gitEvidenceBefore.available && gitEvidenceAfter.available,
      newlyChangedPaths: gitEvidenceAfter.available
        ? [...afterPaths].filter(file => !beforePaths.has(file)).sort()
        : [],
      pathsNoLongerChanged: gitEvidenceBefore.available && gitEvidenceAfter.available
        ? [...beforePaths].filter(file => !afterPaths.has(file)).sort()
        : []
    };
    const report = {
      status: "completed", taskId: task.taskId, assignmentId: String(task.args.assignmentId),
      workspaceRoot: await assertTaskWorkspaceIdentity(task), assignmentRevision: task.args.assignmentRevision,
      operation: "assignment.execute", checkpoint: durable.nextStepIndex, executionState: "agent-succeeded-awaiting-review",
      evidenceVersion: 1, planSha256: durable.planSha256,
      completedStepIds: durable.completedStepIds,
      gitEvidence,
      validationEvidence: completed
        .filter(item => item.operation === "workspace.validate")
        .map(item => ({ stepId: item.id, result: item.result })),
      objective, totalSteps: steps.length, completedSteps: durable.completedStepIds.length,
      guidelinesApplied: guidelines, completed
    };
    await postComment(issue.number, `bridge-assignment-report:${task.taskId}`, report);
    return report;
  });
}

const maxConcurrentTasks = Math.min(3, Math.max(1, Number(process.env.BRIDGE_MAX_CONCURRENT_TASKS || 3)));
const maxConcurrentAssignments = Math.min(3, Math.max(1, Number(process.env.BRIDGE_MAX_CONCURRENT_ASSIGNMENTS || 3)));
const activeTasks = new Map<number, Promise<void>>();
const assignmentSlots = new AssignmentSlots(maxConcurrentAssignments);
const assignmentReleases = new Map<number, () => void>();
const mutationLock = new MutationLock();
const pendingInvalidations = new PendingInvalidations();

function testOnlyMutationCapabilityEnabled(): boolean {
  // The opt-in is restricted to the TypeScript source entry used by the isolated
  // integration harness. The packaged runtime is compiled to agent.js; even a
  // deliberately populated test environment cannot enable mutations there.
  return testMutationCapabilityEnabled(import.meta.url, process.env);
}

function requiresInteractiveScriptApproval(value: unknown): boolean {
  if (typeof value !== "string") return false;
  return /(^|[:._-])(deploy|deployment|publish|release|migrate|migration|dbreset|resetdb|drop|truncate|wipe|destroy)([:._-]|$)/i.test(value);
}

function approvalContentSummary(value: unknown): string {
  const content = typeof value === "string" ? value : "";
  const bytes = Buffer.from(content, "utf8");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const preview = content.slice(0, 1_000);
  return `New content: ${bytes.byteLength} UTF-8 bytes; SHA-256 ${sha256}. Preview:\n${preview}${content.length > preview.length ? "\n[preview truncated]" : ""}`;
}

async function approvalDetails(task: ReturnType<typeof parseTask>, gitPushTarget?: GitPushTarget): Promise<string> {
  const a = task.args;
  switch (task.operation) {
    case "workspace.install":
      return "Run npm install --no-audit --no-fund in the selected workspace. This may update package-lock.json and node_modules and may execute package lifecycle scripts.";
    case "workspace.validate":
      return `Run npm run ${String(a.script)} in the selected workspace. Project scripts execute local code.`;
    case "workspace.create":
      return `Create new workspace file ${String(a.path)}; existing files will never be overwritten. ${approvalContentSummary(a.content)}`;
    case "workspace.write":
      return `Replace existing workspace file ${String(a.path)} only if its current SHA-256 is ${String(a.expectedSha256)}. ${approvalContentSummary(a.content)}`;
    case "workspace.restore": {
      if (typeof a.backupId !== "string") throw new Error("backupId is required.");
      const inspected = await inspectWorkspaceBackup(workspace!, a.backupId);
      return `Restore ${inspected.metadata.relativePath} from backup ${a.backupId}; recorded SHA-256 ${inspected.metadata.sha256}. The current file will first be preserved as a new safety backup.`;
    }
    case "git.create_branch":
      return `Create local Git branch ${String(a.name)}.`;
    case "git.commit":
      return `Stage selected paths ${Array.isArray(a.paths) ? a.paths.join(", ") : "(invalid paths)"} and create commit: ${String(a.message)}`;
    case "git.push": {
      const target = gitPushTarget ?? await inspectGitPushTarget();
      return `Push exact commit ${target.commitSha} from local branch ${target.branch} to ${displayGitRemote(target.remote)}. The exact origin allowlist is configured locally; force push is not used.`;
    }
    default:
      return `Approve mailbox operation ${task.operation}.`;
  }
}

async function withMutationLock<T>(work: () => Promise<T>): Promise<T> { return mutationLock.run(work); }

async function processIssue(issue: any): Promise<void> {
  let task: ReturnType<typeof parseTask> | undefined;
  let envelopeValidated = false;
  let durable: DurableAssignment | undefined;
  let isResuming = false;
  try {
    task = parseTask(issue.body);
    envelopeValidated = true;
    if (!testOnlyMutationCapabilityEnabled()) {
      if (isMutating(task.operation)) {
        throw new Error(`Workspace mutation capability is disabled pending verified native filesystem containment (#169). Operation "${task.operation}" was rejected before approval, assignment state changes or filesystem side effects.`);
      }
      if (task.operation === "assignment.execute") {
        const plannedSteps = task.args.steps as Array<{ id: string; operation: string }>;
        const blockedStep = plannedSteps.find(step => isMutating(step.operation));
        if (blockedStep) {
          throw new Error(`Assignment rejected before initialization: step "${blockedStep.id}" requests "${blockedStep.operation}", which is disabled pending verified native filesystem containment (#169). No assignment steps were started.`);
        }
      }
    }
    if (task.operation === "assignment.execute") {
      durable = await ensureAssignmentState(issue, task);
      await assertTaskWorkspaceIdentity(task);
      isResuming = durable.state === "reopened-ready-to-resume";
      if (durable.state === "paused-at-checkpoint") return;
      if (durable.state === "failed-awaiting-resolution" || durable.state === "invalidated-dependency-review" || durable.state === "cancelled") {
        const priorComments = await github<any[]>(`/repos/${repo}/issues/${issue.number}/comments`);
        if (!priorComments.some(comment => String(comment.body).includes(`<!-- bridge-result:${task!.taskId} -->`))) {
          await postComment(issue.number, `bridge-result:${task.taskId}`, {
            ok: false, taskId: task.taskId, assignmentId: String(task.args.assignmentId),
            durableAssignmentId: durable.assignmentId, durableTaskId: durable.taskId,
            workspaceRoot: workspace ? await realpath(workspace).catch(() => workspace) : undefined,
            expectedWorkspaceRoot: task.args.expectedWorkspaceRoot,
            assignmentRevision: task.args.assignmentRevision, operation: task.operation,
            executionState: durable.state, checkpoint: durable.nextStepIndex,
            failedStepId: durable.failedStepId, error: durable.error ?? `Assignment is ${durable.state}; no execution was started.`
          });
        }
        return;
      }
      if (durable.state === "agent-succeeded-awaiting-review" || durable.state === "lead-engineer-accepted") return;
      const assignmentSteps = task.args.steps as Array<{ id: string; operation: string; args: Record<string, unknown> }>;
      await assertTaskWorkspaceIdentity(task);
      await preflightAssignmentWorkspace(workspace!, assignmentSteps.slice(durable.nextStepIndex));
      await withMutationLock(async () => {
        await assertTaskWorkspaceIdentity(task!);
        await assertAssignmentEnvelopeUnchanged(issue, task!);
        const latest = await readAssignmentState(issue.number, task!);
        if (!latest) throw new Error("Assignment durable state disappeared before execution.");
        if (latest.planSha256 !== assignmentPlanFingerprint(task!)) throw new Error("Assignment plan changed before execution; refusing to start.");
        if (latest.state !== "queued" && latest.state !== "reopened-ready-to-resume") {
          durable = latest;
          throw new Error(`Assignment is no longer eligible to start (current state: ${latest.state}).`);
        }
        const dispatchedAt = new Date().toISOString();
        durable = dispatchAssignment(latest, dispatchedAt);
        await persistAssignmentState(issue, durable);
      });
    }
    const comments = await github<any[]>(`/repos/${repo}/issues/${issue.number}/comments`);
    if (comments.some(c => String(c.body).includes(`<!-- bridge-result:${task!.taskId} -->`)) && !(task.operation === "assignment.execute" && isResuming)) {
      await updateLabels(issue, "complete");
      return;
    }
    if (comments.some(c => String(c.body).includes(`<!-- bridge-started:${task!.taskId} -->`)) && !(task.operation === "assignment.execute" && isResuming)) {
      await postComment(issue.number, `bridge-result:${task.taskId}`, { ok: false, taskId: task.taskId, error: "Previous execution was interrupted. Check workspace state and submit a new task if needed." });
      await updateLabels(issue, "failed");
      return;
    }
    await postComment(issue.number, `bridge-started:${task.taskId}`, { status: "started", operation: task.operation });
    const executeTask: () => Promise<unknown> = async () => {
      if (task!.operation === "assignment.execute") return await runAssignment(issue, task!, durable!);
      if (isMutating(task!.operation)) {
        // Never hold the global mutation lane while waiting for human approval.
        const restoreSnapshot = task!.operation === "workspace.restore" && typeof task!.args.backupId === "string"
          ? (await inspectWorkspaceBackup(workspace!, task!.args.backupId)).metadata : undefined;
        const gitPushTarget = task!.operation === "git.push" ? await inspectGitPushTarget() : undefined;
        const details = restoreSnapshot
          ? `Restore ${restoreSnapshot.relativePath} from backup ${restoreSnapshot.backupId}; recorded SHA-256 ${restoreSnapshot.sha256}. The current file will first be preserved as a new safety backup.`
          : await approvalDetails(task!, gitPushTarget);
        const approved = await approval(issue.number, task!.taskId, task!.operation, details);
        if (!approved) throw new Error("Local user denied or did not approve the requested mutation.");
        return await withMutationLock(() => execute(issue.number, task!, true, restoreSnapshot, gitPushTarget));
      }
      return await execute(issue.number, task!);
    };
    const result: unknown = await executeTask();
    let assignmentFailed = task.operation === "assignment.execute" && (result as { status?: string }).status !== "completed";
    if (task.operation === "assignment.execute" && durable) {
      // Test-only barrier: keep the durable state running long enough for the next
      // mailbox poll to snapshot it before the worker commits its terminal state.
      // This makes stale-snapshot reconciliation deterministic without changing
      // production execution timing.
      const testWorkerCompletionDelay = Number(task.args.testWorkerCompletionDelayMs);
      if (process.env.BRIDGE_TEST_MODE === "1" && Number.isSafeInteger(testWorkerCompletionDelay) && testWorkerCompletionDelay > 0) {
        await new Promise(resolve => setTimeout(resolve, Math.min(testWorkerCompletionDelay, 1000)));
      }
      await withMutationLock(async () => {
        await assertAssignmentEnvelopeUnchanged(issue, task!);
        durable = await readAssignmentState(issue.number, task!) ?? durable;
        if (durable!.state === "running") {
          if (!assignmentFailed && durable!.nextStepIndex !== durable!.declaredStepIds.length) {
            assignmentFailed = true;
            durable = failAssignment(durable!, "Assignment executor reported success without checkpointing the complete immutable step plan.");
          } else if (assignmentFailed) {
            durable = failAssignment(durable!, JSON.stringify(result).slice(0, 3000));
          } else {
            durable = markAssignmentSucceeded(durable!);
          }
          await persistAssignmentState(issue, durable!);
        } else {
          // A concurrent integrity failure or Lead Engineer invalidation is authoritative;
          // never convert it into agent success after the executor returns.
          assignmentFailed = true;
        }
        // Keep the externally visible terminal result in the same lifecycle lane
        // as the durable terminal transition. A rejection cannot land between
        // state persistence and a stale success result comment.
        await postComment(issue.number, `bridge-result:${task!.taskId}`, {
          ok: !assignmentFailed, taskId: task!.taskId, assignmentId: String(task!.args.assignmentId),
          workspaceRoot: (result as { workspaceRoot?: string }).workspaceRoot ?? await assertTaskWorkspaceIdentity(task!), assignmentRevision: task!.args.assignmentRevision,
          executionState: durable!.state, checkpoint: durable!.nextStepIndex, operation: task!.operation, result
        });
      });
    } else {
      await postComment(issue.number, `bridge-result:${task.taskId}`, {
        ok: !assignmentFailed, taskId: task.taskId, operation: task.operation,
        workspaceRoot: workspace ? await realpath(workspace).catch(() => workspace) : undefined,
        executionState: assignmentFailed ? "failed" : "completed", checkpoint: null, result
      });
    }
    if (task.operation !== "assignment.execute") await updateLabels(issue, assignmentFailed ? "failed" : "complete");
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown task failure.";
    if (task?.operation === "assignment.execute" && durable) {
      try {
        await withMutationLock(async () => {
          durable = await readAssignmentState(issue.number, task!) ?? durable;
          if (durable!.state === "invalidated-dependency-review" || durable!.state === "cancelled" ||
              durable!.state === "lead-engineer-accepted" || durable!.state === "agent-succeeded-awaiting-review" ||
              durable!.state === "failed-awaiting-resolution") return;
          durable = failAssignment(durable!, message);
          await persistAssignmentState(issue, durable!);
        });
      }
      catch (stateError) { console.error(`Could not persist failure state for issue #${issue.number}: ${stateError instanceof Error ? stateError.message : "unknown"}`); }
    }
    const expectedRejection = !envelopeValidated;
    try {
      await postComment(issue.number, `bridge-result:${task?.taskId ?? issue.number}`, {
        ok: false, taskId: task?.taskId, assignmentId: task?.operation === "assignment.execute" ? String(task.args.assignmentId) : undefined,
        workspaceRoot: !expectedRejection && workspace ? await realpath(workspace).catch(() => workspace) : undefined,
        expectedWorkspaceRoot: task?.operation === "assignment.execute" ? task.args.expectedWorkspaceRoot : undefined,
        assignmentRevision: task?.operation === "assignment.execute" ? task.args.assignmentRevision : undefined,
        executionState: durable?.state ?? (expectedRejection ? "expected-rejection" : "rejected-before-execution"), checkpoint: durable?.nextStepIndex ?? 0,
        outcome: expectedRejection ? "expected-rejection" : "failure",
        phase: task ? "execution" : "envelope-validation", operation: task?.operation, error: message
      });
      await updateLabels(issue, expectedRejection ? "rejected" : "failed");
    } catch (reportError) {
      console.error(`Could not report issue #${issue.number}: ${reportError instanceof Error ? reportError.message : "unknown reporting error"}`);
      processed.delete(issue.number);
    }
  }
}

async function reportTerminalAssignmentState(issue: any, task: ReturnType<typeof parseTask>, record: DurableAssignment): Promise<void> {
  if (record.state !== "failed-awaiting-resolution" &&
      record.state !== "invalidated-dependency-review" &&
      record.state !== "cancelled") return;
  const comments = await fetchAllIssueComments(issue.number);
  if (comments.some(comment => String(comment.body).includes(`<!-- bridge-result:${task.taskId} -->`))) return;
  await postComment(issue.number, `bridge-result:${task.taskId}`, {
    ok: false,
    taskId: task.taskId,
    assignmentId: String(task.args.assignmentId),
    durableAssignmentId: record.assignmentId,
    durableTaskId: record.taskId,
    workspaceRoot: workspace ? await realpath(workspace).catch(() => workspace) : undefined,
    expectedWorkspaceRoot: task.args.expectedWorkspaceRoot,
    assignmentRevision: task.args.assignmentRevision,
    operation: task.operation,
    executionState: record.state,
    checkpoint: record.nextStepIndex,
    failedStepId: record.failedStepId,
    error: record.error ?? `Assignment is ${record.state}; no execution was started.`
  });
}

async function publishDashboardSnapshot(records: readonly DurableAssignment[], issues: readonly any[]): Promise<void> {
  const assignments = records.map(record => {
    const issue = issues.find(item => item.number === record.issueNumber);
    let steps: Array<{ id: string; operation: string }> = [];
    try {
      const task = issue ? parseTask(issue.body) : undefined;
      if (task?.operation === "assignment.execute") {
        steps = (task.args.steps as Array<{ id: string; operation: string }>).map(step => ({
          id: step.id,
          operation: step.operation
        }));
      }
    } catch { /* Keep the snapshot useful even when an issue envelope is invalid. */ }
    const elapsedMs = record.startedAt && record.state === "running"
      ? Math.max(0, Date.now() - Date.parse(record.startedAt))
      : undefined;
    return {
      assignmentId: record.assignmentId,
      issueNumber: record.issueNumber,
      state: record.state,
      checkpoint: record.nextStepIndex,
      totalSteps: steps.length,
      currentStepId: steps[record.nextStepIndex]?.id,
      completedStepIds: record.completedStepIds,
      dependsOn: record.dependsOn,
      slotHeld: record.slotHeld === true,
      startedAt: record.startedAt,
      lastActivityAt: record.updatedAt,
      elapsedMs,
      validationStepIds: steps.filter(step => step.operation === "workspace.validate").map(step => step.id),
      failedStepId: record.failedStepId,
      error: record.error?.slice(0, 500),
      failureDiagnosis: classifyAssignmentFailure(record.error)
    };
  });
  let workspaceRoot: string | undefined;
  try { workspaceRoot = await realpath(workspace!); } catch { /* Display unavailable workspace identity. */ }
  let gitBranch: string | undefined;
  let workspaceFilesChanged: string[] = [];
  try {
    const [branch, tracked, untracked] = await Promise.all([
      runGit(["branch", "--show-current"]),
      runGit(["diff", "--name-only", "-z", "HEAD", "--"]),
      runGit(["ls-files", "--others", "--exclude-standard", "-z"])
    ]);
    gitBranch = branch.trim() || "(detached HEAD)";
    workspaceFilesChanged = [...new Set([...tracked.split("\0"), ...untracked.split("\0")].filter(Boolean))]
      .filter(file => {
        try { assertSafeRelativePath(file); return true; } catch { return false; }
      })
      .slice(0, 100)
      .sort();
  } catch { /* A non-Git workspace still receives assignment status. */ }
  process.stdout.write(JSON.stringify({
    type: "dashboard_snapshot",
    recordedAt: new Date().toISOString(),
    workspaceRoot: workspaceRoot ?? null,
    gitBranch: gitBranch ?? null,
    workspaceFilesChanged,
    maxSlots: maxConcurrentAssignments,
    occupiedSlots: countOccupiedSlots(records),
    pendingApprovals: pendingApprovals.size,
    isolation: getIsolationReadiness(),
    assignments
  }) + "\n");
}

async function poll() {
  const issues: any[] = [];
  for (let page = 1; page <= 100; page++) {
    const response = await fetch(`${API}/repos/${repo}/issues?state=open&labels=bridge-task&per_page=100&page=${page}`, {
      headers: apiHeaders(), signal: AbortSignal.timeout(20_000)
    });
    if (!response.ok) throw new Error(`Mailbox poll failed on page ${page}: HTTP ${response.status} ${(await response.text()).slice(0, 500)}`);
    const batch = await response.json() as any[];
    issues.push(...batch);
    if (batch.length < 100) break;
    if (page === 100) throw new Error("Mailbox exceeds the 10,000-issue diagnostics limit; refusing to publish incomplete lifecycle counts.");
  }
  const assignmentIssues = issues.filter(issue => !issue.pull_request);
  assignmentIssueCache.clear();
  for (const issue of assignmentIssues) assignmentIssueCache.set(issue.number, issue);
  const durableRecords: DurableAssignment[] = [];
  for (const issue of assignmentIssues) {
    try {
      const parsed = parseTask(issue.body);
      if (parsed.operation !== "assignment.execute") continue;
      let state = await ensureAssignmentState(issue, parsed);
      // Test-only scheduling barrier: exercise the stale-snapshot window between
      // reading a running record and deciding whether it is an orphan.
      const testPollDelay = Number(parsed.args.testPollDelayAfterStateReadMs);
      if (state.state === "running" && process.env.BRIDGE_TEST_MODE === "1" &&
          Number.isSafeInteger(testPollDelay) && testPollDelay > 0) {
        // Tell the integration harness that this poll has captured a running snapshot.
        // The harness can then release a deliberately paused worker and prove that
        // this poll re-reads its terminal state before orphan recovery.
        process.stdout.write(JSON.stringify({ type: "test_stale_running_snapshot_observed", issueNumber: issue.number }) + "\n");
        await new Promise(resolve => setTimeout(resolve, Math.min(testPollDelay, 5000)));
      }
      // Revalidate the assigned root before scheduling, including after a process
      // restart. A stale or unavailable workspace must become a held failure,
      // never an eligible task that can be resumed in another folder.
      if (state.state === "queued" || state.state === "running" || state.state === "paused-at-checkpoint" || state.state === "reopened-ready-to-resume") {
        try {
          await assertTaskWorkspaceIdentity(parsed);
        } catch (error) {
          const reason = error instanceof Error ? error.message : "Workspace identity validation failed.";
          const invalidated = markAssignmentIntegrityFailure(state, reason);
          if (invalidated !== state) {
            state = invalidated;
            await persistAssignmentState(issue, state);
          }
        }
      }
      // A poll can hold a stale "running" snapshot while a worker commits its
      // terminal state. Reconcile under the same mutation lock as checkpoints and
      // terminal writes, and re-check both the in-memory worker and durable record
      // before treating the assignment as an interrupted orphan.
      if (state.state === "running") {
        await withMutationLock(async () => {
          // Re-read durable state before consulting the in-memory worker registry.
          // A worker may have committed its terminal state while this poll slept
          // on an older running snapshot; activeTasks must not suppress that read.
          const cached = stateCache.get(state.assignmentId);
          const latest = cached && cached.revision > state.revision
            ? cached
            : await readAssignmentState(issue.number, parsed);
          if (!latest) throw new Error(`Durable state disappeared while reconciling running assignment #${issue.number}.`);
          if (process.env.BRIDGE_TEST_MODE === "1" && testPollDelay > 0 && latest.state !== "running") {
            process.stdout.write(JSON.stringify({ type: "test_stale_running_snapshot_reconciled", issueNumber: issue.number, state: latest.state }) + "\n");
          }
          state = latest;
          if (state.state !== "running" || activeTasks.has(issue.number)) return;
          state = recoverInterruptedAssignment(state);
          await persistAssignmentState(issue, state);
        });
      }
      durableRecords.push(state);
    } catch (error) { console.error(`Could not reconstruct assignment #${issue.number}: ${error instanceof Error ? error.message : "invalid"}`); }
  }
  validateAssignmentCollection(durableRecords);
  let currentRecords = await applyLeadEngineerCommands(assignmentIssues, durableRecords);
  // A running worker may persist a newer lifecycle revision while this poll is
  // reconciling GitHub comments. Prefer the latest confirmed in-memory revision
  // before publishing a new mailbox snapshot.
  currentRecords = currentRecords.map(record => stateCache.get(record.assignmentId) ?? record);
  const stateCounts: Record<string, number> = {};
  for (const record of currentRecords) stateCounts[record.state] = (stateCounts[record.state] ?? 0) + 1;
  mailboxDiagnosticsSnapshot = {
    available: true,
    capturedAt: new Date().toISOString(),
    repository: repo,
    mailboxIssueCount: issues.length,
    totalAssignments: currentRecords.length,
    stateCounts,
    maxSlots: maxConcurrentAssignments,
    occupiedSlots: countOccupiedSlots(currentRecords),
    availableSlots: Math.max(0, maxConcurrentAssignments - countOccupiedSlots(currentRecords)),
    assignments: currentRecords.map(record => ({
      assignmentId: record.assignmentId, issueNumber: record.issueNumber, taskId: record.taskId,
      state: record.state, checkpoint: record.nextStepIndex, slotHeld: record.slotHeld === true,
      dependsOn: record.dependsOn
    }))
  };
  // Durable comments are authoritative. Reconcile convenience labels on every poll,
  // including after restart or a partially successful GitHub state write. A queued
  // assignment can still be governance-blocked by dependencies or invalid ranking
  // metadata; preserve bridge-blocked until that condition is actually cleared.
  const { evaluateAssignment, parseAssignmentRankingLabels, selectEligibleAssignments } = await import("./assignment-scheduler.js");
  const schedulingRecords = currentRecords.map(record => {
    const issue = assignmentIssues.find(item => item.number === record.issueNumber);
    const labels = (issue?.labels ?? []).map((label: any) => String(typeof label === "string" ? label : label.name ?? ""));
    let ranking: ReturnType<typeof parseAssignmentRankingLabels> = {};
    let invalidRanking = false;
    try { ranking = parseAssignmentRankingLabels(labels); }
    catch { invalidRanking = true; }
    return {
      id: record.assignmentId,
      dependsOn: record.dependsOn,
      state: invalidRanking ? "blocked" as const :
        record.state === "cancelled" ? "invalidated-dependency-review" as const : record.state as any,
      ...ranking
    };
  });
  const schedulingById = new Map(schedulingRecords.map(record => [record.id, record]));
  for (const record of currentRecords) {
    const issue = assignmentIssues.find(item => item.number === record.issueNumber);
    if (!issue) continue;
    const schedulingRecord = schedulingById.get(record.assignmentId);
    const governanceBlocked = record.state === "queued" && (
      schedulingRecord?.state === "blocked" ||
      (schedulingRecord !== undefined && !evaluateAssignment(schedulingRecord, schedulingRecords).eligible)
    );
    const expectedLabel = record.state === "running" ? "bridge-running" :
      record.state === "failed-awaiting-resolution" ? "bridge-failed" :
      record.state === "agent-succeeded-awaiting-review" ? "bridge-review" :
      record.state === "lead-engineer-accepted" || record.state === "cancelled" ? "bridge-complete" :
      record.state === "invalidated-dependency-review" ? "bridge-invalidated" :
      record.state === "blocked" || governanceBlocked ? "bridge-blocked" : undefined;
    const lifecycleLabels = ["bridge-complete","bridge-failed","bridge-running","bridge-review","bridge-blocked","bridge-invalidated","bridge-rejected"];
    const actual = (issue.labels ?? []).map((label: any) => typeof label === "string" ? label : label.name);
    if ((expectedLabel ? !actual.includes(expectedLabel) : lifecycleLabels.some(name => actual.includes(name))) ||
        actual.some((name: string) => lifecycleLabels.includes(name) && name !== expectedLabel)) {
      try { await updateLabels(issue, record.state === "running" ? "running" : record.state === "failed-awaiting-resolution" ? "failed" : record.state === "agent-succeeded-awaiting-review" ? "review" : record.state === "lead-engineer-accepted" || record.state === "cancelled" ? "complete" : record.state === "invalidated-dependency-review" ? "invalidated" : record.state === "blocked" || governanceBlocked ? "blocked" : "queued"); }
      catch (error) { console.error(`Lifecycle label reconciliation failed for ${record.assignmentId}: ${error instanceof Error ? error.message : "unknown"}`); }
    }
  }
  queueDashboardSnapshot();
  await dashboardSnapshotQueue;
  // Report held assignments only after applying any already-posted Lead Engineer
  // resolution. This avoids publishing a stale failure result immediately before
  // the same poll reopens that assignment for a safe, explicit resume.
  for (const record of currentRecords) {
    if (record.state !== "failed-awaiting-resolution" &&
        record.state !== "invalidated-dependency-review" &&
        record.state !== "cancelled") continue;
    const issue = assignmentIssues.find(item => item.number === record.issueNumber);
    if (!issue) continue;
    try {
      const task = parseTask(issue.body);
      await reportTerminalAssignmentState(issue, task, record);
    } catch (error) {
      console.error(`Could not report held assignment ${record.assignmentId}: ${error instanceof Error ? error.message : "unknown"}`);
    }
  }
  // Reconcile in-memory slot leases only from successfully reconstructed,
  // validated durable records. A worker finalizer that could not read its
  // authoritative state deliberately leaves its lease held; this poll is the
  // recovery path once GitHub state becomes readable again.
  for (const record of currentRecords) {
    if (activeTasks.has(record.issueNumber) || record.slotHeld === true) continue;
    const release = assignmentReleases.get(record.issueNumber);
    if (release) {
      release();
      assignmentReleases.delete(record.issueNumber);
    }
  }
  const occupied = countOccupiedSlots(currentRecords);
  const available = Math.max(0, maxConcurrentAssignments - occupied);
  const invalidRankingIds = new Set<string>();
  const issueByNumber = new Map(issues.map((issue: any) => [issue.number, issue]));
  // Scheduler helpers are initialized above for label reconciliation and reused here.
  const graph = currentRecords.map(r => {
    const issue = issueByNumber.get(r.issueNumber) as any;
    const labels = (issue?.labels ?? []).map((label: any) => String(typeof label === "string" ? label : label.name ?? ""));
    let ranking: ReturnType<typeof parseAssignmentRankingLabels> = {};
    try {
      ranking = parseAssignmentRankingLabels(labels);
    } catch (error) {
      invalidRankingIds.add(r.assignmentId);
      console.error(`Assignment ${r.assignmentId} is blocked by invalid ranking labels: ${error instanceof Error ? error.message : "invalid ranking metadata"}`);
    }
    return {
      id: r.assignmentId, dependsOn: r.dependsOn,
      state: invalidRankingIds.has(r.assignmentId) ? "blocked" as const :
        r.state === "cancelled" ? "invalidated-dependency-review" as const : r.state as any,
      ...ranking,
      createdAt: typeof issue?.created_at === "string" ? issue.created_at : r.updatedAt,
      ...(r.lastDispatchedAt ? { lastDispatchedAt: r.lastDispatchedAt } : {})
    };
  });
  // Keep ranked order through the actual reservation/start boundary.
  const selectedAssignments = selectEligibleAssignments(graph, Math.min(3, available));
  const selectedAssignmentIds = new Set(selectedAssignments.map(record => record.id));
  const assignmentIssueNumbers = new Set<number>();
  for (const issue of issues) {
    if (issue.pull_request) continue;
    try {
      if (parseTask(issue.body).operation === "assignment.execute") assignmentIssueNumbers.add(issue.number);
    } catch { /* Malformed envelopes follow the ordinary failure-reporting path. */ }
  }
  const rankedAssignmentIssues = selectedAssignments
    .map(selected => {
      const record = currentRecords.find(item => item.assignmentId === selected.id);
      return record ? issueByNumber.get(record.issueNumber) : undefined;
    })
    .filter((issue): issue is any => issue !== undefined);
  // Keep non-assignment mailbox positions/order; substitute the ranked sequence
  // into assignment positions and omit every unselected assignment issue.
  const dispatchIssues: any[] = [];
  let nextRankedAssignment = 0;
  for (const issue of issues) {
    if (issue.pull_request) continue;
    if (assignmentIssueNumbers.has(issue.number)) {
      const rankedIssue = rankedAssignmentIssues[nextRankedAssignment++];
      if (rankedIssue) dispatchIssues.push(rankedIssue);
      continue;
    }
    dispatchIssues.push(issue);
  }
  for (const issue of dispatchIssues) {
    if (stopping) break;
    if (issue.pull_request || processed.has(issue.number) || activeTasks.has(issue.number)) continue;
    let isAssignment = false;
    try { isAssignment = parseTask(issue.body).operation === "assignment.execute"; }
    catch { /* Invalid tasks are still picked up and reported as failures. */ }
    if (isAssignment && !selectedAssignmentIds.has(String(parseTask(issue.body).args.assignmentId))) {
      const assignmentId = String(parseTask(issue.body).args.assignmentId);
      const record = currentRecords.find(item => item.assignmentId === assignmentId);
      if (record?.state === "queued" && (record.dependsOn.length > 0 || invalidRankingIds.has(assignmentId)) &&
          !issue.labels?.some((label: any) => (typeof label === "string" ? label : label.name) === "bridge-blocked")) {
        await updateLabels(issue, "blocked");
      }

      continue;
    }
    if (activeTasks.size >= maxConcurrentTasks) {

      continue;
    }
    if (!isAuthorizedActor(issue.user?.login, allowedActor)) {
      console.error(`Skipping issue #${issue.number}: unapproved author.`);
      processed.add(issue.number);
      continue;
    }
    const releaseAssignment = isAssignment ? assignmentSlots.acquire() : undefined;
    if (isAssignment && !releaseAssignment) continue;
    if (releaseAssignment) {
      const assignmentId = String(parseTask(issue.body).args.assignmentId);
      const rank = selectedAssignments.findIndex(record => record.id === assignmentId) + 1;
      console.info(`MQP-DISPATCH-LOCAL-LEASE: assignmentId=${assignmentId} issue=${issue.number} rank=${rank} pool=process-local`);
    }
    processed.add(issue.number);
    if (releaseAssignment) assignmentReleases.set(issue.number, releaseAssignment);
    const taskPromise = processIssue(issue).finally(async () => {
      const parsed = (() => { try { return parseTask(issue.body); } catch { return undefined; } })();
      if (parsed?.operation === "assignment.execute") {
        let state: DurableAssignment | undefined;
        try {
          state = await readAssignmentState(issue.number, parsed);
        } catch (error) {
          // Unknown/corrupt durable state is not evidence that the assignment
          // released its slot. Retain the lease for the next authoritative poll.
          console.error(`Could not reconcile final assignment state for issue #${issue.number}; retaining execution slot: ${error instanceof Error ? error.message : "unknown error"}`);
          state = undefined;
        }
        if (state?.slotHeld === true ||
            state?.state === "failed-awaiting-resolution" ||
            state?.state === "invalidated-dependency-review") {
          // Keep the logical slot occupied until an authoritative read proves release.
        } else if (state) {
          assignmentReleases.get(issue.number)?.();
          assignmentReleases.delete(issue.number);
        }
      } else { assignmentReleases.get(issue.number)?.(); assignmentReleases.delete(issue.number); }
      // Keep the worker registered until terminal state reconciliation and slot
      // bookkeeping finish. Otherwise the next poll can mistake a just-finished
      // worker's durable "running" comment for an orphan after activeTasks.delete.
      activeTasks.delete(issue.number);
    });
    activeTasks.set(issue.number, taskPromise);
  }
}

let wakeMainLoop: (() => void) | undefined;

function waitForNextPoll(): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      wakeMainLoop = undefined;
      resolve();
    }, pollMs);
    wakeMainLoop = () => {
      clearTimeout(timer);
      wakeMainLoop = undefined;
      resolve();
    };
  });
}

async function main() {
  await ensureLabel("bridge-task", "0e8a16");
  await ensureLabel("bridge-complete", "1d76db");
  await ensureLabel("bridge-failed", "d73a4a");
  await ensureLabel("bridge-running", "fbca04");
  await ensureLabel("bridge-review", "0e8a16");
  await ensureLabel("bridge-blocked", "cfd3d7");
  await ensureLabel("bridge-invalidated", "b60205");
  await ensureLabel("bridge-rejected", "8250df");
  console.error(`Mqaphi mailbox agent started for ${repo}; workspace=${path.basename(workspace!)}; poll interval=${pollMs}ms.`);
  while (!stopping) {
    try { await poll(); }
    catch (error) { console.error(error instanceof Error ? error.message : "Mailbox poll error."); }
    if (!stopping) await waitForNextPoll();
  }
}

let shutdownPromise: Promise<void> | undefined;

async function shutdown(): Promise<void> {
  if (shutdownPromise) return await shutdownPromise;
  stopping = true;
  // Wake an idle poll loop immediately rather than waiting up to one full interval.
  wakeMainLoop?.();
  // An approval that cannot be answered after shutdown must fail closed, not
  // leave a worker waiting for the five-minute approval timeout.
  pendingApprovals.rejectAll();
  shutdownPromise = (async () => {
    // Stop scheduling first, then let already-started work unwind and persist
    // its terminal/held state before the process exits.
    await Promise.allSettled([...activeTasks.values()]);
  })();
  await shutdownPromise;
}

process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });
void main();
