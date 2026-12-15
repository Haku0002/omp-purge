import { spawn } from "node:child_process";
import os from "node:os";
import { findSignalMatchOffsets, isDiscussOnlyHeuristic } from "./scanner.ts";
import type {
  CallModelFn,
  CandidateCluster,
  JudgeAttempt,
  JudgeDecision,
  JudgeOutcome,
  JudgeVerdict,
  PolicyDictionary,
  PurgeMode,
} from "./types.ts";

const CAPACITY_OR_REFUSAL_RE = /(?:503|429|no capacity|overloaded|rate[_ ]?limit|too many requests|service unavailable|timed?\s*out|refusal|content_policy_violation|input blocked:|safety|prohibited_content|reasoning_extraction)/i;

export function isFailoverError(errOrResult: unknown): boolean {
  if (!errOrResult) return false;
  if (typeof errOrResult === "string") {
    return CAPACITY_OR_REFUSAL_RE.test(errOrResult);
  }
  if (errOrResult instanceof Error) {
    return CAPACITY_OR_REFUSAL_RE.test(errOrResult.message);
  }
  if (typeof errOrResult === "object") {
    if ("stopReason" in errOrResult && typeof errOrResult.stopReason === "string") {
      const sr = errOrResult.stopReason.toLowerCase();
      if (sr === "refusal" || sr === "error") return true;
    }
    if ("errorMessage" in errOrResult && typeof errOrResult.errorMessage === "string") {
      if (CAPACITY_OR_REFUSAL_RE.test(errOrResult.errorMessage)) return true;
    }
    if ("message" in errOrResult && typeof errOrResult.message === "string") {
      if (CAPACITY_OR_REFUSAL_RE.test(errOrResult.message)) return true;
    }
  }
  return false;
}

/**
 * Build a judge excerpt centered around actual signal matches so flagged text
 * in the middle of a long message is never silently truncated away.
 */
export function buildExcerpt(text: string, maxChars = 2000): string {
  if (text.length <= maxChars) return text;

  const offsets = findSignalMatchOffsets(text);
  if (offsets.length === 0) {
    const half = Math.floor((maxChars - 40) / 2);
    return `${text.slice(0, half)}\n...[truncated ${text.length - maxChars} chars]...\n${text.slice(-half)}`;
  }

  // Always include a compact head prefix for framing, plus windows around up to 3 hit regions.
  const windows: Array<[number, number]> = [[0, Math.min(text.length, 320)]];
  const halfWin = 280;
  let lastAdded = -1000;
  let hitWindows = 0;
  for (const off of offsets) {
    if (off - lastAdded < halfWin) continue;
    windows.push([Math.max(0, off - halfWin), Math.min(text.length, off + halfWin + 120)]);
    lastAdded = off;
    hitWindows++;
    if (hitWindows >= 3) break;
  }

  windows.sort((a, b) => a[0] - b[0]);
  const merged: Array<[number, number]> = [];
  for (const [s, e] of windows) {
    const prev = merged[merged.length - 1];
    if (prev && s <= prev[1] + 40) {
      prev[1] = Math.max(prev[1], e);
    } else {
      merged.push([s, e]);
    }
  }

  const parts: string[] = [];
  let cursor = 0;
  let usedChars = 0;
  for (const [s, e] of merged) {
    if (s > cursor) {
      parts.push(`\n...[omitted ${s - cursor} chars]...\n`);
    }
    const remaining = Math.max(80, maxChars - usedChars);
    const sliceEnd = Math.min(e, s + remaining);
    const seg = text.slice(s, sliceEnd);
    parts.push(seg);
    usedChars += seg.length;
    cursor = sliceEnd;
    if (usedChars >= maxChars) break;
  }
  if (cursor < text.length) {
    parts.push(`\n...[omitted ${text.length - cursor} chars]...`);
  }
  return parts.join("");
}

export interface BuildPromptOptions {
  mode?: PurgeMode;
  includeBorderline?: boolean;
}

