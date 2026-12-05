// Bundled model table, as of the SubQ docs on 2026-12-05. See SPEC §4.2.
// MUST NOT import "openai".

export type ModelKind = "savant" | "snap";
export type ModelStatus = "current" | "alias" | "retired" | "shutdown";
export type LimitPool = "savant" | "snap" | "shared";

export interface SnapLimits {
  maxQuestions: number;
  maxQuestionNameLength: number;
  minChoiceOptions: number;
  maxChoiceOptions: number;
  minScoreLevels: number;
  maxScoreLevels: number;
  maxImages: number;
  maxImageBytes: number;
  maxTotalImageBytes: number;
  maxBodyBytes: number;
}

export interface RateLimits {
  requestsPerMinute: number;
  tokensPerMinute: number;
  inputTokensPerMinute: number;
  outputTokensPerMinute: number;
  concurrentRequests: number;
  concurrentInputTokens: number;
}

export interface ModelInfo {
  id: string;
  kind: ModelKind;
  status: ModelStatus;
  endpoints: Array<"chat" | "responses" | "decisions">;
  contextTokens: number;
  /** Advice only (SubQ's VS Code example), not an API limit. */
  suggestedMaxOutput?: number;
  efforts?: readonly string[];
  pool: LimitPool;
  rateLimits?: RateLimits;
  retiredOn?: string;
  replacement?: string;
  aliasOf?: string;
  snapLimits?: SnapLimits;
}

const MiB = 1024 * 1024;

export const SNAP_LIMITS_1_3: SnapLimits = {
  maxQuestions: 256,
  maxQuestionNameLength: 100,
  minChoiceOptions: 2,
  maxChoiceOptions: 2500,
  minScoreLevels: 2,
  maxScoreLevels: 10,
  maxImages: 16,
  maxImageBytes: 4 * MiB,
  maxTotalImageBytes: 8 * MiB,
  maxBodyBytes: 13 * MiB,
};

/**
 * subq-snap-1.2 (retired 2026-12-04, routed to 1.3), live-tested 2026-12-05: it accepted
 * 5 images and 129 questions, accepted 255 choice options and rejected 256 (400
 * validation_error), while 1.3 accepted 256. So it has 1.3's limits except 255 options.
 */
export const SNAP_LIMITS_1_2: SnapLimits = {
  ...SNAP_LIMITS_1_3,
  maxChoiceOptions: 255,
};

/** subq-snap-1.1 and subq-snap-preview: the documented old limits (not live-tested). */
export const SNAP_LIMITS_OLD: SnapLimits = {
  ...SNAP_LIMITS_1_3,
  maxQuestions: 128,
  maxChoiceOptions: 255,
  maxImages: 4,
};

export const SAVANT_CONTEXT = 4_000_000;
export const SNAP_CONTEXT = 393_216;
export const SAVANT_EFFORTS = ["low", "high", "max"] as const;

const SAVANT_RATE: RateLimits = {
  requestsPerMinute: 250,
  tokensPerMinute: 5_500_000,
  inputTokensPerMinute: 5_000_000,
  outputTokensPerMinute: 500_000,
  concurrentRequests: 10,
  concurrentInputTokens: 5_000_000,
};

const SNAP_RATE: RateLimits = {
  requestsPerMinute: 1200,
  tokensPerMinute: 6_000_000,
  inputTokensPerMinute: 6_000_000,
  outputTokensPerMinute: 6_000_000,
  concurrentRequests: 100,
  concurrentInputTokens: 6_000_000,
};

export const DEFAULT_SAVANT_MODEL = "subq-savant-1.4";
export const DEFAULT_SNAP_MODEL = "subq-snap-1.3";
export const MODELS_AS_OF = "2026-12-05";

