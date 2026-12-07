import type {
  CapturedAsset,
  ConversationIR,
  HiddenSystemContext,
  SourceThreadMeta,
  TurnNode,
} from "./ir";

export interface MergeInputEntry {
  ir: ConversationIR;
  assets: CapturedAsset[];
}

export interface MergeResult {
  ir: ConversationIR;
  assets: CapturedAsset[];
}

function mergeHiddenContext(irs: ConversationIR[]): HiddenSystemContext | undefined {
  const aboutParts = new Set<string>();
  const styleParts = new Set<string>();
  const memories = new Set<string>();

  for (const ir of irs) {
    const about = ir.hiddenContext?.customInstructions?.aboutUser?.trim();
    const style = ir.hiddenContext?.customInstructions?.responseStyle?.trim();
    if (about) aboutParts.add(about);
    if (style) styleParts.add(style);
    for (const m of ir.hiddenContext?.memoryEntries ?? []) {
      const clean = m.trim();
      if (clean) memories.add(clean);
    }
  }

  if (aboutParts.size === 0 && styleParts.size === 0 && memories.size === 0) {
    return undefined;
  }

  return {
    customInstructions:
      aboutParts.size > 0 || styleParts.size > 0
        ? {
            aboutUser: aboutParts.size > 0 ? Array.from(aboutParts).join(" | ") : undefined,
            responseStyle: styleParts.size > 0 ? Array.from(styleParts).join(" | ") : undefined,
          }
        : undefined,
    memoryEntries: memories.size > 0 ? Array.from(memories) : undefined,
  };
}

/**
 * Combine multiple captured conversations and their binary assets into a single
 * unified Canonical IR while preserving per-thread attribution and collision-free IDs.
 */
export function mergeConversationsIR(
  entries: MergeInputEntry[],
  options?: { title?: string }
): MergeResult {
  if (entries.length === 0) {
    throw new Error("Select at least one conversation to combine.");
  }
  if (entries.length === 1) {
    const only = entries[0]!;
    return { ir: only.ir, assets: only.assets };
  }

  const sourceThreads: SourceThreadMeta[] = [];
  const mergedTurns: TurnNode[] = [];
  const assetByKey = new Map<string, CapturedAsset>();

  let totalNodes = 0;
  let activeNodes = 0;
  let prunedBranches = 0;

  entries.forEach((entry, threadIdx) => {
    const { ir, assets } = entry;
    sourceThreads.push({
      id: ir.id,
      title: ir.title,
      sourcePlatform: ir.sourcePlatform,
    });

    totalNodes += ir.branchStats.totalNodes;
    activeNodes += ir.branchStats.activeNodes;
    prunedBranches += ir.branchStats.prunedBranches;

    for (const asset of assets) {
      if (!assetByKey.has(asset.blobId)) {
        assetByKey.set(asset.blobId, asset);
      }
    }

    for (const turn of ir.turns) {
      mergedTurns.push({
        ...turn,
        id: `src${threadIdx}-${turn.id}`,
        sourceThreadIndex: threadIdx,
      });
    }
  });

  const defaultTitle =
    entries.length <= 3
      ? `Combined: ${entries.map((e) => e.ir.title).join(" + ")}`
      : `Combined: ${entries[0]!.ir.title} + ${entries.length - 1} more`;

  const combinedId = `combined-${entries.map((e) => e.ir.id.slice(0, 8)).join("-")}`;

  return {
    ir: {
      schemaVersion: 1,
      id: combinedId,
      title: options?.title?.trim() || defaultTitle,
      sourcePlatform: "combined",
      extractionMethod: "merged",
      extractedAt: Date.now(),
      branchStats: {
        totalNodes,
        activeNodes,
        prunedBranches,
      },
      hiddenContext: mergeHiddenContext(entries.map((e) => e.ir)),
      sourceThreads,
      turns: mergedTurns,
    },
    assets: Array.from(assetByKey.values()),
  };
}
