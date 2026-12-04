export const EFFORTS: readonly ['low', 'medium', 'high', 'xhigh', 'max'];
export const AGENTS: readonly ['claude', 'codex', 'antigravity'];
export const APP_DEFAULTS: Readonly<{ version: 1; effort: 'medium'; headerMode: 'fixed' }>;

export type Effort = (typeof EFFORTS)[number];
export type SettingEffort = Effort | 'cli';
export type Agent = (typeof AGENTS)[number];
export const DEFAULT_MODELS: Readonly<Record<Agent, string>>;
export type WorkType =
  | 'dispatch' | 'progress' | 'record' | 'spec' | 'small-review'
  | 'multi-module-design' | 'repeat-failure' | 'sensitive-review' | 'concurrency-design'
  | 'mixed' | 'unknown';
export type HeaderMode = 'auto' | 'fixed';

export const WORK_TYPES: readonly WorkType[];
export const DEFAULT_BY_WORK_TYPE: Readonly<Record<WorkType, Effort>>;

export interface CatalogEntry {
  provider: Agent;
  modelId: string;
  label: string;
  efforts: readonly Effort[] | null;
  source: string;
}
export const CATALOG: readonly Readonly<CatalogEntry>[];

export interface ModelSelection {
  model?: string;
  effort?: SettingEffort;
}

export interface ModelPolicy {
  version: 1;
  agents?: Partial<Record<Agent, ModelSelection>>;
  headerClaude?: {
    mode: HeaderMode;
    fixedEffort?: SettingEffort;
    byWorkType?: Partial<Record<WorkType, SettingEffort>>;
  };
  taskOverrides?: Record<string, ModelSelection>;
}

export type PolicyChange =
  | ({ kind: 'agent'; agent: Agent } & ModelSelection)
  | { kind: 'headerMode'; mode: HeaderMode; fixedEffort?: SettingEffort }
  | { kind: 'headerWorkType'; workType: WorkType; effort: SettingEffort }
  | ({ kind: 'taskOverride'; taskKey: string } & ModelSelection)
  | { kind: 'clearTaskOverride'; taskKey: string };

export interface ResolveOptions {
  agent: Agent;
  workType?: string;
  taskKey?: string;
  task?: ModelSelection;
  policy?: ModelPolicy;
  catalog?: readonly Readonly<CatalogEntry>[];
}

export type SettingSource = 'task' | 'taskOverride' | 'user' | 'app';

export interface ResolvedSettings {
  model: string;
  effort: SettingEffort;
  modelArg: string | null;
  effortArg: Effort | null;
  source: { model: SettingSource; effort: SettingSource };
  fallbackReason: string | null;
}

export function validateModelId(provider: unknown, id: unknown):
  { ok: true; reason: null } | { ok: false; reason: string };
export function supportedEfforts(provider: Agent, modelId: string): readonly Effort[] | null;
export function validatePolicy(obj: unknown): { ok: boolean; errors: string[] };
export function loadPolicy(file: string): Promise<
  { policy: ModelPolicy; source: 'file' | 'none' } | { policy: ModelPolicy; error: string }
>;
export function savePolicy(file: string, change: PolicyChange): Promise<
  { ok: true } | { ok: false; reason: string }
>;
export function resolve(options: ResolveOptions): ResolvedSettings;
export function toArgs(agent: Agent, resolved: Pick<ResolvedSettings, 'modelArg' | 'effortArg'>): string[];
