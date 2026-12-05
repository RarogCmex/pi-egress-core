import { chmodSync, copyFileSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
export function renamePortable(tmp, target) {
    try {
        renameSync(tmp, target);
    }
    catch (err) {
        const code = err.code;
        if (code !== "EPERM" && code !== "EEXIST" && code !== "EBUSY")
            throw err;
        copyFileSync(tmp, target);
        rmSync(tmp, { force: true });
    }
}
export function writeFileAtomic0600(targetPath, content) {
    mkdirSync(dirname(targetPath), { recursive: true });
    const tmp = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, content, { mode: 0o600, encoding: "utf8" });
    if (process.platform !== "win32") {
        chmodSync(tmp, 0o600);
    }
    renamePortable(tmp, targetPath);
}
export function fileStamp(path) {
    try {
        const st = statSync(path);
        return `${st.mtimeMs}:${st.size}:${st.ino}`;
    }
    catch {
        return undefined;
    }
}
export function resolveAgentDir(env = process.env) {
    const fromEnv = env.PI_CODING_AGENT_DIR;
    return fromEnv && fromEnv.trim() ? fromEnv.trim() : join(homedir(), ".pi", "agent");
}
