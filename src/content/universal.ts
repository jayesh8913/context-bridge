import type {
  ExtractUniversalResponse,
  InjectHandoffPayload,
  InjectHandoffResponse,
  RuntimeMessage,
} from "../shared/messages";
import type { SourcePlatform } from "../core/ir";

function detectCurrentPlatform(): SourcePlatform {
  const host = window.location.hostname.toLowerCase();
  if (host === "chatgpt.com" || host === "chat.openai.com") return "chatgpt";
  if (host.endsWith("claude.ai")) return "claude";
  if (host.endsWith("gemini.google.com")) return "gemini";
  if (host.endsWith("perplexity.ai")) return "perplexity";
  if (host.endsWith("deepseek.com")) return "deepseek";
  if (host.endsWith("grok.com")) return "grok";
  return "generic-web";
}

function cleanPageTitle(platform: SourcePlatform): string {
  return (
    document.title
      .replace(/\s*[-|]\s*(Claude|Gemini|Perplexity|DeepSeek|Grok|ChatGPT).*$/i, "")
      .trim() || `${platform} thread`
  );
}

function extractElementTextAndCode(el: HTMLElement): {
  text: string;
  codeBlocks: Array<{ language: string; code: string }>;
} {
  const clone = el.cloneNode(true) as HTMLElement;
  const codeBlocks: Array<{ language: string; code: string }> = [];

  // Drop copy/action buttons inside code headers before reading text
  clone.querySelectorAll("button, [role='button'], svg, style, script").forEach((n) => n.remove());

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
  return { text, codeBlocks };
}

async function tryExtractClaudeApi(): Promise<ExtractUniversalResponse | null> {
  const match = window.location.pathname.match(/\/chat\/([a-zA-Z0-9-]+)/);
  if (!match?.[1]) return null;
  const chatId = match[1];

  try {
    const orgRes = await fetch(`${window.location.origin}/api/organizations`, {
      credentials: "include",
    });
    if (!orgRes.ok) return null;
    const orgs = (await orgRes.json()) as Array<{ uuid?: string }>;
    const orgId = orgs[0]?.uuid;
    if (!orgId) return null;

    const chatRes = await fetch(
      `${window.location.origin}/api/organizations/${encodeURIComponent(orgId)}/chat_conversations/${encodeURIComponent(chatId)}?tree=True&rendering_mode=messages`,
      { credentials: "include" }
    );
    if (!chatRes.ok) return null;
    const data = (await chatRes.json()) as {
      name?: string;
      chat_messages?: Array<{
        sender?: string;
        text?: string;
        content?: Array<{ type?: string; text?: string }>;
      }>;
    };

    const messages = data.chat_messages ?? [];
    if (messages.length === 0) return null;

    const turns = messages
      .map((m) => {
        const textFromParts = Array.isArray(m.content)
          ? m.content
              .filter((p) => p.type === "text" && typeof p.text === "string")
              .map((p) => p.text!)
              .join("\n")
          : "";
        const text = (textFromParts || m.text || "").trim();
        return {
          role: (m.sender === "human" ? "user" : "assistant") as "user" | "assistant",
          text,
          codeBlocks: [],
        };
      })
      .filter((t) => t.text.length > 0);

    if (turns.length === 0) return null;

    return {
      ok: true,
      platform: "claude",
      method: "api-tree",
      conversationId: chatId,
      title: data.name || cleanPageTitle("claude"),
      turns,
    };
  } catch {
    return null;
  }
}

