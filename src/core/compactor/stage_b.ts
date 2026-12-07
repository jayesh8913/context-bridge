import type { StageAResult } from "./stage_a";
import { estimateTokens } from "../tokens";

export interface StageBOptions {
  requireHandshake: boolean;
}

export interface CompiledHandoffPacket {
  filename: string;
  handoffMarkdown: string;
  primingPrompt: string;
  packetTokens: number;
}

function safeFileSlug(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return slug || "project";
}

function pushBlank(lines: string[]) {
  if (lines.length > 0 && lines[lines.length - 1] !== "") {
    lines.push("");
  }
}

/**
 * Universal Zero-Key Semantic Compiler (Stage B Offline Mode):
 * Produces a crisp, human-readable `handoff.md` and a concise priming prompt
 * suitable for migrating context into any LLM (Gemini, Claude, ChatGPT, Perplexity, etc.).
 */
export function buildZeroKeyHandoffPacket(
  stageA: StageAResult,
  options: StageBOptions
): CompiledHandoffPacket {
  const { cleanedIr, latestArtifacts, pinnedBlockRefs, documentExtracts, mediaManifest, stats } = stageA;
  const lines: string[] = [];

  lines.push(`# Context Handoff: ${cleanedIr.title}`);
  lines.push(
    `> Source: ${cleanedIr.sourcePlatform} (${cleanedIr.extractionMethod}) | Turns: ${cleanedIr.turns.length} | Pruned forks: ${stats.prunedBranches} | Collapsed drafts: ${stats.supersededArtifacts}`
  );
  pushBlank(lines);

  if (cleanedIr.sourceThreads && cleanedIr.sourceThreads.length > 1) {
    lines.push("## Combined Sources");
    cleanedIr.sourceThreads.forEach((src, idx) => {
      lines.push(`${idx + 1}. **${src.title}** (${src.sourcePlatform})`);
    });
    pushBlank(lines);
  }

  // 1. User Preferences / Custom Instructions
  const custom = cleanedIr.hiddenContext?.customInstructions;
  const memories = cleanedIr.hiddenContext?.memoryEntries;
  if (custom?.aboutUser || custom?.responseStyle || (memories && memories.length > 0)) {
    lines.push("## User Preferences & Context");
    if (custom?.aboutUser) lines.push(`- **About User:** ${custom.aboutUser.trim()}`);
    if (custom?.responseStyle) lines.push(`- **Style:** ${custom.responseStyle.trim()}`);
    if (memories?.length) {
      for (const m of memories) lines.push(`- **Memory:** ${m.trim()}`);
    }
    pushBlank(lines);
  }

  // 2. Deduplicated Media & Re-attach Checklist
  if (mediaManifest.length > 0) {
    lines.push("## Attachments & Media");
    for (const item of mediaManifest) {
      const countSuffix = item.count > 1 ? ` (x${item.count})` : "";
      const flag = item.requiresManualReupload ? " [re-upload if needed]" : "";
      lines.push(`- **${item.label}${countSuffix}**${flag}: ${item.detail}`);
    }
    pushBlank(lines);
  }

  // 3. Latest Code & Canvas Artifacts
  if (latestArtifacts.length > 0) {
    lines.push("## Latest Artifacts (Current Ground Truth)");
    for (const art of latestArtifacts) {
      const rev = art.versionCount > 1 ? ` · ${art.versionCount} revisions collapsed` : "";
      lines.push(`### ${art.title} (Turn ${art.turnNumber}${rev})`);
      lines.push(`\`\`\`${art.language}`);
      lines.push(art.content);
      lines.push("```");
      pushBlank(lines);
    }
  }

  // 4. Attached Document Extracts (Cleaned PDF / Doc text)
  if (documentExtracts.length > 0) {
    lines.push("## Attached Document Extracts");
    for (const doc of documentExtracts) {
      lines.push(`### ${doc.filename}${doc.mimeType ? ` (${doc.mimeType})` : ""}`);
      lines.push(doc.extractedText);
      pushBlank(lines);
    }
  }

  // 5. Cleaned Conversation Thread
  lines.push("## Active Conversation");
  pushBlank(lines);

  let lastThreadIndex: number | undefined;
  cleanedIr.turns.forEach((turn, idx) => {
    if (
      cleanedIr.sourceThreads &&
      cleanedIr.sourceThreads.length > 1 &&
      turn.sourceThreadIndex !== undefined &&
      turn.sourceThreadIndex !== lastThreadIndex
    ) {
      lastThreadIndex = turn.sourceThreadIndex;
      const src = cleanedIr.sourceThreads[turn.sourceThreadIndex];
      if (src) {
        if (idx > 0) lines.push("---");
        lines.push(`### Source ${turn.sourceThreadIndex + 1}: ${src.title} (${src.sourcePlatform})`);
        pushBlank(lines);
      }
    }

    const roleLabel =
      turn.role === "user"
        ? "USER"
        : turn.role === "assistant"
          ? "ASSISTANT"
          : turn.role.toUpperCase();
    lines.push(`### ${idx + 1}. ${roleLabel}`);

    turn.blocks.forEach((block, bIdx) => {
      const isPinned = pinnedBlockRefs.has(`${turn.id}:${bIdx}`);
      if (block.kind === "text") {
        lines.push(block.text);
        pushBlank(lines);
      } else if (block.kind === "code") {
        if (isPinned) {
          const label = block.filename || block.artifactKey || `${block.language} artifact`;
          lines.push(`_[Pinned above in Latest Artifacts: ${label}]_`);
        } else {
          lines.push(`\`\`\`${block.language}`);
          lines.push(block.code);
          lines.push("```");
        }
        pushBlank(lines);
      } else if (block.kind === "canvas") {
        if (isPinned) {
          lines.push(`_[Pinned above in Latest Artifacts: Canvas "${block.title}"]_`);
        } else {
          lines.push(`**[Canvas: ${block.title}]**`);
          lines.push(`\`\`\`${block.language || "markdown"}`);
          lines.push(block.content);
          lines.push("```");
        }
        pushBlank(lines);
      } else if (block.kind === "image") {
        if (block.origin === "ai-generated") {
          lines.push(`_[Generated image omitted — prompt: "${block.prompt || "n/a"}"]_`);
        } else {
          const refName = block.filename || "image";
          lines.push(
            `_[Image: ${refName}${block.blobId ? " (attached)" : " (see Attachments above)"}]_`
          );
        }
        pushBlank(lines);
      } else if (block.kind === "file") {
        lines.push(`_[File: ${block.filename}]_`);
        pushBlank(lines);
      } else if (block.kind === "audio") {
        lines.push(
          block.transcript
            ? `_[Audio transcript]:_ ${block.transcript}`
            : `_[Audio attachment${block.durationSeconds ? ` (${Math.round(block.durationSeconds)}s)` : ""}]_`
        );
        pushBlank(lines);
      } else if (block.kind === "video") {
        lines.push(`_[Video: ${block.filename || "clip"}]_`);
        pushBlank(lines);
      } else if (block.kind === "tool_summary") {
        lines.push(`_[${block.toolName}]:_ ${block.summary}`);
        pushBlank(lines);
      }
    });
  });

  const handoffMarkdown = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";
  const filename = `${safeFileSlug(cleanedIr.title)}_handoff.md`;

  const isCombined = Boolean(cleanedIr.sourceThreads && cleanedIr.sourceThreads.length > 1);
  const primingLines = [
    isCombined
      ? `Continue this ongoing work by synthesizing all ${cleanedIr.sourceThreads!.length} combined chat threads in the attached \`${filename}\` as ground truth.`
      : `Continue this ongoing thread using the attached \`${filename}\` as ground truth.`,
    "Prioritize [USER] constraints, confirmed decisions (including rejected alternatives), and the latest artifacts.",
  ];

  if (options.requireHandshake) {
    primingLines.push(
      "Before answering further, briefly confirm: (1) current state & goal, (2) key constraints/rejected paths, (3) any missing files needed, and wait for my go-ahead."
    );
  } else {
    primingLines.push("Confirm you have the context and continue from the latest turn.");
  }

  return {
    filename,
    handoffMarkdown,
    primingPrompt: primingLines.join("\n"),
    packetTokens: estimateTokens(handoffMarkdown),
  };
}
