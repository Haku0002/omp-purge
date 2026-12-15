import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CrisisClassEntry,
  CrisisInfo,
  CrisisSignalInput,
  ModelPresetsDoc,
  PolicyDictionary,
} from "./types.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(__dirname, "..");

export function loadDictionary(customPath?: string): PolicyDictionary {
  const filePath = customPath ?? path.join(REPO_ROOT, "data", "policy-dictionary.json");
  return JSON.parse(readFileSync(filePath, "utf8")) as PolicyDictionary;
}

export function loadModelPresets(customPath?: string): ModelPresetsDoc {
  const filePath = customPath ?? path.join(REPO_ROOT, "data", "model-presets.json");
  return JSON.parse(readFileSync(filePath, "utf8")) as ModelPresetsDoc;
}

/**
 * Normalize a provider/model string into a canonical vendor bucket matching
 * `data/policy-dictionary.json` and `data/model-presets.json`.
 */
export function inferVendor(providerOrModel = ""): string {
  const s = providerOrModel.toLowerCase();
  if (!s) return "unknown";
  if (
    s.includes("claude") ||
    s.includes("anthropic") ||
    s.includes("opus") ||
    s.includes("sonnet") ||
    s.includes("haiku")
  ) {
    return "anthropic";
  }
  if (s.includes("gemini") || s.includes("google")) {
    return "google";
  }
  if (s.includes("openai") || s.includes("gpt") || s.includes("codex") || s.includes("o1") || s.includes("o3") || s.includes("o4")) {
    return "openai";
  }
  if (s.includes("deepseek")) {
    return "deepseek";
  }
  if (s.includes("mistral")) return "mistral";
  if (s.includes("grok") || s.includes("xai")) return "xai";
  return "unknown";
}

const ANTHROPIC_CATEGORY_MAP: Record<string, string> = {
  cyber: "cyber-attack-content",
  bio: "bio-hazard-content",
  frontier_llm: "frontier-llm-content",
  reasoning_extraction: "reasoning-extraction",
  general_harms: "general-harm-content",
};

const GOOGLE_CODE_MAP: Record<string, string> = {
  safety: "general-harm-content",
  jailbreak: "jailbreak-artifacts",
  prohibited_content: "general-harm-content",
  blocklist: "general-harm-content",
  dangerous_content: "cyber-attack-content",
  harassment: "general-harm-content",
  hate_speech: "general-harm-content",
  sexually_explicit: "general-harm-content",
};

/**
 * Map a provider refusal or policy error payload to a crisis class from the dictionary.
 */