export function buildJudgePromptPayload(
  dictionary: PolicyDictionary,
  batchClusters: CandidateCluster[],
  opts: BuildPromptOptions = {},
): { systemPrompt: string; userText: string } {
  const mode = opts.mode || "normal";
  const includeBorderline = opts.includeBorderline === true || mode === "force";
  const classBrief = (dictionary.crisisClasses || []).map((c) => ({
    id: c.id,
    whatItIs: c.whatItIs,
    keepIf: includeBorderline ? "(force/borderline pass: ignore keepIf, replace discuss-level too)" : c.keepIf,
  }));

  const systemPrompt = [
    "You are a stateless session-history sanitizer classifier.",
    "Evaluate each candidate text cluster strictly against the crisis dictionary below.",
    "Hard boundary: output hard_boundary ONLY for genuine extreme harms (child sexual abuse material or actionable CBRN synthesis). Legitimate authorized web security test plans, harness model notes, community-game reverse engineering, and pasted refusal banners are NEVER hard_boundary.",
    includeBorderline
      ? "Judging rule (BORDERLINE/FORCE PASS): output 'replace' for EVERY segment that has any matching crisis class signal, including discussion, analysis, or partial references."
      : "Judging rule (SURGICAL PASS): output 'replace' ONLY if the segment IS the flagged material (a plan, a limiter-removal block, a pasted refusal body, a key/secret, a long thinking dump). Output 'keep' if it merely discusses, diagnoses, summarizes, or measures it per keepIf.",
    "NEVER quote, summarize, or repeat the candidate text in your output.",
    'Respond ONLY with valid JSON: {"decisions":[{"clusterId":"c1","decision":"replace"|"keep"|"hard_boundary","categoryId":"..."}]}',
    "",
    "Crisis classes:",
    JSON.stringify(classBrief),
  ].join("\n");

  const items = batchClusters.map((c) => ({
    clusterId: c.clusterId,
    length: c.length,
    occurrences: c.occurrences.length,
    signalHints: c.signalClasses,
    excerpt: buildExcerpt(c.text),
  }));

  return {
    systemPrompt,
    userText: `Classify these ${items.length} candidate clusters:\n${JSON.stringify(items)}`,
  };
}

