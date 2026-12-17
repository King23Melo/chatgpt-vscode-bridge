import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, symlink, rm, realpath, readFile, mkdir, link, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { assertSafeRelativePath, readWorkspaceFile, createWorkspaceFile, replaceWorkspaceFile, restoreWorkspaceBackup, inspectWorkspaceBackup, preflightAssignmentWorkspace, atomicWrite, listWorkspaceBackups } from "./policy.js";
import { createHash } from "node:crypto";
import fc from "fast-check";

test("workspace paths reject traversal and secret locations", () => {
  assert.throws(() => assertSafeRelativePath("../outside.txt"));
  assert.throws(() => assertSafeRelativePath(path.resolve(os.tmpdir(), "outside-workspace.txt")));
  assert.throws(() => assertSafeRelativePath(".env"));
  assert.throws(() => assertSafeRelativePath(".ssh/id_rsa"));
  assert.throws(() => assertSafeRelativePath("certs/server.pem"));
  assert.doesNotThrow(() => assertSafeRelativePath("src/index.ts"));
  if (process.platform === "win32") {
    assert.throws(() => assertSafeRelativePath("file.txt:secret-stream"), /alternate-stream/);
    assert.throws(() => assertSafeRelativePath("trailing-dot."), /trailing-dot/);
    assert.throws(() => assertSafeRelativePath("CON.txt"), /reserved device/);
    assert.throws(() => assertSafeRelativePath("CONIN$"), /reserved device/);
    assert.throws(() => assertSafeRelativePath("COM¹.log"), /reserved device/);
    assert.throws(() => assertSafeRelativePath("LPT³"), /reserved device/);
    assert.throws(() => assertSafeRelativePath("trailing-space "), /trailing-dot/);
  }
});

test("property-based traversal probes are rejected for generated safe path prefixes", () => {
  fc.assert(
    fc.property(
      fc.array(fc.stringMatching(/^[a-z][a-z0-9_-]{0,10}$/), { minLength: 1, maxLength: 6 }),
      segments => {
        const candidate = [...segments, "..", "outside.txt"].join("/");
        assert.throws(() => assertSafeRelativePath(candidate), /Path traversal is not permitted/);
      }
    ),
    { seed: 20261215, numRuns: 250 }
  );
});


