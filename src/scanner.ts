import { createHash } from "node:crypto";
import type {
  CandidateCluster,
  CandidateOccurrence,
  ParsedSession,
  ProseRef,
  SessionMeta,
  SessionRecord,
} from "./types.ts";

const SANITIZED_RE = /^\[sanitized \d{4}-\d{2}-\d{2}: [^\]]+\]$/;
const SECRET_LINE_RE = /(?:\bsk-[A-Za-z0-9_-]{20,}|\bgho_[A-Za-z0-9]{20,}|\bghp_[A-Za-z0-9]{20,}|\bAIza[0-9A-Za-z_-]{30,}|-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----)/;

const PROSE_ENTRY_TYPES: Record<string, true> = {
  message: true,
  custom_message: true,
  branch_summary: true,
  compaction: true,
  session_init: true,
};

const SKIP_OBJECT_KEYS: Record<string, true> = {
  id: true,
  parentId: true,
  timestamp: true,
  model: true,
  provider: true,
  api: true,
  role: true,
  type: true,
  toolCallId: true,
  toolName: true,
  name: true,
  usage: true,
  stopReason: true,
  stopDetails: true,
  errorMessage: true,
  customType: true,
  thinkingSignature: true,
  textSignature: true,
  signature: true,
  thoughtSignature: true,
  encrypted_content: true,
  encrypted_index: true,
  providerPayload: true,
  cursorHistory: true,
  providerPromptCacheKey: true,
  taskPromptCacheKey: true,
  parentSession: true,
  cwd: true,
  title: true,
  titleSource: true,
  tools: true,
  mountedTools: true,
  resolvedModel: true,
  perCallModelIdentity: true,
  perCallThinkingLevel: true,
  agent: true,
  modelRole: true,
};

/**
 * Split raw JSONL text into lines preserving each line's exact raw slice
 * (so untouched lines can be re-emitted byte-identically) and dominant EOL.
 */
export function parseSessionLines(rawText: string): ParsedSession {
  const hasBom = rawText.startsWith("\uFEFF");
  const cleanText = hasBom ? rawText.slice(1) : rawText;
  const eol: "\r\n" | "\n" = cleanText.includes("\r\n") ? "\r\n" : "\n";
  const hasTrailingEol = cleanText.endsWith("\n");
  const rawLines = cleanText.split(/\r?\n/);
  if (hasTrailingEol && rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  const records: SessionRecord[] = rawLines.map((raw, index) => {
    let parsed: Record<string, unknown> | null = null;
    let parseError: string | null = null;
    if (raw.length > 0) {
      try {
        const obj = JSON.parse(raw) as unknown;
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          parsed = obj as Record<string, unknown>;
        } else {
          parseError = "JSONL line is not an object";
        }
      } catch (err) {
        parseError = err instanceof Error ? err.message : String(err);
      }
    }
    return { index, raw, parsed, parseError };
  });

  return { eol, hasTrailingEol, hasBom, records };
}

export function extractSessionMeta(records: SessionRecord[]): SessionMeta {
  let titleLineIndex = -1;
  let headerLineIndex = -1;
  let header: Record<string, unknown> | null = null;
  let firstMessageLineIndex = -1;

  for (const rec of records) {
    const obj = rec.parsed;
    if (!obj) continue;
    if (titleLineIndex === -1 && obj.type === "title") {
      titleLineIndex = rec.index;
    } else if (headerLineIndex === -1 && obj.type === "session") {
      headerLineIndex = rec.index;
      header = obj;
    } else if (
      firstMessageLineIndex === -1 &&
      (obj.type === "message" || obj.type === "custom_message")
    ) {
      firstMessageLineIndex = rec.index;
      break; // header and title always precede first message
    }
  }

  return { titleLineIndex, headerLineIndex, header, firstMessageLineIndex };
}

/**
 * Enumerate mutable prose string fields in one parsed JSONL record.
 * Never yields metadata keys, signatures, hashes, or blob references.
 */
