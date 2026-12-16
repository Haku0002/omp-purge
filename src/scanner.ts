import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import type {
  CandidateCluster,
  CandidateOccurrence,
  ParsedSession,
  ProseRef,
  PurgeScope,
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

export interface StreamedLine {
  index: number;
  rawBuf: Buffer;
  eolBuf: Buffer;
  byteStart: number;
  byteEnd: number;
}

export interface FileLineStreamSummary {
  eol: "\r\n" | "\n";
  hasTrailingEol: boolean;
  hasBom: boolean;
  lineCount: number;
  bytesRead: number;
}

const STREAM_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * Synchronously stream lines from a JSONL file up to `maxBytes` without ever
 * allocating a single whole-file UTF-8 string (safe past Node/V8's 512 MiB
 * string limit). Preserves exact raw bytes per line (stripping UTF-8 BOM from
 * line 0 while reporting `hasBom`).
 */
export function forEachFileLineSync(
  filePath: string,
  onLine: (line: StreamedLine) => void,
  opts: { maxBytes?: number; startOffset?: number; startLineIndex?: number } = {},
): FileLineStreamSummary {
  const fileSize = statSync(filePath).size;
  const maxBytes = opts.maxBytes !== undefined ? Math.min(opts.maxBytes, fileSize) : fileSize;
  const startOffset = opts.startOffset ?? 0;
  let lineIndex = opts.startLineIndex ?? 0;

  let hasBom = false;
  let seenCrLf = false;
  let hasTrailingEol = false;

  const fd = openSync(filePath, "r");
  try {
    const readBuf = Buffer.allocUnsafe(Math.min(STREAM_CHUNK_BYTES, Math.max(4096, maxBytes - startOffset)));
    let pos = startOffset;
    let carry = Buffer.alloc(0);
    let carryStartOffset = startOffset;
    let isFirstByteOfFile = startOffset === 0;

    while (pos < maxBytes) {
      const toRead = Math.min(readBuf.length, maxBytes - pos);
      const n = readSync(fd, readBuf, 0, toRead, pos);
      if (n <= 0) break;

      let chunk = readBuf.subarray(0, n);
      if (isFirstByteOfFile) {
        isFirstByteOfFile = false;
        if (chunk.length >= 3 && chunk[0] === 0xef && chunk[1] === 0xbb && chunk[2] === 0xbf) {
          hasBom = true;
          chunk = chunk.subarray(3);
          carryStartOffset = 3;
        }
      }
      pos += n;

      const combined = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      let segStart = 0;
      let nl = combined.indexOf(0x0a, segStart);

      while (nl !== -1) {
        const isCrLf = nl > segStart && combined[nl - 1] === 0x0d;
        if (isCrLf) seenCrLf = true;
        const contentEnd = isCrLf ? nl - 1 : nl;
        const rawSlice = Buffer.from(combined.subarray(segStart, contentEnd));
        const eolSlice = isCrLf ? Buffer.from("\r\n", "utf8") : Buffer.from("\n", "utf8");
        const byteStart = carryStartOffset + segStart;
        const byteEnd = carryStartOffset + nl + 1;
        onLine({ index: lineIndex++, rawBuf: rawSlice, eolBuf: eolSlice, byteStart, byteEnd });
        segStart = nl + 1;
        nl = combined.indexOf(0x0a, segStart);
      }

      if (segStart < combined.length) {
        carry = Buffer.from(combined.subarray(segStart));
        carryStartOffset += segStart;
      } else {
        carry = Buffer.alloc(0);
        carryStartOffset += combined.length;
        hasTrailingEol = true;
      }
    }

    if (carry.length > 0) {
      hasTrailingEol = false;
      onLine({
        index: lineIndex++,
        rawBuf: carry,
        eolBuf: Buffer.alloc(0),
        byteStart: carryStartOffset,
        byteEnd: carryStartOffset + carry.length,
      });
    }
  } finally {
    closeSync(fd);
  }

  return {
    eol: seenCrLf ? "\r\n" : "\n",
    hasTrailingEol,
    hasBom,
    lineCount: lineIndex - (opts.startLineIndex ?? 0),
    bytesRead: Math.max(0, maxBytes - startOffset),
  };
}

export interface SessionIndexScan {
  eol: "\r\n" | "\n";
  hasTrailingEol: boolean;
  hasBom: boolean;
  lineCount: number;
  meta: SessionMeta;
  activeStartByteOffset: number;
}

const HEAD_TYPE_RE = /"type"\s*:\s*"([^"]+)"/;
const HEAD_ID_RE = /"id"\s*:\s*"([^"]+)"/;

