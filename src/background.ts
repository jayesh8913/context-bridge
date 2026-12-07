import type { TargetPlatform } from "./core/ir";
import type { ActiveTabStatus, RuntimeMessage, TabPlatform } from "./shared/messages";

const TARGET_URLS: Record<Exclude<TargetPlatform, "active-tab">, { url: string; patterns: string[] }> = {
  gemini: { url: "https://gemini.google.com/app", patterns: ["https://gemini.google.com/*"] },
  chatgpt: { url: "https://chatgpt.com/", patterns: ["https://chatgpt.com/*", "https://chat.openai.com/*"] },
  claude: { url: "https://claude.ai/new", patterns: ["https://claude.ai/*"] },
  perplexity: { url: "https://www.perplexity.ai/", patterns: ["https://www.perplexity.ai/*", "https://perplexity.ai/*"] },
  deepseek: { url: "https://chat.deepseek.com/", patterns: ["https://chat.deepseek.com/*"] },
  grok: { url: "https://grok.com/", patterns: ["https://grok.com/*"] },
};

const manuallyEnabledTabs = new Set<number>();
let panelSessionActive = false;

function classifyUrl(url?: string): { platform: TabPlatform; conversationId?: string } {
  if (!url) return { platform: "other" };
  try {
    const u = new URL(url);
    const h = u.hostname.toLowerCase();
    if (h === "chatgpt.com" || h === "chat.openai.com") {
      const match = u.pathname.match(/\/(?:c|share)\/([a-zA-Z0-9-]+)/);
      return { platform: "chatgpt", conversationId: match?.[1] };
    }
    if (h.endsWith("claude.ai")) {
      const match = u.pathname.match(/\/chat\/([a-zA-Z0-9-]+)/);
      return { platform: "claude", conversationId: match?.[1] };
    }
    if (h.endsWith("gemini.google.com")) return { platform: "gemini" };
    if (h.endsWith("perplexity.ai")) return { platform: "perplexity" };
    if (h.endsWith("deepseek.com")) return { platform: "deepseek" };
    if (h.endsWith("grok.com")) return { platform: "grok" };
  } catch {
    return { platform: "other" };
  }
  return { platform: "other" };
}

async function getActiveTab(): Promise<chrome.tabs.Tab | undefined> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function getActiveTabStatus(): Promise<ActiveTabStatus> {
  const tab = await getActiveTab();
  if (!tab) return { platform: "other" };
  const classified = classifyUrl(tab.url);
  return {
    tabId: tab.id,
    platform: classified.platform,
    url: tab.url,
    title: tab.title,
    conversationId: classified.conversationId,
  };
}

async function syncSidePanelForTab(tab?: chrome.tabs.Tab) {
  if (!tab?.id) return;
  const { platform } = classifyUrl(tab.url);
  const shouldEnable =
    (panelSessionActive && platform !== "other") || manuallyEnabledTabs.has(tab.id);

  try {
    await chrome.sidePanel.setOptions(
      shouldEnable
        ? { tabId: tab.id, path: "sidepanel.html", enabled: true }
        : { tabId: tab.id, enabled: false }
    );
  } catch {
    // Ignore restricted chrome:// tabs
  }
}

async function sendWithOnDemandScript<T>(tabId: number, file: string, message: RuntimeMessage): Promise<T> {
  try {
    return await chrome.tabs.sendMessage<T>(tabId, message);
  } catch {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: [file],
    });
    return await chrome.tabs.sendMessage<T>(tabId, message);
  }
}

async function findOrCreateTargetTab(target: TargetPlatform): Promise<chrome.tabs.Tab | undefined> {
  const active = await getActiveTab();
  if (target === "active-tab") {
    return active;
  }

  const targetCfg = TARGET_URLS[target];
  if (active && classifyUrl(active.url).platform === target) {
    return active;
  }

  const matching = await chrome.tabs.query({ url: targetCfg.patterns });
  if (matching[0]?.id) {
    await chrome.tabs.update(matching[0].id, { active: true });
    return matching[0];
  }

  const created = await chrome.tabs.create({ url: targetCfg.url, active: true });
  await new Promise((r) => setTimeout(r, 2200));
  return created;
}

