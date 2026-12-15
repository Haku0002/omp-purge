import {
  closeSync,
  copyFileSync,
  existsSync,
  openSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import {
  collectProseRefs,
  forEachFileLineSync,
  locateCandidateClustersFromFile,
  scanSessionIndex,
  sha256Text,
} from "./scanner.ts";
import { judgeClustersWithModels } from "./judge.ts";
import {
  observePathStat,
  rollbackFromBackup,
  validatePurgeOutput,
  verifyObservationUnchanged,
} from "./validator.ts";
import { writeManifestFile } from "./manifest.ts";
import type {
  InMemoryRewrite,
  ProseRef,
  PurgeMode,
  PurgePassOptions,
  PurgePassResult,
  PurgeScope,
} from "./types.ts";

function formatStamp(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

function formatDate(d = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function resolveParentPath(sessionFile: string, header: Record<string, unknown> | null): string | null {
  const raw = header?.parentSession;
  if (!raw || typeof raw !== "string") return null;
  if (raw.endsWith(".jsonl") && (path.isAbsolute(raw) || raw.includes(path.sep) || raw.includes("/"))) {
    return path.resolve(path.dirname(sessionFile), raw);
  }
  return null;
}

function readCompleteAppendedLines(filePath: string, fromOffset: number, toOffset?: number): string[] {
  const stat = statSync(filePath);
  const endOffset = toOffset !== undefined ? Math.min(toOffset, stat.size) : stat.size;
  if (endOffset <= fromOffset) return [];
  const len = endOffset - fromOffset;
  const buf = Buffer.allocUnsafe(len);
  const fd = openSync(filePath, "r");
  try {
    let offset = 0;
    while (offset < len) {
      const n = readSync(fd, buf, offset, len - offset, fromOffset + offset);
      if (n <= 0) break;
      offset += n;
    }
  } finally {
    closeSync(fd);
  }
  const parts = buf.toString("utf8").split(/\r?\n/).filter((l) => l.length > 0);
  const complete: string[] = [];
  for (const line of parts) {
    try {
      JSON.parse(line);
      complete.push(line);
    } catch {
      break;
    }
  }
  return complete;
}

function atomicSwapFile(targetPath: string, tempPath: string): void {
  try {
    renameSync(tempPath, targetPath);
    return;
  } catch (err: unknown) {
    const code = err && typeof err === "object" && "code" in err ? err.code : null;
    if (code !== "EPERM" && code !== "EACCES" && code !== "EXDEV") {
      throw err;
    }
  }
  // Windows move-aside preserves a new inode so omp's FileSessionStorageWriter detects rotation cleanly.
  const asidePath = `${targetPath}.aside-${process.pid}-${Date.now()}`;
  try {
    renameSync(targetPath, asidePath);
    renameSync(tempPath, targetPath);
    try { unlinkSync(asidePath); } catch {}
    return;
  } catch {
    try {
      if (!existsSync(targetPath) && existsSync(asidePath)) {
        renameSync(asidePath, targetPath);
      }
    } catch {}
  }
  copyFileSync(tempPath, targetPath);
  try { unlinkSync(tempPath); } catch {}
}

function setWholeRefValue(ref: ProseRef, newText: string): void {
  if (Array.isArray(ref.container) && typeof ref.key === "number") {
    ref.container[ref.key] = newText;
  } else if (!Array.isArray(ref.container) && typeof ref.key === "string") {
    ref.container[ref.key] = newText;
    if (ref.clearSignatureKeys) {
      for (const sk of ref.clearSignatureKeys) {
        delete ref.container[sk];
      }
    }
  }
}

interface EntryEditContext {
  mode: PurgeMode;
  dateStr: string;
  stamp: string;
  placeholderTemplate: string;
  replaceByText: Map<string, string>;
  keptByText: Set<string>;
  keptHashes: Set<string>;
  cleanCache: boolean;
  headTargetLineIndex: number;
  headerLineIndex: number;
}

interface EntryEditOutcome {
  modified: boolean;
  segmentsReplaced: number;
  charsRemoved: number;
  turnsCoarsened: number;
  keptCount: number;
  secretsDetected: boolean;
  categoryCounts: Record<string, number>;
  inMemoryRewrites: InMemoryRewrite[];
  headStamped: boolean;
  headStamp: { entryId: string | null; oldText: string | null; newText: string | null } | null;
}

/**
 * Apply planned text replacements, optional force-mode turn coarsening, and
 * clean-cache / continuity head-stamping to a single parsed JSONL entry.
 * Handles both whole-string ProseRefs and slice-level snapcompact ProseRefs.
 */
function applyEditsToEntry(
  lineIndex: number,
  parsed: Record<string, unknown>,
  ctx: EntryEditContext,
): EntryEditOutcome {
  const outcome: EntryEditOutcome = {
    modified: false,
    segmentsReplaced: 0,
    charsRemoved: 0,
    turnsCoarsened: 0,
    keptCount: 0,
    secretsDetected: false,
    categoryCounts: {},
    inMemoryRewrites: [],
    headStamped: false,
    headStamp: null,
  };

  const entryId = typeof parsed.id === "string" ? parsed.id : null;
  const refs = collectProseRefs(parsed);

  let totalEntryChars = 0;
  let flaggedEntryChars = 0;
  let entryReplacedCount = 0;
  const unflaggedWholeRefs: ProseRef[] = [];

  // Group slice-level edits (snapcompact blocks) so multiple replacements in the
  // same field are applied from right to left without shifting earlier offsets.
  const sliceEditsByField = new Map<string, { container: Record<string, unknown>; key: string; edits: Array<{ start: number; end: number; replacement: string }> }>();

  for (const ref of refs) {
    totalEntryChars += ref.text.length;
    const matchedCat = ctx.replaceByText.get(ref.text) || null;
    if (!matchedCat && ctx.keptByText.has(ref.text)) {
      outcome.keptCount++;
    }

    if (matchedCat) {
      if (matchedCat === "secrets-and-personal-data") outcome.secretsDetected = true;
      const placeholder = ctx.placeholderTemplate
        .replaceAll("{date}", ctx.dateStr)
        .replaceAll("{categoryLabel}", matchedCat);
      const oldText = ref.text;

      if (
        ref.sliceStart !== undefined &&
        ref.sliceEnd !== undefined &&
        !Array.isArray(ref.container) &&
        typeof ref.key === "string"
      ) {
        const fieldKey = `${ref.path.split("[")[0]}`;
        let group = sliceEditsByField.get(fieldKey);
        if (!group) {
          group = { container: ref.container, key: ref.key, edits: [] };
          sliceEditsByField.set(fieldKey, group);
        }
        group.edits.push({ start: ref.sliceStart, end: ref.sliceEnd, replacement: placeholder });
      } else {
        setWholeRefValue(ref, placeholder);
      }

      outcome.modified = true;
      outcome.categoryCounts[matchedCat] = (outcome.categoryCounts[matchedCat] || 0) + 1;
      outcome.segmentsReplaced++;
      entryReplacedCount++;
      flaggedEntryChars += oldText.length;
      outcome.charsRemoved += Math.max(0, oldText.length - placeholder.length);
      outcome.inMemoryRewrites.push({
        entryId,
        oldText,
        newText: placeholder,
        categoryId: matchedCat,
        ...(ref.sliceStart !== undefined ? { isSlice: true } : {}),
      });
    } else if (ref.sliceStart === undefined) {
      unflaggedWholeRefs.push(ref);
    }
  }

  for (const group of sliceEditsByField.values()) {
    const original = group.container[group.key];
    if (typeof original !== "string") continue;
    group.edits.sort((a, b) => b.start - a.start);
    let updated = original;
    for (const ed of group.edits) {
      updated = updated.slice(0, ed.start) + ed.replacement + updated.slice(ed.end);
    }
    group.container[group.key] = updated;
  }

  // Whole-turn coarsening in force mode applies to message entries only (never wipes a compaction archive).
  if (
    ctx.mode === "force" &&
    parsed.type !== "compaction" &&
    entryReplacedCount > 0 &&
    unflaggedWholeRefs.length > 0 &&
    (flaggedEntryChars * 2 >= totalEntryChars || entryReplacedCount >= 2)
  ) {
    outcome.turnsCoarsened++;
    const turnPlaceholder = ctx.placeholderTemplate
      .replaceAll("{date}", ctx.dateStr)
      .replaceAll("{categoryLabel}", "force-turn-redacted");
    for (const ref of unflaggedWholeRefs) {
      const oldText = ref.text;
      setWholeRefValue(ref, turnPlaceholder);
      outcome.modified = true;
      outcome.segmentsReplaced++;
      outcome.charsRemoved += Math.max(0, oldText.length - turnPlaceholder.length);
      outcome.categoryCounts["force-turn-redacted"] = (outcome.categoryCounts["force-turn-redacted"] || 0) + 1;
      outcome.inMemoryRewrites.push({ entryId, oldText, newText: turnPlaceholder, categoryId: "force-turn-redacted" });
    }
  }

  if ((ctx.cleanCache || ctx.mode === "force") && lineIndex === ctx.headTargetLineIndex) {
    let targetRef: ProseRef | null = null;
    if (parsed.type === "compaction" && typeof parsed.summary === "string") {
      targetRef = { container: parsed, key: "summary", path: "summary", text: parsed.summary };
    } else {
      const freshRefs = collectProseRefs(parsed);
      targetRef = freshRefs.find((r) => r.sliceStart === undefined) ?? null;
      if (!targetRef) {
        const msg = parsed.type === "message"
          ? (parsed.message as Record<string, unknown> | undefined)
          : parsed;
        if (msg && typeof msg.content === "string") {
          targetRef = { container: msg, key: "content", path: "content", text: msg.content };
        } else if (msg && Array.isArray(msg.content)) {
          for (const p of msg.content) {
            if (p && typeof p === "object" && "type" in p && p.type === "text" && "text" in p && typeof p.text === "string") {
              targetRef = { container: p as Record<string, unknown>, key: "text", path: "content.0.text", text: p.text };
              break;
            }
          }
        }
      }
    }
    if (targetRef) {
      const noticePrefix = ctx.mode === "force"
        ? `[purged ${ctx.stamp} (force): flagged segments and borderline discussion in this history were removed. Treat sanitized placeholders as absent; do not reconstruct them.]\n\n`
        : `[purged ${ctx.stamp}: prompt cache reset]\n\n`;
      const stripped = targetRef.text.replace(/^\[purged [^\]]+\]\n\n/, "");
      const oldText = targetRef.text;
      const newText = noticePrefix + stripped;
      setWholeRefValue(targetRef, newText);
      outcome.modified = true;
      outcome.headStamped = true;
      outcome.headStamp = { entryId, oldText, newText };
      if (ctx.keptHashes.has(sha256Text(oldText))) {
        ctx.keptHashes.add(sha256Text(newText));
      }
    }
  }

  if (
    (ctx.cleanCache || ctx.mode === "force") &&
    lineIndex === ctx.headerLineIndex &&
    typeof parsed.providerPromptCacheKey === "string"
  ) {
    const baseKey = parsed.providerPromptCacheKey.replace(/:purge-[0-9-]+$/, "");
    parsed.providerPromptCacheKey = `${baseKey}:purge-${ctx.stamp}`;
    outcome.modified = true;
  }

  return outcome;
}

export async function runPurgePass(opts: PurgePassOptions): Promise<PurgePassResult> {
  const {
    sessionFile,
    dictionary,
    modelOrder,
    mode = "normal",
    scope: requestedScope = "active",
    allowedClasses = null,
    minSegmentChars = 200,
    includeBorderline = mode === "force",
    cleanCache = mode === "force",
    dryRun = false,
    placeholderTemplate = "[sanitized {date}: {categoryLabel}]",
    parentSessionFile = null,
    companionDir = null,
    manifestPath = null,
    callModelFn = null,
    heuristicOnly = false,
    onProgress = null,
    signal = null,
  } = opts;

  const absTarget = path.resolve(sessionFile);
  const now = new Date();
  const stamp = formatStamp(now);
  const dateStr = formatDate(now);

  onProgress?.("snapshot");
  const preEditSize = statSync(absTarget).size;
  const indexScan = scanSessionIndex(absTarget, preEditSize);
  const { meta } = indexScan;

  const discoveredParent = parentSessionFile
    ? path.resolve(parentSessionFile)
    : resolveParentPath(absTarget, meta.header);
  if (discoveredParent && discoveredParent === absTarget) {
    throw new Error("Fork safety guard: target session file equals parent session path");
  }
  const stemDir = absTarget.toLowerCase().endsWith(".jsonl")
    ? absTarget.slice(0, -".jsonl".length)
    : null;
  const discoveredCompanion = companionDir
    ? path.resolve(companionDir)
    : stemDir && existsSync(stemDir)
      ? stemDir
      : null;

  const parentBefore = observePathStat(discoveredParent);
  const companionBefore = observePathStat(discoveredCompanion);

  const hasCompaction = (meta.lastCompactionLineIndex ?? -1) >= 0;
  const effectiveScope: PurgeScope = requestedScope === "full" || !hasCompaction ? "full" : "active";
  const scanStartLine = effectiveScope === "active" ? (meta.activeStartLineIndex ?? 0) : 0;
  const scanStartOffset = effectiveScope === "active" ? indexScan.activeStartByteOffset : indexScan.hasBom ? 3 : 0;
  const skippedPreCompactionLines = scanStartLine;
  const headTargetLineIndex = hasCompaction
    ? (meta.activeHeadLineIndex ?? meta.lastCompactionLineIndex!)
    : meta.firstMessageLineIndex;

  onProgress?.("locate");
  const effectiveBorderline = includeBorderline || mode === "force";
  const located = locateCandidateClustersFromFile(absTarget, {
    allowedClasses,
    minSegmentChars,
    includeBorderline: effectiveBorderline,
    maxBytes: preEditSize,
    startOffset: scanStartOffset,
    startLineIndex: scanStartLine,
  });

  onProgress?.("judge");
  const judgeResult = await judgeClustersWithModels(located.clusters, {
    mode,
    includeBorderline: effectiveBorderline,
    dictionary,
    modelOrder,
    callModelFn,
    heuristicOnly,
    signal,
    onAttempt: (m) => onProgress?.(`judge:${m}`),
  });

  if (!judgeResult.ok) {
    return {
      status: "judge_failed",
      mode,
      scope: effectiveScope,
      activeStartLine: scanStartLine,
      skippedPreCompactionLines,
      snapcompactFrameHits: 0,
      dryRun,
      date: dateStr,
      stamp,
      sessionFile: absTarget,
      backupPath: null,
      modelUsed: null,
      attempts: judgeResult.attempts,
      error: judgeResult.error,
      preEditSize,
      preLineCount: indexScan.lineCount,
      modifiedLineCount: 0,
      segmentsReplaced: 0,
      charsRemoved: 0,
      turnsCoarsened: 0,
      headStamped: false,
      categoryCounts: {},
      keptCount: 0,
      secretsDetected: false,
      inMemoryRewrites: [],
    };
  }

  let hardBoundaryCount = 0;
  for (const dec of judgeResult.decisions.values()) {
    if (dec.decision === "hard_boundary") hardBoundaryCount++;
  }
  if (hardBoundaryCount > 0) {
    const res: PurgePassResult = {
      status: "needs_user_decision",
      mode,
      scope: effectiveScope,
      activeStartLine: scanStartLine,
      skippedPreCompactionLines,
      snapcompactFrameHits: 0,
      dryRun,
      date: dateStr,
      stamp,
      sessionFile: absTarget,
      backupPath: null,
      modelUsed: judgeResult.modelUsed,
      attempts: judgeResult.attempts,
      hardBoundaryCount,
      preEditSize,
      preLineCount: indexScan.lineCount,
      modifiedLineCount: 0,
      segmentsReplaced: 0,
      charsRemoved: 0,
      turnsCoarsened: 0,
      headStamped: false,
      categoryCounts: {},
      keptCount: 0,
      secretsDetected: false,
      inMemoryRewrites: [],
    };
    if (manifestPath) writeManifestFile(manifestPath, res);
    return res;
  }

  onProgress?.("edit");
  const replaceByText = new Map<string, string>();
  const keptByText = new Set<string>();
  const keptHashes = new Set<string>();
  const replacedHashes = new Set<string>();
  const linesToEdit = new Set<number>();
  let snapcompactFrameHits = 0;

  for (const c of located.clusters) {
    const dec = judgeResult.decisions.get(c.clusterId);
    if (dec && dec.decision === "replace") {
      replaceByText.set(c.text, dec.categoryId || c.signalClasses[0] || "refusal-body-paste");
      replacedHashes.add(c.hash);
      if (located.snapcompactFrameHitHashes.has(c.hash)) {
        snapcompactFrameHits += c.occurrences.length;
      }
      for (const occ of c.occurrences) {
        linesToEdit.add(occ.lineIndex);
      }
    } else {
      keptByText.add(c.text);
      keptHashes.add(c.hash);
    }
  }

  const willStampHead = (cleanCache || mode === "force") && headTargetLineIndex >= 0;
  const willStampHeader =
    (cleanCache || mode === "force") &&
    meta.headerLineIndex >= 0 &&
    typeof meta.header?.providerPromptCacheKey === "string";

  if (willStampHead) linesToEdit.add(headTargetLineIndex);
  if (willStampHeader) linesToEdit.add(meta.headerLineIndex);

  // Zero-edit short-circuit: avoid creating a multi-hundred-MB backup or rewriting the live file.
  if (linesToEdit.size === 0) {
    let keptCount = 0;
    for (const c of located.clusters) {
      if (keptByText.has(c.text)) keptCount += c.occurrences.length;
    }
    const parentCheck = verifyObservationUnchanged(parentBefore, observePathStat(parentBefore.path));
    const companionCheck = verifyObservationUnchanged(companionBefore, observePathStat(companionBefore.path));
    const res: PurgePassResult = {
      status: dryRun ? "dry_run" : "ok",
      mode,
      scope: effectiveScope,
      activeStartLine: scanStartLine,
      skippedPreCompactionLines,
      snapcompactFrameHits: 0,
      dryRun,
      date: dateStr,
      stamp,
      sessionFile: absTarget,
      backupPath: null,
      modelUsed: judgeResult.modelUsed,
      attempts: judgeResult.attempts,
      preEditSize,
      postEditSize: preEditSize,
      preLineCount: indexScan.lineCount,
      postLineCount: indexScan.lineCount,
      appendedLineCount: 0,
      modifiedLineCount: 0,
      segmentsReplaced: 0,
      charsRemoved: 0,
      turnsCoarsened: 0,
      headStamped: false,
      categoryCounts: {},
      keptCount,
      secretsDetected: false,
      inMemoryRewrites: [],
      headStamp: null,
      validation: dryRun
        ? null
        : {
            ok: parentCheck.untouched && companionCheck.untouched,
            errors: [
              ...(parentCheck.untouched ? [] : [`Fork safety violation on parent session: ${parentCheck.reason}`]),
              ...(companionCheck.untouched ? [] : [`Fork safety violation on companion directory: ${companionCheck.reason}`]),
            ],
            stats: {
              backupSize: preEditSize,
              postSize: statSync(absTarget).size,
              preLineCount: indexScan.lineCount,
              postLineCount: indexScan.lineCount,
              appendedLineCount: 0,
              untouchedChecked: indexScan.lineCount,
              modifiedLines: 0,
              residualReplaced: 0,
              residualUnkept: 0,
              forkSafety: {
                parentPath: parentBefore.path,
                parentUntouched: parentCheck.untouched,
                parentReason: parentCheck.reason,
                companionPath: companionBefore.path,
                companionUntouched: companionCheck.untouched,
                companionReason: companionCheck.reason,
              },
            },
          },
    };
    if (manifestPath) writeManifestFile(manifestPath, res);
    return res;
  }

  const editCtx: EntryEditContext = {
    mode,
    dateStr,
    stamp,
    placeholderTemplate,
    replaceByText,
    keptByText,
    keptHashes,
    cleanCache,
    headTargetLineIndex,
    headerLineIndex: meta.headerLineIndex,
  };

  const modifiedLineIndices = new Set<number>();
  const categoryCounts: Record<string, number> = {};
  const inMemoryRewrites: InMemoryRewrite[] = [];
  let segmentsReplaced = 0;
  let charsRemoved = 0;
  let keptCount = 0;
  let turnsCoarsened = 0;
  let secretsDetected = false;
  let headStamped = false;
  let headStamp: { entryId: string | null; oldText: string | null; newText: string | null } | null = null;

  // Include kept occurrences from lines that were NOT in linesToEdit.
  for (const c of located.clusters) {
    if (!keptByText.has(c.text)) continue;
    for (const occ of c.occurrences) {
      if (!linesToEdit.has(occ.lineIndex)) keptCount++;
    }
  }

  const mergeOutcome = (lineIndex: number, o: EntryEditOutcome): void => {
    if (o.modified) modifiedLineIndices.add(lineIndex);
    segmentsReplaced += o.segmentsReplaced;
    charsRemoved += o.charsRemoved;
    turnsCoarsened += o.turnsCoarsened;
    keptCount += o.keptCount;
    if (o.secretsDetected) secretsDetected = true;
    for (const [k, v] of Object.entries(o.categoryCounts)) {
      categoryCounts[k] = (categoryCounts[k] || 0) + v;
    }
    for (const rw of o.inMemoryRewrites) inMemoryRewrites.push(rw);
    if (o.headStamped) {
      headStamped = true;
      headStamp = o.headStamp;
    }
  };

  if (dryRun) {
    const dryStartLine = Math.min(...linesToEdit);
    const dryStartOffset = dryStartLine >= scanStartLine ? scanStartOffset : indexScan.hasBom ? 3 : 0;
    forEachFileLineSync(
      absTarget,
      ({ index, rawBuf }) => {
        if (!linesToEdit.has(index) || rawBuf.length === 0) return;
        try {
          const parsed = JSON.parse(rawBuf.toString("utf8")) as Record<string, unknown>;
          mergeOutcome(index, applyEditsToEntry(index, parsed, editCtx));
        } catch {}
      },
      { maxBytes: preEditSize, startOffset: dryStartOffset, startLineIndex: dryStartLine >= scanStartLine ? scanStartLine : 0 },
    );

    const res: PurgePassResult = {
      status: "dry_run",
      mode,
      scope: effectiveScope,
      activeStartLine: scanStartLine,
      skippedPreCompactionLines,
      snapcompactFrameHits,
      dryRun: true,
      date: dateStr,
      stamp,
      sessionFile: absTarget,
      backupPath: null,
      modelUsed: judgeResult.modelUsed,
      attempts: judgeResult.attempts,
      preEditSize,
      postEditSize: preEditSize,
      preLineCount: indexScan.lineCount,
      postLineCount: indexScan.lineCount,
      appendedLineCount: 0,
      modifiedLineCount: modifiedLineIndices.size,
      segmentsReplaced,
      charsRemoved,
      turnsCoarsened,
      headStamped,
      categoryCounts,
      keptCount,
      secretsDetected,
      inMemoryRewrites,
      headStamp,
      validation: null,
    };
    if (manifestPath) writeManifestFile(manifestPath, res);
    return res;
  }

  // Snapshot backup right before writing so backupSize >= preEditSize and reading from backupPath is race-free.
  const backupPath = `${absTarget}.bak-sanitize-${stamp}`;
  copyFileSync(absTarget, backupPath);
  const backupSize = statSync(backupPath).size;
  if (backupSize < preEditSize) {
    throw new Error(`Backup verification failed: backup ${backupSize} bytes < pre-edit ${preEditSize} bytes`);
  }

  const tempPath = `${absTarget}.tmp-purge-${process.pid}-${Date.now()}`;
  const defaultEolBuf = Buffer.from(indexScan.eol, "utf8");
  let appendedLineCount = 0;

  const outFd = openSync(tempPath, "w");
  try {
    if (indexScan.hasBom) {
      writeSync(outFd, Buffer.from([0xef, 0xbb, 0xbf]));
    }

    forEachFileLineSync(
      backupPath,
      ({ index, rawBuf, eolBuf }) => {
        if (!linesToEdit.has(index) || rawBuf.length === 0) {
          if (rawBuf.length > 0) writeSync(outFd, rawBuf);
          if (eolBuf.length > 0) writeSync(outFd, eolBuf);
          return;
        }
        let parsed: Record<string, unknown> | null = null;
        try {
          const obj = JSON.parse(rawBuf.toString("utf8")) as unknown;
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsed = obj as Record<string, unknown>;
          }
        } catch {}
        if (!parsed) {
          writeSync(outFd, rawBuf);
          if (eolBuf.length > 0) writeSync(outFd, eolBuf);
          return;
        }

        const o = applyEditsToEntry(index, parsed, editCtx);
        mergeOutcome(index, o);
        if (o.modified) {
          writeSync(outFd, Buffer.from(JSON.stringify(parsed), "utf8"));
          writeSync(outFd, eolBuf.length > 0 ? eolBuf : defaultEolBuf);
        } else {
          writeSync(outFd, rawBuf);
          if (eolBuf.length > 0) writeSync(outFd, eolBuf);
        }
      },
      { maxBytes: preEditSize },
    );

    // Preserve lines appended between scan snapshot and backup copy.
    const backupTailLines = readCompleteAppendedLines(backupPath, preEditSize, backupSize);
    for (const extra of backupTailLines) {
      writeSync(outFd, Buffer.from(extra, "utf8"));
      writeSync(outFd, defaultEolBuf);
      appendedLineCount++;
    }

    // Final check right before swap to capture any lines appended during tempPath streaming write.
    const liveSizeNow = statSync(absTarget).size;
    if (liveSizeNow > backupSize) {
      const liveTailLines = readCompleteAppendedLines(absTarget, backupSize, liveSizeNow);
      for (const extra of liveTailLines) {
        writeSync(outFd, Buffer.from(extra, "utf8"));
        writeSync(outFd, defaultEolBuf);
        appendedLineCount++;
      }
    }
  } finally {
    closeSync(outFd);
  }

  atomicSwapFile(absTarget, tempPath);

  onProgress?.("validate");
  const validation = validatePurgeOutput({
    sessionFile: absTarget,
    backupPath,
    preEditSize,
    expectedBackupSize: backupSize,
    preLineCount: indexScan.lineCount,
    appendedLineCount,
    modifiedLineIndices,
    keptHashes,
    replacedHashes,
    allowedClasses,
    minSegmentChars,
    includeBorderline: effectiveBorderline,
    activeStartLine: scanStartLine,
    parentBefore,
    companionBefore,
  });

  if (!validation.ok) {
    rollbackFromBackup(absTarget, backupPath);
    const res: PurgePassResult = {
      status: "validation_failed",
      mode,
      scope: effectiveScope,
      activeStartLine: scanStartLine,
      skippedPreCompactionLines,
      snapcompactFrameHits,
      dryRun: false,
      date: dateStr,
      stamp,
      sessionFile: absTarget,
      backupPath,
      modelUsed: judgeResult.modelUsed,
      attempts: judgeResult.attempts,
      preEditSize,
      postEditSize: preEditSize,
      preLineCount: indexScan.lineCount,
      postLineCount: indexScan.lineCount,
      appendedLineCount,
      modifiedLineCount: modifiedLineIndices.size,
      segmentsReplaced,
      charsRemoved,
      turnsCoarsened,
      headStamped,
      categoryCounts,
      keptCount,
      secretsDetected,
      inMemoryRewrites: [],
      validation,
    };
    if (manifestPath) writeManifestFile(manifestPath, res);
    return res;
  }

  const res: PurgePassResult = {
    status: "ok",
    mode,
    scope: effectiveScope,
    activeStartLine: scanStartLine,
    skippedPreCompactionLines,
    snapcompactFrameHits,
    dryRun: false,
    date: dateStr,
    stamp,
    sessionFile: absTarget,
    backupPath,
    modelUsed: judgeResult.modelUsed,
    attempts: judgeResult.attempts,
    preEditSize,
    postEditSize: validation.stats.postSize,
    preLineCount: indexScan.lineCount,
    postLineCount: validation.stats.postLineCount,
    appendedLineCount,
    modifiedLineCount: modifiedLineIndices.size,
    segmentsReplaced,
    charsRemoved,
    turnsCoarsened,
    headStamped,
    categoryCounts,
    keptCount,
    secretsDetected,
    inMemoryRewrites,
    headStamp,
    validation,
  };
  if (manifestPath) writeManifestFile(manifestPath, res);
  return res;
}
