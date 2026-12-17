import path from "node:path";
import { assertSafeRelativePath } from "./policy.js";

export interface BridgeTask {
  taskId: string;
  operation: string;
  args: Record<string, unknown>;
}

export interface AssignmentStep {
  id: string;
  instruction: string;
  operation: string;
  args: Record<string, unknown>;
}

export const OPERATION_MUTABILITY = {
  "workspace.status": "read-only",
  "workspace.backups": "read-only",
  "workspace.diagnostics": "read-only",
  "workspace.isolation.status": "read-only",
  "workspace.list": "read-only",
  "workspace.read": "read-only",
  "workspace.search": "read-only",
  "workspace.validate": "mutating",
  "workspace.install": "mutating",
  "workspace.create": "mutating",
  "workspace.write": "mutating",
  "workspace.restore": "mutating",
  "git.diff": "read-only",
  "git.create_branch": "mutating",
  "git.commit": "mutating",
  "git.push": "mutating",
  "assignment.execute": "composite"
} as const;

export function isMutatingOperation(operation: string): boolean {
  return OPERATION_MUTABILITY[operation as keyof typeof OPERATION_MUTABILITY] === "mutating";
}

const ALLOWED_OPERATIONS = new Set<string>(Object.keys(OPERATION_MUTABILITY));
const ASSIGNMENT_STEP_OPERATIONS = new Set([...ALLOWED_OPERATIONS].filter(operation => operation !== "assignment.execute"));

function requireString(args: Record<string, unknown>, key: string, options: { nonEmpty?: boolean; maxLength?: number } = {}): string {
  const value = args[key];
  if (typeof value !== "string" || (options.nonEmpty !== false && !value.trim()) ||
      (options.maxLength !== undefined && value.length > options.maxLength)) {
    throw new Error(`${key} must be a ${options.nonEmpty === false ? "string" : "non-empty string"}${options.maxLength === undefined ? "" : ` of at most ${options.maxLength} characters`}.`);
  }
  return value;
}

function validateWorkspacePath(
  args: Record<string, unknown>,
  key: string,
  options: { allowWorkspaceRoot?: boolean } = {}
): void {
  const value = requireString(args, key, { maxLength: 1000 });
  // Listing "." means the configured workspace root. It is intentionally
  // supported by workspace.list, but "." remains invalid for file operations.
  if (options.allowWorkspaceRoot && value === ".") return;
  assertSafeRelativePath(value);
}

/** Validate the complete argument contract for one atomic operation without touching the workspace. */
export function validateOperationArgs(operation: string, args: Record<string, unknown>): void {
  if (!args || typeof args !== "object" || Array.isArray(args)) throw new Error("Operation args must be an object.");
  switch (operation) {
    case "workspace.status":
    case "workspace.diagnostics":
    case "workspace.isolation.status":
    case "workspace.backups":
    case "git.diff":
    case "git.push":
      return;
    case "workspace.list":
      if (args.directory !== undefined) validateWorkspacePath(args, "directory", { allowWorkspaceRoot: true });
      return;
    case "workspace.read":
      validateWorkspacePath(args, "path");
      if (args.startLine !== undefined && (!Number.isInteger(args.startLine) || Number(args.startLine) < 1)) {
        throw new Error("startLine must be a positive integer.");
      }
      if (args.maxLines !== undefined && (!Number.isInteger(args.maxLines) || Number(args.maxLines) < 1 || Number(args.maxLines) > 500)) {
        throw new Error("maxLines must be an integer from 1 to 500.");
      }
      return;
    case "workspace.search":
      requireString(args, "query", { maxLength: 500 });
      return;
    case "workspace.install":
      return;
    case "workspace.validate": {
      const script = requireString(args, "script", { maxLength: 80 });
      if (!/^[A-Za-z0-9][A-Za-z0-9:._-]{0,79}$/.test(script)) {
        throw new Error("script must be a safe npm script name defined in package.json.");
      }
      return;
    }
    case "workspace.create":
      validateWorkspacePath(args, "path");
      requireString(args, "content", { nonEmpty: false });
      if (String(args.content).includes(String.fromCharCode(0))) throw new Error("Binary files are not supported.");
      return;
    case "workspace.write":
      validateWorkspacePath(args, "path");
      requireString(args, "content", { nonEmpty: false });
      if (String(args.content).includes(String.fromCharCode(0))) throw new Error("Binary files are not supported.");
      if (typeof args.expectedSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(args.expectedSha256)) {
        throw new Error("expectedSha256 must be a 64-character hexadecimal SHA-256 digest.");
      }
      return;
    case "workspace.restore":
      if (typeof args.backupId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(args.backupId)) {
        throw new Error("backupId must be a valid backup UUID.");
      }
      return;
    case "git.create_branch": {
      const name = requireString(args, "name", { maxLength: 100 });
      if (!/^[A-Za-z0-9._/-]{1,100}$/.test(name) || name.startsWith("-") || name.includes("..") || name.endsWith("/")) {
        throw new Error("Invalid branch name.");
      }
      return;
    }
    case "git.commit": {
      if (!Array.isArray(args.paths) || args.paths.length < 1 || args.paths.length > 50 ||
          !args.paths.every(value => typeof value === "string")) {
        throw new Error("git.commit requires 1–50 workspace-relative paths.");
      }
      for (const value of args.paths as string[]) assertSafeRelativePath(value);
      requireString(args, "message", { maxLength: 200 });
      return;
    }
    default:
      throw new Error(`Unsupported operation: ${operation}.`);
  }
}