function initSidePanelDefaults() {
  // Tab-scoped Side Panel: stays hidden (so unpinned icon disappears) when switching to non-AI tabs.
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  chrome.sidePanel.setOptions({ enabled: false }).catch(() => {});
}

chrome.runtime.onInstalled.addListener(() => initSidePanelDefaults());
chrome.runtime.onStartup.addListener(() => initSidePanelDefaults());

chrome.action.onClicked.addListener((tab) => {
  if (!tab.id) return;
  panelSessionActive = true;
  manuallyEnabledTabs.add(tab.id);

  // Must invoke setOptions + open synchronously within the click gesture
  void chrome.sidePanel.setOptions({
    tabId: tab.id,
    path: "sidepanel.html",
    enabled: true,
  });
  void chrome.sidePanel.open({ tabId: tab.id });
});

let statusTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleBroadcastTabStatus() {
  if (statusTimer) clearTimeout(statusTimer);
  statusTimer = setTimeout(async () => {
    const tab = await getActiveTab();
    await syncSidePanelForTab(tab);
    const status = await getActiveTabStatus();
    chrome.runtime.sendMessage({ type: "TAB_STATUS_CHANGED", status } satisfies RuntimeMessage).catch(() => {});
  }, 120);
}

chrome.tabs.onActivated.addListener(() => scheduleBroadcastTabStatus());
chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (tab.active && (changeInfo.url || changeInfo.status === "complete")) {
    scheduleBroadcastTabStatus();
  }
});

chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
  if (message.type === "GET_ACTIVE_TAB_STATUS") {
    getActiveTabStatus()
      .then((status) => sendResponse(status))
      .catch(() => sendResponse({ platform: "other" } satisfies ActiveTabStatus));
    return true;
  }

  if (message.type === "DISMISS_PANEL") {
    (async () => {
      panelSessionActive = false;
      manuallyEnabledTabs.clear();
      const tab = await getActiveTab();
      if (tab?.id) {
        await chrome.sidePanel.setOptions({ tabId: tab.id, enabled: false }).catch(() => {});
      }
      sendResponse({ ok: true });
    })().catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (message.type === "EXTRACT_ACTIVE_SOURCE") {
    (async () => {
      const tab = await getActiveTab();
      if (!tab?.id || !tab.url || tab.url.startsWith("chrome://")) {
        sendResponse({
          ok: false,
          error: "Open any AI chat tab (ChatGPT, Claude, Gemini, Perplexity, etc.) or use Import / Paste.",
        });
        return;
      }

      const { platform } = classifyUrl(tab.url);
      if (platform === "chatgpt") {
        const res = await sendWithOnDemandScript(tab.id, "content-chatgpt.js", {
          type: "EXTRACT_ACTIVE_CHATGPT",
          includeCustomInstructions: message.includeCustomInstructions,
        });
        sendResponse(res);
        return;
      }

      const res = await sendWithOnDemandScript(tab.id, "content-universal.js", {
        type: "EXTRACT_UNIVERSAL_THREAD",
      });
      sendResponse(res);
    })().catch((err: unknown) => {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : "Could not read active tab.",
      });
    });
    return true;
  }

  if (message.type === "INJECT_TARGET_HANDOFF") {
    (async () => {
      const tab = await findOrCreateTargetTab(message.target);
      if (!tab?.id || !tab.url || tab.url.startsWith("chrome://")) {
        sendResponse({
          ok: false,
          filesAttached: 0,
          promptInserted: false,
          error: "Open a target LLM tab first, or use Copy / Save .zip.",
        });
        return;
      }

      const res = await sendWithOnDemandScript(tab.id, "content-universal.js", {
        type: "INJECT_UNIVERSAL_HANDOFF",
        payload: message.payload,
      });
      sendResponse(res);
    })().catch((err: unknown) => {
      sendResponse({
        ok: false,
        filesAttached: 0,
        promptInserted: false,
        error: err instanceof Error ? err.message : "Failed to inject into target tab.",
      });
    });
    return true;
  }
});