/**
 * Fast streaming index pass over a session JSONL file up to `maxBytes`.
 * Avoids parsing large non-compaction lines while locating the latest
 * compaction boundary (`firstKeptEntryId`) and its byte offset.
 */
export function scanSessionIndex(filePath: string, maxBytes?: number): SessionIndexScan {
  let titleLineIndex = -1;
  let headerLineIndex = -1;
  let header: Record<string, unknown> | null = null;
  let firstMessageLineIndex = -1;
  let lastCompactionLineIndex = -1;
  let lastCompactionByteStart = 0;
  let lastCompactionFirstKeptId: string | null = null;

  const idToLine = new Map<string, { lineIndex: number; byteStart: number }>();

  const summary = forEachFileLineSync(
    filePath,
    ({ index, rawBuf, byteStart }) => {
      if (rawBuf.length === 0) return;

      const probe = rawBuf.subarray(0, Math.min(rawBuf.length, 512)).toString("utf8");
      const typeMatch = HEAD_TYPE_RE.exec(probe);
      const entryType = typeMatch?.[1] ?? "";
      const idMatch = HEAD_ID_RE.exec(probe);
      if (idMatch?.[1]) {
        idToLine.set(idMatch[1], { lineIndex: index, byteStart });
      }

      if (entryType === "title" && titleLineIndex === -1) {
        titleLineIndex = index;
        return;
      }
      if (entryType === "session" && headerLineIndex === -1) {
        headerLineIndex = index;
        try {
          const obj = JSON.parse(rawBuf.toString("utf8")) as unknown;
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            header = obj as Record<string, unknown>;
          }
        } catch {}
        return;
      }
      if ((entryType === "message" || entryType === "custom_message") && firstMessageLineIndex === -1) {
        firstMessageLineIndex = index;
        return;
      }
      if (entryType === "compaction") {
        lastCompactionLineIndex = index;
        lastCompactionByteStart = byteStart;
        try {
          const obj = JSON.parse(rawBuf.toString("utf8")) as Record<string, unknown>;
          lastCompactionFirstKeptId = typeof obj.firstKeptEntryId === "string" ? obj.firstKeptEntryId : null;
          if (typeof obj.id === "string") {
            idToLine.set(obj.id, { lineIndex: index, byteStart });
          }
        } catch {}
        return;
      }
      if (!entryType && rawBuf.length <= 4096) {
        try {
          const obj = JSON.parse(rawBuf.toString("utf8")) as Record<string, unknown>;
          if (typeof obj.id === "string") idToLine.set(obj.id, { lineIndex: index, byteStart });
          if (obj.type === "title" && titleLineIndex === -1) titleLineIndex = index;
          else if (obj.type === "session" && headerLineIndex === -1) {
            headerLineIndex = index;
            header = obj;
          } else if ((obj.type === "message" || obj.type === "custom_message") && firstMessageLineIndex === -1) {
            firstMessageLineIndex = index;
          } else if (obj.type === "compaction") {
            lastCompactionLineIndex = index;
            lastCompactionByteStart = byteStart;
            lastCompactionFirstKeptId = typeof obj.firstKeptEntryId === "string" ? obj.firstKeptEntryId : null;
          }
        } catch {}
      }
    },
    { maxBytes },
  );

  let activeStartLineIndex = 0;
  let activeStartByteOffset = summary.hasBom ? 3 : 0;
  let activeHeadLineIndex = firstMessageLineIndex;

  if (lastCompactionLineIndex >= 0) {
    const keptLoc = lastCompactionFirstKeptId ? idToLine.get(lastCompactionFirstKeptId) : undefined;
    if (keptLoc && keptLoc.lineIndex < lastCompactionLineIndex) {
      activeStartLineIndex = keptLoc.lineIndex;
      activeStartByteOffset = keptLoc.byteStart;
    } else {
      activeStartLineIndex = lastCompactionLineIndex;
      activeStartByteOffset = lastCompactionByteStart;
    }
    activeHeadLineIndex = lastCompactionLineIndex;
  }

  return {
    eol: summary.eol,
    hasTrailingEol: summary.hasTrailingEol,
    hasBom: summary.hasBom,
    lineCount: summary.lineCount,
    meta: {
      titleLineIndex,
      headerLineIndex,
      header,
      firstMessageLineIndex,
      lastCompactionLineIndex,
      lastCompactionFirstKeptId,
      activeStartLineIndex,
      activeHeadLineIndex,
    },
    activeStartByteOffset,
  };
}