function scrapeTurnsFromDom(platform: SourcePlatform): Array<{
  role: "user" | "assistant";
  text: string;
  codeBlocks: Array<{ language: string; code: string }>;
}> {
  const turns: Array<{
    role: "user" | "assistant";
    text: string;
    codeBlocks: Array<{ language: string; code: string }>;
  }> = [];

  if (platform === "gemini") {
    const blocks = document.querySelectorAll<HTMLElement>(
      "user-query, model-response, [data-test-id='user-query'], [data-test-id='model-response']"
    );
    blocks.forEach((el) => {
      const tag = el.tagName.toLowerCase();
      const testId = el.getAttribute("data-test-id") || "";
      const role: "user" | "assistant" =
        tag === "user-query" || testId.includes("user") ? "user" : "assistant";
      const parsed = extractElementTextAndCode(el);
      if (parsed.text || parsed.codeBlocks.length > 0) {
        turns.push({ role, ...parsed });
      }
    });
    if (turns.length > 0) return turns;
  }

  if (platform === "claude") {
    const els = document.querySelectorAll<HTMLElement>(
      "[data-testid='user-message'], .font-claude-response, .font-claude-message"
    );
    els.forEach((el) => {
      const role: "user" | "assistant" =
        el.getAttribute("data-testid") === "user-message" ? "user" : "assistant";
      const parsed = extractElementTextAndCode(el);
      if (parsed.text || parsed.codeBlocks.length > 0) {
        turns.push({ role, ...parsed });
      }
    });
    if (turns.length > 0) return turns;
  }

  // Generic selector cascade covering DeepSeek, Perplexity, Grok, Poe, Mistral, Open WebUI, etc.
  const genericEls = document.querySelectorAll<HTMLElement>(
    [
      "[data-message-author-role]",
      "[data-testid*='user-message']",
      "[data-testid*='assistant-message']",
      "[class*='user-message']",
      "[class*='assistant-message']",
      "main article",
    ].join(",")
  );

  genericEls.forEach((el, idx) => {
    const attrRole = (
      el.getAttribute("data-message-author-role") ||
      el.getAttribute("data-testid") ||
      el.className ||
      ""
    ).toLowerCase();
    const role: "user" | "assistant" = attrRole.includes("user") || attrRole.includes("human")
      ? "user"
      : attrRole.includes("assistant") || attrRole.includes("model") || attrRole.includes("bot")
        ? "assistant"
        : idx % 2 === 0
          ? "user"
          : "assistant";
    const parsed = extractElementTextAndCode(el);
    if (parsed.text || parsed.codeBlocks.length > 0) {
      turns.push({ role, ...parsed });
    }
  });

  if (turns.length > 0) return turns;

  // Last-resort main text snapshot if a custom LLM page uses non-standard markup
  const mainEl = document.querySelector<HTMLElement>("main") || document.body;
  const parsed = extractElementTextAndCode(mainEl);
  if (parsed.text || parsed.codeBlocks.length > 0) {
    turns.push({ role: "assistant", ...parsed });
  }
  return turns;
}

async function handleUniversalExtract(): Promise<ExtractUniversalResponse> {
  const platform = detectCurrentPlatform();

  if (platform === "claude") {
    const apiRes = await tryExtractClaudeApi();
    if (apiRes) return apiRes;
  }

  const turns = scrapeTurnsFromDom(platform);
  if (turns.length === 0) {
    return {
      ok: false,
      platform,
      error: "Could not detect conversation messages on this page. Try pasting the transcript in Paste mode.",
    };
  }

  const pathSlug = window.location.pathname
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);

  return {
    ok: true,
    platform,
    method: "dom-fallback",
    conversationId: pathSlug ? `${platform}-${pathSlug}` : `${platform}-${Date.now()}`,
    title: cleanPageTitle(platform),
    turns,
  };
}

// --- Universal Trusted-Types-Safe Target Injector ---

function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function findPromptEditor(): HTMLElement | null {
  const selectors = [
    // Gemini
    'rich-textarea .ql-editor[contenteditable="true"]',
    // ChatGPT
    '#prompt-textarea[contenteditable="true"]',
    "textarea#prompt-textarea",
    // Claude / ProseMirror
    'div.ProseMirror[contenteditable="true"]',
    // Generic accessible textboxes & textareas
    'div[contenteditable="true"][role="textbox"]',
    'textarea[placeholder*="Ask" i]',
    'textarea[placeholder*="Message" i]',
    'textarea[aria-label*="prompt" i]',
    'textarea[aria-label*="message" i]',
    '[contenteditable="true"]',
    "textarea",
  ];
  for (const sel of selectors) {
    const el = document.querySelector<HTMLElement>(sel);
    if (el && el.offsetParent !== null) {
      return el;
    }
  }
  return null;
}

function findDropTarget(editor: HTMLElement | null): HTMLElement | null {
  const selectors = [
    "[xap-file-drop-zone]",
    ".input-area-container",
    ".text-input-field",
    "input-area-v2",
    "rich-textarea",
    "form",
  ];
  for (const sel of selectors) {
    const el = document.querySelector<HTMLElement>(sel);
    if (el) return el;
  }
  return editor?.parentElement ?? editor;
}

