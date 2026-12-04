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

/**
 * Zero-Key Semantic Compiler (Stage B Offline Mode):
 * Packages the Stage A cleaned IR into a self-contained `project_handoff.md`
 * with a strict schema compiler header + priming prompt for Gemini.
 */
export function buildZeroKeyHandoffPacket(
  stageA: StageAResult,
  options: StageBOptions
): CompiledHandoffPacket {
  const { cleanedIr, latestArtifacts, mediaManifest, stats } = stageA;
  const lines: string[] = [];

  lines.push(`# Project Handoff Packet: ${cleanedIr.title}`);
  lines.push("");
  lines.push(`- **Source:** ${cleanedIr.sourcePlatform} (${cleanedIr.extractionMethod})`);
  if (cleanedIr.modelSlug) {
    lines.push(`- **Original Model:** \`${cleanedIr.modelSlug}\``);
  }
  lines.push(
    `- **Branch Hygiene:** ${cleanedIr.branchStats.activeNodes} active nodes extracted (${stats.prunedBranches} pruned branch nodes, ${stats.supersededArtifacts} superseded code/Canvas drafts collapsed)`
  );
  lines.push("");

  // Hidden System Context (Custom Instructions / Memory)
  const custom = cleanedIr.hiddenContext?.customInstructions;
  const memories = cleanedIr.hiddenContext?.memoryEntries;
  if (custom?.aboutUser || custom?.responseStyle || (memories && memories.length > 0)) {
    lines.push("## 1. Imported User Preferences & Memory");
    if (custom?.aboutUser) {
      lines.push(`- **About User:** ${custom.aboutUser.trim()}`);
    }
    if (custom?.responseStyle) {
      lines.push(`- **Preferred Collaboration Style:** ${custom.responseStyle.trim()}`);
    }
    if (memories?.length) {
      for (const m of memories) {
        lines.push(`- **Memory:** ${m.trim()}`);
      }
    }
    lines.push("");
  }

  // Attachment & Re-attach Checklist
  if (mediaManifest.length > 0) {
    lines.push("## 2. Attachment & Media Manifest");
    for (const item of mediaManifest) {
      const flag = item.requiresManualReupload ? " [Manual re-upload needed]" : "";
      lines.push(`- **${item.label}**${flag}: ${item.detail}`);
    }
    lines.push("");
  }

  // Latest Artifacts Summary (Canonical snapshot of latest code/canvas)
  if (latestArtifacts.length > 0) {
    lines.push("## 3. Latest Code & Canvas Artifacts");
    lines.push(
      "_Earlier drafts were collapsed during deterministic compaction; treat these as the current ground truth._"
    );
    lines.push("");
    for (const art of latestArtifacts) {
      lines.push(
        `### ${art.title} (Turn ${art.turnNumber}${art.versionCount > 1 ? `, ${art.versionCount} revisions collapsed` : ""})`
      );
      lines.push(`\`\`\`${art.language}`);
      lines.push(art.content);
      lines.push("```");
      lines.push("");
    }
  }

  // Cleaned Conversation Transcript (Asymmetrically weighted)
  lines.push("## 4. Cleaned Active Conversation Thread");
  lines.push(
    "_User messages contain authoritative constraints/corrections. Superseded drafts and filler have been stripped._"
  );
  lines.push("");

  cleanedIr.turns.forEach((turn, idx) => {
    const roleLabel =
      turn.role === "user"
        ? "USER"
        : turn.role === "assistant"
          ? "ASSISTANT"
          : turn.role.toUpperCase();
    lines.push(`### Turn ${idx + 1} [${roleLabel}]`);

    for (const block of turn.blocks) {
      if (block.kind === "text") {
        lines.push(block.text);
        lines.push("");
      } else if (block.kind === "code") {
        lines.push(`\`\`\`${block.language}`);
        lines.push(block.code);
        lines.push("```");
        lines.push("");
      } else if (block.kind === "canvas") {
        lines.push(`**[Canvas: ${block.title}]**`);
        lines.push(`\`\`\`${block.language || "markdown"}`);
        lines.push(block.content);
        lines.push("```");
        lines.push("");
      } else if (block.kind === "image") {
        if (block.origin === "ai-generated") {
          lines.push(`_[AI-Generated Image omitted — Prompt: "${block.prompt || "n/a"}"]_`);
        } else {
          lines.push(
            `_[User-Uploaded Image: ${block.filename || block.blobId || "image"}${block.blobId ? " (attached alongside this file)" : " (manual re-upload needed)"}]_`
          );
        }
        lines.push("");
      } else if (block.kind === "file") {
        lines.push(`_[Uploaded File: ${block.filename} — see Attachment Manifest]_`);
        lines.push("");
      } else if (block.kind === "audio") {
        lines.push(
          block.transcript
            ? `_[Audio Transcript]:_ ${block.transcript}`
            : `_[Audio Attachment${block.durationSeconds ? ` (${Math.round(block.durationSeconds)}s)` : ""}]_`
        );
        lines.push("");
      } else if (block.kind === "video") {
        lines.push(`_[Video Attachment: ${block.filename || "clip"} — manual re-upload required if needed]_`);
        lines.push("");
      } else if (block.kind === "tool_summary") {
        lines.push(`_[Tool Output (${block.toolName})]:_ ${block.summary}`);
        lines.push("");
      }
    }
  });

  const handoffMarkdown = lines.join("\n").trim() + "\n";

  const primingLines = [
    `I am migrating an ongoing project thread into this chat. Read the attached \`${safeFileSlug(cleanedIr.title)}_handoff.md\` (and any attached images) as our authoritative starting state.`,
    "",
    "Synthesize it internally using these priorities:",
    "1. **North Star & Project Identity** (what we are building and why).",
    "2. **Hard Constraints & Domain Facts** (especially from `[USER]` turns).",
    "3. **Decision Log** (decisions made AND rejected alternatives so you do not re-suggest them).",
    "4. **Latest Artifacts** (treat Section 3 as the current ground truth).",
  ];

  if (options.requireHandshake) {
    primingLines.push(
      "",
      "**Handshake Verification (required before continuing):** Briefly echo back your understanding of (a) the current project state, (b) key constraints/rejected paths, (c) the immediate next step, and (d) any missing files or ambiguities. Pause there until I confirm."
    );
  } else {
    primingLines.push("", "Confirm you have ingested the handoff state and are ready for the next instruction.");
  }

  return {
    filename: `${safeFileSlug(cleanedIr.title)}_handoff.md`,
    handoffMarkdown,
    primingPrompt: primingLines.join("\n"),
    packetTokens: estimateTokens(handoffMarkdown),
  };
}
