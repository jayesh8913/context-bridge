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

/**
 * Clean ChatGPT's raw `<PARSED TEXT FOR PAGE: ...>` PDF OCR text into compact,
 * human-readable text by removing line-number tags, watermark fragments, and repeated footers.
 */
export function cleanPdfExtractText(rawText: string): string {
  let text = rawText
    .replace(
      /Use ref_id\s+"[^"]+"\s+to reference this file\.[^\n]*(?:Full file size:[^\n]*)?/gi,
      ""
    )
    .replace(/<IMAGE FOR PAGE:\s*\d+\s*\/\s*\d+>/gi, "")
    .replace(/<PARSED TEXT FOR PAGE:\s*(\d+)\s*\/\s*(\d+)>/gi, "\n--- Page $1 / $2 ---\n");

  const rawLines = text
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*\[L\d+\]\s*/i, "")
        .replace(/[ \t]{3,}/g, "  ")
        .trim()
    );

  // Count frequency of short lines to detect repeated watermarks/footers/headers
  const freq = new Map<string, number>();
  for (const line of rawLines) {
    if (line.length > 0 && line.length <= 50 && !line.startsWith("--- Page ")) {
      freq.set(line, (freq.get(line) ?? 0) + 1);
    }
  }

  const watermarkLineRe =
    /^(?:https?:\/\/t\.me\/\S+|P\.T\.O\.|[-.:/0-9 ]{1,8}|(?:tic|sta|ic-|tat|GP|CE|P|G|6s|3:3|4:4))$/i;

  const cleanedLines: string[] = [];
  for (const line of rawLines) {
    if (!line) {
      if (cleanedLines.length > 0 && cleanedLines[cleanedLines.length - 1] !== "") {
        cleanedLines.push("");
      }
      continue;
    }

    const count = freq.get(line) ?? 0;
    // Drop repeated short watermark/footer lines (appearing 3+ times across pages)
    if (count >= 3 && line.length <= 50 && !/^(?:OR|Q\d+|Note)/i.test(line)) {
      continue;
    }
    // Drop isolated rotated-text OCR fragments (e.g. "tic", "-23", ":0 6", "/20 09")
    if (watermarkLineRe.test(line) && !/^(?:OR|\d+\)|\[\d+\])$/i.test(line)) {
      continue;
    }

    cleanedLines.push(line);
  }

  return cleanedLines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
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
    fallbackId?: string;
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

    // If this tool turn contains ChatGPT's parsed PDF/document OCR text, clean it and
    // attach it to the most recent uploaded `file` block instead of dropping document context.
    if (role === "tool") {
      const partsText = Array.isArray(msg.content?.parts)
        ? msg.content.parts.filter((p): p is string => typeof p === "string").join("\n")
        : msg.content?.text ?? "";

      if (partsText.includes("<PARSED TEXT FOR PAGE:")) {
        const cleanedDoc = cleanPdfExtractText(partsText);
        if (cleanedDoc) {
          let attached = false;
          for (let i = turns.length - 1; i >= 0 && !attached; i--) {
            const prevTurn = turns[i]!;
            for (const block of prevTurn.blocks) {
              if (block.kind === "file" && !block.referencedSummary) {
                block.referencedSummary = cleanedDoc;
                attached = true;
                break;
              }
            }
          }
          if (!attached) {
            turns.push({
              id: node.id,
              role: "user",
              createdAt: msg.create_time,
              blocks: [
                {
                  kind: "file",
                  filename: "Uploaded Document",
                  mimeType: "application/pdf",
                  referencedSummary: cleanedDoc,
                },
              ],
            });
          }
        }
        continue;
      }
    }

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
    id: raw.conversation_id || raw.id || options?.fallbackId || `conv-${Date.now()}`,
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
