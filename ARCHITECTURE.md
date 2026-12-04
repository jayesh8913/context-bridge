# Cross-LLM Context Migrator — Architecture & Engineering Approach

> **Problem:** Migrating an ongoing, multi-turn project/idea-sharing chat from ChatGPT to another LLM (e.g., Gemini) without losing crucial project state, introducing context rot, or breaking media/file references.

Naive copy-paste or generic summarization fails because:
1. **Context rot / attention dilution:** Long brainstorming threads contain dead ends, corrected assumptions, and filler that degrade reasoning even in large-context models.
2. **Broken references & hidden state:** ChatGPT relies on expiring asset URLs, iterative edits (Canvas/code drafts), and hidden Custom Instructions/Memory.

The goal is a **lossy-to-lossless state compiler** packaged as a browser extension.

---

## 1. High-Level Pipeline (Canonical IR Pattern)

Decouple source extraction from target injection using a **Canonical Intermediate Representation (IR)**:

```text
[Source Adapter]  --->  [Canonical IR]  --->  [Compaction Engine]  --->  [Target Adapter]
 (ChatGPT API /          (Typed nodes:         (Deterministic +           (Gemini UI /
  DOM / Export)           text, code,           Semantic passes)           Clipboard / MD)
                          media, tree)
```

### Why Use an IR?
- Compaction logic stays pure, deterministic-first, and testable offline without hitting browser DOMs.
- Supporting additional sources or targets later (Claude, Perplexity, local LLMs) only requires writing a new Source or Target Adapter.

---

## 2. Extraction Layer: Avoid Fragile DOM Scraping as Primary Input

- **Primary Strategy (Same-Origin API Hydration):**
  - ChatGPT stores conversations as a structured tree/DAG (`mapping` with `parent`/`children` pointers), not a flat list.
  - Reading the underlying conversation JSON (via user-initiated same-origin fetch or page-world hook) yields:
    - Exact isolation of the **active branch** vs. edited/regenerated forks.
    - Clean separation of `user`, `assistant`, and `tool` turns.
    - Metadata for Code Interpreter outputs, Canvas states, and attachment IDs.
- **Fallback + Offline Mode:**
  - Auto-scrolling DOM scraper for shared/logged-out links (handles React list virtualization).
  - Offline import of ChatGPT's native `conversations.json` export zip so migration still works even after a subscription expires or UI selectors change.

---

## 3. Data Classification & Differential Retention Policies

Not all data in a chat has equal signal. Every node in the IR should be classified and processed according to its type:

| Data Type | Why Naive Handling Fails | Engineering Strategy |
| :--- | :--- | :--- |
| **User Prompts vs. Assistant Replies** | Equal weighting lets assistant verbosity drown out user intent. | **Asymmetric weighting:** Preserve user constraints, corrections, and domain facts at high fidelity. Aggressively compress assistant scaffolding, disclaimers, and textbook explanations. |
| **Iterative Drafts / Specs / Code** | Keeping v1–v12 confuses the target LLM about current state. | **Temporal supersession:** Keep only the *latest* Canvas/code artifact verbatim. Collapse earlier iterations into brief notes (*"Tried X in v2, abandoned due to Y"*). |
| **User-Uploaded Images** (diagrams, UI mockups, error screenshots) | ChatGPT asset URLs are auth-gated/expiring blobs—URLs break in Gemini. | **Two-track split:**<br>1. *Diagrams/Text/Errors:* Run a multimodal pass to transcode into **Mermaid diagrams + structured text** (often higher signal than pixels).<br>2. *Visual References (mockups/UI):* Download binary blobs immediately to IndexedDB for direct re-attachment. |
| **AI-Generated Images (DALL-E)** | Moving heavy PNGs wastes context/bandwidth for low signal. | Extract the **revised prompt + user critique** (*"Liked layout, rejected neon palette"*). Only keep raw pixels if strict visual continuity is required. |
| **Videos & Audio** | Raw video cannot be pasted; voice chats hide context in audio. | **Audio:** Extract transcripts + intent/tone notes.<br>**Video:** Extract metadata + client-side keyframe sampling (`<video>` + `<canvas>`) summarized into timestamped events, plus a *"Manual Re-upload Required"* manifest if raw footage inspection is needed. |
| **Uploaded Docs / CSVs / PDFs** | Dumping 50 pages blows up context; omitting them leaves Gemini blind. | **CSVs/Data:** Keep schema, sample rows, and derived conclusions/metrics (not raw rows).<br>**PDFs:** Emit a **Re-attach Checklist** (`spec_v2.pdf`) plus summaries of only the sections referenced in the thread. |
| **Hidden System Context** | Project rules often live outside the chat thread. | Allow optional capture of relevant **Custom Instructions** and **ChatGPT Memory entries** and merge them into the handoff packet. |

