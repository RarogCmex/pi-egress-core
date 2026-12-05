export interface DispatcherLike {
    dispatch(opts: unknown, handler: unknown): boolean;
    close?(): Promise<void> | void;
    destroy?(): Promise<void> | void;
}
export interface UndiciDispatcherConstructor {
    new (...args: any[]): DispatcherLike;
}
export interface UndiciModuleLike {
    Dispatcher?: UndiciDispatcherConstructor;
    getGlobalDispatcher(): DispatcherLike;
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
export declare function resolvePiUndici(options?: ResolvePiUndiciOptions): ResolvePiUndiciResult;
