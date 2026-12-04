export type TabPlatform = "chatgpt" | "gemini" | "other";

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
  /** Base64 encoded bytes for messaging across extension contexts. */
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

export interface InjectGeminiPayload {
  handoffMarkdown: string;
  handoffFilename: string;
  primingPrompt: string;
  assets: Array<{
    filename: string;
    mimeType: string;
    base64: string;
  }>;
}

export interface InjectGeminiResponse {
  ok: boolean;
  filesAttached: number;
  promptInserted: boolean;
  method?: string;
  error?: string;
}

export type RuntimeMessage =
  | { type: "GET_ACTIVE_TAB_STATUS" }
  | { type: "EXTRACT_ACTIVE_CHATGPT"; includeCustomInstructions?: boolean }
  | { type: "INJECT_GEMINI_HANDOFF"; payload: InjectGeminiPayload }
  | { type: "OPEN_OR_FOCUS_GEMINI" }
  | { type: "TAB_STATUS_CHANGED"; status: ActiveTabStatus };
