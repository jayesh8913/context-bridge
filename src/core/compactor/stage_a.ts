import type { ContentBlock, ConversationIR, TurnNode } from "../ir";
import { estimateTokens } from "../tokens";

export interface StageAOptions {
  keepLatestArtifactsOnly: boolean;
  compressAssistantFiller: boolean;
  includeCustomInstructions: boolean;
  includeDocumentExtracts: boolean;
}

export interface DocumentExtract {
  filename: string;
  mimeType?: string;
  extractedText: string;
}

export interface ArtifactSummary {
  key: string;
  kind: "code" | "canvas";
  title: string;
  language: string;
  content: string;
  turnNumber: number;
  versionCount: number;
}

export interface MediaManifestItem {
  kind: "image-upload" | "image-generated" | "file" | "audio" | "video";
  label: string;
  detail: string;
  blobId?: string;
  count: number;
  requiresManualReupload: boolean;
}

export interface StageAResult {
  cleanedIr: ConversationIR;
  latestArtifacts: ArtifactSummary[];
  /** Turn/block coordinates ("turnIdx:blockIdx") promoted into latestArtifacts so Stage B won't repeat them inline. */
  pinnedBlockRefs: Set<string>;
  documentExtracts: DocumentExtract[];
  mediaManifest: MediaManifestItem[];
  stats: {
    rawTokens: number;
    cleanedTokens: number;
    savedPercent: number;
    prunedBranches: number;
    supersededArtifacts: number;
    droppedNoiseTurns: number;
  };
}

