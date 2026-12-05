import { realpathSync } from "node:fs";
import { createRequire } from "node:module";

export interface DispatcherLike {
  dispatch(opts: unknown, handler: unknown): boolean;
  close?(): Promise<void> | void;
  destroy?(): Promise<void> | void;
}

export interface UndiciDispatcherConstructor {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  new (...args: any[]): DispatcherLike;
}

export interface UndiciModuleLike {
  Dispatcher?: UndiciDispatcherConstructor;
  getGlobalDispatcher(): DispatcherLike;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  setGlobalDispatcher(dispatcher: any): void;
  ProxyAgent?: new (...args: any[]) => DispatcherLike;
  Socks5ProxyAgent?: new (...args: any[]) => DispatcherLike;
  RetryAgent?: new (agent: any, options: Record<string, unknown>) => DispatcherLike;
}

export interface ResolvePiUndiciOptions {
  argv1?: string;
  mainFilename?: string;
  extraCandidates?: readonly string[];
}

export interface ResolvePiUndiciResult {
  undici?: UndiciModuleLike;
  resolvedFrom?: string;
  error?: string;
}

function isValidUndiciModule(mod: unknown): mod is UndiciModuleLike {
  if (!mod || (typeof mod !== "object" && typeof mod !== "function")) return false;
  const candidate = mod as Partial<UndiciModuleLike>;
  return (
    typeof candidate.Dispatcher === "function" &&
    typeof candidate.getGlobalDispatcher === "function" &&
    typeof candidate.setGlobalDispatcher === "function"
  );
}

export function resolvePiUndici(options: ResolvePiUndiciOptions = {}): ResolvePiUndiciResult {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const pushCandidate = (path: string | undefined): void => {
    if (!path || seen.has(path)) return;
    seen.add(path);
    candidates.push(path);
  };

  const argv1 = "argv1" in options ? options.argv1 : process.argv[1];
  if (argv1) {
    try {
      pushCandidate(realpathSync(argv1));
    } catch {
      // realpath may fail for non-existent paths; fall back to raw argv1
    }
    pushCandidate(argv1);
  }

  const mainFilename =
    "mainFilename" in options
      ? options.mainFilename
      : (process as unknown as { mainModule?: { filename?: string } }).mainModule?.filename;
  if (mainFilename) {
    try {
      pushCandidate(realpathSync(mainFilename));
    } catch {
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
      const mod: unknown = createRequire(base)("undici");
      if (isValidUndiciModule(mod)) {
        return { undici: mod, resolvedFrom: base };
      }
    } catch {
      // try next candidate
    }
  }

  const tried = candidates.length > 0 ? candidates.join(", ") : "(none)";
  return { error: `Failed to resolve undici from entrypoint candidates: ${tried}` };
}
