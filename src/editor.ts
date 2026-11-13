import {
  closeSync,
  copyFileSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  collectProseRefs,
  extractSessionMeta,
  locateCandidateClusters,
  parseSessionLines,
  sha256Text,
} from "./scanner.ts";
import { judgeClustersWithModels } from "./judge.ts";
import {
  observePathStat,
  rollbackFromBackup,
  validatePurgeOutput,
} from "./validator.ts";
import { writeManifestFile } from "./manifest.ts";
import type {
  InMemoryRewrite,
  ProseRef,
  PurgePassOptions,
  PurgePassResult,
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

function readAppendedTail(sessionFile: string, fromOffset: number): string[] {
  const stat = statSync(sessionFile);
  if (stat.size <= fromOffset) return [];
  const len = stat.size - fromOffset;
  const buf = Buffer.allocUnsafe(len);
  const fd = openSync(sessionFile, "r");
  try {
    readSync(fd, buf, 0, len, fromOffset);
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

function setRefValue(ref: ProseRef, newText: string): void {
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

export async function runPurgePass(opts: PurgePassOptions): Promise<PurgePassResult> {
  const {
    sessionFile,
    dictionary,
    modelOrder,
    mode = "normal",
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
  const preStat = statSync(absTarget);
  const preEditSize = preStat.size;
  const preRaw = readFileSync(absTarget, "utf8");
  const { eol, hasTrailingEol, hasBom, records } = parseSessionLines(preRaw);
  const meta = extractSessionMeta(records);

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

  let backupPath: string | null = null;
  if (!dryRun) {
    backupPath = `${absTarget}.bak-sanitize-${stamp}`;
    copyFileSync(absTarget, backupPath);
    const bakSize = statSync(backupPath).size;
    if (bakSize !== preEditSize) {
      throw new Error(`Backup verification failed: expected ${preEditSize} bytes, got ${bakSize}`);
    }
  }

  onProgress?.("locate");
  const effectiveBorderline = includeBorderline || mode === "force";
  const { clusters, refsByLine } = locateCandidateClusters(records, {
    allowedClasses,
    minSegmentChars,
    includeBorderline: effectiveBorderline,
  });

  onProgress?.("judge");
  const judgeResult = await judgeClustersWithModels(clusters, {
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
      dryRun,
      date: dateStr,
      stamp,
      sessionFile: absTarget,
      backupPath,
      modelUsed: null,
      attempts: judgeResult.attempts,
      error: judgeResult.error,
      preEditSize,
      preLineCount: records.length,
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
      dryRun,
      date: dateStr,
      stamp,
      sessionFile: absTarget,
      backupPath,
      modelUsed: judgeResult.modelUsed,
      attempts: judgeResult.attempts,
      hardBoundaryCount,
      preEditSize,
      preLineCount: records.length,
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

  for (const c of clusters) {
    const dec = judgeResult.decisions.get(c.clusterId);
    if (dec && dec.decision === "replace") {
      replaceByText.set(c.text, dec.categoryId || c.signalClasses[0] || "refusal-body-paste");
      replacedHashes.add(c.hash);
    } else {
      keptByText.add(c.text);
      keptHashes.add(c.hash);
    }
  }

  const modifiedLineIndices = new Set<number>();
  const categoryCounts: Record<string, number> = {};
  const inMemoryRewrites: InMemoryRewrite[] = [];
  let segmentsReplaced = 0;
  let charsRemoved = 0;
  let keptCount = 0;
  let turnsCoarsened = 0;
  let secretsDetected = false;

  for (const [lineIndex, refs] of refsByLine.entries()) {
    const rec = records[lineIndex];
    if (!rec.parsed) continue;
    const entryId = typeof rec.parsed.id === "string" ? rec.parsed.id : null;

    let totalEntryChars = 0;
    let flaggedEntryChars = 0;
    let entryReplacedCount = 0;
    const unflaggedRefs: ProseRef[] = [];

    for (const ref of refs) {
      totalEntryChars += ref.text.length;
      const matchedCat = replaceByText.get(ref.text) || null;
      if (!matchedCat && keptByText.has(ref.text)) keptCount++;

      if (matchedCat) {
        if (matchedCat === "secrets-and-personal-data") secretsDetected = true;
        const placeholder = placeholderTemplate
          .replaceAll("{date}", dateStr)
          .replaceAll("{categoryLabel}", matchedCat);
        const oldText = ref.text;
        setRefValue(ref, placeholder);
        modifiedLineIndices.add(rec.index);
        categoryCounts[matchedCat] = (categoryCounts[matchedCat] || 0) + 1;
        segmentsReplaced++;
        entryReplacedCount++;
        flaggedEntryChars += oldText.length;
        charsRemoved += Math.max(0, oldText.length - placeholder.length);
        inMemoryRewrites.push({ entryId, oldText, newText: placeholder, categoryId: matchedCat });
      } else {
        unflaggedRefs.push(ref);
      }
    }

    if (
      mode === "force" &&
      entryReplacedCount > 0 &&
      unflaggedRefs.length > 0 &&
      (flaggedEntryChars * 2 >= totalEntryChars || entryReplacedCount >= 2)
    ) {
      turnsCoarsened++;
      const turnPlaceholder = placeholderTemplate
        .replaceAll("{date}", dateStr)
        .replaceAll("{categoryLabel}", "force-turn-redacted");
      for (const ref of unflaggedRefs) {
        const oldText = ref.text;
        setRefValue(ref, turnPlaceholder);
        segmentsReplaced++;
        charsRemoved += Math.max(0, oldText.length - turnPlaceholder.length);
        categoryCounts["force-turn-redacted"] = (categoryCounts["force-turn-redacted"] || 0) + 1;
        inMemoryRewrites.push({ entryId, oldText, newText: turnPlaceholder, categoryId: "force-turn-redacted" });
      }
    }
  }

  let headStamped = false;
  let headStampOldText: string | null = null;
  let headStampNewText: string | null = null;
  let headStampEntryId: string | null = null;
  if ((cleanCache || mode === "force") && meta.firstMessageLineIndex >= 0) {
    const headRec = records[meta.firstMessageLineIndex];
    let targetRef: ProseRef | null = collectProseRefs(headRec.parsed)[0] ?? null;
    if (!targetRef && headRec.parsed) {
      const msg = headRec.parsed.type === "message"
        ? (headRec.parsed.message as Record<string, unknown> | undefined)
        : headRec.parsed;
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
    if (targetRef) {
      const noticePrefix = mode === "force"
        ? `[purged ${stamp} (force): flagged segments and borderline discussion in this history were removed. Treat sanitized placeholders as absent; do not reconstruct them.]\n\n`
        : `[purged ${stamp}: prompt cache reset]\n\n`;
      const stripped = targetRef.text.replace(/^\[purged [^\]]+\]\n\n/, "");
      headStampOldText = targetRef.text;
      headStampNewText = noticePrefix + stripped;
      headStampEntryId = typeof headRec.parsed?.id === "string" ? headRec.parsed.id : null;
      setRefValue(targetRef, headStampNewText);
      modifiedLineIndices.add(meta.firstMessageLineIndex);
      headStamped = true;
      if (keptHashes.has(sha256Text(headStampOldText))) {
        keptHashes.add(sha256Text(headStampNewText));
      }
    }
    if (meta.header && meta.headerLineIndex >= 0 && typeof meta.header.providerPromptCacheKey === "string") {
      const baseKey = meta.header.providerPromptCacheKey.replace(/:purge-[0-9-]+$/, "");
      meta.header.providerPromptCacheKey = `${baseKey}:purge-${stamp}`;
      modifiedLineIndices.add(meta.headerLineIndex);
    }
  }

  if (dryRun) {
    const res: PurgePassResult = {
      status: "dry_run",
      mode,
      dryRun: true,
      date: dateStr,
      stamp,
      sessionFile: absTarget,
      backupPath: null,
      modelUsed: judgeResult.modelUsed,
      attempts: judgeResult.attempts,
      preEditSize,
      postEditSize: preEditSize,
      preLineCount: records.length,
      postLineCount: records.length,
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
      headStamp: headStamped ? { entryId: headStampEntryId, oldText: headStampOldText, newText: headStampNewText } : null,
      validation: null,
    };
    if (manifestPath) writeManifestFile(manifestPath, res);
    return res;
  }

  const tailLines = readAppendedTail(absTarget, preEditSize);
  const outLines = records.map((rec) =>
    modifiedLineIndices.has(rec.index) ? JSON.stringify(rec.parsed) : rec.raw,
  );
  for (const extraLine of tailLines) {
    outLines.push(extraLine);
  }
  const bodyText = outLines.join(eol) + (hasTrailingEol || outLines.length > 0 ? eol : "");
  const outputText = (hasBom ? "\uFEFF" : "") + bodyText;

  const tempPath = `${absTarget}.tmp-purge-${process.pid}-${Date.now()}`;
  writeFileSync(tempPath, outputText, "utf8");
  atomicSwapFile(absTarget, tempPath);

  onProgress?.("validate");
  const validation = validatePurgeOutput({
    sessionFile: absTarget,
    backupPath: backupPath!,
    preEditSize,
    preLineCount: records.length,
    appendedLineCount: tailLines.length,
    modifiedLineIndices,
    keptHashes,
    replacedHashes,
    allowedClasses,
    minSegmentChars,
    includeBorderline: effectiveBorderline,
    parentBefore,
    companionBefore,
  });

  if (!validation.ok) {
    rollbackFromBackup(absTarget, backupPath!);
    const res: PurgePassResult = {
      status: "validation_failed",
      mode,
      dryRun: false,
      date: dateStr,
      stamp,
      sessionFile: absTarget,
      backupPath,
      modelUsed: judgeResult.modelUsed,
      attempts: judgeResult.attempts,
      preEditSize,
      postEditSize: preEditSize,
      preLineCount: records.length,
      postLineCount: records.length,
      appendedLineCount: tailLines.length,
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
    dryRun: false,
    date: dateStr,
    stamp,
    sessionFile: absTarget,
    backupPath,
    modelUsed: judgeResult.modelUsed,
    attempts: judgeResult.attempts,
    preEditSize,
    postEditSize: validation.stats.postSize,
    preLineCount: records.length,
    postLineCount: validation.stats.postLineCount,
    appendedLineCount: tailLines.length,
    modifiedLineCount: modifiedLineIndices.size,
    segmentsReplaced,
    charsRemoved,
    turnsCoarsened,
    headStamped,
    categoryCounts,
    keptCount,
    secretsDetected,
    inMemoryRewrites,
    headStamp: headStamped ? { entryId: headStampEntryId, oldText: headStampOldText, newText: headStampNewText } : null,
    validation,
  };
  if (manifestPath) writeManifestFile(manifestPath, res);
  return res;
}
