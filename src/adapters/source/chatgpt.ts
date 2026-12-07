import type {
  ContentBlock,
  ConversationIR,
  HiddenSystemContext,
  TurnNode,
  TurnRole,
} from "../../core/ir";

export interface RawChatGptConversation {
  id?: string;
  conversation_id?: string;
  title?: string;
  create_time?: number;
  update_time?: number;
  current_node?: string;
  mapping?: Record<string, RawMappingNode>;
  default_model_slug?: string;
}

interface RawMappingNode {
  id: string;
  parent?: string | null;
  children?: string[];
  message?: RawMessage | null;
}

interface RawMessage {
  id?: string;
  recipient?: string;
  author?: {
    role?: string;
    name?: string;
  };
  create_time?: number;
  content?: {
    content_type?: string;
    parts?: Array<string | Record<string, any>>;
    text?: string;
    language?: string;
    result?: string;
    thoughts?: Array<{ summary?: string; content?: string }>;
  };
  metadata?: {
    model_slug?: string;
    is_visually_hidden_from_conversation?: boolean;
    attachments?: Array<{
      id?: string;
      name?: string;
      mime_type?: string;
      size?: number;
    }>;
    canvas?: {
      textdoc_id?: string;
      title?: string;
      type?: string;
      content?: string;
      version?: number;
    };
  };
}

export interface ExportConversationSummary {
  id: string;
  title: string;
  updateTime: number;
  turnCount: number;
  raw: RawChatGptConversation;
}

const FENCE_RE = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;

/** Strip proprietary ChatGPT UI markup (<badge>, <FileCite>, private-use citation tokens). */
export function stripChatGptUiMarkup(text: string): string {
  return text
    .replace(/<badge[^>]*>([\s\S]*?)<\/badge>/gi, "$1")
    .replace(/<\/?(?:FileCite|ImageCite|cite|attribution)[^>]*\/?>/gi, "")
    .replace(/\ue200[^\ue201]*\ue202/g, "")
    .replace(/【\d+†[^】]*】/g, "")
    .trim();
}

export function splitTextAndCodeBlocks(rawText: string): ContentBlock[] {
  const cleaned = stripChatGptUiMarkup(rawText);
  const blocks: ContentBlock[] = [];
  let cursor = 0;
  FENCE_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  while ((match = FENCE_RE.exec(cleaned)) !== null) {
    const before = cleaned.slice(cursor, match.index).trim();
    if (before) {
      blocks.push({ kind: "text", text: before });
    }
    const language = (match[1] || "text").trim().toLowerCase();
    const code = (match[2] || "").replace(/\n$/, "");
    blocks.push({
      kind: "code",
      language,
      code,
      artifactKey: inferCodeArtifactKey(language, before),
    });
    cursor = match.index + match[0].length;
  }

  const tail = cleaned.slice(cursor).trim();
  if (tail) {
    blocks.push({ kind: "text", text: tail });
  }
  return blocks;
}

