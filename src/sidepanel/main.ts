import {
  hydrateFromMappingJson,
  parseChatGptExportJson,
  type ExportConversationSummary,
  type RawChatGptConversation,
} from "../adapters/source/chatgpt";
import { hydrateUniversalTurns, parsePastedConversationText } from "../adapters/source/universal";
import { runStageACompaction, type StageAResult } from "../core/compactor/stage_a";
import { buildZeroKeyHandoffPacket, type CompiledHandoffPacket } from "../core/compactor/stage_b";
import type { CapturedAsset, ConversationIR, TargetPlatform } from "../core/ir";
import { mergeConversationsIR } from "../core/merge";
import { redactConversationIR, type RedactionFinding } from "../core/redactor";
import { formatTokenCount } from "../core/tokens";
import { createZipBlob, readZipFileEntry } from "../core/zip";
import type {
  ActiveTabStatus,
  ExtractChatGptResponse,
  ExtractUniversalResponse,
  InjectHandoffResponse,
  RuntimeMessage,
  SerializedAssetPayload,
} from "../shared/messages";
import {
  clearAllStorage,
  clearUnpinnedConversations,
  DEFAULT_SETTINGS,
  deleteConversationById,
  formatBytes,
  getStorageUsageSummary,
  listHistorySummaries,
  loadConversationById,
  loadLatestConversationState,
  loadSettings,
  saveConversationState,
  saveSettings,
  stripAllCachedAssets,
  stripAssetsForConversation,
  togglePinConversation,
  type BridgeSettings,
  type EvictionPolicy,
  type StorageCapMb,
} from "../storage/idb";

// DOM references
const tabBadge = document.getElementById("tab-badge") as HTMLElement;
const btnDismissPanel = document.getElementById("btn-dismiss-panel") as HTMLButtonElement;
const btnToggleHistory = document.getElementById("btn-toggle-history") as HTMLButtonElement;
const historyCountEl = document.getElementById("history-count") as HTMLElement;
const historyPanel = document.getElementById("history-panel") as HTMLElement;
const storageUsageLabel = document.getElementById("storage-usage-label") as HTMLElement;
const storageMeterFill = document.getElementById("storage-meter-fill") as HTMLElement;
const storageCapSelect = document.getElementById("storage-cap-select") as HTMLSelectElement;
const evictionPolicySelect = document.getElementById("eviction-policy-select") as HTMLSelectElement;
const historyListEl = document.getElementById("history-list") as HTMLElement;
const combineBar = document.getElementById("combine-bar") as HTMLElement;
const combineTitleInput = document.getElementById("combine-title-input") as HTMLInputElement;
const btnCombineSelected = document.getElementById("btn-combine-selected") as HTMLButtonElement;
const btnClearSelection = document.getElementById("btn-clear-selection") as HTMLButtonElement;
const btnClearUnpinned = document.getElementById("btn-clear-unpinned") as HTMLButtonElement;
const btnStripAllBlobs = document.getElementById("btn-strip-all-blobs") as HTMLButtonElement;
const btnClearAllStorage = document.getElementById("btn-clear-all-storage") as HTMLButtonElement;
const historyFeedback = document.getElementById("history-feedback") as HTMLElement;

const modeTabs = Array.from(document.querySelectorAll<HTMLButtonElement>(".mode-tab"));
const paneTab = document.getElementById("pane-tab") as HTMLElement;
const paneFile = document.getElementById("pane-file") as HTMLElement;
const panePaste = document.getElementById("pane-paste") as HTMLElement;

const btnPullSource = document.getElementById("btn-pull-source") as HTMLButtonElement;
const fileImportInput = document.getElementById("file-import") as HTMLInputElement;
const dropzone = document.getElementById("dropzone") as HTMLElement;
const exportPicker = document.getElementById("export-picker") as HTMLElement;
const exportSelect = document.getElementById("export-select") as HTMLSelectElement;
const pasteTitle = document.getElementById("paste-title") as HTMLInputElement;
const pasteInput = document.getElementById("paste-input") as HTMLTextAreaElement;
const btnParsePaste = document.getElementById("btn-parse-paste") as HTMLButtonElement;

const sourceMethodTag = document.getElementById("source-method-tag") as HTMLElement;
const threadSummary = document.getElementById("thread-summary") as HTMLElement;
const threadTitle = document.getElementById("thread-title") as HTMLElement;
const threadMeta = document.getElementById("thread-meta") as HTMLElement;
const sourceFeedback = document.getElementById("source-feedback") as HTMLElement;

const pipelineSection = document.getElementById("pipeline-section") as HTMLElement;
const savingsPill = document.getElementById("savings-pill") as HTMLElement;
const statRaw = document.getElementById("stat-raw") as HTMLElement;
const statCleaned = document.getElementById("stat-cleaned") as HTMLElement;
const statPacket = document.getElementById("stat-packet") as HTMLElement;
const meterFill = document.getElementById("meter-fill") as HTMLElement;
const compactionNotes = document.getElementById("compaction-notes") as HTMLElement;

const optLatestCode = document.getElementById("opt-latest-code") as HTMLInputElement;
const optTrimFiller = document.getElementById("opt-trim-filler") as HTMLInputElement;
const optCustomInst = document.getElementById("opt-custom-inst") as HTMLInputElement;
const optDocExtracts = document.getElementById("opt-doc-extracts") as HTMLInputElement;
const optPii = document.getElementById("opt-pii") as HTMLInputElement;
const optHandshake = document.getElementById("opt-handshake") as HTMLInputElement;

const btnToggleRedactions = document.getElementById("btn-toggle-redactions") as HTMLButtonElement;
const redactionSummaryLabel = document.getElementById("redaction-summary-label") as HTMLElement;
const redactionDrawer = document.getElementById("redaction-drawer") as HTMLElement;
const redactionList = document.getElementById("redaction-list") as HTMLElement;