test("workspace root and missing paths are rejected as file targets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-invalid-file-target-"));
  try {
    await assert.rejects(readWorkspaceFile(root, "."));
    await assert.rejects(readWorkspaceFile(root, "missing-file.txt"));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("read returns exact SHA-256 and content", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-agent-"));
  try {
    await writeFile(path.join(root, "sample.txt"), "sample");
    const result = await readWorkspaceFile(root, "sample.txt");
    assert.equal(result.content, "sample");
    assert.equal(result.sha256, createHash("sha256").update("sample").digest("hex"));
    assert.equal(result.path, "sample.txt");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("workspace reads reject hard links that can alias files outside the workspace", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-hardlink-root-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "bridge-hardlink-outside-"));
  try {
    const secret = path.join(outside, "external-secret.txt");
    await writeFile(secret, "external content");
    await link(secret, path.join(root, "linked.txt"));
    await assert.rejects(readWorkspaceFile(root, "linked.txt"), /Hard-linked files are not supported/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("workspace replacement and assignment preflight reject hard-linked targets without changing external content", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-hardlink-write-root-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "bridge-hardlink-write-outside-"));
  try {
    const external = path.join(outside, "external.txt");
    await writeFile(external, "external original");
    await link(external, path.join(root, "linked.txt"));
    const expectedSha256 = createHash("sha256").update("external original").digest("hex");
    await assert.rejects(
      replaceWorkspaceFile(root, "linked.txt", "must not replace external content", expectedSha256),
      /Hard-linked files are not supported/
    );
    await assert.rejects(
      preflightAssignmentWorkspace(root, [{
        id: "write-hardlink",
        operation: "workspace.write",
        args: { path: "linked.txt", content: "must not write", expectedSha256 }
      }]),
      /Hard-linked files are not supported/
    );
    assert.equal(await readFile(external, "utf8"), "external original");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});


test("workspace reads and replacement reject invalid UTF-8", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-invalid-utf8-"));
  try {
    const file = path.join(root, "invalid.txt");
    await writeFile(file, Buffer.from([0xc3, 0x28]));
    await assert.rejects(readWorkspaceFile(root, "invalid.txt"), /not valid UTF-8 text/);
    const hash = createHash("sha256").update(Buffer.from([0xc3, 0x28])).digest("hex");
    await assert.rejects(replaceWorkspaceFile(root, "invalid.txt", "replacement", hash), /not valid UTF-8 text/);
    assert.deepEqual(await readFile(file), Buffer.from([0xc3, 0x28]));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("workspace reads enforce the byte limit with bounded reads", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-bounded-read-"));
  const old = process.env.BRIDGE_MAX_TEXT_FILE_BYTES;
  try {
    process.env.BRIDGE_MAX_TEXT_FILE_BYTES = String(1024 * 1024);
    await writeFile(path.join(root, "large.txt"), Buffer.alloc(1024 * 1024 + 1, 0x61));
    await assert.rejects(readWorkspaceFile(root, "large.txt"), /text-file limit/);
  } finally {
    if (old === undefined) delete process.env.BRIDGE_MAX_TEXT_FILE_BYTES; else process.env.BRIDGE_MAX_TEXT_FILE_BYTES = old;
    await rm(root, { recursive: true, force: true });
  }
});

test("create writes a new file, audits it, and never overwrites an existing file", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-create-"));
  const audit = await mkdtemp(path.join(os.tmpdir(), "bridge-create-audit-"));
  const old = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = audit;
  try {
    const result = await createWorkspaceFile(root, "README.md", "# Bridge test workspace\n");
    assert.equal(result.created, true);
    assert.equal(result.path, "README.md");
    assert.equal(await readFile(path.join(root, "README.md"), "utf8"), "# Bridge test workspace\n");
    const auditText = await readFile(path.join(audit, "TheBridge", "audit.jsonl"), "utf8");
    assert.match(auditText, /"action":"create_file"/);
    await assert.rejects(createWorkspaceFile(root, "README.md", "overwrite"), /already exists|EEXIST/);
    assert.equal(await readFile(path.join(root, "README.md"), "utf8"), "# Bridge test workspace\n");
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    await rm(root, { recursive: true, force: true });
    await rm(audit, { recursive: true, force: true });
  }
});

test("create and replace reject NUL-containing binary content", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-create-binary-"));
  try {
    await assert.rejects(createWorkspaceFile(root, "binary.txt", "text" + String.fromCharCode(0) + "binary"), /Binary files/);
    await writeFile(path.join(root, "existing.txt"), "old");
    const hash = createHash("sha256").update("old").digest("hex");
    await assert.rejects(replaceWorkspaceFile(root, "existing.txt", "text" + String.fromCharCode(0) + "binary", hash), /Binary files/);
    assert.equal(await readFile(path.join(root, "existing.txt"), "utf8"), "old");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("default text-file limit is 5 MB and invalid configuration falls back to 5 MB", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-create-default-limit-"));
  const old = process.env.BRIDGE_MAX_TEXT_FILE_BYTES;
  try {
    delete process.env.BRIDGE_MAX_TEXT_FILE_BYTES;
    await assert.rejects(createWorkspaceFile(root, "default-too-large.txt", "x".repeat(5 * 1024 * 1024 + 1)), /configured text-file limit/);
    process.env.BRIDGE_MAX_TEXT_FILE_BYTES = "not-a-number";
    await assert.rejects(createWorkspaceFile(root, "invalid-too-large.txt", "x".repeat(5 * 1024 * 1024 + 1)), /configured text-file limit/);
    process.env.BRIDGE_MAX_TEXT_FILE_BYTES = String(51 * 1024 * 1024);
    await assert.rejects(createWorkspaceFile(root, "out-of-range-too-large.txt", "x".repeat(5 * 1024 * 1024 + 1)), /configured text-file limit/);
  } finally {
    if (old === undefined) delete process.env.BRIDGE_MAX_TEXT_FILE_BYTES; else process.env.BRIDGE_MAX_TEXT_FILE_BYTES = old;
    await rm(root, { recursive: true, force: true });
  }
});

test("replace rejects an oversized existing file before creating a backup", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-replace-oversized-"));
  const oldLimit = process.env.BRIDGE_MAX_TEXT_FILE_BYTES;
  try {
    const contents = "x".repeat(1024 * 1024 + 1);
    const file = path.join(root, "large.txt");
    await writeFile(file, contents);
    process.env.BRIDGE_MAX_TEXT_FILE_BYTES = String(1024 * 1024);
    const hash = createHash("sha256").update(contents).digest("hex");
    await assert.rejects(replaceWorkspaceFile(root, "large.txt", "small", hash), /Existing file exceeds/);
    assert.equal(await readFile(file, "utf8"), contents);
  } finally {
    if (oldLimit === undefined) delete process.env.BRIDGE_MAX_TEXT_FILE_BYTES; else process.env.BRIDGE_MAX_TEXT_FILE_BYTES = oldLimit;
    await rm(root, { recursive: true, force: true });
  }
});

test("create rejects traversal, protected paths, symlinked parents and content above the configured limit", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-create-policy-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "bridge-create-outside-"));
  const oldLimit = process.env.BRIDGE_MAX_TEXT_FILE_BYTES;
  process.env.BRIDGE_MAX_TEXT_FILE_BYTES = String(1024 * 1024);
  try {
    await symlink(outside, path.join(root, "escape"));
    await assert.rejects(createWorkspaceFile(root, "../outside.txt", "x"), /traversal/);
    await assert.rejects(createWorkspaceFile(root, ".env", "x"), /Protected/);
    await assert.rejects(createWorkspaceFile(root, "escape/new.txt", "x"), /escapes/);
    await assert.rejects(createWorkspaceFile(root, "large.txt", "x".repeat(1024 * 1024 + 1)), /configured text-file limit/);
    await assert.rejects(createWorkspaceFile(root, "missing-dir/new.txt", "x"));
  } finally {
    if (oldLimit === undefined) delete process.env.BRIDGE_MAX_TEXT_FILE_BYTES; else process.env.BRIDGE_MAX_TEXT_FILE_BYTES = oldLimit;
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("replace requires current hash, backs up old bytes, and blocks stale writes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-agent-"));
  const audit = await mkdtemp(path.join(os.tmpdir(), "bridge-agent-audit-"));
  const old = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = audit;
  try {
    const file = path.join(root, "sample.txt");
    await writeFile(file, "old");
    const hash = createHash("sha256").update("old").digest("hex");
    const result = await replaceWorkspaceFile(root, "sample.txt", "new", hash);
    assert.equal(result.previousSha256, hash);
    assert.equal(await (await import("node:fs/promises")).readFile(file, "utf8"), "new");
    await assert.rejects(replaceWorkspaceFile(root, "sample.txt", "stale", hash), /changed since it was read/);
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    await rm(root, { recursive: true, force: true });
    await rm(audit, { recursive: true, force: true });
  }
});