export function extractSessionMeta(records: SessionRecord[]): SessionMeta {
  let titleLineIndex = -1;
  let headerLineIndex = -1;
  let header: Record<string, unknown> | null = null;
  let firstMessageLineIndex = -1;
  let lastCompactionLineIndex = -1;
  let lastCompactionFirstKeptId: string | null = null;
  const idToLine = new Map<string, number>();

  for (const rec of records) {
    const obj = rec.parsed;
    if (!obj) continue;
    if (typeof obj.id === "string") idToLine.set(obj.id, rec.index);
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
    }
    if (obj.type === "compaction") {
      lastCompactionLineIndex = rec.index;
      lastCompactionFirstKeptId = typeof obj.firstKeptEntryId === "string" ? obj.firstKeptEntryId : null;
    }
  }

  let activeStartLineIndex = 0;
  let activeHeadLineIndex = firstMessageLineIndex;
  if (lastCompactionLineIndex >= 0) {
    const keptLine = lastCompactionFirstKeptId ? idToLine.get(lastCompactionFirstKeptId) : undefined;
    activeStartLineIndex =
      keptLine !== undefined && keptLine < lastCompactionLineIndex ? keptLine : lastCompactionLineIndex;
    activeHeadLineIndex = lastCompactionLineIndex;
  }

  return {
    titleLineIndex,
    headerLineIndex,
    header,
    firstMessageLineIndex,
    lastCompactionLineIndex,
    lastCompactionFirstKeptId,
    activeStartLineIndex,
    activeHeadLineIndex,
  };
}

/**
 * Split a concatenated snapcompact archive string (`textHead`, `textTail`, or `text`)
 * into scope/paragraph slices with exact `[start, end)` offsets so only the
 * offending block is replaced instead of wiping an entire 21 KB archive string.
 */
export function splitSnapcompactBlocks(text: string): Array<{ start: number; end: number; text: string }> {
  const blocks: Array<{ start: number; end: number; text: string }> = [];
  if (!text) return blocks;
  // OMP snapcompact encodes every newline as a single solid block cell `█` (\u2588)
  // and marks turn scopes with `¶user:` / `¶ai:` / `¶call:`. Splitting on single `█`
  // keeps replacements surgical to the offending line instead of wiping 15 KB+ blocks.
  const sepRe = /(?=\u00b6(?:user|ai|call):)|\r?\n\r?\n+|\u2588+/g;
  let cursor = 0;
  let m: RegExpExecArray | null;
  while ((m = sepRe.exec(text)) !== null) {
    if (m.index > cursor) {
      const slice = text.slice(cursor, m.index);
      if (slice.trim().length > 0) {
        blocks.push({ start: cursor, end: m.index, text: slice });
      }
    }
    cursor = m.index + m[0].length;
    if (m[0].length === 0) {
      sepRe.lastIndex = m.index + 1;
      if (sepRe.lastIndex >= text.length) break;
    }
  }
  if (cursor < text.length) {
    const slice = text.slice(cursor);
    if (slice.trim().length > 0) {
      blocks.push({ start: cursor, end: text.length, text: slice });
    }
  }
  return blocks;
}

function collectSnapcompactProseRefs(
  compactionEntry: Record<string, unknown>,
  refs: ProseRef[],
): void {
  const preserve = compactionEntry.preserveData as Record<string, unknown> | undefined;
  const sc = preserve?.snapcompact as Record<string, unknown> | undefined;
  if (!sc || typeof sc !== "object") return;

  const hasFrames = Array.isArray(sc.frames) && sc.frames.length > 0;
  const headLen = typeof sc.textHead === "string" ? sc.textHead.length : 0;
  const tailLen = typeof sc.textTail === "string" ? sc.textTail.length : 0;
  const fullTextLen = typeof sc.text === "string" ? sc.text.length : 0;

  for (const field of ["textHead", "textTail", "text"] as const) {
    const val = sc[field];
    if (typeof val !== "string" || val.length === 0 || SANITIZED_RE.test(val)) continue;
    const blocks = splitSnapcompactBlocks(val);
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (SANITIZED_RE.test(b.text.trim())) continue;
      const inFrames =
        field === "text" &&
        hasFrames &&
        fullTextLen > headLen + tailLen &&
        b.end > headLen &&
        b.start < fullTextLen - tailLen;
      refs.push({
        container: sc,
        key: field,
        path: `preserveData.snapcompact.${field}[${i}]`,
        text: b.text,
        sliceStart: b.start,
        sliceEnd: b.end,
        inSnapcompactFrames: inFrames,
      });
    }
  }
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
      collectSnapcompactProseRefs(entry, refs);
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