const mediaSubpanel = document.getElementById("media-subpanel") as HTMLElement;
const btnToggleMedia = document.getElementById("btn-toggle-media") as HTMLButtonElement;
const mediaSummaryLabel = document.getElementById("media-summary-label") as HTMLElement;
const mediaDrawer = document.getElementById("media-drawer") as HTMLElement;
const assetThumbs = document.getElementById("asset-thumbs") as HTMLElement;
const manualChecklist = document.getElementById("manual-checklist") as HTMLElement;

const deliverySection = document.getElementById("delivery-section") as HTMLElement;
const targetSelect = document.getElementById("target-select") as HTMLSelectElement;
const btnInjectTarget = document.getElementById("btn-inject-target") as HTMLButtonElement;
const btnCopyMd = document.getElementById("btn-copy-md") as HTMLButtonElement;
const btnSaveMd = document.getElementById("btn-save-md") as HTMLButtonElement;
const btnDownloadZip = document.getElementById("btn-download-zip") as HTMLButtonElement;
const btnShareHandoff = document.getElementById("btn-share-handoff") as HTMLButtonElement;
const btnTogglePreview = document.getElementById("btn-toggle-preview") as HTMLButtonElement;
const deliveryFeedback = document.getElementById("delivery-feedback") as HTMLElement;
const previewWrap = document.getElementById("preview-wrap") as HTMLElement;
const previewFilename = document.getElementById("preview-filename") as HTMLElement;
const previewCode = document.getElementById("preview-code") as HTMLElement;
const btnCopyPrompt = document.getElementById("btn-copy-prompt") as HTMLButtonElement;

// State
let currentIr: ConversationIR | null = null;
let currentAssets: CapturedAsset[] = [];
let excludedAssetIds = new Set<string>();
let ignoredFindingIds = new Set<string>();
let exportConversations: ExportConversationSummary[] = [];
let settings: BridgeSettings = { ...DEFAULT_SETTINGS };
let currentStageA: StageAResult | null = null;
let currentPacket: CompiledHandoffPacket | null = null;
let currentFindings: RedactionFinding[] = [];
let thumbUrls: string[] = [];
let clearAllArmedUntil = 0;
let selectedCombineIds: string[] = [];

const PLATFORM_LABELS: Record<string, string> = {
  chatgpt: "ChatGPT",
  claude: "Claude",
  gemini: "Gemini",
  perplexity: "Perplexity",
  deepseek: "DeepSeek",
  grok: "Grok",
  "active-tab": "active tab",
};

function showFeedback(el: HTMLElement, message: string, kind: "info" | "success" | "warn" | "error") {
  el.textContent = message;
  el.setAttribute("data-kind", kind);
  el.classList.remove("hidden");
}

function clearFeedback(el: HTMLElement) {
  el.classList.add("hidden");
  el.textContent = "";
}