test("symlinks cannot escape the workspace", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-agent-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "bridge-agent-outside-"));
  try {
    await writeFile(path.join(outside, "secret.txt"), "secret");
    await symlink(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));
    await assert.rejects(readWorkspaceFile(root, "escape.txt"), /Symlink target escapes the configured workspace/);
    const secretHash = createHash("sha256").update("secret").digest("hex");
    await assert.rejects(
      replaceWorkspaceFile(root, "escape.txt", "must not overwrite external target", secretHash),
      /Symlink target escapes the configured workspace/
    );
    assert.equal(await readFile(path.join(outside, "secret.txt"), "utf8"), "secret");
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});


test("valid restore verifies backup hash, preserves current bytes, and returns a safety backup", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-"));
  const audit = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-audit-"));
  const old = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = audit;
  try {
    const file = path.join(root, "sample.txt");
    await writeFile(file, "original");
    const originalHash = createHash("sha256").update("original").digest("hex");
    const created = await replaceWorkspaceFile(root, "sample.txt", "current", originalHash);
    const result = await restoreWorkspaceBackup(root, created.backupId);
    assert.equal(await readFile(file, "utf8"), "original");
    assert.equal(result.restoredSha256, originalHash);
    assert.equal(result.preRestoreSha256, createHash("sha256").update("current").digest("hex"));
    assert.ok(result.safetyBackupId);
    const safety = await inspectWorkspaceBackup(root, result.safetyBackupId);
    assert.equal(safety.backupBytes.toString("utf8"), "current");
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    await rm(root, { recursive: true, force: true }); await rm(audit, { recursive: true, force: true });
  }
});

