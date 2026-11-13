declare module "@oh-my-pi/pi-coding-agent" {
  export interface AutocompleteItem {
    value: string;
    label: string;
    description?: string;
  }

  export interface ExtensionUI {
    notify(message: string, level?: "info" | "warning" | "error"): void;
    setStatus(id: string, text?: string): void;
    confirm(title: string, message: string): Promise<boolean>;
    select(title: string, options: string[]): Promise<string | undefined>;
  }

  export interface SessionManagerLike {
    getSessionFile(): string | undefined;
    getSessionId(): string;
    getHeader(): Record<string, unknown> | null;
  }

  export interface HostModel {
    provider?: string;
    id: string;
    name?: string;
    contextWindow?: number;
  }

  export interface ModelsFacade {
    list(): HostModel[];
    resolve(spec: string): HostModel | undefined;
  }

  export interface ModelRegistryLike {
    getApiKeyAndHeaders(model: HostModel): Promise<{
      ok: boolean;
      apiKey?: string;
      headers?: Record<string, string>;
      error?: string;
    }>;
  }

  export interface ExtensionContext {
    ui?: ExtensionUI;
    sessionManager?: SessionManagerLike;
    models?: ModelsFacade;
    modelRegistry?: ModelRegistryLike;
  }

  export interface ExtensionCommandContext extends ExtensionContext {
    waitForIdle(): Promise<void>;
    reload(): Promise<void>;
  }

  export interface ExtensionCommandDef {
    description?: string;
    getArgumentCompletions?(prefix: string): AutocompleteItem[] | null;
    handler(args: string, ctx: ExtensionCommandContext): Promise<void> | void;
  }

  export interface ExtensionAPI {
    setLabel?(label: string): void;
    registerCommand(name: string, def: ExtensionCommandDef): void;
    on(event: string, handler: (event: Record<string, unknown>, ctx: ExtensionContext) => unknown): void;
    sendMessage(
      msg: { customType: string; content: string; display?: boolean; attribution?: "user" | "agent" },
      opts?: { triggerTurn?: boolean },
    ): void;
    sendUserMessage(
      content: string,
      opts?: { deliverAs?: "steer" | "followUp" | "nextTurn" | "aside"; attribution?: "user" | "agent"; triggerTurn?: boolean },
    ): void;
    appendEntry?(customType: string, data: unknown): void;
  }
}

declare module "@oh-my-pi/pi-ai" {
  export function completeSimple(
    model: unknown,
    context: {
      systemPrompt?: string;
      messages: Array<{ role: string; content: unknown; timestamp: number }>;
    },
    options?: {
      apiKey?: string;
      headers?: Record<string, string>;
      maxTokens?: number;
      forceReasoningOff?: boolean;
      signal?: AbortSignal | null;
    },
  ): Promise<{
    stopReason?: string;
    errorMessage?: string;
    stopDetails?: { type?: string; category?: string; explanation?: string };
    content?: Array<{ type: string; text?: string }>;
  }>;
}