---

## 4. Two-Stage Compaction Engine

### Stage A: Deterministic Pre-Compaction (Local, Zero Cost, Instant)
- Strip UI noise, tool-call plumbing, verbose thinking traces, and dead branches.
- Deduplicate superseded code blocks and specs.
- Run a **secret/PII redaction pass** (regex scanning for API keys, bearer tokens, private credentials) before sending data externally.
- Compute live token estimates (`Raw → Pre-cleaned → Compacted Target`) for transparency.

### Stage B: Semantic Compaction (Schema-Driven Handoff Spec)
Instead of a vague *"summarize this chat"* prompt, compile into a rigid **Project Handoff Spec**:

1. **North Star & Project Identity:** What is being built and why.
2. **Established Facts & Constraints:** Tech stack, deadlines, non-negotiables, domain rules.
3. **Architecture / Idea Decision Log (ADRs):** *Decision → Rationale → Rejected Alternatives & Why* (prevents the target LLM from re-suggesting ideas already ruled out).
4. **Current State of Artifacts:** Latest specs, schemas, code blocks, or Mermaid diagrams.
5. **Collaboration Style:** Preferred tone and interaction rules (e.g., *"challenge assumptions, concise answers, skip boilerplate"*).
6. **Open Questions & Immediate Next Step:** Exact cursor position where the thread paused.
7. **Attachment & Media Manifest:** Transcoded diagrams + checklist of local files needing manual re-upload.

### Execution Modes for Stage B
- **BYOK (Bring Your Own Key):** Direct API call from extension to a large-context model (e.g., Gemini Flash) to compact the entire cleaned chat in a single pass.
- **Local Model:** WebGPU or `localhost` Ollama for confidential/proprietary ideas.
- **Zero-Key Meta-Prompt Mode:** Generates a self-contained "Compiler Prompt" + chunked transcript that the user can paste into Gemini once to bootstrap the handoff state.

---

## 5. Target Delivery & Verification (Gemini Adapter)

1. **File-First Injection:**
   - Package the compiled Handoff Spec as a synthetic `project_handoff.md` `File` object (alongside any surviving binary images from IndexedDB) and inject it into Gemini's upload dropzone via `DataTransfer` / synthetic paste.
   - Pair it with a short priming prompt instructing Gemini to ingest the attachment.
2. **Handshake Verification ("Checksum"):**
   - Require the target LLM to echo back its understanding of the current state, constraints, and immediate next step—and flag ambiguities—before continuing work.
3. **Universal Fallbacks:**
   - 1-click **Copy Markdown Packet** and **Download Bundle (`.zip` with `.md` + assets)** so the workflow never hard-depends on target UI selectors.

---

## 6. Manifest V3 & Engineering Gotchas

- **Service Worker 30s Timeout:** Chrome kills MV3 background service workers after ~30 seconds of inactivity. Run compaction/media-processing orchestration in a **Side Panel** or **Offscreen Document**, and store intermediate blobs/IR in **IndexedDB** (not `chrome.storage.local`).
- **CSP & Trusted Types:** `gemini.google.com` enforces strict Trusted Types. Use `InputEvent`, `ClipboardEvent`, and `DataTransfer` APIs instead of raw `innerHTML` manipulation.
- **Explicit User Consent:** Display token counts and a preview/redaction review step before dispatching chat contents to any external compaction API.
