import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  HostModel,
} from "@oh-my-pi/pi-coding-agent";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AutoLadderController,
  FINAL_FAILURE_NOTICE,
  classifyCrisisSignal,
  loadDictionary,
  loadModelPresets,
  renderManifestMarkdown,
  runPurgePass,
  selectModelProfile,
} from "./index.ts";
import type {
  CallModelFn,
  CrisisInfo,
  InMemoryRewrite,
  LadderSessionSlot,
  ModelPresetsDoc,
  PolicyDictionary,
  PurgeMode,
  PurgePassResult,
  PurgeScope,
  SessionPurgeState,
} from "./types.ts";

export const FORCE_PURGE_WARNING = [
  "Force purge replaces EVERYTHING with a flagged-class signal,",
  "including borderline discussion, and coarsens dominated turns.",
  "This can delete real work, distort the conversation's prompts,",
  "and leave the model unsure what happened.",
  "The next request will be a full cold-cache request, so token cost spikes once.",
  "A byte-identical backup is kept. Continue only if normal purge did not stop the refusals.",
].join(" ");

export type ParsedPurgeCommand =
  | {
      kind: "run";
      mode: PurgeMode;
      scope?: PurgeScope;
      selection: "auto-profile" | "manual-picker" | "pinned";
      dryRun: boolean;
      cleanCache: boolean;
      categories: string[] | null;
      pinnedModel: string | null;
    }
  | { kind: "toggle_auto"; value: "toggle" | "on" | "off" }
  | { kind: "error"; message: string };

export interface ExtensionRuntimeDeps {
  dictionary?: PolicyDictionary;
  presets?: ModelPresetsDoc;
  agentDir?: string;
  configFile?: string;
  stateFile?: string;
  manifestsDir?: string;
  heuristicOnly?: boolean;
  callModelFn?: CallModelFn;
  completeSimple?: (
    model: unknown,
    context: { systemPrompt?: string; messages: Array<{ role: string; content: unknown; timestamp: number }> },
    options?: {
      apiKey?: string;
      headers?: Record<string, string>;
      maxTokens?: number;
      forceReasoningOff?: boolean;
      signal?: AbortSignal | null;
    },
  ) => Promise<Record<string, unknown>>;
}

interface PersistedStateFile {
  sessions: Record<string, SessionPurgeState>;
}

interface UserPurgeConfig {
  modelProfile?: string[];
  presets?: ModelPresetsDoc["presets"];
  placeholderTemplate?: string;
  minSegmentChars?: number;
}
function loadJsonSafe<T>(filePath: string | undefined, fallback: T): T {
  try {
    if (!filePath || !existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, "utf8")) as T;
  } catch {
    return fallback;
  }
}

function saveJsonSafe(filePath: string | undefined, data: unknown): void {
  if (!filePath) return;
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function tokenizeArgs(raw = ""): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3]);
  }
  return tokens;
}

