import type {
  ExtractChatGptResponse,
  RuntimeMessage,
  SerializedAssetPayload,
} from "../shared/messages";
import type { RawChatGptConversation } from "../adapters/source/chatgpt";

function parseUrlContext(): { kind: "conversation" | "share" | "unknown"; id?: string } {
  const path = window.location.pathname;
  const convMatch = path.match(/\/c\/([a-zA-Z0-9-]+)/);
  if (convMatch?.[1]) {
    return { kind: "conversation", id: convMatch[1] };
  }
  const shareMatch = path.match(/\/share\/([a-zA-Z0-9-]+)/);
  if (shareMatch?.[1]) {
    return { kind: "share", id: shareMatch[1] };
  }
  return { kind: "unknown" };
}

async function getSessionAccessToken(): Promise<string | undefined> {
  try {
    const res = await fetch(`${window.location.origin}/api/auth/session`, {
      credentials: "include",
    });
    if (!res.ok) return undefined;
    const data = (await res.json()) as { accessToken?: string };
    return data.accessToken;
  } catch {
    return undefined;
  }
}

async function fetchSameOriginJson<T>(
  path: string,
  accessToken?: string
): Promise<{ ok: boolean; data?: T; status: number }> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (accessToken) {
    headers["Authorization"] = `Bearer ${accessToken}`;
  }
  const res = await fetch(`${window.location.origin}${path}`, {
    method: "GET",
    credentials: "include",
    headers,
  });
  if (!res.ok) {
    return { ok: false, status: res.status };
  }
  const data = (await res.json()) as T;
  return { ok: true, data, status: res.status };
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function extractFileIdFromPointer(pointer: string): string | undefined {
  const match = pointer.match(/(file[-_][a-zA-Z0-9_-]+)/);
  return match?.[1];
}

async function captureImageAssets(
  raw: RawChatGptConversation,
  accessToken?: string
): Promise<SerializedAssetPayload[]> {
  const pointers = new Map<
    string,
    { origin: "user-upload" | "ai-generated"; filename?: string; prompt?: string }
  >();

  for (const node of Object.values(raw.mapping ?? {})) {
    const msg = node.message;
    // Skip internal tool PDF page renders; capture only real user/assistant images
    if (msg?.author?.role === "tool") continue;
    const parts = msg?.content?.parts;
    if (!Array.isArray(parts)) continue;
    const attachments = msg?.metadata?.attachments ?? [];

    for (const part of parts) {
      if (part && typeof part === "object" && typeof part.asset_pointer === "string") {
        const pointer = part.asset_pointer;
        const isDalle = Boolean(part.metadata?.dalle?.prompt);
        const matchingAtt = attachments.find((a) => a.id && pointer.includes(a.id));
        if (!pointers.has(pointer)) {
          pointers.set(pointer, {
            origin: isDalle ? "ai-generated" : "user-upload",
            filename: matchingAtt?.name,
            prompt: part.metadata?.dalle?.prompt,
          });
        }
      }
    }
  }

  const assets: SerializedAssetPayload[] = [];
  let idx = 0;

  for (const [pointer, meta] of pointers.entries()) {
    // Skip heavy AI-generated pixels by default per retention policy (we keep prompt + feedback),
    // while capturing user-uploaded visual references before blob URLs expire.
    if (meta.origin === "ai-generated") continue;

    const fileId = extractFileIdFromPointer(pointer);
    if (!fileId) continue;

    try {
      const downloadInfo = await fetchSameOriginJson<{ download_url?: string }>(
        `/backend-api/files/${encodeURIComponent(fileId)}/download`,
        accessToken
      );
      const downloadUrl = downloadInfo.data?.download_url;
      if (!downloadUrl) continue;

      const fileRes = await fetch(downloadUrl);
      if (!fileRes.ok) continue;

      const mimeType = fileRes.headers.get("content-type") || "image/png";
      // Cap individual asset capture at 12 MB to keep memory clean
      const buf = await fileRes.arrayBuffer();
      if (buf.byteLength > 12 * 1024 * 1024) continue;

      idx += 1;
      const ext = mimeType.split("/")[1]?.split(";")[0] || "png";
      assets.push({
        blobId: `${fileId}-${idx}`,
        filename: meta.filename || `uploaded-image-${idx}.${ext}`,
        mimeType,
        origin: meta.origin,
        assetPointer: pointer,
        base64: arrayBufferToBase64(buf),
      });
    } catch {
      // Best-effort asset capture; broken/expired links won't abort text migration.
    }
  }

  return assets;
}

