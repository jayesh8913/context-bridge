import type { SourcePlatform, TargetPlatform } from "../core/ir";

export type TabPlatform =
  | "chatgpt"
  | "claude"
  | "gemini"
  | "perplexity"
  | "deepseek"
  | "grok"
  | "other";

export interface ActiveTabStatus {
  tabId?: number;
  platform: TabPlatform;
  url?: string;
  title?: string;
  conversationId?: string;
}

export interface SerializedAssetPayload {
  blobId: string;
  filename: string;
  mimeType: string;
  origin: "user-upload" | "ai-generated";
  assetPointer?: string;
  prompt?: string;
  base64: string;
}

export interface ExtractChatGptResponse {
  ok: boolean;
  error?: string;
  rawConversation?: unknown;
  fallbackTurns?: Array<{
    role: "user" | "assistant";
    text: string;
    codeBlocks: Array<{ language: string; code: string }>;
  }>;
  title?: string;
  conversationId?: string;
  method?: "api-tree" | "dom-fallback";
  assets?: SerializedAssetPayload[];
  customInstructions?: {
    aboutUser?: string;
    responseStyle?: string;
  };
}

export interface ExtractUniversalResponse {
  ok: boolean;
  platform: SourcePlatform;
  method?: "api-tree" | "dom-fallback";
  conversationId?: string;
  title?: string;
  turns?: Array<{
    role: "user" | "assistant";
    text: string;
    codeBlocks: Array<{ language: string; code: string }>;
  }>;
  error?: string;
}

export interface InjectHandoffPayload {
  handoffMarkdown: string;
  handoffFilename: string;
  primingPrompt: string;
  assets: Array<{
    filename: string;
    mimeType: string;
    base64: string;
  }>;
}

export interface InjectHandoffResponse {
  ok: boolean;
  filesAttached: number;
  promptInserted: boolean;
  method?: string;
  error?: string;
}

export type RuntimeMessage =
  | { type: "GET_ACTIVE_TAB_STATUS" }
  | { type: "EXTRACT_ACTIVE_SOURCE"; includeCustomInstructions?: boolean }
  | { type: "EXTRACT_ACTIVE_CHATGPT"; includeCustomInstructions?: boolean }
  | { type: "EXTRACT_UNIVERSAL_THREAD" }
  | { type: "INJECT_TARGET_HANDOFF"; target: TargetPlatform; payload: InjectHandoffPayload }
  | { type: "INJECT_UNIVERSAL_HANDOFF"; payload: InjectHandoffPayload }
  | { type: "DISMISS_PANEL" }
  | { type: "TAB_STATUS_CHANGED"; status: ActiveTabStatus };