export function parsePurgeCommandArgs(
  rawArgs = "",
  knownModelChecker: ((token: string) => boolean) | null = null,
): ParsedPurgeCommand {
  const tokens = tokenizeArgs(rawArgs.trim());
  if (tokens.length === 0) {
    return {
      kind: "run",
      mode: "normal",
      selection: "auto-profile",
      dryRun: false,
      cleanCache: false,
      categories: null,
      pinnedModel: null,
    };
  }

  if (tokens[0] === "auto") {
    if (tokens.length === 1) return { kind: "toggle_auto", value: "toggle" };
    if (tokens.length === 2 && (tokens[1] === "on" || tokens[1] === "off")) {
      return { kind: "toggle_auto", value: tokens[1] };
    }
    return {
      kind: "error",
      message: "Invalid /purge auto usage. Expected: `/purge auto`, `/purge auto on`, or `/purge auto off`.",
    };
  }

  let mode: PurgeMode = "normal";
  let scope: PurgeScope | undefined;
  let selection: "auto-profile" | "manual-picker" | "pinned" = "auto-profile";
  let dryRun = false;
  let cleanCache = false;
  let categories: string[] | null = null;
  let pinnedModel: string | null = null;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--dry-run") {
      dryRun = true;
    } else if (tok === "--full-history") {
      scope = "full";
    } else if (tok === "--clean-cache") {
      cleanCache = true;
    } else if (tok === "clean" && tokens[i + 1] === "cache") {
      cleanCache = true;
      i++;
    } else if (tok === "force") {
      mode = "force";
      cleanCache = true;
    } else if (tok === "manual") {
      selection = "manual-picker";
    } else if (tok === "--categories") {
      const val = tokens[++i];
      if (!val) return { kind: "error", message: "--categories requires a comma-separated list of class ids." };
      categories = val.split(",").map((s) => s.trim()).filter(Boolean);
    } else if (tok.startsWith("--categories=")) {
      categories = tok.slice("--categories=".length).split(",").map((s) => s.trim()).filter(Boolean);
    } else if (!tok.startsWith("-") && !pinnedModel && selection !== "manual-picker") {
      const valid = typeof knownModelChecker === "function" ? knownModelChecker(tok) : true;
      if (!valid) {
        return {
          kind: "error",
          message: `Unknown /purge option or model '${tok}'. Use: /purge, /purge auto [on|off], /purge manual, /purge force, /purge clean cache, /purge --dry-run, /purge --full-history, or a configured <model-id>.`,
        };
      }
      selection = "pinned";
      pinnedModel = tok;
    } else {
      return {
        kind: "error",
        message: `Unexpected /purge argument '${tok}'. Use: /purge, /purge auto [on|off], /purge manual, /purge force, /purge clean cache, /purge --dry-run, /purge --full-history, or <model-id>.`,
      };
    }
  }

  if (mode === "force") categories = null;
  return { kind: "run", mode, ...(scope ? { scope } : {}), selection, dryRun, cleanCache, categories, pinnedModel };
}

function extractTextFromMessage(message: Record<string, unknown> | undefined): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((p): p is { type: string; text: string } =>
      Boolean(p && typeof p === "object" && "type" in p && p.type === "text" && "text" in p && typeof p.text === "string"),
    )
    .map((p) => p.text)
    .join("\n");
}

function extractLastUserText(messages: Array<Record<string, unknown>>): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== "user") continue;
    const text = extractTextFromMessage(m);
    if (text.trim()) return text;
  }
  return null;
}

function rewriteStringWithMaps(
  value: string,
  exactMap: Map<string, string>,
  sliceRewrites: Array<{ oldText: string; newText: string }>,
): string {
  const exact = exactMap.get(value);
  if (exact !== undefined) return exact;
  if (sliceRewrites.length === 0) return value;
  let updated = value;
  for (const rw of sliceRewrites) {
    if (updated.includes(rw.oldText)) {
      updated = updated.replaceAll(rw.oldText, rw.newText);
    }
  }
  return updated;
}

function rewriteToolArgsValue(
  val: unknown,
  exactMap: Map<string, string>,
  sliceRewrites: Array<{ oldText: string; newText: string }>,
  keyName?: string,
): { value: unknown; changed: boolean } {
  if (typeof val === "string") {
    if (keyName === "path") return { value: val, changed: false };
    const next = rewriteStringWithMaps(val, exactMap, sliceRewrites);
    return next !== val ? { value: next, changed: true } : { value: val, changed: false };
  }
  if (Array.isArray(val)) {
    let changed = false;
    const nextArr = val.map((item) => {
      const r = rewriteToolArgsValue(item, exactMap, sliceRewrites);
      if (r.changed) changed = true;
      return r.value;
    });
    return changed ? { value: nextArr, changed: true } : { value: val, changed: false };
  }
  if (val && typeof val === "object") {
    const obj = val as Record<string, unknown>;
    let changed = false;
    const copy: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      const r = rewriteToolArgsValue(v, exactMap, sliceRewrites, k);
      if (r.changed) changed = true;
      copy[k] = r.value;
    }
    return changed ? { value: copy, changed: true } : { value: val, changed: false };
  }
  return { value: val, changed: false };
}

/**
 * Apply sticky in-memory rewrites (used after auto-clean passes before a session reload)
 * and strip only trailing failed assistant turns / duplicate retried user prompts.
 */