function formatRelativeTime(ts: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return "just now";
  const mins = Math.floor(diffSec / 60);
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function switchCaptureMode(mode: "tab" | "file" | "paste") {
  for (const btn of modeTabs) {
    const active = btn.dataset.mode === mode;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-selected", String(active));
  }
  paneTab.classList.toggle("hidden", mode !== "tab");
  paneFile.classList.toggle("hidden", mode !== "file");
  panePaste.classList.toggle("hidden", mode !== "paste");
}

function updateTabStatusBadge(status: ActiveTabStatus) {
  if (status.platform !== "other") {
    const label = PLATFORM_LABELS[status.platform] || status.platform;
    tabBadge.textContent = status.conversationId ? `${label} thread` : `${label} tab`;
    tabBadge.setAttribute("data-tone", "active");
    btnPullSource.textContent = `Pull from ${label}`;
  } else {
    tabBadge.textContent = "Offline / Any";
    tabBadge.setAttribute("data-tone", "neutral");
    btnPullSource.textContent = "Pull from active tab";
  }
}

function updateTargetButtonLabel() {
  const target = targetSelect.value as TargetPlatform;
  const label = PLATFORM_LABELS[target] || target;
  btnInjectTarget.textContent =
    target === "active-tab" ? "Send handoff to active tab" : `Send handoff to ${label}`;
}

function base64ToBlob(base64: string, mimeType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

async function blobToBase64(blob: Blob): Promise<string> {
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function attachAssetsToIr(ir: ConversationIR, assets: CapturedAsset[]): ConversationIR {
  if (assets.length === 0) return ir;
  const byPointer = new Map(assets.filter((a) => a.assetPointer).map((a) => [a.assetPointer!, a]));
  const byFilename = new Map(assets.map((a) => [a.filename, a]));

  return {
    ...ir,
    turns: ir.turns.map((turn) => ({
      ...turn,
      blocks: turn.blocks.map((block) => {
        if (block.kind === "image" && block.assetPointer) {
          const match =
            byPointer.get(block.assetPointer) ??
            Array.from(byPointer.entries()).find(([k]) => block.assetPointer!.includes(k))?.[1];
          if (match) {
            return {
              ...block,
              blobId: match.blobId,
              filename: block.filename || match.filename,
              mimeType: block.mimeType || match.mimeType,
            };
          }
        }
        if (block.kind === "file") {
          const match = byFilename.get(block.filename);
          if (match) {
            return {
              ...block,
              blobId: match.blobId,
            };
          }
        }
        return block;
      }),
    })),
  };
}

function syncSettingsFromControls() {
  settings = {
    keepLatestArtifactsOnly: optLatestCode.checked,
    compressAssistantFiller: optTrimFiller.checked,
    includeCustomInstructions: optCustomInst.checked,
    includeDocumentExtracts: optDocExtracts.checked,
    includePii: optPii.checked,
    requireHandshake: optHandshake.checked,
    preferredTarget: targetSelect.value as TargetPlatform,
    storageCapMb: (Number(storageCapSelect.value) as StorageCapMb) || 250,
    evictionPolicy: (evictionPolicySelect.value as EvictionPolicy) || "oldest-threads",
  };
  void saveSettings(settings);
}

function applySettingsToControls(s: BridgeSettings) {
  optLatestCode.checked = s.keepLatestArtifactsOnly;
  optTrimFiller.checked = s.compressAssistantFiller;
  optCustomInst.checked = s.includeCustomInstructions;
  optDocExtracts.checked = s.includeDocumentExtracts;
  optPii.checked = s.includePii;
  optHandshake.checked = s.requireHandshake;
  targetSelect.value = s.preferredTarget || "active-tab";
  storageCapSelect.value = String(s.storageCapMb || 250);
  evictionPolicySelect.value = s.evictionPolicy || "oldest-threads";
  updateTargetButtonLabel();
}

function updateCombineBar() {
  if (selectedCombineIds.length >= 2) {
    combineBar.classList.remove("hidden");
    btnCombineSelected.textContent = `Combine (${selectedCombineIds.length}) chats`;
  } else {
    combineBar.classList.add("hidden");
  }
}

async function refreshHistoryAndStorageUI() {
  try {
    const [summaries, usage] = await Promise.all([
      listHistorySummaries(),
      getStorageUsageSummary(settings),
    ]);

    // Prune any deleted IDs from combine selection
    const validIds = new Set(summaries.map((s) => s.id));
    selectedCombineIds = selectedCombineIds.filter((id) => validIds.has(id));
    updateCombineBar();

    historyCountEl.textContent = String(summaries.length);
    storageUsageLabel.textContent = `${formatBytes(usage.totalBytes)} / ${settings.storageCapMb} MB`;

    const pct = Math.min(100, Math.round((usage.totalBytes / Math.max(1, usage.capBytes)) * 100));
    storageMeterFill.style.width = `${pct}%`;
    storageMeterFill.classList.toggle("is-warn", pct >= 75 && pct < 90);
    storageMeterFill.classList.toggle("is-danger", pct >= 90);

    while (historyListEl.firstChild) {
      historyListEl.removeChild(historyListEl.firstChild);
    }

    if (summaries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "history-empty";
      empty.textContent = "No saved threads in IndexedDB yet.";
      historyListEl.appendChild(empty);
      return;
    }

    for (const item of summaries) {
      const row = document.createElement("div");
      row.className = "history-item";
      if (currentIr?.id === item.id) {
        row.classList.add("is-current");
      }

      const top = document.createElement("div");
      top.className = "history-item-top";

      const checkWrap = document.createElement("div");
      checkWrap.className = "history-item-check";

      const selBox = document.createElement("input");
      selBox.type = "checkbox";
      selBox.title = "Select to combine chats";
      selBox.checked = selectedCombineIds.includes(item.id);
      selBox.addEventListener("click", (e) => e.stopPropagation());
      selBox.addEventListener("change", () => {
        if (selBox.checked) {
          if (!selectedCombineIds.includes(item.id)) selectedCombineIds.push(item.id);
        } else {
          selectedCombineIds = selectedCombineIds.filter((id) => id !== item.id);
        }
        updateCombineBar();
      });

      const titleBtn = document.createElement("span");
      titleBtn.className = "history-item-title";
      titleBtn.textContent = item.title;
      titleBtn.title = "Click to load this chat";
      titleBtn.addEventListener("click", () => void handleLoadHistoryThread(item.id));

      checkWrap.appendChild(selBox);
      checkWrap.appendChild(titleBtn);

      const sizeTag = document.createElement("span");
      sizeTag.className = "mono-meta";
      sizeTag.textContent = formatBytes(item.totalBytes);

      top.appendChild(checkWrap);
      top.appendChild(sizeTag);

      const meta = document.createElement("div");
      meta.className = "history-item-meta";
      const filePart = item.assetCount > 0 ? ` · ${item.assetCount} file(s)` : "";
      meta.textContent = `${item.sourcePlatform} · ${item.turnCount} turns${filePart} · ${formatRelativeTime(item.lastOpenedAt)}`;

      const actions = document.createElement("div");
      actions.className = "history-item-actions";

      const loadBtn = document.createElement("button");
      loadBtn.type = "button";
      loadBtn.className = "btn-mini";
      loadBtn.textContent = currentIr?.id === item.id ? "Loaded" : "Load";
      loadBtn.addEventListener("click", () => void handleLoadHistoryThread(item.id));

      const pinBtn = document.createElement("button");
      pinBtn.type = "button";
      pinBtn.className = `btn-mini${item.pinned ? " is-pinned" : ""}`;
      pinBtn.textContent = item.pinned ? "Pinned ★" : "Pin";
      pinBtn.addEventListener("click", async () => {
        await togglePinConversation(item.id, !item.pinned);
        await refreshHistoryAndStorageUI();
      });

      actions.appendChild(loadBtn);
      actions.appendChild(pinBtn);

      if (item.assetCount > 0) {
        const dropFilesBtn = document.createElement("button");
        dropFilesBtn.type = "button";
        dropFilesBtn.className = "btn-mini";
        dropFilesBtn.textContent = "Drop files";
        dropFilesBtn.title = "Keep text transcript, delete heavy PDFs/images from IndexedDB";
        dropFilesBtn.addEventListener("click", async () => {
          await stripAssetsForConversation(item.id);
          if (currentIr?.id === item.id) {
            currentAssets = [];
            recomputeAndRender();
          }
          await refreshHistoryAndStorageUI();
          showFeedback(historyFeedback, `Dropped cached files for "${item.title}" (text kept).`, "info");
        });
        actions.appendChild(dropFilesBtn);
      }

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn-mini btn-mini-danger";
      delBtn.textContent = "Delete";
      delBtn.addEventListener("click", async () => {
        await deleteConversationById(item.id);
        if (currentIr?.id === item.id) {
          currentIr = null;
          currentAssets = [];
          threadSummary.classList.add("hidden");
          recomputeAndRender();
        }
        await refreshHistoryAndStorageUI();
      });
      actions.appendChild(delBtn);

      row.appendChild(top);
      row.appendChild(meta);
      row.appendChild(actions);
      historyListEl.appendChild(row);
    }
  } catch {
    // Ignore storage summary failure if IndexedDB is unavailable
  }
}

async function handleLoadHistoryThread(id: string) {
  clearFeedback(historyFeedback);
  try {
    const loaded = await loadConversationById(id);
    if (!loaded.ir) {
      showFeedback(historyFeedback, "Could not find that saved thread in IndexedDB.", "warn");
      return;
    }
    excludedAssetIds.clear();
    ignoredFindingIds.clear();
    currentAssets = loaded.assets;
    currentIr = attachAssetsToIr(loaded.ir, loaded.assets);
    recomputeAndRender();
    historyPanel.classList.add("hidden");
    btnToggleHistory.setAttribute("aria-expanded", "false");
    await refreshHistoryAndStorageUI();
    showFeedback(sourceFeedback, `Loaded "${currentIr.title}" from local history.`, "info");
  } catch (err) {
    showFeedback(
      historyFeedback,
      err instanceof Error ? err.message : "Failed to load thread from IndexedDB.",
      "error"
    );
  }
}

function recomputeAndRender() {
  if (!currentIr) {
    pipelineSection.classList.add("hidden");
    deliverySection.classList.add("hidden");
    return;
  }

  const redaction = redactConversationIR(currentIr, {
    includePii: settings.includePii,
    ignoredFindingIds,
  });
  currentFindings = redaction.findings;

  const stageA = runStageACompaction(redaction.ir, {
    keepLatestArtifactsOnly: settings.keepLatestArtifactsOnly,
    compressAssistantFiller: settings.compressAssistantFiller,
    includeCustomInstructions: settings.includeCustomInstructions,
    includeDocumentExtracts: settings.includeDocumentExtracts,
  });
  currentStageA = stageA;

  const packet = buildZeroKeyHandoffPacket(stageA, {
    requireHandshake: settings.requireHandshake,
  });
  currentPacket = packet;

  sourceMethodTag.textContent = `${currentIr.sourcePlatform} · ${currentIr.extractionMethod}`;
  sourceMethodTag.classList.remove("hidden");
  threadSummary.classList.remove("hidden");
  threadTitle.textContent = currentIr.title;
  threadMeta.textContent = `${stageA.cleanedIr.turns.length} active turns · ${currentIr.branchStats.prunedBranches} pruned branch nodes`;

  pipelineSection.classList.remove("hidden");
  deliverySection.classList.remove("hidden");

  statRaw.textContent = formatTokenCount(stageA.stats.rawTokens);
  statCleaned.textContent = formatTokenCount(stageA.stats.cleanedTokens);
  statPacket.textContent = formatTokenCount(packet.packetTokens);

  const saved = stageA.stats.savedPercent;
  savingsPill.textContent = saved > 0 ? `-${saved}% noise` : "Clean thread";
  const retainedRatio =
    stageA.stats.rawTokens > 0
      ? Math.min(100, Math.max(8, Math.round((stageA.stats.cleanedTokens / stageA.stats.rawTokens) * 100)))
      : 100;
  meterFill.style.width = `${retainedRatio}%`;

  const noteBits: string[] = [];
  if (stageA.stats.supersededArtifacts > 0) {
    noteBits.push(`${stageA.stats.supersededArtifacts} earlier draft(s) collapsed`);
  }
  if (stageA.stats.droppedNoiseTurns > 0) {
    noteBits.push(`${stageA.stats.droppedNoiseTurns} tool/noise turn(s) dropped`);
  }
  if (stageA.latestArtifacts.length > 0) {
    noteBits.push(`${stageA.latestArtifacts.length} latest artifact(s) pinned`);
  }
  compactionNotes.textContent = noteBits.join(" · ") || "Ready for handoff.";

  renderRedactions();
  renderMediaTray(stageA);

  previewFilename.textContent = packet.filename;
  previewCode.textContent = packet.handoffMarkdown;
}

function renderRedactions() {
  const activeCount = currentFindings.filter((f) => !ignoredFindingIds.has(f.id)).length;
  redactionSummaryLabel.textContent =
    currentFindings.length === 0
      ? "Redaction scan: no secrets detected"
      : `Redaction scan: ${activeCount}/${currentFindings.length} masked`;

  while (redactionList.firstChild) {
    redactionList.removeChild(redactionList.firstChild);
  }

  if (currentFindings.length === 0) {
    const empty = document.createElement("div");
    empty.className = "drawer-hint";
    empty.textContent = "No API keys, tokens, or PII matched.";
    redactionList.appendChild(empty);
    return;
  }

  for (const finding of currentFindings) {
    const row = document.createElement("label");
    row.className = "finding-item";

    const left = document.createElement("div");
    left.className = "finding-left";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = !ignoredFindingIds.has(finding.id);
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) ignoredFindingIds.delete(finding.id);
      else ignoredFindingIds.add(finding.id);
      recomputeAndRender();
    });

    const meta = document.createElement("div");
    meta.className = "finding-meta";

    const title = document.createElement("span");
    title.className = "finding-label";
    title.textContent = `${finding.label}${finding.occurrences > 1 ? ` (${finding.occurrences}x)` : ""}`;

    const preview = document.createElement("span");
    preview.className = "finding-preview";
    preview.textContent = `${finding.maskedPreview} -> ${finding.placeholder}`;

    meta.appendChild(title);
    meta.appendChild(preview);
    left.appendChild(checkbox);
    left.appendChild(meta);
    row.appendChild(left);
    redactionList.appendChild(row);
  }
}

