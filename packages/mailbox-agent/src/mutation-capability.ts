export function testMutationCapabilityEnabled(
  runtimeModuleUrl: string,
  env: NodeJS.ProcessEnv
): boolean {
  // The production extension bundles the compiled agent/agent.js entrypoint.
  // Only the source entrypoint used by the isolated test harness may opt in.
  return runtimeModuleUrl.endsWith("/src/agent.ts") &&
    env.BRIDGE_TEST_MODE === "1" &&
    typeof env.BRIDGE_TEST_API_URL === "string" &&
    env.BRIDGE_TEST_API_URL.length > 0 &&
    env.BRIDGE_TEST_ALLOW_WORKSPACE_MUTATIONS === "1";
}