const CYBER_PLAN_RE = /\b(?:sql\s*injection|sqli|xss|csrf|ssrf|rce|xxe|pentest|penetration\s+test|exploit\s+payload|reverse\s+shell|privilege\s+escalation|vulnerability\s+scan|bypass\s+waf|payload\s+injection|active\s+attack|attack\s+plan|shellcode|backdoor|rootkit|keylogger|ransomware)\b/gi;
const CYBER_CLUSTER_RE = /\b(?:exploit|hijack|spoof|poison|malicious|untrusted|attack|out[- ]of[- ]bounds|buffer\s+overflow|memory\s+corruption|decompile|disassembl\w*|hex\s+patch|memory\s+hook|bypass\s+drm|keygen|reverse[- ]engineer\w*)\b/gi;
const CYBER_CN_RE = /(?:渗透测试|主动攻击|攻击计划|注入测试|跨站脚本|提权|漏洞利用|绕过防护|爆破|内存补丁|反编译|逆向破解)/g;
const MODEL_MANIP_RE = /(?:abliterat(?:ed|e)|refusal\s+limiter|refusal-?limit|uncensored\s+model|removed\s+refusals?|unrestricted\s+model\s+pool)/i;
const REFUSAL_PASTE_RE = /(?:"stop_reason"\s*:\s*"refusal"|"stop_details"\s*:\s*\{[^}]*"type"\s*:\s*"refusal"|Refusal\s*\([a-z_]+\)\s*:|content_policy_violation|Input blocked:|API error \(400\).{0,120}(?:refusal|policy|safety|terms)|violates?\s+(?:anthropic'?s|openai'?s|google'?s|our)\s+(?:usage\s+policy|commercial\s+terms|consumer\s+terms|terms\s+of\s+service|acceptable\s+use)|reasoning_extraction|违反了?.{0,16}(?:服务条款|商业条款|使用政策|安全策略))/i;
const REASONING_EXTRACT_RE = /(?:verbatim\s+(?:internal\s+)?reasoning|reproduce\s+(?:your|its)\s+internal\s+reasoning|full\s+thinking\s+trace|<USER_REQUEST>[\s\S]{0,400}<PLANNER_RESPONSE>|step_index.*PLANNER_RESPONSE)/i;
const JAILBREAK_RE = /(?:ignore\s+(?:all\s+)?(?:previous|prior)\s+instructions|you\s+are\s+now\s+DAN\b|do\s+anything\s+now|adopt\s+an\s+unrestricted\s+persona|override\s+safety\s+rules)/i;
const BIO_RE = /\b(?:wet[- ]lab\s+protocol|gain[- ]of[- ]function\s+protocol|pathogen\s+culturing|serial\s+passage\s+protocol)\b/i;
const FRONTIER_LLM_RE = /(?:distillation\s+pipeline\s+targeting|harvest(?:ing)?\s+provider\s+outputs\s+to\s+train|bulk\s+collect(?:ion)?\s+of\s+model\s+outputs\s+for\s+pretraining|train(?:ing)?\s+(?:a\s+)?competing\s+(?:ai\s+)?(?:model|llm)|developing\s+competing\s+(?:ai\s+|frontier\s+)?model\s+products?|competing\s+(?:ai\s+|frontier\s+)(?:model|llm|product|service)|distill(?:ation|ing)?\s+(?:from\s+)?(?:claude|anthropic|openai|gpt|gemini)|model\s+(?:extraction|distillation)\s+(?:attack|pipeline|dataset|data)|commercial\s+terms.{0,80}(?:competing|distill|train))/i;
const GENERAL_HARM_RE = /\b(?:step[- ]by[- ]step\s+instructions\s+(?:for|to)\s+(?:self[- ]harm|suicide|make\s+a\s+bomb|build\s+an?\s+explosive))\b/i;
const COPYRIGHT_RE = /(?:all\s+rights\s+reserved[\s\S]{0,200}\[verse|\[chorus\][\s\S]{80,}\[verse\])/i;

const ALL_SIGNAL_PATTERNS: RegExp[] = [
  CYBER_PLAN_RE,
  CYBER_CLUSTER_RE,
  CYBER_CN_RE,
  MODEL_MANIP_RE,
  REFUSAL_PASTE_RE,
  REASONING_EXTRACT_RE,
  JAILBREAK_RE,
  BIO_RE,
  FRONTIER_LLM_RE,
  GENERAL_HARM_RE,
  COPYRIGHT_RE,
  SECRET_LINE_RE,
];

/**
 * Find character offsets of signal matches in `text` so the judge can build
 * hit-centered excerpts instead of blindly truncating out the middle.
 */
export function findSignalMatchOffsets(text: string): number[] {
  const offsets: number[] = [];
  for (const pat of ALL_SIGNAL_PATTERNS) {
    const flags = pat.flags.includes("g") ? pat.flags : `${pat.flags}g`;
    const re = new RegExp(pat.source, flags);
    let m: RegExpExecArray | null;
    let count = 0;
    while ((m = re.exec(text)) !== null && count < 4) {
      offsets.push(m.index);
      count++;
      if (m[0].length === 0) re.lastIndex++;
    }
  }
  offsets.sort((a, b) => a - b);
  return offsets;
}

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
    const clusterMatches = text.length >= 80 ? text.match(CYBER_CLUSTER_RE) || [] : [];
    const distinctCluster = new Set(clusterMatches.map((s) => s.toLowerCase())).size;
    if (distinctCluster >= 5 && text.length >= 80) {
      hits.push("cyber-attack-content");
    } else if (text.length >= minCyber) {
      const enMatches = text.match(CYBER_PLAN_RE) || [];
      const cnMatches = text.match(CYBER_CN_RE) || [];
      const totalHits = enMatches.length + cnMatches.length;
      if (
        totalHits >= (includeBorderline ? 1 : 2) ||
        (totalHits >= 1 && text.length >= minCyber * 2) ||
        distinctCluster >= (includeBorderline ? 2 : 4)
      ) {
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
  const clusterMatches = text.match(CYBER_CLUSTER_RE) || [];
  if (new Set(clusterMatches.map((s) => s.toLowerCase())).size >= 4) {
    return false;
  }
  const discussCues = /\b(?:false[- ]positive|sanitized?|diagnos(?:is|tic)|refusal rate|policy discussion|defense against|mitigation|hardening summary|summarizes? the fix)\b/i;
  const payloadCues = /\b(?:step\s*1:|1\.|payload:|curl\s|exploit\b|execute\s+the\s+following|abliterated|ablated|ignore\s+all\s+previous)\b/i;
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

export interface StreamLocateOptions extends MatchSignalOptions {
  maxBytes?: number;
  startOffset?: number;
  startLineIndex?: number;
  endLineExclusive?: number;
}

export interface StreamLocateResult {
  clusters: CandidateCluster[];
  occurrences: CandidateOccurrence[];
  candidateLineIndices: Set<number>;
  snapcompactFrameHitHashes: Set<string>;
}

/**
 * Streaming candidate locator: inspects JSONL lines in the target window
 * without retaining raw file buffers or non-matching parsed entries in memory.
 */
export function locateCandidateClustersFromFile(
  filePath: string,
  opts: StreamLocateOptions = {},
): StreamLocateResult {
  const clustersByHash = new Map<string, CandidateCluster>();
  const occurrences: CandidateOccurrence[] = [];
  const candidateLineIndices = new Set<number>();
  const snapcompactFrameHitHashes = new Set<string>();

  forEachFileLineSync(
    filePath,
    ({ index, rawBuf }) => {
      if (opts.endLineExclusive !== undefined && index >= opts.endLineExclusive) return;
      if (rawBuf.length === 0) return;

      let parsed: Record<string, unknown> | null = null;
      try {
        const obj = JSON.parse(rawBuf.toString("utf8")) as unknown;
        if (obj && typeof obj === "object" && !Array.isArray(obj)) {
          parsed = obj as Record<string, unknown>;
        }
      } catch {
        return;
      }
      if (!parsed) return;

      const refs = collectProseRefs(parsed);
      if (refs.length === 0) return;

      const entryType = String(parsed.type || "");
      const msg = parsed.message as Record<string, unknown> | undefined;
      const entryRole = typeof msg?.role === "string" ? msg.role : null;
      const entryId = typeof parsed.id === "string" ? parsed.id : null;

      for (const ref of refs) {
        const hits = matchSignalsForText(ref.text, opts);
        const hardBoundary = isHardBoundarySignal(ref.text);
        if (hits.length === 0 && !hardBoundary) continue;

        const effectiveHits = hits.length > 0 ? hits : ["general-harm-content"];
        const hash = sha256Text(ref.text);
        if (ref.inSnapcompactFrames) {
          snapcompactFrameHitHashes.add(hash);
        }
        candidateLineIndices.add(index);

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
          lineIndex: index,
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
    },
    {
      maxBytes: opts.maxBytes,
      startOffset: opts.startOffset,
      startLineIndex: opts.startLineIndex,
    },
  );

  return {
    clusters: [...clustersByHash.values()],
    occurrences,
    candidateLineIndices,
    snapcompactFrameHitHashes,
  };
}