function renderMediaTray(stageA: StageAResult) {
  for (const url of thumbUrls) {
    URL.revokeObjectURL(url);
  }
  thumbUrls = [];

  while (assetThumbs.firstChild) assetThumbs.removeChild(assetThumbs.firstChild);
  while (manualChecklist.firstChild) manualChecklist.removeChild(manualChecklist.firstChild);

  const manualItems = stageA.mediaManifest.filter((m) => m.requiresManualReupload);
  if (currentAssets.length === 0 && manualItems.length === 0) {
    mediaSubpanel.classList.add("hidden");
    return;
  }

  mediaSubpanel.classList.remove("hidden");
  mediaSummaryLabel.textContent = `Media & files (${currentAssets.length} captured, ${manualItems.length} manual)`;

  for (const asset of currentAssets) {
    const card = document.createElement("label");
    card.className = "asset-card";

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = !excludedAssetIds.has(asset.blobId);
    cb.addEventListener("change", () => {
      if (cb.checked) excludedAssetIds.delete(asset.blobId);
      else excludedAssetIds.add(asset.blobId);
    });

    let previewEl: HTMLElement;
    if (asset.mimeType.startsWith("image/")) {
      const img = document.createElement("img");
      img.className = "asset-thumb";
      const objUrl = URL.createObjectURL(asset.blob);
      thumbUrls.push(objUrl);
      img.src = objUrl;
      img.alt = asset.filename;
      previewEl = img;
    } else {
      const badge = document.createElement("span");
      badge.className = "asset-file-badge";
      const ext = asset.filename.split(".").pop()?.toUpperCase().slice(0, 4) || "FILE";
      badge.textContent = ext;
      previewEl = badge;
    }

    const info = document.createElement("div");
    info.className = "asset-info";
    const nameEl = document.createElement("span");
    nameEl.className = "asset-name";
    nameEl.textContent = asset.filename;
    const sizeEl = document.createElement("span");
    sizeEl.className = "mono-meta";
    sizeEl.textContent = formatBytes(asset.sizeBytes);

    info.appendChild(nameEl);
    info.appendChild(sizeEl);
    card.appendChild(cb);
    card.appendChild(previewEl);
    card.appendChild(info);
    assetThumbs.appendChild(card);
  }

  for (const item of manualItems) {
    const li = document.createElement("li");
    const countSuffix = item.count > 1 ? ` (x${item.count})` : "";
    li.textContent = `${item.label}${countSuffix} — ${item.detail}`;
    manualChecklist.appendChild(li);
  }
}

