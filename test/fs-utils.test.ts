import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { renamePortable, resolveAgentDir, writeFileAtomic0600 } from "../dist/index.js";

function withTempDir(fn: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "pi-egress-fs-utils-test-"));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("fs-utils exported helpers", () => {
  it("writeFileAtomic0600 creates parent dirs, writes content with 0600 mode, and leaves no temp files", () => {
    withTempDir((dir) => {
      const nestedDir = join(dir, "a", "b");
      const target = join(nestedDir, "secret.json");

      writeFileAtomic0600(target, '{"ok":1}\n');
      assert.equal(readFileSync(target, "utf8"), '{"ok":1}\n');
      assert.deepEqual(readdirSync(nestedDir), ["secret.json"]);
      if (process.platform !== "win32") {
        assert.equal(statSync(target).mode & 0o777, 0o600);
      }

      if (process.platform !== "win32") {
        chmodSync(target, 0o644);
      }
      writeFileAtomic0600(target, '{"ok":2}\n');
      assert.equal(readFileSync(target, "utf8"), '{"ok":2}\n');
      assert.deepEqual(readdirSync(nestedDir), ["secret.json"]);
      if (process.platform !== "win32") {
        assert.equal(statSync(target).mode & 0o777, 0o600);
      }
    });
  });

  it("renamePortable moves files, overwrites existing targets, and propagates non-portable errors", () => {
    withTempDir((dir) => {
      const tmp1 = join(dir, "one.tmp");
      const target = join(dir, "target.txt");
      writeFileSync(tmp1, "first", "utf8");

      renamePortable(tmp1, target);
      assert.equal(existsSync(tmp1), false);
      assert.equal(readFileSync(target, "utf8"), "first");

      const tmp2 = join(dir, "two.tmp");
      writeFileSync(tmp2, "second", "utf8");
      renamePortable(tmp2, target);
      assert.equal(existsSync(tmp2), false);
      assert.equal(readFileSync(target, "utf8"), "second");

      assert.throws(
        () => renamePortable(join(dir, "missing.tmp"), target),
        (err: unknown) => (err as NodeJS.ErrnoException).code === "ENOENT",
      );
    });
  });

  it("resolveAgentDir honors trimmed PI_CODING_AGENT_DIR and falls back to ~/.pi/agent", () => {
    const fallback = join(homedir(), ".pi", "agent");
    assert.equal(resolveAgentDir({}), fallback);
    assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: "" }), fallback);
    assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: "   " }), fallback);
    assert.equal(resolveAgentDir({ PI_CODING_AGENT_DIR: "  /custom/pi-agent  " }), "/custom/pi-agent");
    assert.equal(resolveAgentDir(), resolveAgentDir(process.env));
  });
});