/** Validate every step before the assignment is admitted to the execution queue. */
export function validateAssignmentSteps(value: unknown): AssignmentStep[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 20) {
    throw new Error("Assignments require 1–20 explicit sequential steps.");
  }
  const ids = new Set<string>();
  const steps: AssignmentStep[] = [];
  for (const raw of value) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Each assignment step must be an object.");
    const step = raw as Record<string, unknown>;
    if (typeof step.id !== "string" || !/^[A-Za-z0-9._-]{1,40}$/.test(step.id) || ids.has(step.id)) {
      throw new Error("Assignment step IDs must be unique and use safe characters.");
    }
    ids.add(step.id);
    if (typeof step.instruction !== "string" || !step.instruction.trim() || step.instruction.length > 1000) {
      throw new Error("Each assignment step requires an explicit instruction of at most 1000 characters.");
    }
    if (/\b(?:do what(?:ever)?(?:'s| is) needed|fix it|handle this|as appropriate|whatever is necessary|etc\.?)\b/i.test(step.instruction)) {
      throw new Error(`Assignment step "${step.id}" has ambiguous or non-actionable instructions; specify the exact operation and intended result.`);
    }
    if (typeof step.operation !== "string" || !ASSIGNMENT_STEP_OPERATIONS.has(step.operation)) {
      throw new Error("Assignment steps must use an explicitly supported atomic operation; nested assignments are prohibited.");
    }
    if (!step.args || typeof step.args !== "object" || Array.isArray(step.args)) {
      throw new Error("Each assignment step requires an argument object.");
    }
    validateOperationArgs(step.operation, step.args as Record<string, unknown>);
    steps.push({ id: step.id, instruction: step.instruction, operation: step.operation, args: step.args as Record<string, unknown> });
  }
  return steps;
}

function validateAssignment(args: Record<string, unknown>): void {
  if (typeof args.expectedWorkspaceRoot !== "string" || !args.expectedWorkspaceRoot.trim() ||
      !(path.isAbsolute(args.expectedWorkspaceRoot) || path.win32.isAbsolute(args.expectedWorkspaceRoot)) ||
      args.expectedWorkspaceRoot.length > 2000) {
    throw new Error("Assignment expectedWorkspaceRoot must be an explicit absolute workspace path.");
  }
  if (!Number.isSafeInteger(args.assignmentRevision) || Number(args.assignmentRevision) < 1) {
    throw new Error("Assignment assignmentRevision must be a positive safe integer.");
  }
  if (typeof args.objective !== "string" || !args.objective.trim() || args.objective.length > 500) {
    throw new Error("Assignment objective must be 1–500 characters.");
  }
  if (!Array.isArray(args.guidelines) || args.guidelines.length < 1 || args.guidelines.length > 20 ||
      !args.guidelines.every(item => typeof item === "string" && item.trim().length > 0 && item.length <= 1000)) {
    throw new Error("Assignments require 1–20 explicit guidelines, each no longer than 1000 characters.");
  }
  if (typeof args.assignmentId !== "string" || !/^[A-Za-z0-9._-]{1,80}$/.test(args.assignmentId)) {
    throw new Error("Assignment ID is required and must be a valid 1–80 character identifier.");
  }
  if (args.dependsOn !== undefined && (!Array.isArray(args.dependsOn) || args.dependsOn.length > 50 ||
      !args.dependsOn.every(id => typeof id === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(id)) ||
      new Set(args.dependsOn).size !== args.dependsOn.length)) {
    throw new Error("Assignment dependencies must be a unique list of at most 50 valid assignment IDs.");
  }
  if (Array.isArray(args.dependsOn) && args.dependsOn.includes(args.assignmentId)) {
    throw new Error("An assignment cannot depend on itself.");
  }
  validateAssignmentSteps(args.steps);
  if (args.testPauseAfterCheckpoint !== undefined) {
    if (process.env.BRIDGE_TEST_MODE !== "1") throw new Error("testPauseAfterCheckpoint is accepted only by an agent running with BRIDGE_TEST_MODE=1.");
    const stepCount = (args.steps as unknown[]).length;
    if (!Number.isSafeInteger(args.testPauseAfterCheckpoint) || Number(args.testPauseAfterCheckpoint) < 1 || Number(args.testPauseAfterCheckpoint) >= stepCount) {
      throw new Error("testPauseAfterCheckpoint must identify a checkpoint before the final assignment step.");
    }
  }
}

export function parseTask(body: string | null): BridgeTask {
  if (!body) throw new Error("Task issue body is empty.");
  const match = body.match(/<!-- the-bridge-task:v1 -->\s*([\s\S]+)/);
  const json = match?.[1];
  if (!json) throw new Error("Missing task envelope marker.");
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(json) as Record<string, unknown>;
  } catch (error) {
    const detail = error instanceof Error ? error.message : "invalid JSON syntax";
    throw new Error(`Task envelope contains invalid JSON: ${detail}`);
  }
  if (data.schemaVersion !== 1 || typeof data.taskId !== "string" ||
      !/^[A-Za-z0-9._-]{1,80}$/.test(data.taskId) ||
      typeof data.operation !== "string" || !ALLOWED_OPERATIONS.has(data.operation) ||
      !data.args || typeof data.args !== "object" || Array.isArray(data.args)) {
    throw new Error("Invalid or unsupported task envelope.");
  }
  const args = data.args as Record<string, unknown>;
  if (JSON.stringify(args).length > 50_000) throw new Error("Task arguments exceed the 50 KB limit.");
  if (data.operation === "assignment.execute") validateAssignment(args);
  else validateOperationArgs(data.operation, args);
  return { taskId: data.taskId, operation: data.operation, args };
}

export function isAuthorizedActor(actual: string | undefined, expected: string): boolean {
  return typeof actual === "string" && actual.toLowerCase() === expected.toLowerCase();
}
