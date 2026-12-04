import {
  hydrateFromDomFallback,
  hydrateFromMappingJson,
  parseChatGptExportJson,
  type ExportConversationSummary,
  type RawChatGptConversation,
} from "../adapters/source/chatgpt";
import { runStageACompaction, type StageAResult } from "../core/compactor/stage_a";
import { buildZeroKeyHandoffPacket, type CompiledHandoffPacket } from "../core/compactor/stage_b";
import type { CapturedAsset, ConversationIR } from "../core/ir";
import { redactConversationIR, type RedactionFinding } from "../core/redactor";
import { formatTokenCount } from "../core/tokens";
import { createZipBlob, readZipFileEntry } from "../core/zip";
import type {
  ActiveTabStatus,
  ExtractChatGptResponse,
  InjectGeminiResponse,
  RuntimeMessage,
  SerializedAssetPayload,
} from "../shared/messages";
import {
  DEFAULT_SETTINGS,
  loadLatestConversationState,
  loadSettings,
  saveConversationState,
  saveSettings,
  type BridgeSettings,
} from "../storage/idb";

// DOM references
const tabBadge = document.getElementById("tab-badge") as HTMLElement;
const btnPull = document.getElementById("btn-pull-chatgpt") as HTMLButtonElement;
const fileImportInput = document.getElementById("file-import") as HTMLInputElement;
const dropzone = document.getElementById("dropzone") as HTMLElement;
const exportPicker = document.getElementById("export-picker") as HTMLElement;
const exportSelect = document.getElementById("export-select") as HTMLSelectElement;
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
const btnInjectGemini = document.getElementById("btn-inject-gemini") as HTMLButtonElement;
const btnCopyMd = document.getElementById("btn-copy-md") as HTMLButtonElement;
const btnDownloadZip = document.getElementById("btn-download-zip") as HTMLButtonElement;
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

function showFeedback(el: HTMLElement, message: string, kind: "info" | "success" | "warn" | "error") {
  el.textContent = message;
  el.setAttribute("data-kind", kind);
  el.classList.remove("hidden");
}

function clearFeedback(el: HTMLElement) {
  el.classList.add("hidden");
  el.textContent = "";
}