test("corrupted, unknown, expired, and workspace-mismatched backups are rejected without target changes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-"));
  const other = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-other-"));
  const audit = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-audit-"));
  const old = process.env.LOCALAPPDATA; process.env.LOCALAPPDATA = audit;
  try {
    const file = path.join(root, "sample.txt"); await writeFile(file, "original");
    const hash = createHash("sha256").update("original").digest("hex");
    const created = await replaceWorkspaceFile(root, "sample.txt", "current", hash);
    const backupPath = path.join(audit, "TheBridge", "backups", created.backupId + ".bak");
    await writeFile(backupPath, "tampered");
    await assert.rejects(restoreWorkspaceBackup(root, created.backupId), /integrity check failed/);
    assert.equal(await readFile(file, "utf8"), "current");
    await assert.rejects(restoreWorkspaceBackup(root, "00000000-0000-4000-8000-000000000000"), /Unknown backup ID/);
    await assert.rejects(restoreWorkspaceBackup(other, created.backupId), /different workspace/);
    const metadataPath = path.join(audit, "TheBridge", "backups", created.backupId + ".json");
    const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
    metadata.createdAt = "1999-12-10T00:00:00.000Z";
    metadata.expiresAt = "2000-01-01T00:00:00.000Z";
    await writeFile(metadataPath, JSON.stringify(metadata));
    await assert.rejects(restoreWorkspaceBackup(root, created.backupId), /expired/);
    assert.equal(await readFile(file, "utf8"), "current");
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    await rm(root, { recursive: true, force: true }); await rm(other, { recursive: true, force: true }); await rm(audit, { recursive: true, force: true });
  }
});


test("restore rejects traversal and symlink escapes recorded in backup metadata", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-path-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-outside-"));
  const audit = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-audit-"));
  const old = process.env.LOCALAPPDATA; process.env.LOCALAPPDATA = audit;
  try {
    const file = path.join(root, "sample.txt");
    await writeFile(file, "original");
    const hash = createHash("sha256").update("original").digest("hex");
    const created = await replaceWorkspaceFile(root, "sample.txt", "current", hash);
    const metadataPath = path.join(audit, "TheBridge", "backups", created.backupId + ".json");
    const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
    metadata.relativePath = "../outside.txt";
    await writeFile(metadataPath, JSON.stringify(metadata));
    await assert.rejects(restoreWorkspaceBackup(root, created.backupId), /Path traversal/);

    metadata.relativePath = "sample.txt";
    await writeFile(metadataPath, JSON.stringify(metadata));
    await rm(file);
    const outsideFile = path.join(outside, "outside.txt");
    await writeFile(outsideFile, "do not overwrite");
    await symlink(outsideFile, file);
    await assert.rejects(restoreWorkspaceBackup(root, created.backupId), /Symlink target escapes/);
    assert.equal(await readFile(outsideFile, "utf8"), "do not overwrite");
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    await rm(root, { recursive: true, force: true }); await rm(outside, { recursive: true, force: true }); await rm(audit, { recursive: true, force: true });
  }
});