export function applyContextPurgeOverlay(
  messages: Array<Record<string, unknown>>,
  state: Partial<SessionPurgeState> = {},
): Array<Record<string, unknown>> {
  const rewrites = Array.isArray(state.pendingRewrites) ? state.pendingRewrites : [];
  const rewriteMap = new Map<string, string>();
  const sliceRewrites: Array<{ oldText: string; newText: string }> = [];
  for (const rw of rewrites) {
    if (!rw?.oldText || !rw?.newText) continue;
    rewriteMap.set(rw.oldText, rw.newText);
    if (rw.isSlice) {
      sliceRewrites.push({ oldText: rw.oldText, newText: rw.newText });
    }
  }

  let list = Array.isArray(messages) ? messages : [];

  if (state.stripTrailingErrorTurn && list.length > 0) {
    const isErrorAssistant = (m: Record<string, unknown> | undefined): boolean => {
      if (!m || m.role !== "assistant") return false;
      const sr = typeof m.stopReason === "string" ? m.stopReason : "";
      const sd =
        m.stopDetails && typeof m.stopDetails === "object" && "type" in m.stopDetails
          ? String(m.stopDetails.type)
          : "";
      return sr === "error" || sr === "refusal" || sd === "refusal" || sd === "sensitive";
    };

    let tailUserStart = list.length;
    while (tailUserStart > 0 && list[tailUserStart - 1]?.role === "user") {
      tailUserStart--;
    }
    let errStart = tailUserStart;
    while (errStart > 0 && isErrorAssistant(list[errStart - 1])) {
      errStart--;
    }
    if (errStart < tailUserStart) {
      list = [...list.slice(0, errStart), ...list.slice(tailUserStart)];
    }
  }

  if (state.dedupeRetriedUserPrompt) {
    while (list.length >= 2) {
      const a = list[list.length - 2];
      const b = list[list.length - 1];
      if (a?.role !== "user" || b?.role !== "user") break;
      const ta = typeof a.content === "string" ? a.content : JSON.stringify(a.content);
      const tb = typeof b.content === "string" ? b.content : JSON.stringify(b.content);
      if (ta !== tb) break;
      list = list.slice(0, -1);
    }
  }

  if (rewriteMap.size === 0) return list;

  return list.map((msg) => {
    if (!msg || typeof msg !== "object") return msg;
    if (typeof msg.content === "string") {
      const next = rewriteStringWithMaps(msg.content, rewriteMap, sliceRewrites);
      return next !== msg.content ? { ...msg, content: next } : msg;
    }
    if (Array.isArray(msg.content)) {
      let changed = false;
      const nextParts = msg.content.map((part) => {
        if (!part || typeof part !== "object") return part;
        const rec = part as Record<string, unknown>;
        if (rec.type === "text" && typeof rec.text === "string") {
          const next = rewriteStringWithMaps(rec.text, rewriteMap, sliceRewrites);
          if (next !== rec.text) {
            changed = true;
            const copy = { ...rec, text: next };
            delete copy.textSignature;
            return copy;
          }
        }
        if (rec.type === "thinking" && typeof rec.thinking === "string") {
          const next = rewriteStringWithMaps(rec.thinking, rewriteMap, sliceRewrites);
          if (next !== rec.thinking) {
            changed = true;
            const copy = { ...rec, thinking: next };
            delete copy.thinkingSignature;
            delete copy.signature;
            return copy;
          }
        }
        if (rec.type === "toolCall" && rec.arguments && typeof rec.arguments === "object") {
          const rewritten = rewriteToolArgsValue(rec.arguments, rewriteMap, sliceRewrites);
          if (rewritten.changed) {
            changed = true;
            return { ...rec, arguments: rewritten.value };
          }
        }
        return part;
      });
      return changed ? { ...msg, content: nextParts } : msg;
    }
    return msg;
  });
}

/**
 * Apply one-shot cold-cache buster to outgoing provider payload.
 */
export function applyColdCachePayloadStamp(
  payload: Record<string, unknown>,
  stamp: string,
): Record<string, unknown> {
  if (!payload || typeof payload !== "object" || !stamp) return payload;
  const clone = structuredClone(payload);
  const tag = `[purge-cache-reset:${stamp}]`;
  if (typeof clone.prompt_cache_key === "string" && clone.prompt_cache_key) {
    clone.prompt_cache_key = `${clone.prompt_cache_key}:purge-${stamp}`;
  } else if (typeof clone.system === "string") {
    clone.system = `${tag}\n${clone.system}`;
  } else if (Array.isArray(clone.system) && clone.system.length > 0) {
    const first = clone.system[0];
    if (first && typeof first === "object" && "text" in first && typeof first.text === "string") {
      clone.system[0] = { ...first, text: `${tag}\n${first.text}` };
    }
  } else if (typeof clone.instructions === "string") {
    clone.instructions = `${tag}\n${clone.instructions}`;
  }
  return clone;
}

