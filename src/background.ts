import type { ActiveTabStatus, RuntimeMessage, TabPlatform } from "./shared/messages";

function classifyUrl(url?: string): { platform: TabPlatform; conversationId?: string } {
  if (!url) return { platform: "other" };
  try {
    const u = new URL(url);
    if (u.hostname === "chatgpt.com" || u.hostname === "chat.openai.com") {
      const match = u.pathname.match(/\/(?:c|share)\/([a-zA-Z0-9-]+)/);
      return { platform: "chatgpt", conversationId: match?.[1] };
    }
    if (u.hostname === "gemini.google.com") {
      return { platform: "gemini" };
    }
  } catch {
    return { platform: "other" };
  }
  return { platform: "other" };
}

async function getActiveTabStatus(): Promise<ActiveTabStatus> {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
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

async function findTargetTab(platform: "chatgpt" | "gemini"): Promise<chrome.tabs.Tab | undefined> {
  const activeTabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const active = activeTabs[0];
  if (active && classifyUrl(active.url).platform === platform) {
    return active;
  }
  const patterns =
    platform === "chatgpt"
      ? ["https://chatgpt.com/*", "https://chat.openai.com/*"]
      : ["https://gemini.google.com/*"];
  const matching = await chrome.tabs.query({ url: patterns });
  return matching[0];
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

async function broadcastTabStatus() {
  const status = await getActiveTabStatus();
  chrome.runtime.sendMessage({ type: "TAB_STATUS_CHANGED", status } satisfies RuntimeMessage).catch(() => {});
}

chrome.tabs.onActivated.addListener(() => {
  void broadcastTabStatus();
});

chrome.tabs.onUpdated.addListener((_tabId, changeInfo, tab) => {
  if (tab.active && (changeInfo.url || changeInfo.status === "complete")) {
    void broadcastTabStatus();
  }
});

chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
  if (message.type === "GET_ACTIVE_TAB_STATUS") {
    getActiveTabStatus()
      .then((status) => sendResponse(status))
      .catch(() => sendResponse({ platform: "other" } satisfies ActiveTabStatus));
    return true;
  }

  if (message.type === "EXTRACT_ACTIVE_CHATGPT") {
    (async () => {
      const tab = await findTargetTab("chatgpt");
      if (!tab?.id) {
        sendResponse({
          ok: false,
          error: "No ChatGPT tab found. Open a ChatGPT thread or import conversations.json below.",
        });
        return;
      }
      try {
        const res = await chrome.tabs.sendMessage(tab.id, message);
        sendResponse(res);
      } catch {
        // Content script might not be injected if tab was open before extension reload
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ["content-chatgpt.js"],
        });
        const res = await chrome.tabs.sendMessage(tab.id, message);
        sendResponse(res);
      }
    })().catch((err: unknown) => {
      sendResponse({
        ok: false,
        error: err instanceof Error ? err.message : "Could not reach ChatGPT tab.",
      });
    });
    return true;
  }

  if (message.type === "INJECT_GEMINI_HANDOFF") {
    (async () => {
      let tab = await findTargetTab("gemini");
      if (!tab?.id) {
        tab = await chrome.tabs.create({ url: "https://gemini.google.com/app", active: true });
        await new Promise((r) => setTimeout(r, 2200));
      } else if (!tab.active) {
        await chrome.tabs.update(tab.id, { active: true });
      }

      if (!tab.id) {
        sendResponse({ ok: false, filesAttached: 0, promptInserted: false, error: "Could not open Gemini tab." });
        return;
      }

      try {
        const res = await chrome.tabs.sendMessage(tab.id, message);
        sendResponse(res);
      } catch {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ["content-gemini.js"],
        });
        const res = await chrome.tabs.sendMessage(tab.id, message);
        sendResponse(res);
      }
    })().catch((err: unknown) => {
      sendResponse({
        ok: false,
        filesAttached: 0,
        promptInserted: false,
        error: err instanceof Error ? err.message : "Failed to inject into Gemini.",
      });
    });
    return true;
  }

  if (message.type === "OPEN_OR_FOCUS_GEMINI") {
    (async () => {
      const existing = await findTargetTab("gemini");
      if (existing?.id) {
        await chrome.tabs.update(existing.id, { active: true });
      } else {
        await chrome.tabs.create({ url: "https://gemini.google.com/app", active: true });
      }
      sendResponse({ ok: true });
    })().catch(() => sendResponse({ ok: false }));
    return true;
  }
});
