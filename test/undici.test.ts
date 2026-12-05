import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resolvePiUndici } from "../dist/index.js";

function createFakeUndiciPackage(pkgRoot: string, tag: string, valid = true): void {
  const modDir = join(pkgRoot, "node_modules", "undici");
  mkdirSync(modDir, { recursive: true });
  writeFileSync(
    join(modDir, "package.json"),
    JSON.stringify({ name: "undici", main: "index.js" }),
  );
  if (valid) {
    writeFileSync(
      join(modDir, "index.js"),
      `let g = { dispatch() { return true; } };
       class Dispatcher {}
       module.exports = {
         __tag: ${JSON.stringify(tag)},
         Dispatcher,
         getGlobalDispatcher() { return g; },
         setGlobalDispatcher(d) { g = d; },
       };`,
    );
  } else {
    writeFileSync(
      join(modDir, "index.js"),
      `module.exports = { __tag: ${JSON.stringify(tag)} };`,
    );
  }
}

describe("resolvePiUndici", () => {
  it("resolves undici in a direct test run", () => {
    const result = resolvePiUndici();
    assert.equal(result.error, undefined);
    assert.ok(result.undici);
    assert.equal(typeof result.undici.Dispatcher, "function");
    assert.equal(typeof result.undici.getGlobalDispatcher, "function");
    assert.equal(typeof result.undici.setGlobalDispatcher, "function");
  });

  it("resolves pi's own undici across a symlinked entrypoint via realpath", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-egress-undici-sym-"));
    try {
      const piPkg = join(root, "pi-pkg");
      const binDir = join(root, "bin");
      mkdirSync(join(piPkg, "dist"), { recursive: true });
      mkdirSync(binDir, { recursive: true });
      const entryFile = join(piPkg, "dist", "cli.js");
      writeFileSync(entryFile, "// pi cli\n");
      createFakeUndiciPackage(piPkg, "real-pi-undici");

      // Also place a decoy undici in the symlink's directory to verify realpath takes precedence.
      createFakeUndiciPackage(binDir, "decoy-bin-undici");
      const symlinkPath = join(binDir, "pi");
      symlinkSync(entryFile, symlinkPath);

      const result = resolvePiUndici({ argv1: symlinkPath, mainFilename: undefined });
      assert.equal(result.error, undefined);
      assert.equal((result.undici as unknown as { __tag?: string })?.__tag, "real-pi-undici");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("falls back to mainFilename and skips incomplete undici modules", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-egress-undici-fb-"));
    try {
      const brokenDir = join(root, "broken");
      const goodDir = join(root, "good");
      mkdirSync(brokenDir, { recursive: true });
      mkdirSync(goodDir, { recursive: true });
      const brokenEntry = join(brokenDir, "entry.js");
      const goodEntry = join(goodDir, "main.js");
      writeFileSync(brokenEntry, "");
      writeFileSync(goodEntry, "");
      createFakeUndiciPackage(brokenDir, "broken-undici", false);
      createFakeUndiciPackage(goodDir, "good-undici", true);

      const result = resolvePiUndici({ argv1: brokenEntry, mainFilename: goodEntry });
      assert.equal(result.error, undefined);
      assert.equal((result.undici as unknown as { __tag?: string })?.__tag, "good-undici");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("returns an actionable error without throwing when undici cannot be resolved", () => {
    const root = mkdtempSync(join(tmpdir(), "pi-egress-undici-miss-"));
    try {
      const isolatedEntry = join(root, "isolated.js");
      writeFileSync(isolatedEntry, "");
      const result = resolvePiUndici({ argv1: isolatedEntry, mainFilename: undefined });
      assert.equal(result.undici, undefined);
      assert.ok(result.error);
      assert.match(result.error, /undici/i);
      assert.ok(result.error.includes(isolatedEntry));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