export const MODELS: Readonly<Record<string, ModelInfo>> = {
  "subq-savant-1.4": {
    id: "subq-savant-1.4",
    kind: "savant",
    status: "current",
    endpoints: ["chat", "responses"],
    contextTokens: SAVANT_CONTEXT,
    suggestedMaxOutput: 128_000,
    efforts: SAVANT_EFFORTS,
    pool: "savant",
    rateLimits: SAVANT_RATE,
  },
  "subq-savant-latest": {
    id: "subq-savant-latest",
    kind: "savant",
    status: "alias",
    aliasOf: "subq-savant-1.4",
    endpoints: ["chat", "responses"],
    contextTokens: SAVANT_CONTEXT,
    suggestedMaxOutput: 128_000,
    efforts: SAVANT_EFFORTS,
    pool: "shared",
  },
  "subq-snap-1.3": {
    id: "subq-snap-1.3",
    kind: "snap",
    status: "current",
    endpoints: ["decisions"],
    contextTokens: SNAP_CONTEXT,
    pool: "snap",
    rateLimits: SNAP_RATE,
    snapLimits: SNAP_LIMITS_1_3,
  },
  "subq-snap-latest": {
    id: "subq-snap-latest",
    kind: "snap",
    status: "alias",
    aliasOf: "subq-snap-1.3",
    endpoints: ["decisions"],
    contextTokens: SNAP_CONTEXT,
    pool: "shared",
    snapLimits: SNAP_LIMITS_1_3,
  },
  "subq-snap-1.2": {
    id: "subq-snap-1.2",
    kind: "snap",
    status: "retired",
    retiredOn: "2026-12-04",
    replacement: "subq-snap-1.3",
    endpoints: ["decisions"],
    contextTokens: SNAP_CONTEXT,
    pool: "shared",
    snapLimits: SNAP_LIMITS_1_2,
  },
  "subq-snap-1.1": {
    id: "subq-snap-1.1",
    kind: "snap",
    status: "retired",
    retiredOn: "2026-11-11",
    replacement: "subq-snap-1.3",
    endpoints: ["decisions"],
    contextTokens: SNAP_CONTEXT,
    pool: "shared",
    snapLimits: SNAP_LIMITS_OLD,
  },
  "subq-snap-preview": {
    id: "subq-snap-preview",
    kind: "snap",
    status: "retired",
    retiredOn: "2026-11-11",
    replacement: "subq-snap-1.3",
    endpoints: ["decisions"],
    contextTokens: SNAP_CONTEXT,
    pool: "shared",
    snapLimits: SNAP_LIMITS_OLD,
  },
  "subq-preview": {
    id: "subq-preview",
    kind: "savant",
    status: "shutdown",
    retiredOn: "2026-11-25",
    replacement: "subq-savant-1.4",
    endpoints: [],
    contextTokens: SAVANT_CONTEXT,
    pool: "shared",
  },
  "subq-1p2-medium": {
    id: "subq-1p2-medium",
    kind: "savant",
    status: "shutdown",
    retiredOn: "2026-11-25",
    replacement: "subq-savant-1.4",
    endpoints: [],
    contextTokens: SAVANT_CONTEXT,
    pool: "shared",
  },
};

/** Model info for any id; unknown ids get rules from their prefix and the shared pool. */
export function modelInfo(id: string): ModelInfo {
  const known = MODELS[id];
  if (known) return known;
  const isSnap = id.startsWith("subq-snap-");
  return isSnap
    ? { id, kind: "snap", status: "current", endpoints: ["decisions"], contextTokens: SNAP_CONTEXT, pool: "shared", snapLimits: SNAP_LIMITS_1_3 }
    : { id, kind: "savant", status: "current", endpoints: ["chat", "responses"], contextTokens: SAVANT_CONTEXT, suggestedMaxOutput: 128_000, efforts: SAVANT_EFFORTS, pool: "shared" };
}

export function isSnapModel(id: string): boolean {
  return modelInfo(id).kind === "snap";
}

export function isShutdownModel(id: string): boolean {
  return MODELS[id]?.status === "shutdown";
}

export interface ModelCheck {
  live: string[];
  unknown: string[];
  retiredStillListed: string[];
  missing: string[];
}

/** Compare a live GET /models id list with the bundled table. */
export function compareModels(liveIds: string[]): ModelCheck {
  const live = [...liveIds].sort();
  const unknown = live.filter((id) => !MODELS[id]);
  const retiredStillListed = live.filter((id) => {
    const s = MODELS[id]?.status;
    return s === "retired" || s === "shutdown";
  });
  const missing = Object.values(MODELS)
    .filter((m) => (m.status === "current" || m.status === "alias") && !live.includes(m.id))
    .map((m) => m.id);
  return { live, unknown, retiredStillListed, missing };
}