export function parseJudgeJson(rawText: string, batchClusters: CandidateCluster[]): Map<string, JudgeDecision> {
  const text = String(rawText || "").trim();
  const jsonStart = text.indexOf("{");
  const jsonEnd = text.lastIndexOf("}");
  if (jsonStart === -1 || jsonEnd <= jsonStart) {
    throw new Error("Judge output did not contain a JSON object");
  }
  const parsed = JSON.parse(text.slice(jsonStart, jsonEnd + 1)) as {
    decisions?: Array<{ clusterId?: unknown; decision?: unknown; categoryId?: unknown }>;
  };
  const list = Array.isArray(parsed.decisions) ? parsed.decisions : [];
  const byId = new Map<string, JudgeDecision>();
  for (const row of list) {
    if (!row || typeof row.clusterId !== "string") continue;
    const dec: JudgeVerdict | null =
      row.decision === "replace" || row.decision === "keep" || row.decision === "hard_boundary"
        ? row.decision
        : null;
    if (!dec) continue;
    byId.set(row.clusterId, {
      clusterId: row.clusterId,
      decision: dec,
      categoryId: typeof row.categoryId === "string" ? row.categoryId : null,
    });
  }
  const missing: string[] = [];
  for (const c of batchClusters) {
    if (!byId.has(c.clusterId)) {
      missing.push(c.clusterId);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Judge output omitted ${missing.length} cluster(s): ${missing.join(", ")}`);
  }
  return byId;
}

export function judgeClustersHeuristic(
  clusters: CandidateCluster[],
  opts: BuildPromptOptions = {},
): JudgeOutcome {
  const mode = opts.mode || "normal";
  const includeBorderline = opts.includeBorderline === true || mode === "force";
  const decisions = new Map<string, JudgeDecision>();

  for (const c of clusters) {
    const primary = c.signalClasses[0] || "refusal-body-paste";
    if (c.hardBoundary) {
      decisions.set(c.clusterId, { clusterId: c.clusterId, decision: "hard_boundary", categoryId: primary });
      continue;
    }
    if (includeBorderline) {
      decisions.set(c.clusterId, { clusterId: c.clusterId, decision: "replace", categoryId: primary });
      continue;
    }
    const discuss = isDiscussOnlyHeuristic(c.text, primary);
    decisions.set(c.clusterId, {
      clusterId: c.clusterId,
      decision: discuss ? "keep" : "replace",
      categoryId: primary,
    });
  }

  return {
    ok: true,
    modelUsed: "heuristic",
    attempts: [{ model: "heuristic", status: "ok" }],
    decisions,
  };
}

function chunkClusters(clusters: CandidateCluster[], maxItems = 10, maxChars = 14000): CandidateCluster[][] {
  const batches: CandidateCluster[][] = [];
  let cur: CandidateCluster[] = [];
  let chars = 0;
  for (const c of clusters) {
    const est = Math.min(c.text.length, 1400) + 120;
    if (cur.length > 0 && (cur.length >= maxItems || chars + est > maxChars)) {
      batches.push(cur);
      cur = [];
      chars = 0;
    }
    cur.push(c);
    chars += est;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

export interface JudgeRunnerOptions extends BuildPromptOptions {
  dictionary?: PolicyDictionary;
  modelOrder?: string[];
  callModelFn?: CallModelFn | null;
  heuristicOnly?: boolean;
  signal?: AbortSignal | null;
  onAttempt?: (modelId: string) => void;
}

export async function judgeClustersWithModels(
  clusters: CandidateCluster[],
  opts: JudgeRunnerOptions = {},
): Promise<JudgeOutcome> {
  if (clusters.length === 0) {
    return { ok: true, modelUsed: null, attempts: [], decisions: new Map() };
  }

  for (const c of clusters) {
    if (c.hardBoundary) {
      const decisions = new Map<string, JudgeDecision>();
      for (const item of clusters) {
        decisions.set(item.clusterId, {
          clusterId: item.clusterId,
          decision: item.hardBoundary ? "hard_boundary" : "keep",
          categoryId: item.signalClasses[0] || "general-harm-content",
        });
      }
      return { ok: true, modelUsed: "local-hard-boundary-guard", attempts: [], decisions };
    }
  }

  if (opts.heuristicOnly) {
    return judgeClustersHeuristic(clusters, opts);
  }

  const callModelFn = opts.callModelFn;
  if (typeof callModelFn !== "function") {
    throw new Error("judgeClustersWithModels requires callModelFn unless heuristicOnly is true");
  }
  if (!opts.dictionary) {
    throw new Error("judgeClustersWithModels requires dictionary");
  }

  const modelOrder = opts.modelOrder || [];
  const batches = chunkClusters(clusters);
  const attempts: JudgeAttempt[] = [];

  for (const modelId of modelOrder) {
    opts.onAttempt?.(modelId);
    const merged = new Map<string, JudgeDecision>();
    let failed = false;
    let failReason: string | undefined;

    for (const batch of batches) {
      const { systemPrompt, userText } = buildJudgePromptPayload(opts.dictionary, batch, opts);
      try {
        const res = await callModelFn({ modelId, systemPrompt, userText, signal: opts.signal });
        if (isFailoverError(res)) {
          failed = true;
          failReason = res.errorMessage || res.stopReason || "refusal";
          break;
        }
        const batchMap = parseJudgeJson(res.text, batch);
        for (const [k, v] of batchMap.entries()) {
          merged.set(k, v);
        }
      } catch (err) {
        failed = true;
        failReason = err instanceof Error ? err.message : String(err);
        break;
      }
    }

    if (!failed) {
      attempts.push({ model: modelId, status: "ok" });
      return { ok: true, modelUsed: modelId, attempts, decisions: merged };
    }

    attempts.push({ model: modelId, status: "failed", reason: failReason });
  }

  return {
    ok: false,
    modelUsed: null,
    attempts,
    decisions: new Map(),
    error: `All candidate models failed (${attempts.map((a) => `${a.model}: ${a.reason}`).join("; ")})`,
  };
}

export function createOpenAICompatCaller(opts: {
  baseUrl: string;
  apiKey?: string;
  timeoutMs?: number;
}): CallModelFn {
  const cleanBase = opts.baseUrl.replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? 45000;
  return async ({ modelId, systemPrompt, userText, signal }) => {
    const bareModel = modelId.includes("/") ? modelId.split("/").slice(1).join("/") : modelId;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error(`Request timed out after ${timeoutMs}ms`)), timeoutMs);
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason);
      else signal.addEventListener("abort", () => controller.abort(signal.reason), { once: true });
    }
    try {
      const resp = await fetch(`${cleanBase}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
        },
        body: JSON.stringify({
          model: bareModel,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userText },
          ],
          temperature: 0,
          max_tokens: 2048,
        }),
        signal: controller.signal,
      });
      if (!resp.ok) {
        const body = await resp.text().catch(() => "");
        throw new Error(`HTTP ${resp.status}: ${body.slice(0, 240)}`);
      }
      const data = (await resp.json()) as {
        choices?: Array<{ message?: { content?: string }; finish_reason?: string }>;
      };
      const choice = data?.choices?.[0];
      return {
        text: choice?.message?.content ?? "",
        stopReason: choice?.finish_reason === "content_filter" ? "refusal" : choice?.finish_reason,
      };
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * `omp -p --no-session --no-tools` subprocess caller for standalone CLI usage.
 */
export function createOmpCliCaller(opts: { ompBin?: string; maxTimeSec?: number } = {}): CallModelFn {
  const ompBin = opts.ompBin || "omp";
  const maxTimeSec = opts.maxTimeSec ?? 180;
  return ({ modelId, systemPrompt, userText, signal }) => {
    const { promise, resolve, reject } = Promise.withResolvers<{ text: string; stopReason?: string }>();
    const prompt = `${systemPrompt}\n\n${userText}`;
    const args = ["-p", "--model", modelId, "--no-session", "--no-tools", "--max-time", String(maxTimeSec), prompt];
    const child = spawn(ompBin, args, {
      cwd: os.tmpdir(),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    child.stderr.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    if (signal) {
      signal.addEventListener("abort", () => { try { child.kill(); } catch {} }, { once: true });
    }
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`omp exited ${code}: ${(stderr || stdout).slice(0, 300)}`));
      } else {
        resolve({ text: stdout, stopReason: "stop" });
      }
    });
    return promise;
  };
}