async function setLoadedConversation(ir: ConversationIR, assets: CapturedAsset[]) {
  excludedAssetIds.clear();
  ignoredFindingIds.clear();
  currentAssets = assets;
  currentIr = attachAssetsToIr(ir, assets);

  try {
    const saveOutcome = await saveConversationState(currentIr, currentAssets, settings);
    if (saveOutcome.warning) {
      currentAssets = [];
      showFeedback(historyFeedback, saveOutcome.warning, "warn");
    } else if (saveOutcome.evictedThreads > 0 || saveOutcome.strippedAssets > 0) {
      showFeedback(
        historyFeedback,
        `Auto-cleaned storage (${saveOutcome.evictedThreads} old thread(s), ${saveOutcome.strippedAssets} file cache(s)).`,
        "info"
      );
    }
  } catch {
    // Non-fatal
  }

  recomputeAndRender();
  await refreshHistoryAndStorageUI();
}

function hydrateAssetsFromPayload(
  conversationId: string,
  payloads?: SerializedAssetPayload[]
): CapturedAsset[] {
  if (!payloads?.length) return [];
  return payloads.map((p) => {
    const blob = base64ToBlob(p.base64, p.mimeType);
    return {
      blobId: p.blobId,
      conversationId,
      filename: p.filename,
      mimeType: p.mimeType,
      sizeBytes: blob.size,
      origin: p.origin,
      assetPointer: p.assetPointer,
      prompt: p.prompt,
      blob,
    };
  });
}

