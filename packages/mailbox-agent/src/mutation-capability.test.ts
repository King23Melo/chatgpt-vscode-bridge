import test from "node:test";
import assert from "node:assert/strict";
import { testMutationCapabilityEnabled } from "./mutation-capability.js";
import { OPERATION_MUTABILITY, isMutatingOperation } from "./protocol.js";

const enabledTestEnvironment = {
  BRIDGE_TEST_MODE: "1",
  BRIDGE_TEST_API_URL: "http://127.0.0.1:43127",
  BRIDGE_TEST_ALLOW_WORKSPACE_MUTATIONS: "1"
};

test("isolated TypeScript integration harness can explicitly opt into legacy mutation paths", () => {
  assert.equal(testMutationCapabilityEnabled("file:///repo/packages/mailbox-agent/src/agent.ts", enabledTestEnvironment), true);
});

test("compiled production agent cannot enable mutations even when every test environment flag is set", () => {
  assert.equal(testMutationCapabilityEnabled("file:///extension/agent/agent.js", enabledTestEnvironment), false);
});

test("source test entrypoint remains fail-closed unless every explicit test flag is present", () => {
  assert.equal(testMutationCapabilityEnabled("file:///repo/packages/mailbox-agent/src/agent.ts", {
    BRIDGE_TEST_MODE: "1",
    BRIDGE_TEST_API_URL: "http://127.0.0.1:43127"
  }), false);
  assert.equal(testMutationCapabilityEnabled("file:///repo/packages/mailbox-agent/src/agent.ts", {
    BRIDGE_TEST_API_URL: "http://127.0.0.1:43127",
    BRIDGE_TEST_ALLOW_WORKSPACE_MUTATIONS: "1"
  }), false);
});

test("every accepted mailbox operation has an explicit mutability classification", () => {
  const expectedOperations = [
    "workspace.status", "workspace.backups", "workspace.diagnostics", "workspace.isolation.status",
    "workspace.list", "workspace.read", "workspace.search", "workspace.validate", "workspace.install",
    "workspace.create", "workspace.write", "workspace.restore", "git.diff", "git.create_branch",
    "git.commit", "git.push", "assignment.execute"
  ];
  assert.deepEqual(Object.keys(OPERATION_MUTABILITY).sort(), [...expectedOperations].sort());
  assert.deepEqual(
    Object.keys(OPERATION_MUTABILITY).filter(isMutatingOperation).sort(),
    ["workspace.validate", "workspace.install", "workspace.create", "workspace.write", "workspace.restore", "git.create_branch", "git.commit", "git.push"].sort()
  );
  assert.equal(OPERATION_MUTABILITY["assignment.execute"], "composite");
  assert.equal(isMutatingOperation("assignment.execute"), false);
});