export default function ompPurgeExtension(pi: ExtensionAPI, deps: ExtensionRuntimeDeps = {}): void {
  const dictionary = deps.dictionary ?? loadDictionary();
  const presets = deps.presets ?? loadModelPresets();
  const agentDir = deps.agentDir ?? process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".omp", "agent");
  const configFile = deps.configFile ?? path.join(agentDir, "omp-purge.json");
  const stateFile = deps.stateFile ?? path.join(agentDir, "omp-purge.state.json");
  const manifestsDir = deps.manifestsDir ?? path.join(agentDir, "purge-manifests");

  pi.setLabel?.("Purge");

  const persisted = loadJsonSafe<PersistedStateFile>(stateFile, { sessions: {} });
  if (!persisted.sessions || typeof persisted.sessions !== "object") {
    persisted.sessions = {};
  }
  const ladderMap = new Map<string, LadderSessionSlot>();
  for (const [k, v] of Object.entries(persisted.sessions)) {
    if (v && typeof v.ladderAttempt === "number") {
      ladderMap.set(k, { attempt: v.ladderAttempt, lastError: v.lastError || null });
    }
  }
  const ladder = new AutoLadderController(ladderMap);
  const activePurges = new Map<string, Promise<PurgePassResult>>();
  // Kept strictly in-memory so flagged `oldText` is never persisted to omp-purge.state.json (DESIGN §2.4).
  const inMemoryRewritesBySession = new Map<string, InMemoryRewrite[]>();
  let cachedModels: HostModel[] = [];
  let activeSessionKey = "default";

  const resolveSessionKey = (ctx?: ExtensionContext): string =>
    ctx?.sessionManager?.getSessionFile() || ctx?.sessionManager?.getSessionId() || "default";

  const getSessionState = (key: string): SessionPurgeState => {
    if (!persisted.sessions[key]) {
      persisted.sessions[key] = {
        autoOnError: false,
        ladderAttempt: 0,
        lastError: null,
        pendingCleanCacheStamp: null,
        pendingRewrites: [],
        stripTrailingErrorTurn: false,
        dedupeRetriedUserPrompt: false,
      };
    }
    return persisted.sessions[key];
  };

  const isNonDefaultPersisted = (s: SessionPurgeState): boolean =>
    Boolean(
      s.autoOnError ||
      s.ladderAttempt > 0 ||
      s.lastError ||
      s.pendingCleanCacheStamp ||
      s.stripTrailingErrorTurn ||
      s.dedupeRetriedUserPrompt,
    );

  const saveState = (): void => {
    for (const [k, v] of ladderMap.entries()) {
      const s = getSessionState(k);
      s.ladderAttempt = v.attempt;
      s.lastError = v.lastError;
    }
    const diskSessions: Record<string, SessionPurgeState> = {};
    for (const [k, s] of Object.entries(persisted.sessions)) {
      if (!s || !isNonDefaultPersisted(s)) {
        delete persisted.sessions[k];
        continue;
      }
      diskSessions[k] = { ...s, pendingRewrites: [] };
    }
    saveJsonSafe(stateFile, { sessions: diskSessions });
  };

  const resolveModelInContext = (ctx: ExtensionContext | null, modelId: string): HostModel | null => {
    if (!ctx?.models) return null;
    const direct = ctx.models.resolve(modelId);
    if (direct) return direct;
    const bare = modelId.includes("/") ? modelId.split("/").slice(1).join("/") : modelId;
    if (bare !== modelId) {
      const byBare = ctx.models.resolve(bare);
      if (byBare) return byBare;
    }
    const list = ctx.models.list?.() || [];
    for (const m of list) {
      const fullId = m.provider && m.id ? `${m.provider}/${m.id}` : m.id;
      if (fullId === modelId || m.id === modelId || m.id === bare) return m;
    }
    return null;
  };

  const createExtensionModelCaller = (ctx: ExtensionContext): CallModelFn => {
    if (deps.callModelFn) return deps.callModelFn;
    return async ({ modelId, systemPrompt, userText, signal }) => {
      const model = resolveModelInContext(ctx, modelId);
      if (!model) throw new Error(`Model unavailable in session catalog: ${modelId}`);
      if (!ctx.modelRegistry) throw new Error("Session modelRegistry unavailable");
      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth?.ok) throw new Error(auth?.error || `No credentials for model ${modelId}`);

      // @oh-my-pi/pi-ai only exists inside the omp host runtime; lazy import keeps standalone Node/Bun tests runnable.
      const completeSimpleFn = deps.completeSimple ?? (await import("@oh-my-pi/pi-ai")).completeSimple;
      const msg = await completeSimpleFn(
        model,
        {
          systemPrompt,
          messages: [
            { role: "user", content: [{ type: "text", text: userText }], timestamp: Date.now() },
          ],
        },
        {
          apiKey: auth.apiKey,
          headers: auth.headers,
          maxTokens: 2048,
          forceReasoningOff: true,
          signal,
        },
      );

      const sr = typeof msg.stopReason === "string" ? msg.stopReason : undefined;
      const errMsg = typeof msg.errorMessage === "string" ? msg.errorMessage : undefined;
      const sd = msg.stopDetails && typeof msg.stopDetails === "object"
        ? (msg.stopDetails as { explanation?: string })
        : undefined;
      const text = extractTextFromMessage(msg as Record<string, unknown>);
      if (sr === "refusal" || sr === "error") {
        return { text, stopReason: sr, errorMessage: errMsg || sd?.explanation || sr };
      }
      return { text, stopReason: sr };
    };
  };

  const getEffectivePresets = (): ModelPresetsDoc => {
    const userCfg = loadJsonSafe<UserPurgeConfig>(configFile, {});
    if (!Array.isArray(userCfg.presets) || userCfg.presets.length === 0) return presets;
    const seen = new Set(userCfg.presets.map((p) => p.id));
    return {
      ...presets,
      presets: [...userCfg.presets, ...(presets.presets || []).filter((p) => !seen.has(p.id))],
    };
  };

  const listPickerCandidates = (ctx: ExtensionContext | null) => {
    const presetList = getEffectivePresets().presets || [];
    const seen = new Set(presetList.map((p) => p.id));
    const items = presetList.map((p) => ({
      id: p.id,
      label: `${p.id} — ${p.displayName} (${p.tier}, ${Math.round(p.contextWindow / 1024)}k)`,
    }));
    const liveModels = ctx?.models?.list() || cachedModels;
    for (const m of liveModels) {
      const fullId = m.provider && m.id ? `${m.provider}/${m.id}` : m.id;
      if (!fullId || seen.has(fullId)) continue;
      seen.add(fullId);
      items.push({
        id: fullId,
        label: `${fullId} — ${m.name || m.id} (${m.contextWindow ? `${Math.round(m.contextWindow / 1024)}k` : "?"})`,
      });
    }
    return items;
  };

  async function executePurgeForContext(
    ctx: ExtensionContext,
    runOpts: {
      mode?: PurgeMode;
      scope?: PurgeScope;
      allowedClasses?: string[] | null;
      includeBorderline?: boolean;
      cleanCache?: boolean;
      dryRun?: boolean;
      pinnedModel?: string | null;
      crisisInfo?: CrisisInfo;
      heuristicOnly?: boolean;
    },
  ): Promise<PurgePassResult> {
    const sessionFile = ctx.sessionManager?.getSessionFile();
    if (!sessionFile) {
      return {
        status: "error",
        mode: runOpts.mode ?? "normal",
        dryRun: runOpts.dryRun ?? false,
        date: new Date().toISOString().slice(0, 10),
        stamp: "",
        sessionFile: "",
        backupPath: null,
        modelUsed: null,
        attempts: [],
        error: "Current session is in-memory only (no JSONL file on disk to purge).",
        preEditSize: 0,
        preLineCount: 0,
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

    const existing = activePurges.get(sessionFile);
    if (existing) {
      ctx.ui?.notify("A purge is already running on this session.", "info");
      return existing;
    }

    const userCfg = loadJsonSafe<UserPurgeConfig>(configFile, {});
    const effectivePresets = getEffectivePresets();
    const modelOrder = selectModelProfile(effectivePresets, runOpts.crisisInfo ?? {}, {
      pinnedModel: runOpts.pinnedModel,
      modelProfile: userCfg.modelProfile,
    });
    const header = ctx.sessionManager?.getHeader();
    const parentSessionFile = typeof header?.parentSession === "string" ? header.parentSession : null;
    const isFork = Boolean(parentSessionFile);
    const key = resolveSessionKey(ctx);
    const st = getSessionState(key);

    const job = (async () => {
      try {
        ctx.ui?.setStatus("omp-purge", isFork ? "purge (fork-safe): starting..." : "purge: starting...");
        const result = await runPurgePass({
          sessionFile,
          dictionary,
          modelOrder,
          mode: runOpts.mode ?? "normal",
          scope: runOpts.scope ?? "active",
          allowedClasses: runOpts.allowedClasses ?? null,
          minSegmentChars: userCfg.minSegmentChars ?? 200,
          includeBorderline: runOpts.includeBorderline === true || runOpts.mode === "force",
          cleanCache: runOpts.cleanCache === true || runOpts.mode === "force",
          dryRun: runOpts.dryRun === true,
          placeholderTemplate: userCfg.placeholderTemplate,
          parentSessionFile,
          callModelFn: runOpts.heuristicOnly ? null : createExtensionModelCaller(ctx),
          heuristicOnly: runOpts.heuristicOnly === true,
          onProgress: (phase) => {
            ctx.ui?.setStatus("omp-purge", `purge${isFork ? " [fork]" : ""}: ${phase}`);
          },
        });

        if (!runOpts.dryRun && (result.status === "ok" || result.status === "needs_user_decision" || result.status === "validation_failed")) {
          const sid = ctx.sessionManager?.getSessionId() || "session";
          mkdirSync(manifestsDir, { recursive: true });
          const mPath = path.join(manifestsDir, `sanitize-manifest-${sid}-${result.stamp}.md`);
          writeFileSync(mPath, renderManifestMarkdown(result), "utf8");
          result.manifestPath = mPath;
        }

        if (result.status === "ok") {
          if (runOpts.cleanCache || runOpts.mode === "force") {
            st.pendingCleanCacheStamp = result.stamp;
          }
          if (result.inMemoryRewrites.length > 0) {
            const prev = inMemoryRewritesBySession.get(key) ?? [];
            inMemoryRewritesBySession.set(key, [...prev, ...result.inMemoryRewrites]);
          }
          saveState();
        }
        return result;
      } finally {
        activePurges.delete(sessionFile);
        ctx.ui?.setStatus("omp-purge", undefined);
      }
    })();

    activePurges.set(sessionFile, job);
    return job;
  }

  const syncCachedModels = (ctx: ExtensionContext): void => {
    try {
      const list = ctx.models?.list();
      if (Array.isArray(list) && list.length > 0) cachedModels = list;
      activeSessionKey = resolveSessionKey(ctx);
    } catch {}
  };

  pi.on("session_start", (_event, ctx) => syncCachedModels(ctx));
  pi.on("session_switch", (_event, ctx) => syncCachedModels(ctx));

  pi.registerCommand("purge", {
    description: "Sanitize false-positive refusal triggers in the current session (/purge [auto|manual|force|clean cache|--dry-run|<model-id>])",
    getArgumentCompletions(prefix) {
      const p = prefix.trim().toLowerCase();
      const st = getSessionState(activeSessionKey);
      const autoLabel = st.autoOnError ? "on" : "off";
      const items = [
        { value: "auto", label: "auto", description: `toggle auto-clean on refusal (currently: ${autoLabel})` },
        { value: "auto on", label: "auto on", description: "enable 3-pass auto-clean on provider refusals" },
        { value: "auto off", label: "auto off", description: "disable auto-clean on provider refusals" },
        { value: "manual", label: "manual", description: "choose the sanitizer model for a one-shot purge" },
      ];
      for (const c of listPickerCandidates(null)) {
        items.push({ value: c.id, label: c.id, description: c.label });
      }
      items.push(
        { value: "clean cache", label: "clean cache", description: "normal purge + cold-start prompt cache reset" },
        { value: "--dry-run", label: "--dry-run", description: "locate + judge + report only, no edits" },
        { value: "--full-history", label: "--full-history", description: "scan full JSONL history including pre-compaction turns" },
        { value: "force", label: "force", description: "⚠ replace all borderline & turn material (bundles clean-cache)" },
      );
      if (!p) return items;
      return items.filter((it) => it.value.toLowerCase().includes(p) || it.description.toLowerCase().includes(p));
    },
    handler: async (args, ctx: ExtensionCommandContext) => {
      syncCachedModels(ctx);
      const key = resolveSessionKey(ctx);
      const st = getSessionState(key);

      const parsed = parsePurgeCommandArgs(
        args,
        (tok) => (getEffectivePresets().presets || []).some((p) => p.id === tok) || Boolean(resolveModelInContext(ctx, tok)),
      );
      if (parsed.kind === "error") {
        ctx.ui?.notify(parsed.message, "warning");
        return;
      }

      if (parsed.kind === "toggle_auto") {
        const next = parsed.value === "toggle" ? !st.autoOnError : parsed.value === "on";
        st.autoOnError = next;
        saveState();
        pi.appendEntry?.("omp-purge:state", { autoOnError: next });
        ctx.ui?.notify(`auto-clean: ${next ? "on" : "off"}`, "info");
        return;
      }

      let pinnedModel = parsed.pinnedModel;
      if (parsed.selection === "manual-picker") {
        const candidates = listPickerCandidates(ctx);
        const picked = await ctx.ui?.select("Select sanitizer model", candidates.map((c) => c.label));
        if (!picked) {
          ctx.ui?.notify("Purge cancelled.", "info");
          return;
        }
        pinnedModel = candidates.find((c) => c.label === picked)?.id ?? null;
      }

      if (parsed.mode === "force" && !parsed.dryRun) {
        const confirmed = await ctx.ui?.confirm("Confirm force purge", FORCE_PURGE_WARNING);
        if (!confirmed) {
          ctx.ui?.notify("Force purge cancelled.", "info");
          return;
        }
      }

      await ctx.waitForIdle();
      const result = await executePurgeForContext(ctx, {
        mode: parsed.mode,
        scope: parsed.scope ?? "active",
        allowedClasses: parsed.categories,
        cleanCache: parsed.cleanCache,
        dryRun: parsed.dryRun,
        pinnedModel,
        heuristicOnly: deps.heuristicOnly,
      });

      if (result.status === "needs_user_decision") {
        ctx.ui?.notify("Purge stopped: hard-boundary content detected; human decision required. No edits written.", "warning");
        return;
      }
      if (result.status !== "ok" && result.status !== "dry_run") {
        const backupMsg = result.backupPath ? ` Original file preserved (backup: ${result.backupPath}).` : "";
        ctx.ui?.notify(`Purge failed (${result.status}): ${result.error || result.validation?.errors.join("; ") || "unknown error"}.${backupMsg}`, "error");
        return;
      }

      if (!parsed.dryRun && result.status === "ok" && result.modifiedLineCount > 0 && typeof ctx.reload === "function") {
        try {
          await ctx.reload();
          inMemoryRewritesBySession.delete(key);
          st.stripTrailingErrorTurn = false;
          st.dedupeRetriedUserPrompt = false;
          saveState();
        } catch (err: unknown) {
          ctx.ui?.notify(`Purge saved on disk, reload skipped (${err instanceof Error ? err.message : String(err)}); context overlay stays active.`, "warning");
        }
      }

      pi.sendMessage(
        { customType: "omp-purge-summary", content: renderManifestMarkdown(result), display: true, attribution: "agent" },
        { triggerTurn: false },
      );
      ctx.ui?.notify(
        `Purge ${result.dryRun ? "(dry-run) " : ""}done: ${result.segmentsReplaced} segment(s) replaced via ${result.modelUsed || "none"}.`,
        "info",
      );
    },
  });

  pi.on("context", (event, ctx) => {
    const key = resolveSessionKey(ctx);
    const st = getSessionState(key);
    const pendingRewrites = inMemoryRewritesBySession.get(key) ?? [];
    if (pendingRewrites.length === 0 && !st.stripTrailingErrorTurn && !st.dedupeRetriedUserPrompt) {
      return undefined;
    }
    const msgs = Array.isArray(event.messages) ? (event.messages as Array<Record<string, unknown>>) : [];
    return { messages: applyContextPurgeOverlay(msgs, { ...st, pendingRewrites }) };
  });

  pi.on("before_provider_request", (event, ctx) => {
    const st = getSessionState(resolveSessionKey(ctx));
    if (!st.pendingCleanCacheStamp) return undefined;
    const stamp = st.pendingCleanCacheStamp;
    st.pendingCleanCacheStamp = null;
    saveState();
    const payload = event.payload && typeof event.payload === "object" ? (event.payload as Record<string, unknown>) : null;
    return payload ? applyColdCachePayloadStamp(payload, stamp) : undefined;
  });

  pi.on("agent_end", async (event, ctx) => {
    if (event.willContinue === true) return;
    const key = resolveSessionKey(ctx);
    const st = getSessionState(key);
    const messages = Array.isArray(event.messages) ? (event.messages as Array<Record<string, unknown>>) : [];
    const last = messages[messages.length - 1];
    if (!last || last.role !== "assistant") return;

    const stopReason = typeof last.stopReason === "string" ? last.stopReason : "";
    const stopDetails = last.stopDetails && typeof last.stopDetails === "object"
      ? (last.stopDetails as { type?: string; category?: string; explanation?: string })
      : null;
    const stopDetailType = (stopDetails?.type || "").toLowerCase();
    const isPolicyStop =
      stopReason === "error" ||
      stopReason === "refusal" ||
      stopDetailType === "refusal" ||
      stopDetailType === "sensitive";

    if ((stopReason === "stop" || stopReason === "toolUse") && !isPolicyStop) {
      ladder.reset(key);
      inMemoryRewritesBySession.delete(key);
      st.stripTrailingErrorTurn = false;
      st.dedupeRetriedUserPrompt = false;
      saveState();
      return;
    }

    if (stopReason === "aborted" || !isPolicyStop) return;
    if (!st.autoOnError) return;

    const errorMessage = typeof last.errorMessage === "string" ? last.errorMessage : extractTextFromMessage(last);
    const errorStatus = typeof last.errorStatus === "number" ? last.errorStatus : undefined;
    const crisisInfo = classifyCrisisSignal({
      provider: typeof last.provider === "string" ? last.provider : undefined,
      model: typeof last.model === "string" ? last.model : undefined,
      status: errorStatus,
      stopReason,
      stopDetails,
      errorMessage,
    });
    if (!crisisInfo.isRefusalOrPolicy) return;

    const providerError = errorMessage || stopReason;
    const lastUserPrompt = extractLastUserText(messages);
    if (!lastUserPrompt) return;

    const outcome = await ladder.handleFailure({
      sessionKey: key,
      providerError,
      crisisInfo,
      runPassFn: (spec) =>
        executePurgeForContext(ctx, {
          mode: spec.mode,
          allowedClasses: spec.allowedClasses,
          includeBorderline: spec.includeBorderline,
          cleanCache: spec.cleanCache,
          crisisInfo,
          heuristicOnly: deps.heuristicOnly,
        }),
    });

    if (outcome.action === "retry_turn") {
      st.stripTrailingErrorTurn = true;
      st.dedupeRetriedUserPrompt = true;
      saveState();
      pi.sendMessage(
        {
          customType: "omp-purge-auto",
          content: `${outcome.summaryLine} (backup: ${outcome.result.backupPath})`,
          display: true,
          attribution: "agent",
        },
        { triggerTurn: false },
      );
      pi.sendUserMessage(lastUserPrompt, { deliverAs: "nextTurn", triggerTurn: true });
      return;
    }

    if (outcome.action === "hard_boundary") {
      saveState();
      ctx.ui?.notify("Auto-clean stopped: hard-boundary content detected; human decision required.", "warning");
      return;
    }

    if (outcome.action === "give_up") {
      st.stripTrailingErrorTurn = false;
      st.dedupeRetriedUserPrompt = false;
      saveState();
      pi.sendMessage(
        {
          customType: "omp-purge-auto-failed",
          content: `${outcome.providerError}\n\n${FINAL_FAILURE_NOTICE}`,
          display: true,
          attribution: "agent",
        },
        { triggerTurn: false },
      );
      ctx.ui?.notify(FINAL_FAILURE_NOTICE, "error");
    }
  });
}
