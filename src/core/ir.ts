export type SourcePlatform =
  | "chatgpt"
  | "claude"
  | "gemini"
  | "perplexity"
  | "deepseek"
  | "grok"
  | "generic-web"
  | "pasted-text"
  | "export-json"
  | "combined";

export type TargetPlatform =
  | "active-tab"
  | "gemini"
  | "chatgpt"
  | "claude"
  | "perplexity"
  | "deepseek"
  | "grok";

export type ExtractionMethod =
  | "api-tree"
  | "dom-fallback"
  | "offline-export"
  | "pasted-text"
  | "merged";
export type TurnRole = "user" | "assistant" | "tool" | "system";

export type ContentBlock =
  | {
      kind: "text";
      text: string;
    }
  | {
      kind: "code";
      language: string;
      code: string;
      filename?: string;
      artifactKey?: string;
    }
  | {
      kind: "canvas";
      title: string;
      language?: string;
      content: string;
      canvasId: string;
      version?: number;
    }
  | {
      kind: "image";
      origin: "user-upload" | "ai-generated";
      assetPointer?: string;
      blobId?: string;
      filename?: string;
      mimeType?: string;
      width?: number;
      height?: number;
      prompt?: string;
      alt?: string;
    }
  | {
      kind: "audio";
      transcript?: string;
      durationSeconds?: number;
      filename?: string;
    }
  | {
      kind: "video";
      filename?: string;
      durationSeconds?: number;
      keyframeNotes?: string[];
    }
  | {
      kind: "file";
      filename: string;
      mimeType?: string;
      sizeBytes?: number;
      blobId?: string;
      schemaPreview?: string;
      referencedSummary?: string;
    }
  | {
      kind: "tool_summary";
      toolName: string;
      summary: string;
    };

export interface TurnNode {
  id: string;
  role: TurnRole;
  createdAt?: number;
  blocks: ContentBlock[];
  /** True when the turn only contained internal tool plumbing or empty thinking traces. */
  isNoise?: boolean;
  /** Index into `ConversationIR.sourceThreads` when multiple chats are combined. */
  sourceThreadIndex?: number;
}

export interface SourceThreadMeta {
  id: string;
  title: string;
  sourcePlatform: SourcePlatform;
}

export interface BranchStats {
  totalNodes: number;
  activeNodes: number;
  prunedBranches: number;
}

export interface HiddenSystemContext {
  customInstructions?: {
    aboutUser?: string;
    responseStyle?: string;
  };
  memoryEntries?: string[];
}

export interface ConversationIR {
  schemaVersion: 1;
  id: string;
  title: string;
  sourcePlatform: SourcePlatform;
  extractionMethod: ExtractionMethod;
  extractedAt: number;
  sourceUrl?: string;
  modelSlug?: string;
  branchStats: BranchStats;
  hiddenContext?: HiddenSystemContext;
  sourceThreads?: SourceThreadMeta[];
  turns: TurnNode[];
}

export interface CapturedAsset {
  blobId: string;
  conversationId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  origin: "user-upload" | "ai-generated";
  assetPointer?: string;
  prompt?: string;
  blob: Blob;
}