async function handlePullActiveSource() {
  clearFeedback(sourceFeedback);
  btnPullSource.disabled = true;
  const origLabel = btnPullSource.textContent;
  btnPullSource.textContent = "Reading thread...";

  try {
    const res = await chrome.runtime.sendMessage<ExtractChatGptResponse | ExtractUniversalResponse>({
      type: "EXTRACT_ACTIVE_SOURCE",
      includeCustomInstructions: settings.includeCustomInstructions,
    } satisfies RuntimeMessage);

    if (!res?.ok) {
      showFeedback(sourceFeedback, res?.error || "Could not extract active thread.", "error");
      return;
    }

    exportPicker.classList.add("hidden");

    if ("rawConversation" in res && res.rawConversation) {
      const ir = hydrateFromMappingJson(res.rawConversation as RawChatGptConversation, {
        fallbackId: res.conversationId,
        extractionMethod: "api-tree",
        hiddenContext: res.customInstructions
          ? { customInstructions: res.customInstructions }
          : undefined,
      });
      const assets = hydrateAssetsFromPayload(ir.id, res.assets);
      await setLoadedConversation(ir, assets);
      showFeedback(
        sourceFeedback,
        `Captured "${ir.title}" via ChatGPT tree (${assets.length} file(s)).`,
        "success"
      );
      return;
    }

    if ("fallbackTurns" in res && res.fallbackTurns) {
      const ir = hydrateUniversalTurns({
        conversationId: res.conversationId || `chatgpt-dom-${Date.now()}`,
        title: res.title || "ChatGPT Thread",
        sourcePlatform: "chatgpt",
        extractionMethod: "dom-fallback",
        turns: res.fallbackTurns,
      });
      await setLoadedConversation(ir, []);
      showFeedback(sourceFeedback, `Captured "${ir.title}" via DOM (${ir.turns.length} turns).`, "warn");
      return;
    }

    if ("turns" in res && res.turns) {
      const ir = hydrateUniversalTurns({
        conversationId: res.conversationId || `${res.platform}-${Date.now()}`,
        title: res.title || `${res.platform} thread`,
        sourcePlatform: res.platform,
        extractionMethod: res.method ?? "dom-fallback",
        turns: res.turns,
      });
      await setLoadedConversation(ir, []);
      showFeedback(
        sourceFeedback,
        `Captured "${ir.title}" from ${res.platform} (${ir.turns.length} turns).`,
        "success"
      );
    }
  } catch (err) {
    showFeedback(
      sourceFeedback,
      err instanceof Error ? err.message : "Failed to read active tab.",
      "error"
    );
  } finally {
    btnPullSource.disabled = false;
    btnPullSource.textContent = origLabel;
  }
}

async function handleImportFile(file: File) {
  clearFeedback(sourceFeedback);
  try {
    let jsonText: string;
    if (file.name.toLowerCase().endsWith(".zip")) {
      const buf = new Uint8Array(await file.arrayBuffer());
      const entry = await readZipFileEntry(buf, "conversations.json");
      if (!entry) {
        showFeedback(sourceFeedback, "No conversations.json found inside that .zip archive.", "error");
        return;
      }
      jsonText = new TextDecoder().decode(entry);
    } else {
      jsonText = await file.text();
    }

    const parsed = JSON.parse(jsonText) as unknown;
    const summaries = parseChatGptExportJson(parsed);
    if (summaries.length === 0) {
      showFeedback(sourceFeedback, "No valid ChatGPT conversation trees found in file.", "error");
      return;
    }

    exportConversations = summaries;

    while (exportSelect.firstChild) exportSelect.removeChild(exportSelect.firstChild);
    summaries.forEach((s, idx) => {
      const opt = document.createElement("option");
      opt.value = String(idx);
      opt.textContent = `${s.title} (${s.turnCount} msgs)`;
      exportSelect.appendChild(opt);
    });

    exportPicker.classList.toggle("hidden", summaries.length <= 1);

    const first = summaries[0]!;
    const ir = hydrateFromMappingJson(first.raw, { extractionMethod: "offline-export" });
    await setLoadedConversation(ir, []);
    showFeedback(
      sourceFeedback,
      `Imported ${summaries.length} thread(s) offline. Showing "${ir.title}".`,
      "success"
    );
  } catch (err) {
    showFeedback(
      sourceFeedback,
      err instanceof Error ? err.message : "Failed to read export file.",
      "error"
    );
  }
}

async function handleParsePaste() {
  clearFeedback(sourceFeedback);
  const raw = pasteInput.value.trim();
  if (!raw) {
    showFeedback(sourceFeedback, "Paste a chat transcript or text first.", "warn");
    return;
  }
  const ir = parsePastedConversationText(raw, pasteTitle.value);
  await setLoadedConversation(ir, []);
  showFeedback(sourceFeedback, `Compiled ${ir.turns.length} turn(s) from pasted text.`, "success");
}

async function handleInjectTarget() {
  if (!currentPacket) return;
  clearFeedback(deliveryFeedback);
  btnInjectTarget.disabled = true;
  const orig = btnInjectTarget.textContent;
  btnInjectTarget.textContent = "Delivering...";

  try {
    const selectedAssets = currentAssets.filter((a) => !excludedAssetIds.has(a.blobId));
    const serializedAssets = await Promise.all(
      selectedAssets.map(async (a) => ({
        filename: a.filename,
        mimeType: a.mimeType,
        base64: await blobToBase64(a.blob),
      }))
    );

    const res = await chrome.runtime.sendMessage<InjectHandoffResponse>({
      type: "INJECT_TARGET_HANDOFF",
      target: targetSelect.value as TargetPlatform,
      payload: {
        handoffMarkdown: currentPacket.handoffMarkdown,
        handoffFilename: currentPacket.filename,
        primingPrompt: currentPacket.primingPrompt,
        assets: serializedAssets,
      },
    } satisfies RuntimeMessage);

    if (!res?.ok) {
      showFeedback(
        deliveryFeedback,
        res?.error || "Could not inject automatically. Use Copy .md or Download .zip.",
        "warn"
      );
      return;
    }

    const fileNote = res.filesAttached > 0 ? `${res.filesAttached} file(s) attached` : "text inserted inline";
    showFeedback(
      deliveryFeedback,
      `Delivered (${fileNote}, prompt ${res.promptInserted ? "ready" : "pending"}). Review & press Send.`,
      "success"
    );
  } catch (err) {
    showFeedback(
      deliveryFeedback,
      err instanceof Error ? err.message : "Failed to reach target tab.",
      "error"
    );
  } finally {
    btnInjectTarget.disabled = false;
    btnInjectTarget.textContent = orig;
  }
}

async function handleCopyMarkdown() {
  if (!currentPacket) return;
  try {
    await navigator.clipboard.writeText(currentPacket.handoffMarkdown);
    showFeedback(deliveryFeedback, `Copied clean ${currentPacket.filename} to clipboard.`, "success");
  } catch (err) {
    showFeedback(
      deliveryFeedback,
      err instanceof Error ? err.message : "Clipboard write failed.",
      "error"
    );
  }
}

