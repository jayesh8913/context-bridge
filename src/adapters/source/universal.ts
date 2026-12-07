import type { ContentBlock, ConversationIR, SourcePlatform, TurnNode } from "../../core/ir";
import { splitTextAndCodeBlocks } from "./chatgpt";

export function detectPlatformFromHost(hostname: string): SourcePlatform {
  const host = hostname.toLowerCase();
  if (host === "chatgpt.com" || host === "chat.openai.com") return "chatgpt";
  if (host.endsWith("claude.ai")) return "claude";
  if (host.endsWith("gemini.google.com")) return "gemini";
  if (host.endsWith("perplexity.ai")) return "perplexity";
  if (host.endsWith("deepseek.com")) return "deepseek";
  if (host.endsWith("grok.com")) return "grok";
  return "generic-web";
}

export function hydrateUniversalTurns(params: {
  conversationId: string;
  title: string;
  sourcePlatform: SourcePlatform;
  extractionMethod: ConversationIR["extractionMethod"];
  sourceUrl?: string;
  turns: Array<{
    role: "user" | "assistant";
    text: string;
    codeBlocks?: Array<{ language: string; code: string }>;
  }>;
}): ConversationIR {
  const irTurns: TurnNode[] = params.turns
    .map((t, index): TurnNode | null => {
      const blocks: ContentBlock[] = [];
      if (t.text.trim()) {
        blocks.push(...splitTextAndCodeBlocks(t.text));
      }
      for (const cb of t.codeBlocks ?? []) {
        if (cb.code.trim()) {
          blocks.push({
            kind: "code",
            language: cb.language || "text",
            code: cb.code,
          });
        }
      }
      if (blocks.length === 0) return null;
      return {
        id: `turn-${index + 1}`,
        role: t.role,
        blocks,
      };
    })
    .filter((t): t is TurnNode => t !== null);

  return {
    schemaVersion: 1,
    id: params.conversationId,
    title: params.title.trim() || "Imported Chat Thread",
    sourcePlatform: params.sourcePlatform,
    extractionMethod: params.extractionMethod,
    extractedAt: Date.now(),
    sourceUrl: params.sourceUrl,
    branchStats: {
      totalNodes: irTurns.length,
      activeNodes: irTurns.length,
      prunedBranches: 0,
    },
    turns: irTurns,
  };
}

const ROLE_HEADER_RE =
  /^(?:#{1,4}\s*(?:\d+\.\s*)?)?(?:\*\*)?(User|You|Human|Prompt|Assistant|ChatGPT|Claude|Gemini|Model|AI|Perplexity|DeepSeek|Grok)(?:\*\*)?\s*(?:\[(?:USER|ASSISTANT)\])?\s*:?\s*$/i;

const INLINE_ROLE_RE =
  /^(?:\*\*)?(User|You|Human|Assistant|ChatGPT|Claude|Gemini|Perplexity|DeepSeek|Grok)(?:\*\*)?\s*:\s+([\s\S]+)$/i;

function mapRoleLabel(label: string): "user" | "assistant" {
  const lower = label.toLowerCase();
  if (lower === "user" || lower === "you" || lower === "human" || lower === "prompt") {
    return "user";
  }
  return "assistant";
}

/**
 * Parse raw pasted chat transcripts from any LLM or markdown log into a structured IR.
 */
export function parsePastedConversationText(rawText: string, customTitle?: string): ConversationIR {
  const lines = rawText.replace(/\r\n/g, "\n").split("\n");
  const turns: Array<{ role: "user" | "assistant"; text: string }> = [];

  let currentRole: "user" | "assistant" | null = null;
  let buffer: string[] = [];
  let inCodeFence = false;

  const flush = () => {
    const joined = buffer.join("\n").trim();
    if (joined) {
      turns.push({ role: currentRole ?? "user", text: joined });
    }
    buffer = [];
  };

  for (const line of lines) {
    if (/^```/.test(line.trim())) {
      inCodeFence = !inCodeFence;
      buffer.push(line);
      continue;
    }

    if (!inCodeFence) {
      const headerMatch = line.trim().match(ROLE_HEADER_RE);
      if (headerMatch?.[1]) {
        flush();
        currentRole = mapRoleLabel(headerMatch[1]);
        continue;
      }

      const inlineMatch = line.trim().match(INLINE_ROLE_RE);
      if (inlineMatch?.[1] && inlineMatch[2]) {
        flush();
        currentRole = mapRoleLabel(inlineMatch[1]);
        buffer.push(inlineMatch[2]);
        continue;
      }
    }

    buffer.push(line);
  }
  flush();

  if (turns.length === 0 && rawText.trim()) {
    turns.push({ role: "user", text: rawText.trim() });
  }

  return hydrateUniversalTurns({
    conversationId: `pasted-${Date.now()}`,
    title: customTitle?.trim() || "Pasted Conversation",
    sourcePlatform: "pasted-text",
    extractionMethod: "pasted-text",
    turns,
  });
}