function buildFiles(payload: InjectHandoffPayload): File[] {
  const mdFile = new File([payload.handoffMarkdown], payload.handoffFilename, {
    type: "text/markdown",
    lastModified: Date.now(),
  });

  const assetFiles = payload.assets.map((asset) => {
    const bytes = base64ToUint8Array(asset.base64);
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    return new File([copy], asset.filename, {
      type: asset.mimeType || "image/png",
      lastModified: Date.now(),
    });
  });

  return [mdFile, ...assetFiles];
}

function attachFilesViaDataTransfer(
  files: File[],
  editor: HTMLElement | null,
  dropTarget: HTMLElement | null
): { attached: boolean; method?: string } {
  const dt = new DataTransfer();
  for (const f of files) {
    dt.items.add(f);
  }

  const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (fileInput) {
    try {
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      return { attached: true, method: "file-input" };
    } catch {
      // Fallback below
    }
  }

  if (editor) {
    editor.focus();
    try {
      const pasteEvent = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      const handled = !editor.dispatchEvent(pasteEvent);
      if (handled || dt.files.length > 0) {
        return { attached: true, method: "synthetic-paste" };
      }
    } catch {
      // Fallback below
    }
  }

  if (dropTarget) {
    try {
      for (const type of ["dragenter", "dragover", "drop"] as const) {
        dropTarget.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer: dt,
          })
        );
      }
      return { attached: true, method: "synthetic-drop" };
    } catch {
      return { attached: false };
    }
  }

  return { attached: false };
}

function insertPromptSafe(editor: HTMLElement, text: string): boolean {
  editor.focus();

  if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
    const nativeSetter = Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      "value"
    )?.set;
    if (nativeSetter && editor instanceof HTMLTextAreaElement) {
      nativeSetter.call(editor, text);
    } else {
      editor.value = text;
    }
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
    editor.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  while (editor.firstChild) {
    editor.removeChild(editor.firstChild);
  }

  const lines = text.split("\n");
  for (const line of lines) {
    const p = document.createElement("p");
    if (line.length > 0) {
      p.appendChild(document.createTextNode(line));
    } else {
      p.appendChild(document.createElement("br"));
    }
    editor.appendChild(p);
  }

  editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  return true;
}

async function handleUniversalInject(payload: InjectHandoffPayload): Promise<InjectHandoffResponse> {
  const editor = findPromptEditor();
  if (!editor) {
    return {
      ok: false,
      filesAttached: 0,
      promptInserted: false,
      error: "No chat input box found on this page. Open a chat tab or use Copy / Download .zip.",
    };
  }

  const files = buildFiles(payload);
  const dropTarget = findDropTarget(editor);
  const fileResult = attachFilesViaDataTransfer(files, editor, dropTarget);

  await new Promise((r) => setTimeout(r, 120));
  const textToInsert = fileResult.attached
    ? payload.primingPrompt
    : `${payload.primingPrompt}\n\n---\n\n${payload.handoffMarkdown}`;

  const promptInserted = insertPromptSafe(editor, textToInsert);

  return {
    ok: fileResult.attached || promptInserted,
    filesAttached: fileResult.attached ? files.length : 0,
    promptInserted,
    method: fileResult.method,
  };
}

// Guard against duplicate listener registration when injected on-demand multiple times
const g = globalThis as unknown as { __contextBridgeUniversalLoaded?: boolean };
if (!g.__contextBridgeUniversalLoaded) {
  g.__contextBridgeUniversalLoaded = true;
  chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
    if (message.type === "EXTRACT_UNIVERSAL_THREAD") {
      handleUniversalExtract()
        .then((res) => sendResponse(res))
        .catch((err: unknown) =>
          sendResponse({
            ok: false,
            platform: detectCurrentPlatform(),
            error: err instanceof Error ? err.message : "Extraction failed.",
          } satisfies ExtractUniversalResponse)
        );
      return true;
    }

    if (message.type === "INJECT_UNIVERSAL_HANDOFF") {
      handleUniversalInject(message.payload)
        .then((res) => sendResponse(res))
        .catch((err: unknown) =>
          sendResponse({
            ok: false,
            filesAttached: 0,
            promptInserted: false,
            error: err instanceof Error ? err.message : "Injection failed.",
          } satisfies InjectHandoffResponse)
        );
      return true;
    }
  });
}
