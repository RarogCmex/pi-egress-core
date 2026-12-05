import type { BodyExpectation, ProbeTarget } from "./proxy-intake.js";
export declare const PROVIDER_TARGETS: readonly ProbeTarget[];
export declare const DEFAULT_PROVIDER_TARGETS: readonly ProbeTarget[];
export type TargetOverrideMap = Readonly<Record<string, Partial<ProbeTarget>>>;
export declare function getProviderTarget(id: string, overrides?: TargetOverrideMap | readonly ProbeTarget[]): ProbeTarget | undefined;
export interface ResolveAuditTargetsOptions {
    providers?: readonly string[];
    defaultProviders?: readonly string[];
    customTarget?: ProbeTarget | string;
    customExpectation?: BodyExpectation;
    customOkStatuses?: readonly number[];
    customTargets?: readonly ProbeTarget[];
    targetOverrides?: TargetOverrideMap | readonly ProbeTarget[];
    require?: string | readonly string[];
}
export interface ResolveAuditTargetsResult {
    targets: ProbeTarget[];
    requireIds: string[];
    unknown: string[];
    error?: string;
}
export declare function resolveAuditTargets(options?: ResolveAuditTargetsOptions): ResolveAuditTargetsResult;