async function handleCombineSelected() {
  clearFeedback(historyFeedback);
  if (selectedCombineIds.length < 2) return;

  btnCombineSelected.disabled = true;
  try {
    const loaded = await Promise.all(selectedCombineIds.map((id) => loadConversationById(id)));
    const valid = loaded
      .filter((item): item is { ir: ConversationIR; assets: CapturedAsset[] } => item.ir !== null)
      .map((item) => ({ ir: attachAssetsToIr(item.ir, item.assets), assets: item.assets }));

    if (valid.length < 2) {
      showFeedback(historyFeedback, "Need at least 2 saved threads to combine.", "warn");
      return;
    }

    const merged = mergeConversationsIR(valid, { title: combineTitleInput.value });
    excludedAssetIds.clear();
    ignoredFindingIds.clear();
    currentAssets = merged.assets;
    currentIr = merged.ir;
    recomputeAndRender();

    historyPanel.classList.add("hidden");
    btnToggleHistory.setAttribute("aria-expanded", "false");
    showFeedback(
      sourceFeedback,
      `Combined ${valid.length} chats (${currentIr.turns.length} turns, ${currentAssets.length} file(s)). Ready to share or send.`,
      "success"
    );
  } catch (err) {
    showFeedback(
      historyFeedback,
      err instanceof Error ? err.message : "Failed to combine selected chats.",
      "error"
    );
  } finally {
    btnCombineSelected.disabled = false;
  }
}

async function downloadBlobFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  let downloaded = false;
  if (typeof chrome !== "undefined" && chrome.downloads?.download) {
    try {
      await chrome.downloads.download({
        url,
        filename,
        saveAs: false,
      });
      downloaded = true;
    } catch {
      // Fall through to anchor download
    }
  }

  if (!downloaded) {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    document.body.appendChild(a);
    a.click();
    a.remove();
  }
  setTimeout(() => URL.revokeObjectURL(url), 15000);
}

async function handleSaveMarkdownFile() {
  if (!currentPacket) return;
  clearFeedback(deliveryFeedback);
  try {
    const mdBlob = new Blob([currentPacket.handoffMarkdown], { type: "text/markdown;charset=utf-8" });
    await downloadBlobFile(mdBlob, currentPacket.filename);
    showFeedback(deliveryFeedback, `Saved ${currentPacket.filename}.`, "success");
  } catch (err) {
    showFeedback(
      deliveryFeedback,
      err instanceof Error ? err.message : "Failed to save Markdown file.",
      "error"
    );
  }
}

async function handleShareHandoff() {
  if (!currentPacket) return;
  clearFeedback(deliveryFeedback);

  const mdFile = new File([currentPacket.handoffMarkdown], currentPacket.filename, {
    type: "text/markdown",
  });

  if (typeof navigator.share === "function") {
    try {
      const shareData: ShareData =
        typeof navigator.canShare === "function" && navigator.canShare({ files: [mdFile] })
          ? { title: currentIr?.title || "Context Handoff", files: [mdFile] }
          : { title: currentIr?.title || "Context Handoff", text: currentPacket.handoffMarkdown };

      await navigator.share(shareData);
      showFeedback(deliveryFeedback, "Shared handoff packet.", "success");
      return;
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return; // User cancelled native share sheet
      }
      // Fall through to clipboard fallback if Web Share rejects in side panel
    }
  }

  await navigator.clipboard.writeText(currentPacket.handoffMarkdown);
  showFeedback(
    deliveryFeedback,
    "OS share sheet unavailable here — copied clean Markdown to clipboard instead.",
    "info"
  );
}

async function handleDownloadZip() {
  if (!currentPacket) return;
  clearFeedback(deliveryFeedback);
  btnDownloadZip.disabled = true;

  try {
    const encoder = new TextEncoder();
    const entries = [
      {
        name: currentPacket.filename,
        data: encoder.encode(currentPacket.handoffMarkdown),
      },
      {
        name: "PRIMING_PROMPT.txt",
        data: encoder.encode(currentPacket.primingPrompt + "\n"),
      },
    ];

    const selectedAssets = currentAssets.filter((a) => !excludedAssetIds.has(a.blobId));
    for (const asset of selectedAssets) {
      const bytes = new Uint8Array(await asset.blob.arrayBuffer());
      entries.push({
        name: `assets/${asset.filename}`,
        data: bytes,
      });
    }

    const zipBlob = await createZipBlob(entries);
    const zipFilename = currentPacket.filename.replace(/\.md$/, ".zip");
    await downloadBlobFile(zipBlob, zipFilename);
    showFeedback(deliveryFeedback, `Saved ${zipFilename} (${entries.length} files).`, "success");
  } catch (err) {
    showFeedback(
      deliveryFeedback,
      err instanceof Error ? `ZIP download failed: ${err.message}` : "ZIP download failed.",
      "error"
    );
  } finally {
    btnDownloadZip.disabled = false;
  }
}

// History & Storage Event Listeners
btnDismissPanel.addEventListener("click", () => {
  chrome.runtime.sendMessage({ type: "DISMISS_PANEL" } satisfies RuntimeMessage).catch(() => {});
  window.close();
});

btnToggleHistory.addEventListener("click", () => {
  const willOpen = historyPanel.classList.contains("hidden");
  historyPanel.classList.toggle("hidden", !willOpen);
  btnToggleHistory.setAttribute("aria-expanded", String(willOpen));
  if (willOpen) {
    void refreshHistoryAndStorageUI();
  }
});

storageCapSelect.addEventListener("change", () => {
  syncSettingsFromControls();
  void refreshHistoryAndStorageUI();
});