const ASSISTANT_INTRO_PATTERNS = [
  /^(?:sure|certainly|of course|absolutely|great question|happy to help|no problem|you got it|i(?:'d| would) be happy to help(?: with that)?)\s*[!.]\s*/i,
  /^as an ai(?: language model)?,[^.\n]{0,120}[.!]\s*/i,
];

const ASSISTANT_OUTRO_PATTERNS = [
  /(?:^|\n+)(?:let me know if you (?:have any|need|want)|feel free to ask|hope this helps|would you like me to)[^\n]{0,140}$/i,
];

/**
 * Normalize ugly spacing/indentation artifacts from scraped DOM or OCR dumps
 * while preserving readable Markdown structure and paragraphs.
 */
export function normalizeReadableSpacing(text: string): string {
  return text
    .split("\n")
    .map((line) => line.replace(/[ \t]+$/g, "").replace(/[ \t]{4,}/g, "  "))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function trimAssistantFiller(text: string): string {
  let out = normalizeReadableSpacing(text);
  let prev = "";
  while (out !== prev) {
    prev = out;
    for (const re of ASSISTANT_INTRO_PATTERNS) {
      out = out.replace(re, "");
    }
    for (const re of ASSISTANT_OUTRO_PATTERNS) {
      out = out.replace(re, "");
    }
    out = out.trim();
  }
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

function getArtifactGroupKey(block: Extract<ContentBlock, { kind: "code" | "canvas" }>): string {
  if (block.kind === "canvas") {
    return `canvas:${block.canvasId}`;
  }
  if (block.artifactKey) {
    return `code:${block.artifactKey}`;
  }
  const firstLine = block.code.split("\n")[0]?.trim().slice(0, 60) ?? "";
  if (
    block.code.split("\n").length >= 8 &&
    /^(export |function |class |def |interface |type |CREATE TABLE)/i.test(firstLine)
  ) {
    const symbol = firstLine.replace(/[^a-zA-Z0-9_]/g, " ").trim().split(/\s+/).slice(0, 3).join("_");
    return `code:${block.language}:${symbol}`;
  }
  return `unique:${block.language}:${block.code.length}:${firstLine}`;
}

function computeRawTurnTokens(turns: TurnNode[]): number {
  let total = 0;
  for (const t of turns) {
    for (const b of t.blocks) {
      if (b.kind === "text") total += estimateTokens(b.text);
      else if (b.kind === "code") total += estimateTokens(b.code);
      else if (b.kind === "canvas") total += estimateTokens(b.content);
      else if (b.kind === "audio" && b.transcript) total += estimateTokens(b.transcript);
      else if (b.kind === "tool_summary") total += estimateTokens(b.summary);
    }
  }
  return total;
}

export function runStageACompaction(ir: ConversationIR, options: StageAOptions): StageAResult {
  const rawTokens = computeRawTurnTokens(ir.turns);
  let droppedNoiseTurns = 0;

  // 1. Filter pure noise turns and internal tool plumbing turns
  const activeTurns: TurnNode[] = [];
  for (const turn of ir.turns) {
    if (turn.isNoise || turn.blocks.length === 0) {
      droppedNoiseTurns += 1;
      continue;
    }
    if (turn.role === "tool") {
      droppedNoiseTurns += 1;
      continue;
    }
    if (turn.role === "system" && turn.blocks.every((b) => b.kind === "text" && b.text.trim().length < 4)) {
      droppedNoiseTurns += 1;
      continue;
    }
    activeTurns.push(turn);
  }

  // 2. Index latest occurrences of code/canvas artifacts for temporal supersession
  const artifactOccurrences = new Map<
    string,
    { lastTurnIndex: number; lastBlockIndex: number; count: number }
  >();

  activeTurns.forEach((turn, tIdx) => {
    turn.blocks.forEach((block, bIdx) => {
      if (block.kind === "code" || block.kind === "canvas") {
        const key = getArtifactGroupKey(block);
        const prev = artifactOccurrences.get(key);
        artifactOccurrences.set(key, {
          lastTurnIndex: tIdx,
          lastBlockIndex: bIdx,
          count: (prev?.count ?? 0) + 1,
        });
      }
    });
  });

  // 3. Transform turns with asymmetric weighting + temporal supersession + deduplicated media manifest
  let supersededArtifacts = 0;
  const latestArtifacts: ArtifactSummary[] = [];
  const pinnedBlockRefs = new Set<string>();
  const documentExtracts: DocumentExtract[] = [];
  const seenDocNames = new Set<string>();
  const manifestMap = new Map<string, MediaManifestItem>();

  const addManifestItem = (key: string, item: Omit<MediaManifestItem, "count">) => {
    const existing = manifestMap.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      manifestMap.set(key, { ...item, count: 1 });
    }
  };

  const cleanedTurns: TurnNode[] = activeTurns
    .map((turn, tIdx) => {
      const nextBlocks: ContentBlock[] = [];

      turn.blocks.forEach((block, bIdx) => {
        if (block.kind === "text") {
          const text =
            turn.role === "assistant" && options.compressAssistantFiller
              ? trimAssistantFiller(block.text)
              : normalizeReadableSpacing(block.text);
          if (text) {
            nextBlocks.push({ kind: "text", text });
          }
          return;
        }

        if (block.kind === "code" || block.kind === "canvas") {
          const key = getArtifactGroupKey(block);
          const occ = artifactOccurrences.get(key)!;
          const isSuperseded =
            options.keepLatestArtifactsOnly &&
            occ.count > 1 &&
            (tIdx !== occ.lastTurnIndex || bIdx !== occ.lastBlockIndex);

          if (isSuperseded) {
            supersededArtifacts += 1;
            const label =
              block.kind === "canvas" ? `Canvas "${block.title}"` : `${block.language || "code"} block`;
            nextBlocks.push({
              kind: "text",
              text: `[Earlier ${label} omitted — superseded by latest revision in Turn ${occ.lastTurnIndex + 1}]`,
            });
            return;
          }

          if (block.kind === "canvas") {
            pinnedBlockRefs.add(`${turn.id}:${nextBlocks.length}`);
            latestArtifacts.push({
              key,
              kind: "canvas",
              title: block.title,
              language: block.language || "markdown",
              content: block.content,
              turnNumber: tIdx + 1,
              versionCount: occ.count,
            });
          } else if (occ.count > 1 || block.artifactKey || block.code.split("\n").length >= 4) {
            pinnedBlockRefs.add(`${turn.id}:${nextBlocks.length}`);
            latestArtifacts.push({
              key,
              kind: "code",
              title: block.filename || block.artifactKey || `${block.language} snippet`,
              language: block.language || "text",
              content: block.code,
              turnNumber: tIdx + 1,
              versionCount: occ.count,
            });
          }

          nextBlocks.push(block);
          return;
        }

        if (block.kind === "image") {
          if (block.origin === "ai-generated") {
            const key = `ai:${block.prompt || "generated"}`;
            addManifestItem(key, {
              kind: "image-generated",
              label: "AI-Generated Image (pixels omitted)",
              detail: block.prompt ? `Prompt: "${block.prompt}"` : "Generated image reference",
              requiresManualReupload: false,
            });
          } else if (block.blobId) {
            addManifestItem(`blob:${block.blobId}`, {
              kind: "image-upload",
              label: block.filename || "Uploaded Image",
              detail: "Captured locally for direct upload",
              blobId: block.blobId,
              requiresManualReupload: false,
            });
          } else {
            // Group repeated unavailable image references cleanly instead of emitting 10+ duplicate lines
            const groupKey = block.filename ? `missing-img:${block.filename}` : "missing-img:generic";
            addManifestItem(groupKey, {
              kind: "image-upload",
              label: block.filename || "Uploaded Image",
              detail: "Source URL expired/unavailable — re-upload original if visual details matter",
              requiresManualReupload: true,
            });
          }
          nextBlocks.push(block);
          return;
        }

        if (block.kind === "file") {
          const hasExtract = Boolean(block.referencedSummary?.trim());
          if (options.includeDocumentExtracts && hasExtract && !seenDocNames.has(block.filename)) {
            seenDocNames.add(block.filename);
            documentExtracts.push({
              filename: block.filename,
              mimeType: block.mimeType,
              extractedText: block.referencedSummary!.trim(),
            });
          }

          const detailParts: string[] = [block.mimeType || "Uploaded document"];
          if (block.blobId) detailParts.push("captured locally for upload");
          if (options.includeDocumentExtracts && hasExtract) detailParts.push("cleaned text included below");

          addManifestItem(`file:${block.filename}`, {
            kind: "file",
            label: block.filename,
            detail: detailParts.join(" · "),
            blobId: block.blobId,
            requiresManualReupload: !block.blobId && !(options.includeDocumentExtracts && hasExtract),
          });
          nextBlocks.push(block);
          return;
        }

        if (block.kind === "audio" || block.kind === "video") {
          addManifestItem(`${block.kind}:${block.filename || "clip"}`, {
            kind: block.kind,
            label: block.filename || (block.kind === "audio" ? "Voice / Audio Clip" : "Video Attachment"),
            detail:
              block.kind === "audio" && block.transcript
                ? "Transcript preserved inline"
                : "Manual re-upload required if raw media inspection is needed",
            requiresManualReupload: !(block.kind === "audio" && block.transcript),
          });
          nextBlocks.push(block);
          return;
        }

        nextBlocks.push(block);
      });

      return { ...turn, blocks: nextBlocks };
    })
    .filter((t) => t.blocks.length > 0);

  const cleanedIr: ConversationIR = {
    ...ir,
    hiddenContext: options.includeCustomInstructions ? ir.hiddenContext : undefined,
    turns: cleanedTurns,
  };

  const cleanedTokens = computeRawTurnTokens(cleanedTurns);
  const savedPercent =
    rawTokens > 0 ? Math.max(0, Math.round(((rawTokens - cleanedTokens) / rawTokens) * 100)) : 0;

  return {
    cleanedIr,
    latestArtifacts,
    pinnedBlockRefs,
    documentExtracts,
    mediaManifest: Array.from(manifestMap.values()),
    stats: {
      rawTokens,
      cleanedTokens,
      savedPercent,
      prunedBranches: ir.branchStats.prunedBranches,
      supersededArtifacts,
      droppedNoiseTurns,
    },
  };
}
