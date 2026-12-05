import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
function isValidUndiciModule(mod) {
    if (!mod || (typeof mod !== "object" && typeof mod !== "function"))
        return false;
    const candidate = mod;
    return (typeof candidate.Dispatcher === "function" &&
        typeof candidate.getGlobalDispatcher === "function" &&
        typeof candidate.setGlobalDispatcher === "function");
}
export function resolvePiUndici(options = {}) {
    const candidates = [];
    const seen = new Set();
    const pushCandidate = (path) => {
        if (!path || seen.has(path))
            return;
        seen.add(path);
        candidates.push(path);
    };
    const argv1 = "argv1" in options ? options.argv1 : process.argv[1];
    if (argv1) {
        try {
            pushCandidate(realpathSync(argv1));
        }
        catch {
            // realpath may fail for non-existent paths; fall back to raw argv1
        }
        pushCandidate(argv1);
    }
    const mainFilename = "mainFilename" in options
        ? options.mainFilename
        : process.mainModule?.filename;
    if (mainFilename) {
        try {
            pushCandidate(realpathSync(mainFilename));
        }
        catch {
            // ignore
        }
        pushCandidate(mainFilename);
    }
    if (options.extraCandidates) {
        for (const candidate of options.extraCandidates) {
            pushCandidate(candidate);
        }
    }
    for (const base of candidates) {
        try {
            const mod = createRequire(base)("undici");
            if (isValidUndiciModule(mod)) {
                return { undici: mod, resolvedFrom: base };
            }
        }
        catch {
            // try next candidate
        }
    }
    const tried = candidates.length > 0 ? candidates.join(", ") : "(none)";
    return { error: `Failed to resolve undici from entrypoint candidates: ${tried}` };
}