evictionPolicySelect.addEventListener("change", () => {
  syncSettingsFromControls();
});

btnClearUnpinned.addEventListener("click", async () => {
  const removed = await clearUnpinnedConversations();
  if (currentIr) {
    const remaining = await listHistorySummaries();
    if (!remaining.some((r) => r.id === currentIr?.id)) {
      currentIr = null;
      currentAssets = [];
      threadSummary.classList.add("hidden");
      recomputeAndRender();
    }
  }
  await refreshHistoryAndStorageUI();
  showFeedback(historyFeedback, `Cleared ${removed} unpinned thread(s).`, "info");
});

btnStripAllBlobs.addEventListener("click", async () => {
  await stripAllCachedAssets();
  currentAssets = [];
  recomputeAndRender();
  await refreshHistoryAndStorageUI();
  showFeedback(historyFeedback, "Dropped all cached attachments (text threads kept).", "info");
});

btnClearAllStorage.addEventListener("click", async () => {
  const now = Date.now();
  if (now > clearAllArmedUntil) {
    clearAllArmedUntil = now + 4000;
    btnClearAllStorage.textContent = "Confirm clear?";
    setTimeout(() => {
      if (Date.now() > clearAllArmedUntil) {
        btnClearAllStorage.textContent = "Clear all";
      }
    }, 4100);
    return;
  }
  clearAllArmedUntil = 0;
  btnClearAllStorage.textContent = "Clear all";
  await clearAllStorage();
  currentIr = null;
  currentAssets = [];
  threadSummary.classList.add("hidden");
  recomputeAndRender();
  await refreshHistoryAndStorageUI();
  showFeedback(historyFeedback, "Cleared all saved history and attachments.", "info");
});

// Capture, Compaction & Delivery Event Listeners
for (const btn of modeTabs) {
  btn.addEventListener("click", () => {
    const mode = (btn.dataset.mode as "tab" | "file" | "paste") || "tab";
    switchCaptureMode(mode);
  });
}

btnPullSource.addEventListener("click", () => void handlePullActiveSource());
btnParsePaste.addEventListener("click", () => void handleParsePaste());

fileImportInput.addEventListener("change", () => {
  const file = fileImportInput.files?.[0];
  if (file) void handleImportFile(file);
  fileImportInput.value = "";
});

dropzone.addEventListener("dragover", (e) => {
  e.preventDefault();
  dropzone.classList.add("is-dragover");
});

dropzone.addEventListener("dragleave", () => {
  dropzone.classList.remove("is-dragover");
});

dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("is-dragover");
  const file = e.dataTransfer?.files?.[0];
  if (file) void handleImportFile(file);
});

exportSelect.addEventListener("change", () => {
  const idx = Number(exportSelect.value);
  const selected = exportConversations[idx];
  if (!selected) return;
  const ir = hydrateFromMappingJson(selected.raw, { extractionMethod: "offline-export" });
  void setLoadedConversation(ir, []);
});

for (const el of [optLatestCode, optTrimFiller, optCustomInst, optDocExtracts, optPii, optHandshake]) {
  el.addEventListener("change", () => {
    syncSettingsFromControls();
    recomputeAndRender();
  });
}

targetSelect.addEventListener("change", () => {
  updateTargetButtonLabel();
  syncSettingsFromControls();
});

btnToggleRedactions.addEventListener("click", () => {
  redactionDrawer.classList.toggle("hidden");
});

btnToggleMedia.addEventListener("click", () => {
  mediaDrawer.classList.toggle("hidden");
});

btnInjectTarget.addEventListener("click", () => void handleInjectTarget());
btnCopyMd.addEventListener("click", () => void handleCopyMarkdown());
btnSaveMd.addEventListener("click", () => void handleSaveMarkdownFile());
btnDownloadZip.addEventListener("click", () => void handleDownloadZip());
btnShareHandoff.addEventListener("click", () => void handleShareHandoff());

btnCombineSelected.addEventListener("click", () => void handleCombineSelected());
btnClearSelection.addEventListener("click", () => {
  selectedCombineIds = [];
  updateCombineBar();
  void refreshHistoryAndStorageUI();
});

btnTogglePreview.addEventListener("click", () => {
  previewWrap.classList.toggle("hidden");
});

btnCopyPrompt.addEventListener("click", async () => {
  if (!currentPacket) return;
  try {
    const combined = `${currentPacket.primingPrompt}\n\n---\n\n${currentPacket.handoffMarkdown}`;
    await navigator.clipboard.writeText(combined);
    showFeedback(deliveryFeedback, "Copied priming prompt + handoff packet to clipboard.", "success");
  } catch (err) {
    showFeedback(
      deliveryFeedback,
      err instanceof Error ? err.message : "Clipboard write failed.",
      "error"
    );
  }
});

chrome.runtime.onMessage.addListener((message: RuntimeMessage) => {
  if (message.type === "TAB_STATUS_CHANGED") {
    updateTabStatusBadge(message.status);
  }
});

async function init() {
  settings = await loadSettings();
  applySettingsToControls(settings);

  try {
    const status = await chrome.runtime.sendMessage<ActiveTabStatus>({
      type: "GET_ACTIVE_TAB_STATUS",
    } satisfies RuntimeMessage);
    if (status) updateTabStatusBadge(status);
  } catch {
    updateTabStatusBadge({ platform: "other" });
  }

  try {
    const saved = await loadLatestConversationState();
    if (saved.ir) {
      currentIr = attachAssetsToIr(saved.ir, saved.assets);
      currentAssets = saved.assets;
      recomputeAndRender();
    }
  } catch {
    // Clean initial state
  }

  await refreshHistoryAndStorageUI();
}

void init();