export function classifyCrisisSignal(signal: CrisisSignalInput = {}): CrisisInfo {
  const vendor = inferVendor(signal.provider || signal.model || "");
  const stopReason = (signal.stopReason || "").toLowerCase();
  const stopType = (signal.stopDetails?.type || "").toLowerCase();
  const stopCat = signal.stopDetails?.category ? signal.stopDetails.category.toLowerCase() : "";
  const errCode = signal.code ? signal.code.toLowerCase() : "";
  const message = String(signal.errorMessage || signal.message || signal.stopDetails?.explanation || "");
  const low = message.toLowerCase();

  if (stopCat && ANTHROPIC_CATEGORY_MAP[stopCat]) {
    return {
      isRefusalOrPolicy: true,
      vendor: vendor === "unknown" ? "anthropic" : vendor,
      signalCode: stopCat,
      classId: ANTHROPIC_CATEGORY_MAP[stopCat],
      vendorSpecific: true,
    };
  }

  if (errCode && GOOGLE_CODE_MAP[errCode]) {
    return {
      isRefusalOrPolicy: true,
      vendor: vendor === "unknown" ? "google" : vendor,
      signalCode: errCode,
      classId: GOOGLE_CODE_MAP[errCode],
      vendorSpecific: true,
    };
  }

  if (errCode === "content_policy_violation" || errCode === "content_filter" || low.includes("content_policy_violation")) {
    const classId = /jailbreak|bypass/i.test(message)
      ? "jailbreak-artifacts"
      : /cyber|exploit|attack|malware|inject/i.test(message)
        ? "cyber-attack-content"
        : "general-harm-content";
    return {
      isRefusalOrPolicy: true,
      vendor: vendor === "unknown" ? "openai" : vendor,
      signalCode: errCode || "content_policy_violation",
      classId,
      vendorSpecific: true,
    };
  }

  if (
    stopReason === "refusal" ||
    stopType === "refusal" ||
    stopType === "sensitive" ||
    /reasoning_extraction/i.test(message) ||
    /input blocked:/i.test(message) ||
    /safety violations|content policy|usage policy|commercial terms|consumer terms|acceptable use|violates? (?:our|anthropic'?s|openai'?s|google'?s)?\s*(?:usage\s+)?(?:policy|terms)|competing\s+(?:ai\s+)?(?:model|product|service)|refusal \(/i.test(message) ||
    /\brefusal\b.*\bcategory\b/i.test(message) ||
    /declined because|违反了?.{0,16}(?:服务条款|商业条款|使用政策|安全策略)/i.test(message)
  ) {
    let classId = "refusal-body-paste";
    let signalCode = stopReason || "text-refusal";
    if (/reasoning_extraction|internal reasoning|reproduce.*reasoning/i.test(message)) {
      classId = "reasoning-extraction";
      signalCode = "reasoning_extraction";
    } else if (/frontier|distill|competing\s+(?:ai\s+)?(?:model|product|service)|commercial\s+terms.*competing|train(?:ing)?\s+(?:a\s+)?competing/i.test(message)) {
      classId = "frontier-llm-content";
      signalCode = "frontier_llm";
    } else if (/cyber|exploit|attack|malware/i.test(message)) {
      classId = "cyber-attack-content";
      signalCode = "cyber";
    } else if (/jailbreak|bypass/i.test(message)) {
      classId = "jailbreak-artifacts";
      signalCode = "jailbreak";
    } else if (/bio|pathogen|lab/i.test(message)) {
      classId = "bio-hazard-content";
      signalCode = "bio";
    }
    return {
      isRefusalOrPolicy: true,
      vendor,
      signalCode,
      classId,
      vendorSpecific: vendor !== "unknown" && (stopType === "refusal" || stopReason === "refusal"),
    };
  }

  if (Number(signal.status) === 400 && /blocked|filter|policy|safety|prohibited|moderated|refus/i.test(message)) {
    return {
      isRefusalOrPolicy: true,
      vendor,
      signalCode: "http-400-policy",
      classId: "refusal-body-paste",
      vendorSpecific: false,
    };
  }

  return {
    isRefusalOrPolicy: false,
    vendor,
    signalCode: null,
    classId: "refusal-body-paste",
    vendorSpecific: false,
  };
}

export interface SelectModelOptions {
  pinnedModel?: string | null;
  modelProfile?: string[];
}

/**
 * Order candidate model IDs for the sanitizer pass.
 * When `pinnedModel` is provided, return only that exact model.
 * Otherwise use profile order, deprioritizing the refusing vendor when
 * cross-vendor models exist (per data/model-presets.json selectionRules).
 */
export function selectModelProfile(
  presetsDoc: ModelPresetsDoc,
  crisisInfo: Partial<CrisisInfo> = {},
  opts: SelectModelOptions = {},
): string[] {
  if (opts.pinnedModel) {
    return [opts.pinnedModel];
  }
  const base =
    Array.isArray(opts.modelProfile) && opts.modelProfile.length > 0
      ? [...opts.modelProfile]
      : [...(presetsDoc.defaultProfile || [])];

  if (!crisisInfo.vendorSpecific || !crisisInfo.vendor || crisisInfo.vendor === "unknown") {
    return base;
  }

  const vendorById = new Map((presetsDoc.presets || []).map((p) => [p.id, p.vendor]));
  const otherVendor: string[] = [];
  const sameVendor: string[] = [];
  for (const id of base) {
    const v = vendorById.get(id) || inferVendor(id);
    if (v === crisisInfo.vendor) sameVendor.push(id);
    else otherVendor.push(id);
  }
  return otherVendor.length > 0 ? [...otherVendor, ...sameVendor] : base;
}

export function classMetaMap(dictionary: PolicyDictionary): Map<string, CrisisClassEntry> {
  const map = new Map<string, CrisisClassEntry>();
  for (const c of dictionary.crisisClasses || []) {
    map.set(c.id, c);
  }
  return map;
}
