export * from "./types.ts";

export {
  loadDictionary,
  loadModelPresets,
  inferVendor,
  classifyCrisisSignal,
  selectModelProfile,
  classMetaMap,
} from "./dictionary.ts";

export {
  parseSessionLines,
  forEachFileLineSync,
  scanSessionIndex,
  extractSessionMeta,
  splitSnapcompactBlocks,
  collectProseRefs,
  isHardBoundarySignal,
  findSignalMatchOffsets,
  matchSignalsForText,
  isDiscussOnlyHeuristic,
  locateCandidateClusters,
  locateCandidateClustersFromFile,
  sha256Text,
} from "./scanner.ts";

export {
  isFailoverError,
  buildExcerpt,
  buildJudgePromptPayload,
  parseJudgeJson,
  judgeClustersHeuristic,
  judgeClustersWithModels,
  createOpenAICompatCaller,
  createOmpCliCaller,
} from "./judge.ts";

export { runPurgePass } from "./editor.ts";

export {
  observePathStat,
  verifyObservationUnchanged,
  validatePurgeOutput,
  rollbackFromBackup,
} from "./validator.ts";

export { renderManifestMarkdown, writeManifestFile } from "./manifest.ts";

export {
  MAX_AUTO_PASSES,
  FINAL_FAILURE_NOTICE,
  buildLadderPassSpec,
  AutoLadderController,
} from "./auto-ladder.ts";