async function scrapeDomFallback(): Promise<{
  title: string;
  turns: Array<{
    role: "user" | "assistant";
    text: string;
    codeBlocks: Array<{ language: string; code: string }>;
  }>;
}> {
  const scroller =
    document.querySelector("main div.overflow-y-auto") ||
    document.scrollingElement ||
    document.documentElement;

  const collected = new Map<
    string,
    {
      role: "user" | "assistant";
      text: string;
      codeBlocks: Array<{ language: string; code: string }>;
    }
  >();

  const collectVisible = () => {
    const articles = document.querySelectorAll<HTMLElement>("[data-message-author-role]");
    articles.forEach((el, idx) => {
      const roleAttr = el.getAttribute("data-message-author-role");
      if (roleAttr !== "user" && roleAttr !== "assistant") return;

      const msgId = el.getAttribute("data-message-id") || `idx-${idx}-${roleAttr}`;
      if (collected.has(msgId)) return;

      const codeBlocks: Array<{ language: string; code: string }> = [];
      const clone = el.cloneNode(true) as HTMLElement;

      clone.querySelectorAll("pre").forEach((pre) => {
        const codeEl = pre.querySelector("code");
        const langClass = Array.from(codeEl?.classList ?? []).find((c) => c.startsWith("language-"));
        const language = langClass ? langClass.replace("language-", "") : "text";
        const code = (codeEl?.textContent || pre.textContent || "").trim();
        if (code) {
          codeBlocks.push({ language, code });
        }
        pre.remove();
      });

      const text = (clone.innerText || clone.textContent || "").trim();
      if (text || codeBlocks.length > 0) {
        collected.set(msgId, { role: roleAttr, text, codeBlocks });
      }
    });
  };

  const originalTop = scroller.scrollTop;
  const maxScroll = scroller.scrollHeight;
  const step = Math.max(400, window.innerHeight * 0.8);

  // Scroll top-to-bottom to defeat React list virtualization
  for (let y = 0; y <= maxScroll; y += step) {
    scroller.scrollTop = y;
    await new Promise((r) => setTimeout(r, 90));
    collectVisible();
  }
  collectVisible();
  scroller.scrollTop = originalTop;

  return {
    title: document.title.replace(/\s*\|\s*ChatGPT$/i, "").trim() || "ChatGPT Conversation",
    turns: Array.from(collected.values()),
  };
}

async function handleExtract(includeCustomInstructions?: boolean): Promise<ExtractChatGptResponse> {
  const ctx = parseUrlContext();
  if (!ctx.id) {
    return {
      ok: false,
      error: "Open a specific ChatGPT conversation (/c/...) or shared thread (/share/...) first.",
    };
  }

  const accessToken = await getSessionAccessToken();

  if (ctx.kind === "conversation") {
    const convResult = await fetchSameOriginJson<RawChatGptConversation>(
      `/backend-api/conversation/${encodeURIComponent(ctx.id)}`,
      accessToken
    );

    if (convResult.ok && convResult.data?.mapping) {
      let customInstructions: ExtractChatGptResponse["customInstructions"];
      if (includeCustomInstructions) {
        const sysRes = await fetchSameOriginJson<{
          about_user_message?: string;
          about_model_message?: string;
        }>("/backend-api/user_system_messages", accessToken);
        if (sysRes.ok && sysRes.data) {
          customInstructions = {
            aboutUser: sysRes.data.about_user_message,
            responseStyle: sysRes.data.about_model_message,
          };
        }
      }

      const assets = await captureImageAssets(convResult.data, accessToken);
      return {
        ok: true,
        method: "api-tree",
        conversationId: ctx.id,
        title: convResult.data.title,
        rawConversation: convResult.data,
        assets,
        customInstructions,
      };
    }
  }

  // Fallback for /share/ links or restricted session endpoints
  const domData = await scrapeDomFallback();
  if (domData.turns.length === 0) {
    return {
      ok: false,
      error: "Could not read messages from this page. Try refreshing ChatGPT or importing conversations.json.",
    };
  }

  return {
    ok: true,
    method: "dom-fallback",
    conversationId: ctx.id,
    title: domData.title,
    fallbackTurns: domData.turns,
  };
}

chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
  if (message.type === "EXTRACT_ACTIVE_CHATGPT") {
    handleExtract(message.includeCustomInstructions)
      .then((res) => sendResponse(res))
      .catch((err: unknown) =>
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : "Failed to extract ChatGPT thread.",
        } satisfies ExtractChatGptResponse)
      );
    return true;
  }
});