function updateTabStatusBadge(status: ActiveTabStatus) {
  if (status.platform === "chatgpt") {
    tabBadge.textContent = status.conversationId ? "ChatGPT thread" : "ChatGPT home";
    tabBadge.setAttribute("data-tone", "chatgpt");
  } else if (status.platform === "gemini") {
    tabBadge.textContent = "Gemini tab";
    tabBadge.setAttribute("data-tone", "gemini");
  } else {
    tabBadge.textContent = "Offline / Ready";
    tabBadge.setAttribute("data-tone", "neutral");
  }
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

  return {
    ...ir,
    turns: ir.turns.map((turn) => ({
      ...turn,
      blocks: turn.blocks.map((block) => {
        if (block.kind === "image" && block.assetPointer) {
          const match = byPointer.get(block.assetPointer);
          if (match) {
            return {
              ...block,
              blobId: match.blobId,
              filename: block.filename || match.filename,
              mimeType: block.mimeType || match.mimeType,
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
    includePii: optPii.checked,
    requireHandshake: optHandshake.checked,
  };
  void saveSettings(settings);
}

function applySettingsToControls(s: BridgeSettings) {
  optLatestCode.checked = s.keepLatestArtifactsOnly;
  optTrimFiller.checked = s.compressAssistantFiller;
  optCustomInst.checked = s.includeCustomInstructions;
  optPii.checked = s.includePii;
  optHandshake.checked = s.requireHandshake;
}

function recomputeAndRender() {
  if (!currentIr) {
    pipelineSection.classList.add("hidden");
    deliverySection.classList.add("hidden");
    return;
  }

  // Run Redactor first (scanning with ignoredFindingIds)
  const redaction = redactConversationIR(currentIr, {
    includePii: settings.includePii,
    ignoredFindingIds,
  });
  currentFindings = redaction.findings;

  // Run Stage A Deterministic Compaction
  const stageA = runStageACompaction(redaction.ir, {
    keepLatestArtifactsOnly: settings.keepLatestArtifactsOnly,
    compressAssistantFiller: settings.compressAssistantFiller,
    includeCustomInstructions: settings.includeCustomInstructions,
  });
  currentStageA = stageA;

  // Run Stage B Zero-Key Compiler
  const packet = buildZeroKeyHandoffPacket(stageA, {
    requireHandshake: settings.requireHandshake,
  });
  currentPacket = packet;

  // Render Source summary
  sourceMethodTag.textContent = currentIr.extractionMethod;
  sourceMethodTag.classList.remove("hidden");
  threadSummary.classList.remove("hidden");
  threadTitle.textContent = currentIr.title;
  threadMeta.textContent = `${currentIr.turns.length} turns · ${currentIr.branchStats.prunedBranches} pruned branch nodes`;

  // Render Compaction stats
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
    noteBits.push(`${stageA.stats.droppedNoiseTurns} empty/noise turn(s) dropped`);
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

  // Clear safely without innerHTML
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
      if (checkbox.checked) {
        ignoredFindingIds.delete(finding.id);
      } else {
        ignoredFindingIds.add(finding.id);
      }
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

    const img = document.createElement("img");
    img.className = "asset-thumb";
    const objUrl = URL.createObjectURL(asset.blob);
    thumbUrls.push(objUrl);
    img.src = objUrl;
    img.alt = asset.filename;

    const info = document.createElement("div");
    info.className = "asset-info";
    const nameEl = document.createElement("span");
    nameEl.className = "asset-name";
    nameEl.textContent = asset.filename;
    const sizeEl = document.createElement("span");
    sizeEl.className = "mono-meta";
    sizeEl.textContent = `${Math.max(1, Math.round(asset.sizeBytes / 1024))} KB`;

    info.appendChild(nameEl);
    info.appendChild(sizeEl);
    card.appendChild(cb);
    card.appendChild(img);
    card.appendChild(info);
    assetThumbs.appendChild(card);
  }

  for (const item of manualItems) {
    const li = document.createElement("li");
    li.textContent = `${item.label} — ${item.detail}`;
    manualChecklist.appendChild(li);
  }
}

async function setLoadedConversation(ir: ConversationIR, assets: CapturedAsset[]) {
  excludedAssetIds.clear();
  ignoredFindingIds.clear();
  currentAssets = assets;
  currentIr = attachAssetsToIr(ir, assets);
  await saveConversationState(currentIr, currentAssets).catch(() => {});
  recomputeAndRender();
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

async function handlePullFromChatGpt() {
  clearFeedback(sourceFeedback);
  btnPull.disabled = true;
  const origLabel = btnPull.textContent;
  btnPull.textContent = "Reading thread...";

  try {
    const res = await chrome.runtime.sendMessage<ExtractChatGptResponse>({
      type: "EXTRACT_ACTIVE_CHATGPT",
      includeCustomInstructions: settings.includeCustomInstructions,
    } satisfies RuntimeMessage);

    if (!res?.ok) {
      showFeedback(sourceFeedback, res?.error || "Could not extract ChatGPT thread.", "error");
      return;
    }

    exportPicker.classList.add("hidden");

    if (res.method === "api-tree" && res.rawConversation) {
      const ir = hydrateFromMappingJson(res.rawConversation as RawChatGptConversation, {
        extractionMethod: "api-tree",
        hiddenContext: res.customInstructions
          ? { customInstructions: res.customInstructions }
          : undefined,
      });
      const assets = hydrateAssetsFromPayload(ir.id, res.assets);
      await setLoadedConversation(ir, assets);
      showFeedback(
        sourceFeedback,
        `Extracted "${ir.title}" via same-origin tree (${assets.length} image(s) saved).`,
        "success"
      );
      return;
    }

    if (res.method === "dom-fallback" && res.fallbackTurns) {
      const ir = hydrateFromDomFallback({
        conversationId: res.conversationId || `dom-${Date.now()}`,
        title: res.title || "Shared ChatGPT Thread",
        turns: res.fallbackTurns,
      });
      await setLoadedConversation(ir, []);
      showFeedback(
        sourceFeedback,
        `Extracted "${ir.title}" via DOM fallback (${ir.turns.length} turns).`,
        "warn"
      );
    }
  } catch (err) {
    showFeedback(
      sourceFeedback,
      err instanceof Error ? err.message : "Failed to communicate with active tab.",
      "error"
    );
  } finally {
    btnPull.disabled = false;
    btnPull.textContent = origLabel;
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

    if (summaries.length > 1) {
      exportPicker.classList.remove("hidden");
    } else {
      exportPicker.classList.add("hidden");
    }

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

async function handleInjectGemini() {
  if (!currentPacket) return;
  clearFeedback(deliveryFeedback);
  btnInjectGemini.disabled = true;
  const orig = btnInjectGemini.textContent;
  btnInjectGemini.textContent = "Injecting into Gemini...";

  try {
    const selectedAssets = currentAssets.filter((a) => !excludedAssetIds.has(a.blobId));
    const serializedAssets = await Promise.all(
      selectedAssets.map(async (a) => ({
        filename: a.filename,
        mimeType: a.mimeType,
        base64: await blobToBase64(a.blob),
      }))
    );

    const res = await chrome.runtime.sendMessage<InjectGeminiResponse>({
      type: "INJECT_GEMINI_HANDOFF",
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
        res?.error || "Injection did not complete. Use Copy Markdown or Download .zip below.",
        "warn"
      );
      return;
    }

    showFeedback(
      deliveryFeedback,
      `Ready in Gemini (${res.filesAttached} file(s) attached, prompt ${res.promptInserted ? "inserted" : "copied"}). Review & press Send.`,
      "success"
    );
  } catch (err) {
    showFeedback(
      deliveryFeedback,
      err instanceof Error ? err.message : "Failed to reach Gemini tab.",
      "error"
    );
  } finally {
    btnInjectGemini.disabled = false;
    btnInjectGemini.textContent = orig;
  }
}

async function handleCopyMarkdown() {
  if (!currentPacket) return;
  const combined = `${currentPacket.primingPrompt}\n\n---\n\n${currentPacket.handoffMarkdown}`;
  await navigator.clipboard.writeText(combined);
  showFeedback(deliveryFeedback, "Copied priming prompt + handoff Markdown to clipboard.", "success");
}

async function handleDownloadZip() {
  if (!currentPacket) return;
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
  const url = URL.createObjectURL(zipBlob);
  const a = document.createElement("a");
  a.href = url;
  a.download = currentPacket.filename.replace(/\.md$/, ".zip");
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  showFeedback(deliveryFeedback, `Downloaded ${a.download} (${entries.length} files).`, "success");
}

// Event listeners
btnPull.addEventListener("click", () => void handlePullFromChatGpt());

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

for (const el of [optLatestCode, optTrimFiller, optCustomInst, optPii, optHandshake]) {
  el.addEventListener("change", () => {
    syncSettingsFromControls();
    recomputeAndRender();
  });
}

btnToggleRedactions.addEventListener("click", () => {
  redactionDrawer.classList.toggle("hidden");
});

btnToggleMedia.addEventListener("click", () => {
  mediaDrawer.classList.toggle("hidden");
});

btnInjectGemini.addEventListener("click", () => void handleInjectGemini());
btnCopyMd.addEventListener("click", () => void handleCopyMarkdown());
btnDownloadZip.addEventListener("click", () => void handleDownloadZip());

btnTogglePreview.addEventListener("click", () => {
  previewWrap.classList.toggle("hidden");
});

btnCopyPrompt.addEventListener("click", async () => {
  if (!currentPacket) return;
  await navigator.clipboard.writeText(currentPacket.primingPrompt);
  showFeedback(deliveryFeedback, "Copied priming prompt to clipboard.", "success");
});

chrome.runtime.onMessage.addListener((message: RuntimeMessage) => {
  if (message.type === "TAB_STATUS_CHANGED") {
    updateTabStatusBadge(message.status);
  }
});

// Initialize Side Panel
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
      currentIr = saved.ir;
      currentAssets = saved.assets;
      recomputeAndRender();
    }
  } catch {
    // Clean initial state if IndexedDB is empty
  }
}

void init();