function inferCodeArtifactKey(language: string, precedingText: string): string | undefined {
  const fileMatch = precedingText.match(/([A-Za-z0-9_./-]+\.[a-zA-Z0-9]{1,8})[\s`*:"')\]-]*$/);
  if (fileMatch?.[1]) {
    return `file:${fileMatch[1].toLowerCase()}`;
  }
  const fnMatch = precedingText.match(/\b(function|class|component|schema|config)\s+`?([A-Za-z0-9_-]+)`?/i);
  if (fnMatch?.[2]) {
    return `${language}:${fnMatch[2].toLowerCase()}`;
  }
  return undefined;
}

function normalizeRole(role?: string): TurnRole {
  if (role === "user") return "user";
  if (role === "assistant") return "assistant";
  if (role === "tool") return "tool";
  return "system";
}

function findLeafNodeId(mapping: Record<string, RawMappingNode>, currentNode?: string): string | null {
  if (currentNode && mapping[currentNode]) {
    return currentNode;
  }
  let bestId: string | null = null;
  let bestTime = -1;
  for (const [id, node] of Object.entries(mapping)) {
    const hasChildren = Array.isArray(node.children) && node.children.length > 0;
    const t = node.message?.create_time ?? 0;
    if (!hasChildren && t >= bestTime) {
      bestTime = t;
      bestId = id;
    }
  }
  return bestId;
}

function isInternalToolPlumbing(msg: RawMessage, role: TurnRole): boolean {
  // Assistant calls directed to internal tools (python, files, web, browser, etc.)
  if (
    role === "assistant" &&
    msg.recipient &&
    msg.recipient !== "all" &&
    !msg.recipient.startsWith("canmore")
  ) {
    return true;
  }

  if (role === "tool") {
    const partsText = Array.isArray(msg.content?.parts)
      ? msg.content.parts.filter((p): p is string => typeof p === "string").join("\n")
      : msg.content?.text ?? "";

    // Raw multi-page PDF OCR dumps & internal files.find JSON responses are tool plumbing
    if (
      partsText.includes("<PARSED TEXT FOR PAGE:") ||
      partsText.includes("<IMAGE FOR PAGE:") ||
      partsText.includes('"api_tool_source"')
    ) {
      return true;
    }
  }

  return false;
}

function extractMessageBlocks(msg: RawMessage): { blocks: ContentBlock[]; isNoise: boolean } {
  const blocks: ContentBlock[] = [];
  const content = msg.content;
  const contentType = content?.content_type ?? "text";
  const role = normalizeRole(msg.author?.role);

  if (msg.metadata?.is_visually_hidden_from_conversation) {
    return { blocks: [], isNoise: true };
  }

  if (contentType === "thoughts" || contentType === "reasoning_recap") {
    return { blocks: [], isNoise: true };
  }

  // Filter out internal tool-call plumbing & raw PDF OCR/files.find tool dumps
  if (isInternalToolPlumbing(msg, role)) {
    return { blocks: [], isNoise: true };
  }

  if (msg.metadata?.canvas?.content) {
    const c = msg.metadata.canvas;
    blocks.push({
      kind: "canvas",
      canvasId: c.textdoc_id || `canvas-${msg.id || "doc"}`,
      title: c.title || "Canvas Draft",
      language: c.type,
      content: c.content || "",
      version: c.version,
    });
  }

  const attachments = msg.metadata?.attachments ?? [];
  const handledFilenames = new Set<string>();

  if (contentType === "code" && typeof content?.text === "string") {
    if (role === "tool") {
      return { blocks: [], isNoise: true };
    }
    blocks.push({
      kind: "code",
      language: content.language || "python",
      code: content.text,
      artifactKey: "code-interpreter",
    });
  } else if (contentType === "execution_output" && typeof content?.text === "string") {
    const summaryText = content.text.trim();
    if (!summaryText) return { blocks: [], isNoise: true };
    blocks.push({
      kind: "tool_summary",
      toolName: msg.author?.name || "code_interpreter",
      summary: summaryText.slice(0, 400),
    });
  } else if (Array.isArray(content?.parts)) {
    for (const part of content.parts) {
      if (typeof part === "string") {
        blocks.push(...splitTextAndCodeBlocks(part));
      } else if (part && typeof part === "object") {
        const ctype = part.content_type;
        if (ctype === "image_asset_pointer" || part.asset_pointer) {
          // Ignore internal tool-generated PDF page renders
          if (role === "tool") continue;

          const isDalle = Boolean(part.metadata?.dalle?.prompt);
          const matchingAtt = attachments.find((a) => a.id && part.asset_pointer?.includes(a.id));
          if (matchingAtt?.name) handledFilenames.add(matchingAtt.name);

          blocks.push({
            kind: "image",
            origin: isDalle ? "ai-generated" : "user-upload",
            assetPointer: part.asset_pointer,
            filename: matchingAtt?.name,
            mimeType: matchingAtt?.mime_type,
            width: part.width,
            height: part.height,
            prompt: part.metadata?.dalle?.prompt,
          });
        } else if (ctype === "audio_transcription" && typeof part.text === "string") {
          blocks.push({
            kind: "audio",
            transcript: part.text,
            durationSeconds: part.duration,
          });
        } else if (ctype === "real_time_user_audio_video_asset_pointer") {
          if (part.audio_asset_pointer) {
            blocks.push({ kind: "audio", durationSeconds: part.audio_asset_pointer.duration });
          }
          if (part.video_asset_pointer) {
            blocks.push({ kind: "video", durationSeconds: part.video_asset_pointer.duration });
          }
        } else if (typeof part.text === "string") {
          blocks.push(...splitTextAndCodeBlocks(part.text));
        }
      }
    }
  } else if (typeof content?.text === "string") {
    blocks.push(...splitTextAndCodeBlocks(content.text));
  }

  for (const att of attachments) {
    if (!att.name || handledFilenames.has(att.name)) continue;
    if (att.mime_type?.startsWith("image/")) continue;
    blocks.push({
      kind: "file",
      filename: att.name,
      mimeType: att.mime_type,
      sizeBytes: att.size,
    });
  }

  const isNoise =
    blocks.length === 0 ||
    (role === "system" && contentType === "text" && blocks.every((b) => b.kind === "text" && !b.text.trim()));

  return { blocks, isNoise };
}

/**
 * Hydrate ChatGPT's conversation `mapping` DAG into a clean linear Canonical IR
 * containing ONLY the active branch from root to `current_node`.
 */
export function hydrateFromMappingJson(
  raw: RawChatGptConversation,
  options?: {
    sourceUrl?: string;
    hiddenContext?: HiddenSystemContext;
    extractionMethod?: ConversationIR["extractionMethod"];
  }
): ConversationIR {
  const mapping = raw.mapping ?? {};
  const totalNodes = Object.keys(mapping).length;
  const activeChain: RawMappingNode[] = [];

  let cursorId = findLeafNodeId(mapping, raw.current_node);
  const visited = new Set<string>();

  while (cursorId && mapping[cursorId] && !visited.has(cursorId)) {
    visited.add(cursorId);
    const node = mapping[cursorId]!;
    activeChain.push(node);
    cursorId = node.parent ?? null;
  }

  activeChain.reverse();

  const turns: TurnNode[] = [];
  let modelSlug = raw.default_model_slug;

  for (const node of activeChain) {
    const msg = node.message;
    if (!msg) continue;

    if (!modelSlug && msg.metadata?.model_slug) {
      modelSlug = msg.metadata.model_slug;
    }

    const role = normalizeRole(msg.author?.role);
    const { blocks, isNoise } = extractMessageBlocks(msg);
    if (blocks.length === 0 && isNoise) continue;

    turns.push({
      id: node.id,
      role,
      createdAt: msg.create_time,
      blocks,
      isNoise,
    });
  }

  const prunedNodes = Math.max(0, totalNodes - activeChain.length);

  return {
    schemaVersion: 1,
    id: raw.conversation_id || raw.id || `conv-${Date.now()}`,
    title: raw.title?.trim() || "Untitled ChatGPT Thread",
    sourcePlatform: options?.extractionMethod === "offline-export" ? "export-json" : "chatgpt",
    extractionMethod: options?.extractionMethod ?? "api-tree",
    extractedAt: Date.now(),
    sourceUrl: options?.sourceUrl,
    modelSlug,
    branchStats: {
      totalNodes,
      activeNodes: activeChain.length,
      prunedBranches: prunedNodes,
    },
    hiddenContext: options?.hiddenContext,
    turns,
  };
}

export function hydrateFromDomFallback(params: {
  conversationId: string;
  title: string;
  sourcePlatform?: ConversationIR["sourcePlatform"];
  sourceUrl?: string;
  turns: Array<{
    role: "user" | "assistant";
    text: string;
    codeBlocks: Array<{ language: string; code: string }>;
  }>;
  hiddenContext?: HiddenSystemContext;
}): ConversationIR {
  const irTurns: TurnNode[] = params.turns.map((t, index) => {
    const blocks: ContentBlock[] = [];
    if (t.text.trim()) {
      blocks.push(...splitTextAndCodeBlocks(t.text));
    }
    for (const cb of t.codeBlocks) {
      blocks.push({
        kind: "code",
        language: cb.language || "text",
        code: cb.code,
        artifactKey: inferCodeArtifactKey(cb.language || "text", t.text),
      });
    }
    return {
      id: `dom-turn-${index + 1}`,
      role: t.role,
      blocks,
    };
  });

  return {
    schemaVersion: 1,
    id: params.conversationId,
    title: params.title || "Web LLM Thread",
    sourcePlatform: params.sourcePlatform ?? "chatgpt",
    extractionMethod: "dom-fallback",
    extractedAt: Date.now(),
    sourceUrl: params.sourceUrl,
    branchStats: {
      totalNodes: irTurns.length,
      activeNodes: irTurns.length,
      prunedBranches: 0,
    },
    hiddenContext: params.hiddenContext,
    turns: irTurns,
  };
}

/**
 * Parse either a single exported ChatGPT conversation JSON or an array from `conversations.json`.
 */
export function parseChatGptExportJson(parsed: unknown): ExportConversationSummary[] {
  const items: RawChatGptConversation[] = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object"
      ? [parsed as RawChatGptConversation]
      : [];

  return items
    .filter((item) => item && typeof item === "object" && item.mapping)
    .map((item, idx) => {
      const mapping = item.mapping ?? {};
      const messageNodes = Object.values(mapping).filter(
        (n) => n.message && (n.message.author?.role === "user" || n.message.author?.role === "assistant")
      ).length;

      return {
        id: item.conversation_id || item.id || `export-${idx + 1}`,
        title: item.title?.trim() || `Conversation ${idx + 1}`,
        updateTime: item.update_time ?? item.create_time ?? 0,
        turnCount: messageNodes,
        raw: item,
      };
    })
    .sort((a, b) => b.updateTime - a.updateTime);
}
