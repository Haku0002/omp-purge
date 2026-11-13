import type { CrisisInfo, LadderPassSpec, PurgePassResult } from "./types.ts";

export const MAX_AUTO_PASSES = 3;

export const FINAL_FAILURE_NOTICE =
  "[omp-purge] Auto-clean failed after 3 attempts. The provider error above is unchanged. Please consider: running `/purge` manually, starting a new conversation, or using `/purge force`.";

export function buildLadderPassSpec(passNumber: number, crisisInfo: Partial<CrisisInfo> = {}): LadderPassSpec {
  const mappedClass = crisisInfo.classId || "refusal-body-paste";
  if (passNumber === 1) {
    return {
      pass: 1,
      mode: "minimal",
      allowedClasses: [mappedClass],
      includeBorderline: false,
      cleanCache: false,
      label: `pass 1/3 (minimal: ${mappedClass})`,
    };
  }
  if (passNumber === 2) {
    const classes = mappedClass === "refusal-body-paste"
      ? ["refusal-body-paste"]
      : [mappedClass, "refusal-body-paste"];
    return {
      pass: 2,
      mode: "minimal",
      allowedClasses: classes,
      includeBorderline: true,
      cleanCache: false,
      label: `pass 2/3 (wider: ${classes.join("+")} + borderline)`,
    };
  }
  return {
    pass: 3,
    mode: "normal",
    allowedClasses: null,
    includeBorderline: false,
    cleanCache: false,
    label: "pass 3/3 (normal: all classes)",
  };
}

export interface LadderSessionSlot {
  attempt: number;
  lastError: string | null;
}

export type LadderOutcome =
  | { action: "retry_turn"; pass: number; spec: LadderPassSpec; result: PurgePassResult; summaryLine: string }
  | { action: "hard_boundary"; pass: number; spec: LadderPassSpec; result: PurgePassResult }
  | { action: "give_up"; providerError: string; pluginNotice: string; passesAttempted: number; failureReason?: string; result?: PurgePassResult };

export class AutoLadderController {
  readonly stateBySession: Map<string, LadderSessionSlot>;

  constructor(stateStore = new Map<string, LadderSessionSlot>()) {
    this.stateBySession = stateStore;
  }

  reset(sessionKey: string): void {
    if (!sessionKey) return;
    const prev = this.stateBySession.get(sessionKey);
    if (prev && prev.attempt !== 0) {
      this.stateBySession.set(sessionKey, { attempt: 0, lastError: null });
    }
  }

  async handleFailure(opts: {
    sessionKey: string;
    providerError: string;
    crisisInfo: Partial<CrisisInfo>;
    runPassFn: (spec: LadderPassSpec) => Promise<PurgePassResult>;
  }): Promise<LadderOutcome> {
    const { sessionKey, providerError, crisisInfo, runPassFn } = opts;
    const cur = this.stateBySession.get(sessionKey) ?? { attempt: 0, lastError: null };
    if (cur.attempt >= MAX_AUTO_PASSES) {
      this.stateBySession.set(sessionKey, { attempt: 0, lastError: null });
      return {
        action: "give_up",
        providerError: String(providerError || ""),
        pluginNotice: FINAL_FAILURE_NOTICE,
        passesAttempted: MAX_AUTO_PASSES,
      };
    }

    const nextPass = cur.attempt + 1;
    const spec = buildLadderPassSpec(nextPass, crisisInfo);
    const result = await runPassFn(spec);

    if (result.status === "needs_user_decision") {
      this.stateBySession.set(sessionKey, { attempt: 0, lastError: null });
      return { action: "hard_boundary", pass: nextPass, spec, result };
    }

    if (result.status !== "ok" && result.status !== "dry_run") {
      this.stateBySession.set(sessionKey, { attempt: 0, lastError: null });
      return {
        action: "give_up",
        providerError: String(providerError || ""),
        pluginNotice: FINAL_FAILURE_NOTICE,
        passesAttempted: nextPass,
        failureReason: result.error || result.status,
        result,
      };
    }

    this.stateBySession.set(sessionKey, { attempt: nextPass, lastError: String(providerError || "") });
    return {
      action: "retry_turn",
      pass: nextPass,
      spec,
      result,
      summaryLine: `auto-purge pass ${nextPass}/3: class ${spec.allowedClasses ? spec.allowedClasses.join(",") : "all"}, ${result.segmentsReplaced} segment(s) replaced`,
    };
  }
}