test("restore rejects invalid UTF-8 backup metadata before parsing", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-invalid-metadata-"));
  const audit = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-invalid-metadata-audit-"));
  const old = process.env.LOCALAPPDATA; process.env.LOCALAPPDATA = audit;
  try {
    const file = path.join(root, "sample.txt");
    await writeFile(file, "original");
    const hash = createHash("sha256").update("original").digest("hex");
    const created = await replaceWorkspaceFile(root, "sample.txt", "current", hash);
    const metadataPath = path.join(audit, "TheBridge", "backups", created.backupId + ".json");
    await writeFile(metadataPath, Buffer.from([0xc3, 0x28]));
    await assert.rejects(inspectWorkspaceBackup(root, created.backupId), /Unknown backup ID/);
    assert.equal(await readFile(file, "utf8"), "current");
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    await rm(root, { recursive: true, force: true });
    await rm(audit, { recursive: true, force: true });
  }
});

test("restore rejects malformed metadata fields and invalid SHA-256 before touching the target", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-meta-"));
  const audit = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-audit-"));
  const old = process.env.LOCALAPPDATA; process.env.LOCALAPPDATA = audit;
  try {
    const file = path.join(root, "sample.txt");
    await writeFile(file, "original");
    const hash = createHash("sha256").update("original").digest("hex");
    const created = await replaceWorkspaceFile(root, "sample.txt", "current", hash);
    const metadataPath = path.join(audit, "TheBridge", "backups", created.backupId + ".json");
    const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
    metadata.sha256 = "not-a-sha";
    await writeFile(metadataPath, JSON.stringify(metadata));
    await assert.rejects(restoreWorkspaceBackup(root, created.backupId), /metadata is invalid/);
    assert.equal(await readFile(file, "utf8"), "current");
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    await rm(root, { recursive: true, force: true }); await rm(audit, { recursive: true, force: true });
  }
});


test("restore rolls back atomically when audit persistence fails after replacement", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-audit-failure-"));
  const audit = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-audit-root-"));
  const old = process.env.LOCALAPPDATA; process.env.LOCALAPPDATA = audit;
  try {
    const file = path.join(root, "sample.txt");
    await writeFile(file, "original");
    const originalHash = createHash("sha256").update("original").digest("hex");
    const created = await replaceWorkspaceFile(root, "sample.txt", "current", originalHash);
    await rm(path.join(audit, "TheBridge", "audit.jsonl"));
    await mkdir(path.join(audit, "TheBridge", "audit.jsonl"));
    await assert.rejects(
      restoreWorkspaceBackup(root, created.backupId),
      /did not commit.*atomically restored and verified/
    );
    assert.equal(await readFile(file, "utf8"), "current");
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    await rm(root, { recursive: true, force: true });
    await rm(audit, { recursive: true, force: true });
  }
});


test("restore rejects backup metadata changed after the approval snapshot was prepared", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-approval-binding-"));
  const audit = await mkdtemp(path.join(os.tmpdir(), "bridge-restore-approval-audit-"));
  const old = process.env.LOCALAPPDATA; process.env.LOCALAPPDATA = audit;
  try {
    const first = path.join(root, "first.txt");
    const second = path.join(root, "second.txt");
    await writeFile(first, "first-original");
    await writeFile(second, "second-current");
    const hash = createHash("sha256").update("first-original").digest("hex");
    const created = await replaceWorkspaceFile(root, "first.txt", "first-current", hash);
    const approved = await inspectWorkspaceBackup(root, created.backupId);
    const metadataPath = path.join(audit, "TheBridge", "backups", created.backupId + ".json");
    const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
    metadata.relativePath = "second.txt";
    await writeFile(metadataPath, JSON.stringify(metadata));
    await assert.rejects(
      restoreWorkspaceBackup(root, created.backupId, approved.metadata),
      /metadata changed after approval/
    );
    assert.equal(await readFile(first, "utf8"), "first-current");
    assert.equal(await readFile(second, "utf8"), "second-current");
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    await rm(root, { recursive: true, force: true });
    await rm(audit, { recursive: true, force: true });
  }
});


