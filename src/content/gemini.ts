import type { InjectGeminiPayload, InjectGeminiResponse, RuntimeMessage } from "../shared/messages";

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
    'rich-textarea .ql-editor[contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"]',
    'rich-textarea [contenteditable="true"]',
    'textarea[aria-label*="prompt" i]',
    '[contenteditable="true"]',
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
  ];
  for (const sel of selectors) {
    const el = document.querySelector<HTMLElement>(sel);
    if (el) return el;
  }
  return editor?.parentElement ?? editor;
}

function buildFiles(payload: InjectGeminiPayload): File[] {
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

  // 1. Try mounted file input if Gemini exposes one
  const fileInput = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (fileInput) {
    try {
      fileInput.files = dt.files;
      fileInput.dispatchEvent(new Event("change", { bubbles: true }));
      return { attached: true, method: "file-input" };
    } catch {
      // Continue to Clipboard / Drop fallback
    }
  }

  // 2. Synthetic Paste event onto focused editor (Trusted Types safe)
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
      // Continue to Drop fallback
    }
  }

  // 3. Synthetic Drag & Drop sequence onto Gemini upload dropzone
  if (dropTarget) {
    try {
      for (const type of ["dragenter", "dragover", "drop"] as const) {
        const dragEvt = new DragEvent(type, {
          bubbles: true,
          cancelable: true,
          dataTransfer: dt,
        });
        dropTarget.dispatchEvent(dragEvt);
      }
      return { attached: true, method: "synthetic-drop" };
    } catch {
      return { attached: false };
    }
  }

  return { attached: false };
}

/**
 * Insert text cleanly using Trusted-Types-safe DOM APIs (never innerHTML).
 */
function insertPromptSafe(editor: HTMLElement, text: string): boolean {
  editor.focus();

  if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
    editor.value = text;
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, data: text, inputType: "insertText" }));
    return true;
  }

  // Clear existing placeholder paragraphs via safe DOM methods (no innerHTML)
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

async function handleInject(payload: InjectGeminiPayload): Promise<InjectGeminiResponse> {
  const editor = findPromptEditor();
  if (!editor) {
    return {
      ok: false,
      filesAttached: 0,
      promptInserted: false,
      error: "Gemini prompt box not found yet. Open a Gemini chat and try again, or use Copy / Download ZIP.",
    };
  }

  const files = buildFiles(payload);
  const dropTarget = findDropTarget(editor);
  const fileResult = attachFilesViaDataTransfer(files, editor, dropTarget);

  // Allow Gemini's UI a brief tick to process attachment before populating prompt text
  await new Promise((r) => setTimeout(r, 120));
  const promptInserted = insertPromptSafe(editor, payload.primingPrompt);

  return {
    ok: fileResult.attached || promptInserted,
    filesAttached: fileResult.attached ? files.length : 0,
    promptInserted,
    method: fileResult.method,
  };
}

chrome.runtime.onMessage.addListener((message: RuntimeMessage, _sender, sendResponse) => {
  if (message.type === "INJECT_GEMINI_HANDOFF") {
    handleInject(message.payload)
      .then((res) => sendResponse(res))
      .catch((err: unknown) =>
        sendResponse({
          ok: false,
          filesAttached: 0,
          promptInserted: false,
          error: err instanceof Error ? err.message : "Gemini injection failed.",
        } satisfies InjectGeminiResponse)
      );
    return true;
  }
});
