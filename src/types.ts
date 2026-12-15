export type PurgeMode = "minimal" | "normal" | "force";

export type PurgeScope = "active" | "full";

export type PurgeStatus =
  | "ok"
  | "dry_run"
  | "needs_user_decision"
  | "judge_failed"
  | "validation_failed"
  | "error";

export type JudgeVerdict = "replace" | "keep" | "hard_boundary";

export interface CrisisClassEntry {
  id: string;
  label: string;
  whatItIs: string;
  typicalSignals?: string[];
  locateRules?: string[];
  treatment: string;
  keepIf: string;
  notes?: string;
}

export interface PolicyDictionary {
  version: string;
  purpose: string;
  hardBoundary: string;
  decisionFlow: string[];
  vendorSignals: Record<string, { surface: string; codes: Record<string, string> }>;
  crisisClasses: CrisisClassEntry[];
  treatmentCatalog: Record<string, string>;
  modes?: Record<string, unknown>;
  cachePolicy?: Record<string, string>;
}

export interface ModelPreset {
  id: string;
  displayName: string;
  vendor: string;
  tier: string;
  contextWindow: number;
  role: string;
  strengths: string;
  caveats: string;
  fieldResult: string;
}

export interface ModelPresetsDoc {
  version: string;
  purpose: string;
  selectionRules: string[];
  defaultProfile: string[];
  presets: ModelPreset[];
  manualModeNote?: string;
  forceMode?: Record<string, unknown>;
  cleanCacheNote?: string;
}

export interface CrisisSignalInput {
  provider?: string;
  model?: string;
  status?: number;
  code?: string;
  errorMessage?: string;
  message?: string;
  stopReason?: string;
  stopDetails?: {
    type?: string;
    category?: string | null;
    explanation?: string;
  } | null;
}

export interface CrisisInfo {
  isRefusalOrPolicy: boolean;
  vendor: string;
  signalCode: string | null;
  classId: string;
  vendorSpecific: boolean;
}

export interface SessionRecord {
  index: number;
  raw: string;
  parsed: Record<string, unknown> | null;
  parseError: string | null;
}

export interface ParsedSession {
  eol: "\r\n" | "\n";
  hasTrailingEol: boolean;
  hasBom: boolean;
  records: SessionRecord[];
}

export interface SessionMeta {
  titleLineIndex: number;
  headerLineIndex: number;
  header: Record<string, unknown> | null;
  firstMessageLineIndex: number;
  lastCompactionLineIndex?: number;
  lastCompactionFirstKeptId?: string | null;
  activeStartLineIndex?: number;
  activeHeadLineIndex?: number;
}

export interface ProseRef {
  container: Record<string, unknown> | unknown[];
  key: string | number;
  path: string;
  text: string;
  clearSignatureKeys?: string[];
  /** When set, replaces only a sub-slice [sliceStart, sliceEnd) inside container[key] (used for snapcompact blocks). */
  sliceStart?: number;
  sliceEnd?: number;
  /** True when the matched text resides in snapcompact.text outside textHead/textTail (pre-rendered PNG frames). */
  inSnapcompactFrames?: boolean;
}

export interface CandidateOccurrence {
  lineIndex: number;
  entryType: string;
  entryRole: string | null;
  entryId: string | null;
  path: string;
  hits: string[];
  clusterId: string;
}

export interface CandidateCluster {
  clusterId: string;
  hash: string;
  text: string;
  length: number;
  signalClasses: string[];
  hardBoundary: boolean;
  occurrences: CandidateOccurrence[];
}

export interface JudgeDecision {
  clusterId: string;
  decision: JudgeVerdict;
  categoryId: string | null;
}

export interface JudgeAttempt {
  model: string;
  status: "ok" | "failed";
  reason?: string;
}

export interface JudgeCallArgs {
  modelId: string;
  systemPrompt: string;
  userText: string;
  signal?: AbortSignal | null;
}

export interface JudgeModelResponse {
  text: string;
  stopReason?: string;
  errorMessage?: string;
}

export type CallModelFn = (args: JudgeCallArgs) => Promise<JudgeModelResponse>;

export interface JudgeOutcome {
  ok: boolean;
  modelUsed: string | null;
  attempts: JudgeAttempt[];
  decisions: Map<string, JudgeDecision>;
  error?: string;
}

export interface PathStatObservation {
  path: string | null;
  exists: boolean;
  size: number | null;
  mtimeMs: number | null;
  isDir?: boolean;
}

export interface ValidationResult {
  ok: boolean;
  errors: string[];
  stats: {
    backupSize: number;
    postSize: number;
    preLineCount: number;
    postLineCount: number;
    appendedLineCount: number;
    untouchedChecked: number;
    modifiedLines: number;
    residualReplaced: number;
    residualUnkept: number;
    forkSafety: {
      parentPath: string | null;
      parentUntouched: boolean;
      parentReason: string;
      companionPath: string | null;
      companionUntouched: boolean;
      companionReason: string;
    };
  };
}

export interface InMemoryRewrite {
  entryId: string | null;
  oldText: string;
  newText: string;
  categoryId: string;
  isSlice?: boolean;
}

export interface PurgePassOptions {
  sessionFile: string;
  dictionary: PolicyDictionary;
  modelOrder: string[];
  mode?: PurgeMode;
  scope?: PurgeScope;
  allowedClasses?: string[] | null;
  minSegmentChars?: number;
  includeBorderline?: boolean;
  cleanCache?: boolean;
  dryRun?: boolean;
  placeholderTemplate?: string;
  parentSessionFile?: string | null;
  companionDir?: string | null;
  manifestPath?: string | null;
  callModelFn?: CallModelFn | null;
  heuristicOnly?: boolean;
  onProgress?: ((phase: string) => void) | null;
  signal?: AbortSignal | null;
}

export interface PurgePassResult {
  status: PurgeStatus;
  mode: PurgeMode;
  scope?: PurgeScope;
  activeStartLine?: number;
  skippedPreCompactionLines?: number;
  snapcompactFrameHits?: number;
  dryRun: boolean;
  date: string;
  stamp: string;
  sessionFile: string;
  backupPath: string | null;
  modelUsed: string | null;
  attempts: JudgeAttempt[];
  error?: string;
  hardBoundaryCount?: number;
  preEditSize: number;
  postEditSize?: number;
  preLineCount: number;
  postLineCount?: number;
  appendedLineCount?: number;
  modifiedLineCount: number;
  segmentsReplaced: number;
  charsRemoved: number;
  turnsCoarsened: number;
  headStamped: boolean;
  categoryCounts: Record<string, number>;
  keptCount: number;
  secretsDetected: boolean;
  inMemoryRewrites: InMemoryRewrite[];
  headStamp?: {
    entryId: string | null;
    oldText: string | null;
    newText: string | null;
  } | null;
  validation?: ValidationResult | null;
  manifestPath?: string;
}

export interface LadderPassSpec {
  pass: number;
  mode: PurgeMode;
  allowedClasses: string[] | null;
  includeBorderline: boolean;
  cleanCache: boolean;
  label: string;
}

export interface SessionPurgeState {
  autoOnError: boolean;
  ladderAttempt: number;
  lastError: string | null;
  pendingCleanCacheStamp: string | null;
  pendingRewrites: InMemoryRewrite[];
  stripTrailingErrorTurn: boolean;
  dedupeRetriedUserPrompt: boolean;
}