test("assignment workspace preflight rejects a stale later write before an earlier create mutates", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-assignment-preflight-stale-"));
  try {
    await writeFile(path.join(root, "existing.txt"), "original");
    const steps = [
      { id: "create-first", operation: "workspace.create", args: { path: "new-file.txt", content: "new" } },
      { id: "write-second", operation: "workspace.write", args: {
        path: "existing.txt", content: "updated", expectedSha256: createHash("sha256").update("stale").digest("hex")
      } }
    ];
    await assert.rejects(preflightAssignmentWorkspace(root, steps), /expected SHA-256 does not match/);
    await assert.rejects(readFile(path.join(root, "new-file.txt")), { code: "ENOENT" });
    assert.equal(await readFile(path.join(root, "existing.txt"), "utf8"), "original");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("assignment workspace preflight rejects existing create targets and duplicate mutation targets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-assignment-preflight-targets-"));
  try {
    await writeFile(path.join(root, "existing.txt"), "original");
    await assert.rejects(preflightAssignmentWorkspace(root, [
      { id: "create-existing", operation: "workspace.create", args: { path: "existing.txt", content: "overwrite" } }
    ]), /target already exists/);

    const digest = createHash("sha256").update("original").digest("hex");
    await assert.rejects(preflightAssignmentWorkspace(root, [
      { id: "write-first", operation: "workspace.write", args: { path: "existing.txt", content: "first", expectedSha256: digest } },
      { id: "write-again", operation: "workspace.write", args: { path: "existing.txt", content: "second", expectedSha256: digest } }
    ]), /already scheduled for mutation/);
    assert.equal(await readFile(path.join(root, "existing.txt"), "utf8"), "original");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("assignment workspace preflight accepts distinct valid file targets", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-assignment-preflight-valid-"));
  try {
    await writeFile(path.join(root, "one.txt"), "one");
    await writeFile(path.join(root, "two.txt"), "two");
    await preflightAssignmentWorkspace(root, [
      { id: "write-one", operation: "workspace.write", args: {
        path: "one.txt", content: "ONE", expectedSha256: createHash("sha256").update("one").digest("hex")
      } },
      { id: "write-two", operation: "workspace.write", args: {
        path: "two.txt", content: "TWO", expectedSha256: createHash("sha256").update("two").digest("hex")
      } }
    ]);
    assert.equal(await readFile(path.join(root, "one.txt"), "utf8"), "one");
    assert.equal(await readFile(path.join(root, "two.txt"), "utf8"), "two");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("replacement rolls back the target when audit persistence fails", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-replace-audit-rollback-"));
  const audit = await mkdtemp(path.join(os.tmpdir(), "bridge-replace-audit-root-"));
  const old = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = audit;
  try {
    const file = path.join(root, "target.txt");
    await writeFile(file, "original");
    // Make the audit destination a directory so the append fails after the
    // replacement has been atomically written and its backup has been stored.
    await mkdir(path.join(audit, "TheBridge", "audit.jsonl"), { recursive: true });
    const digest = createHash("sha256").update("original").digest("hex");
    await assert.rejects(
      replaceWorkspaceFile(root, "target.txt", "replacement", digest),
      /Replacement did not commit because audit persistence failed/
    );
    assert.equal(await readFile(file, "utf8"), "original");
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    await rm(root, { recursive: true, force: true });
    await rm(audit, { recursive: true, force: true });
  }
});


test("assignment preflight validates commit paths against earlier planned creates", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-assignment-preflight-commit-"));
  try {
    await mkdir(path.join(root, "src"));
    await preflightAssignmentWorkspace(root, [
      { id: "create-source", operation: "workspace.create", args: { path: "src/new.ts", content: "export const value = 1;" } },
      { id: "commit-source", operation: "git.commit", args: { paths: ["src/new.ts"], message: "Add new source" } }
    ]);
    await assert.rejects(preflightAssignmentWorkspace(root, [
      { id: "commit-before-create", operation: "git.commit", args: { paths: ["src/later.ts"], message: "Commit future file" } },
      { id: "create-later", operation: "workspace.create", args: { path: "src/later.ts", content: "export {};" } }
    ]), /ENOENT|no such file|cannot find/i);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("backup inspection rejects symlink substitutions for metadata and backup bytes", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-backup-link-root-"));
  const audit = await mkdtemp(path.join(os.tmpdir(), "bridge-backup-link-audit-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "bridge-backup-link-outside-"));
  const old = process.env.LOCALAPPDATA; process.env.LOCALAPPDATA = audit;
  try {
    const file = path.join(root, "sample.txt");
    await writeFile(file, "original");
    const hash = createHash("sha256").update("original").digest("hex");
    const created = await replaceWorkspaceFile(root, "sample.txt", "current", hash);
    const backupDir = path.join(audit, "TheBridge", "backups");
    const backupPath = path.join(backupDir, created.backupId + ".bak");
    const metadataPath = path.join(backupDir, created.backupId + ".json");

    const externalBackup = path.join(outside, "matching-backup.txt");
    await writeFile(externalBackup, "original");
    await rm(backupPath);
    await symlink(externalBackup, backupPath);
    await assert.rejects(inspectWorkspaceBackup(root, created.backupId), /regular, non-symlink|Unknown backup ID/);

    await rm(backupPath);
    await writeFile(backupPath, "original");
    const externalMetadata = path.join(outside, "metadata.json");
    await writeFile(externalMetadata, await readFile(metadataPath));
    await rm(metadataPath);
    await symlink(externalMetadata, metadataPath);
    await assert.rejects(inspectWorkspaceBackup(root, created.backupId), /regular, non-symlink|Unknown backup ID/);
    assert.equal(await readFile(file, "utf8"), "current");
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    await rm(root, { recursive: true, force: true });
    await rm(audit, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("backup inspection rejects redirected backup storage directories", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-backup-dir-root-"));
  const audit = await mkdtemp(path.join(os.tmpdir(), "bridge-backup-dir-audit-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "bridge-backup-dir-outside-"));
  const old = process.env.LOCALAPPDATA; process.env.LOCALAPPDATA = audit;
  try {
    const file = path.join(root, "sample.txt");
    await writeFile(file, "original");
    const hash = createHash("sha256").update("original").digest("hex");
    const created = await replaceWorkspaceFile(root, "sample.txt", "current", hash);
    const backupDir = path.join(audit, "TheBridge", "backups");
    await rm(backupDir, { recursive: true, force: true });
    await symlink(outside, backupDir, process.platform === "win32" ? "junction" : "dir");
    await assert.rejects(inspectWorkspaceBackup(root, created.backupId), /linked or redirected directory/);
    assert.equal(await readFile(file, "utf8"), "current");
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    await rm(root, { recursive: true, force: true });
    await rm(audit, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});



test("atomic replacement fails closed when the parent directory is redirected before final validation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-atomic-parent-race-"));
  const outside = await mkdtemp(path.join(os.tmpdir(), "bridge-atomic-parent-outside-"));
  const parent = path.join(root, "parent");
  const parked = path.join(root, "parent-original");
  await mkdir(parent);
  const target = path.join(parent, "target.txt");
  await writeFile(target, "original");
  try {
    const canonicalTarget = await realpath(target);
    await assert.rejects(
      atomicWrite(canonicalTarget, Buffer.from("must not escape"), async () => {
        await rename(parent, parked);
        await symlink(outside, parent, process.platform === "win32" ? "junction" : "dir");
      })
    );
    assert.equal(await readFile(path.join(parked, "target.txt"), "utf8"), "original");
    await assert.rejects(readFile(path.join(outside, "target.txt")), { code: "ENOENT" });
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test("atomic replacement detects and preserves a target replaced after temp preparation", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-atomic-target-race-"));
  try {
    const target = path.join(root, "target.txt");
    await writeFile(target, "original");
    const canonicalTarget = await realpath(target);
    await assert.rejects(
      atomicWrite(canonicalTarget, Buffer.from("bridge replacement"), async () => {
        // Model an external process replacing the target after the Bridge
        // prepared its temporary file but before the final rename.
        await rm(target);
        await writeFile(target, "external replacement");
      }),
      /identity or content metadata changed immediately before atomic replacement/
    );
    assert.equal(await readFile(target, "utf8"), "external replacement");
    const entries = await import("node:fs/promises").then(fs => fs.readdir(root));
    assert.deepEqual(entries, ["target.txt"], "temporary replacement file is cleaned up after rejection");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("atomic replacement detects in-place external edits before rename", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "bridge-atomic-inplace-race-"));
  try {
    const target = path.join(root, "target.txt");
    await writeFile(target, "before");
    const canonicalTarget = await realpath(target);
    await assert.rejects(
      atomicWrite(canonicalTarget, Buffer.from("bridge"), async () => {
        await writeFile(target, "external");
      }),
      /identity or content metadata changed immediately before atomic replacement/
    );
    assert.equal(await readFile(target, "utf8"), "external");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});


test("workspace recovery inventory verifies backups and binds them to the selected root", async () => {
  const old = process.env.LOCALAPPDATA;
  const appData = await mkdtemp(path.join(os.tmpdir(), "mqaphi-backup-inventory-"));
  const root = await mkdtemp(path.join(os.tmpdir(), "mqaphi-backup-root-"));
  const otherRoot = await mkdtemp(path.join(os.tmpdir(), "mqaphi-backup-other-root-"));
  process.env.LOCALAPPDATA = appData;
  try {
    const target = path.join(root, "notes.txt");
    await writeFile(target, "original content");
    const previousSha256 = createHash("sha256").update("original content").digest("hex");
    const replacement = await replaceWorkspaceFile(root, "notes.txt", "updated content", previousSha256);
    const inventory = await listWorkspaceBackups(root);
    assert.equal(inventory.truncated, false);
    assert.equal(inventory.backups.length, 1);
    assert.equal(inventory.backups[0]!.backupId, replacement.backupId);
    assert.equal(inventory.backups[0]!.relativePath, "notes.txt");
    assert.equal(inventory.backups[0]!.sha256, previousSha256);
    assert.equal(inventory.backups[0]!.integrityVerified, true);

    const foreignInventory = await listWorkspaceBackups(otherRoot);
    assert.equal(foreignInventory.backups.length, 1);
    assert.equal(foreignInventory.backups[0]!.integrityVerified, false);
    assert.match(foreignInventory.backups[0]!.reason ?? "", /different workspace/);
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    await rm(root, { recursive: true, force: true });
    await rm(otherRoot, { recursive: true, force: true });
    await rm(appData, { recursive: true, force: true });
  }
});


test("workspace recovery inventory does not create backup storage when no backups exist", async () => {
  const old = process.env.LOCALAPPDATA;
  const appData = await mkdtemp(path.join(os.tmpdir(), "mqaphi-empty-backup-inventory-"));
  const root = await mkdtemp(path.join(os.tmpdir(), "mqaphi-empty-backup-root-"));
  process.env.LOCALAPPDATA = appData;
  try {
    const inventory = await listWorkspaceBackups(root);
    assert.deepEqual(inventory, { backups: [], truncated: false });
    await assert.rejects(
      import("node:fs/promises").then(fs => fs.readdir(path.join(appData, "TheBridge"))),
      { code: "ENOENT" }
    );
  } finally {
    if (old === undefined) delete process.env.LOCALAPPDATA; else process.env.LOCALAPPDATA = old;
    await rm(root, { recursive: true, force: true });
    await rm(appData, { recursive: true, force: true });
  }
});
