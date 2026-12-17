import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { runTests } from "@vscode/test-electron";

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const extensionRoot = path.resolve(here, "..");
const vsixPath = path.join(extensionRoot, "mqaphi-vscode-0.11.3.vsix");
const sourceManifestPath = path.join(extensionRoot, "package.json");
const sourceAgentPath = path.join(extensionRoot, "agent", "agent.js");
const sourceCapabilityPath = path.join(extensionRoot, "agent", "mutation-capability.js");
const sourceExtensionPath = path.join(extensionRoot, "dist", "extension.js");
const extractionRoot = await mkdtemp(path.join(os.tmpdir(), "mqaphi-vsix-extract-"));
const workspace = await mkdtemp(path.join(os.tmpdir(), "mqaphi-vsix-host-"));
const userData = await mkdtemp(path.join(os.tmpdir(), "mqaphi-vsix-user-data-"));
const extensions = await mkdtemp(path.join(os.tmpdir(), "mqaphi-vsix-extensions-"));

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

try {
  const sourceManifest = JSON.parse(await readFile(sourceManifestPath, "utf8"));
  if (process.platform === "win32") {
    await execFileAsync("tar.exe", ["-xf", vsixPath, "-C", extractionRoot], { windowsHide: true });
  } else {
    await execFileAsync("unzip", ["-q", vsixPath, "-d", extractionRoot], { windowsHide: true });
  }

  const packagedExtensionRoot = path.join(extractionRoot, "extension");
  const packagedManifest = JSON.parse(await readFile(path.join(packagedExtensionRoot, "package.json"), "utf8"));
  assert.equal(packagedManifest.name, sourceManifest.name, "VSIX extension name must match the built workspace manifest");
  assert.equal(packagedManifest.publisher, sourceManifest.publisher, "VSIX publisher must match the built workspace manifest");
  assert.equal(packagedManifest.version, sourceManifest.version, "VSIX version must match the built workspace manifest");

  const packagedAgent = await readFile(path.join(packagedExtensionRoot, "agent", "agent.js"));
  const packagedCapability = await readFile(path.join(packagedExtensionRoot, "agent", "mutation-capability.js"));
  const packagedExtension = await readFile(path.join(packagedExtensionRoot, "dist", "extension.js"));
  const sourceAgent = await readFile(sourceAgentPath);
  const sourceCapability = await readFile(sourceCapabilityPath);
  const sourceExtension = await readFile(sourceExtensionPath);
  assert.equal(sha256(packagedAgent), sha256(sourceAgent), "VSIX agent.js must be byte-identical to the qualified build output");
  assert.equal(sha256(packagedCapability), sha256(sourceCapability), "VSIX mutation-capability.js must be byte-identical to the qualified build output");
  assert.equal(sha256(packagedExtension), sha256(sourceExtension), "VSIX extension.js must be byte-identical to the qualified build output");

  console.log(`MQP-VSIX-TEST: artifact=${path.basename(vsixPath)} version=${packagedManifest.version}`);
  console.log(`MQP-VSIX-TEST: agent.js sha256=${sha256(packagedAgent)}`);
  console.log(`MQP-VSIX-TEST: mutation-capability.js sha256=${sha256(packagedCapability)}`);

  await runTests({
    version: "1.95.0",
    extensionDevelopmentPath: packagedExtensionRoot,
    extensionTestsPath: here,
    extensionTestsEnv: { MQP_VSIX_SMOKE: "1" },
    launchArgs: [
      workspace,
      "--user-data-dir",
      userData,
      "--extensions-dir",
      extensions,
      "--disable-extensions",
      "--skip-welcome",
      "--skip-release-notes",
      "--disable-gpu"
    ]
  });

  console.log("MQP-VSIX-TEST: extracted VSIX extension-host qualification passed");
} finally {
  await rm(workspace, { recursive: true, force: true });
  await rm(userData, { recursive: true, force: true });
  await rm(extensions, { recursive: true, force: true });
  await rm(extractionRoot, { recursive: true, force: true });
}