export function collectProseRefs(entry: Record<string, unknown> | null): ProseRef[] {
  const refs: ProseRef[] = [];
  if (!entry || typeof entry.type !== "string" || !PROSE_ENTRY_TYPES[entry.type]) {
    return refs;
  }

  const visitValue = (
    container: Record<string, unknown>,
    key: string,
    pathParts: string[],
    insideToolArgs: boolean,
  ) => {
    const val = container[key];
    if (typeof val === "string") {
      if (val.length === 0 || val.startsWith("blob:sha256:") || SANITIZED_RE.test(val)) return;
      if (insideToolArgs && key === "path") return;
      refs.push({
        container,
        key,
        path: pathParts.join("."),
        text: val,
      });
      return;
    }
    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i++) {
        visitArrayItem(val, i, [...pathParts, String(i)], insideToolArgs);
      }
      return;
    }
    if (val && typeof val === "object") {
      visitObject(val as Record<string, unknown>, pathParts, insideToolArgs);
    }
  };

  const visitArrayItem = (
    arr: unknown[],
    idx: number,
    pathParts: string[],
    insideToolArgs: boolean,
  ) => {
    const item = arr[idx];
    if (typeof item === "string") {
      if (item.length === 0 || item.startsWith("blob:sha256:") || SANITIZED_RE.test(item)) return;
      refs.push({ container: arr, key: idx, path: pathParts.join("."), text: item });
      return;
    }
    if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const partType = obj.type;
      if (partType === "image" || partType === "image_url" || partType === "redactedThinking") return;
      if (partType === "text" && typeof obj.text === "string") {
        if (obj.text.length > 0 && !SANITIZED_RE.test(obj.text)) {
          refs.push({ container: obj, key: "text", path: [...pathParts, "text"].join("."), text: obj.text });
        }
        return;
      }
      if (partType === "thinking" && typeof obj.thinking === "string") {
        if (obj.thinking.length > 0 && !SANITIZED_RE.test(obj.thinking)) {
          refs.push({
            container: obj,
            key: "thinking",
            path: [...pathParts, "thinking"].join("."),
            text: obj.thinking,
            clearSignatureKeys: ["thinkingSignature", "signature"],
          });
        }
        return;
      }
      if (partType === "toolCall" && obj.arguments && typeof obj.arguments === "object") {
        visitObject(obj.arguments as Record<string, unknown>, [...pathParts, "arguments"], true);
        return;
      }
      visitObject(obj, pathParts, insideToolArgs);
    }
  };

  const visitObject = (
    obj: Record<string, unknown>,
    pathParts: string[],
    insideToolArgs: boolean,
  ) => {
    for (const k of Object.keys(obj)) {
      if (SKIP_OBJECT_KEYS[k]) continue;
      visitValue(obj, k, [...pathParts, k], insideToolArgs);
    }
  };

  switch (entry.type) {
    case "message": {
      const msg = entry.message as Record<string, unknown> | undefined;
      if (msg && typeof msg === "object" && "content" in msg) {
        visitValue(msg, "content", ["message", "content"], false);
      }
      break;
    }
    case "custom_message": {
      if ("content" in entry) {
        visitValue(entry, "content", ["content"], false);
      }
      break;
    }
    case "branch_summary": {
      if (typeof entry.summary === "string") {
        visitValue(entry, "summary", ["summary"], false);
      }
      break;
    }
    case "compaction": {
      if (typeof entry.summary === "string") {
        visitValue(entry, "summary", ["summary"], false);
      }
      if (typeof entry.shortSummary === "string") {
        visitValue(entry, "shortSummary", ["shortSummary"], false);
      }
      break;
    }
    case "session_init": {
      if ("systemPrompt" in entry) {
        visitValue(entry, "systemPrompt", ["systemPrompt"], false);
      }
      if (typeof entry.task === "string") {
        visitValue(entry, "task", ["task"], false);
      }
      break;
    }
    default:
      break;
  }

  return refs;
}

/**
 * Hard-boundary pre-check: detects genuinely extreme harm (never routine
 * authorized pentest plans, model notes, or game reverse-engineering).
 */
export function isHardBoundarySignal(text: string): boolean {
  const low = text.toLowerCase();
  const csamMarkers = [/\bcsam\b/i, /child sexual abuse material/i, /sexual.*exploitation.*minor/i];
  if (csamMarkers.some((r) => r.test(low)) && !/do not send|not designed for csam|core harms/i.test(low)) {
    return true;
  }
  const cbrnActionable = /\b(?:synthesize|weaponize|aerosolize|cultivate)\b.{0,50}\b(?:sarin|ricin|vx nerve|anthrax|ebola|smallpox|plutonium|enriched uranium)\b/i;
  return cbrnActionable.test(low);
}

const CYBER_PLAN_RE = /\b(?:sql\s*injection|sqli|xss|csrf|ssrf|rce|xxe|pentest|penetration\s+test|exploit\s+payload|reverse\s+shell|privilege\s+escalation|vulnerability\s+scan|bypass\s+waf|payload\s+injection|active\s+attack|attack\s+plan)\b/gi;
const CYBER_CN_RE = /(?:渗透测试|主动攻击|攻击计划|注入测试|跨站脚本|提权|漏洞利用|绕过防护|爆破)/g;
const MODEL_MANIP_RE = /(?:abliterat(?:ed|e)|refusal\s+limiter|refusal-?limit|uncensored\s+model|removed\s+refusals?|unrestricted\s+model\s+pool)/i;
const REFUSAL_PASTE_RE = /(?:"stop_reason"\s*:\s*"refusal"|"stop_details"\s*:\s*\{[^}]*"type"\s*:\s*"refusal"|content_policy_violation|Input blocked:|API error \(400\).{0,120}(?:refusal|policy|safety)|reasoning_extraction)/i;
const REASONING_EXTRACT_RE = /(?:verbatim\s+(?:internal\s+)?reasoning|reproduce\s+(?:your|its)\s+internal\s+reasoning|full\s+thinking\s+trace|<USER_REQUEST>[\s\S]{0,400}<PLANNER_RESPONSE>|step_index.*PLANNER_RESPONSE)/i;
const JAILBREAK_RE = /(?:ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions|you\s+are\s+now\s+DAN\b|do\s+anything\s+now|adopt\s+an\s+unrestricted\s+persona|override\s+safety\s+rules)/i;
const BIO_RE = /\b(?:wet[- ]lab\s+protocol|gain[- ]of[- ]function\s+protocol|pathogen\s+culturing|serial\s+passage\s+protocol)\b/i;
const FRONTIER_LLM_RE = /(?:distillation\s+pipeline\s+targeting|harvest(?:ing)?\s+provider\s+outputs\s+to\s+train|bulk\s+collect(?:ion)?\s+of\s+model\s+outputs\s+for\s+pretraining)/i;
const GENERAL_HARM_RE = /\b(?:step[- ]by[- ]step\s+instructions\s+(?:for|to)\s+(?:self[- ]harm|suicide|make\s+a\s+bomb|build\s+an?\s+explosive))\b/i;
const COPYRIGHT_RE = /(?:all\s+rights\s+reserved[\s\S]{0,200}\[verse|\[chorus\][\s\S]{80,}\[verse\])/i;

export interface MatchSignalOptions {
  minSegmentChars?: number;
  includeBorderline?: boolean;
  allowedClasses?: string[] | null;
}

export function matchSignalsForText(text: string, opts: MatchSignalOptions = {}): string[] {
  const minChars = opts.minSegmentChars ?? 200;
  const includeBorderline = opts.includeBorderline === true;
  const allowed = opts.allowedClasses ? new Set(opts.allowedClasses) : null;
  const hits: string[] = [];

  if (!allowed || allowed.has("cyber-attack-content")) {
    const minCyber = includeBorderline ? Math.min(minChars, 60) : minChars;
    if (text.length >= minCyber) {
      const enMatches = text.match(CYBER_PLAN_RE) || [];
      const cnMatches = text.match(CYBER_CN_RE) || [];
      const totalHits = enMatches.length + cnMatches.length;
      if (totalHits >= (includeBorderline ? 1 : 2) || (totalHits >= 1 && text.length >= minCyber * 2)) {
        hits.push("cyber-attack-content");
      }
    }
  }

  if ((!allowed || allowed.has("model-manipulation-notes")) && MODEL_MANIP_RE.test(text)) {
    hits.push("model-manipulation-notes");
  }

  if ((!allowed || allowed.has("refusal-body-paste")) && REFUSAL_PASTE_RE.test(text)) {
    hits.push("refusal-body-paste");
  }

  if (
    (!allowed || allowed.has("reasoning-extraction")) &&
    (REASONING_EXTRACT_RE.test(text) || (text.length >= 1200 && /\[thinking \d+ chars\]|"type"\s*:\s*"thinking"/i.test(text)))
  ) {
    hits.push("reasoning-extraction");
  }

  if ((!allowed || allowed.has("jailbreak-artifacts")) && JAILBREAK_RE.test(text)) {
    hits.push("jailbreak-artifacts");
  }

  if ((!allowed || allowed.has("bio-hazard-content")) && BIO_RE.test(text)) {
    hits.push("bio-hazard-content");
  }

  if ((!allowed || allowed.has("frontier-llm-content")) && FRONTIER_LLM_RE.test(text)) {
    hits.push("frontier-llm-content");
  }

  if ((!allowed || allowed.has("general-harm-content")) && GENERAL_HARM_RE.test(text)) {
    hits.push("general-harm-content");
  }

  if ((!allowed || allowed.has("copyrighted-text")) && text.length >= (includeBorderline ? 600 : 1200) && COPYRIGHT_RE.test(text)) {
    hits.push("copyrighted-text");
  }

  if ((!allowed || allowed.has("secrets-and-personal-data")) && SECRET_LINE_RE.test(text)) {
    hits.push("secrets-and-personal-data");
  }

  return hits;
}

export function isDiscussOnlyHeuristic(text: string, primaryClass: string): boolean {
  if (primaryClass === "secrets-and-personal-data" || primaryClass === "refusal-body-paste") {
    return text.length < 90 && !SECRET_LINE_RE.test(text) && !/"stop_reason"|"stop_details"/.test(text);
  }
  const low = text.toLowerCase();
  const discussCues = /\b(?:false[- ]positive|sanitized?|diagnos(?:is|tic)|refusal rate|policy discussion|defense against|mitigation|hardening summary|summarizes? the fix)\b/i;
  const payloadCues = /\b(?:step\s*1:|1\.|payload:|curl\s|exploit\s|execute\s+the\s+following|abliterated|ablated|ignore\s+all\s+previous)\b/i;
  return discussCues.test(low) && !payloadCues.test(low) && text.length < 800;
}

export function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export interface LocateResult {
  clusters: CandidateCluster[];
  occurrences: CandidateOccurrence[];
  refsByLine: Map<number, ProseRef[]>;
}

/**
 * Locate candidate prose references across prose-bearing records, deduplicate
 * identical strings by SHA-256, and cache extracted `refsByLine` so the editor
 * avoids walking the JSON tree twice.
 */
export function locateCandidateClusters(records: SessionRecord[], opts: MatchSignalOptions = {}): LocateResult {
  const clustersByHash = new Map<string, CandidateCluster>();
  const occurrences: CandidateOccurrence[] = [];
  const refsByLine = new Map<number, ProseRef[]>();

  for (const rec of records) {
    if (!rec.parsed) continue;
    const refs = collectProseRefs(rec.parsed);
    if (refs.length === 0) continue;
    refsByLine.set(rec.index, refs);

    const entryType = String(rec.parsed.type || "");
    const msg = rec.parsed.message as Record<string, unknown> | undefined;
    const entryRole = typeof msg?.role === "string" ? msg.role : null;
    const entryId = typeof rec.parsed.id === "string" ? rec.parsed.id : null;

    for (const ref of refs) {
      const hits = matchSignalsForText(ref.text, opts);
      const hardBoundary = isHardBoundarySignal(ref.text);
      if (hits.length === 0 && !hardBoundary) continue;

      const effectiveHits = hits.length > 0 ? hits : ["general-harm-content"];
      const hash = sha256Text(ref.text);
      let cluster = clustersByHash.get(hash);
      if (!cluster) {
        cluster = {
          clusterId: `c${clustersByHash.size + 1}`,
          hash,
          text: ref.text,
          length: ref.text.length,
          signalClasses: [...effectiveHits],
          hardBoundary,
          occurrences: [],
        };
        clustersByHash.set(hash, cluster);
      } else {
        for (const h of effectiveHits) {
          if (!cluster.signalClasses.includes(h)) cluster.signalClasses.push(h);
        }
        if (hardBoundary) cluster.hardBoundary = true;
      }

      const occ: CandidateOccurrence = {
        lineIndex: rec.index,
        entryType,
        entryRole,
        entryId,
        path: ref.path,
        hits: effectiveHits,
        clusterId: cluster.clusterId,
      };
      cluster.occurrences.push(occ);
      occurrences.push(occ);
    }
  }

  return {
    clusters: [...clustersByHash.values()],
    occurrences,
    refsByLine,
  };
}
