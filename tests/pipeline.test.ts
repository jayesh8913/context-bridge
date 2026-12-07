import { describe, expect, test } from "bun:test";
import {
  hydrateFromMappingJson,
  parseChatGptExportJson,
  type RawChatGptConversation,
} from "../src/adapters/source/chatgpt";
import { parsePastedConversationText } from "../src/adapters/source/universal";
import { runStageACompaction } from "../src/core/compactor/stage_a";
import { buildZeroKeyHandoffPacket } from "../src/core/compactor/stage_b";
import { mergeConversationsIR } from "../src/core/merge";
import { redactConversationIR } from "../src/core/redactor";
import { createZipBlob, readZipFileEntry } from "../src/core/zip";

const SAMPLE_CONV: RawChatGptConversation = {
  conversation_id: "conv-123",
  title: "Auth Service Migration",
  default_model_slug: "gpt-4o",
  current_node: "n5",
  mapping: {
    root: { id: "root", parent: null, children: ["n1"], message: null },
    n1: {
      id: "n1",
      parent: "root",
      children: ["n2_abandoned", "n2"],
      message: {
        id: "n1",
        author: { role: "user" },
        create_time: 100,
        content: {
          content_type: "text",
          parts: [
            "We are building a Bun auth service. Here is my draft config: OPENAI_API_KEY=sk-proj-RealSecretKey1234567890abcdef and db postgres://admin:Sup3rS3cretPass!@db.internal:5432/app. Contact me at dev@acme.io.",
          ],
        },
      },
    },
    n2_abandoned: {
      id: "n2_abandoned",
      parent: "n1",
      children: [],
      message: {
        id: "n2_abandoned",
        author: { role: "assistant" },
        create_time: 110,
        content: {
          content_type: "text",
          parts: ["ABANDONED_FORK_SHOULD_NOT_APPEAR"],
        },
      },
    },
    n2: {
      id: "n2",
      parent: "n1",
      children: ["n3"],
      message: {
        id: "n2",
        author: { role: "assistant" },
        create_time: 120,
        content: {
          content_type: "text",
          parts: [
            "Sure! I'd be happy to help.\n\nHere is `auth.ts`:\n```ts\nexport function verify() { return false; }\n```\nLet me know if you need anything else!",
          ],
        },
      },
    },
    n3: {
      id: "n3",
      parent: "n2",
      children: ["n3_tool_call", "n4"],
      message: {
        id: "n3",
        author: { role: "assistant" },
        create_time: 125,
        content: { content_type: "thoughts", parts: ["hidden chain of thought"] },
      },
    },
    n3_tool_call: {
      id: "n3_tool_call",
      parent: "n3",
      children: [],
      message: {
        id: "n3_tool_call",
        recipient: "files",
        author: { role: "assistant" },
        create_time: 126,
        content: { content_type: "code", text: "files.find('something')" },
      },
    },
    n4: {
      id: "n4",
      parent: "n3",
      children: ["n4_tool_dump"],
      message: {
        id: "n4",
        author: { role: "user" },
        create_time: 130,
        content: {
          content_type: "multimodal_text",
          parts: [
            { content_type: "image_asset_pointer", asset_pointer: "file-service://file-abc123" },
            { content_type: "image_asset_pointer", asset_pointer: "file-service://file-def456" },
            "Update `auth.ts` to verify JWTs.",
          ],
        },
        metadata: {
          attachments: [
            { id: "file-pdf999", name: "security_spec.pdf", mime_type: "application/pdf" },
          ],
        },
      },
    },
    n4_tool_dump: {
      id: "n4_tool_dump",
      parent: "n4",
      children: ["n5"],
      message: {
        id: "n4_tool_dump",
        author: { role: "tool" },
        create_time: 132,
        content: {
          content_type: "text",
          parts: [
            'Use ref_id "turn0file0" to reference this file. Full file size: 23 pages, 2916 file lines.\n[L1] <PARSED TEXT FOR PAGE: 1 / 23>\n[L2] Q5) a) Explain Amortized Analysis.\ntic\n-23\nhttps://t.me/SPPU_TE_BE_COMP\n[L3] <PARSED TEXT FOR PAGE: 2 / 23>\ntic\n-23\nhttps://t.me/SPPU_TE_BE_COMP\n[L4] <PARSED TEXT FOR PAGE: 3 / 23>\ntic\n-23\nhttps://t.me/SPPU_TE_BE_COMP\n[L5] Q6) a) Explain Potential Method.',
            { content_type: "image_asset_pointer", asset_pointer: "file-service://pdf-page-1" },
          ],
        },
      },
    },
    n5: {
      id: "n5",
      parent: "n4_tool_dump",
      children: [],
      message: {
        id: "n5",
        author: { role: "assistant" },
        create_time: 140,
        content: {
          content_type: "text",
          parts: [
            '<badge color="success">Priority</badge> Here is `auth.ts`:\n```ts\nexport function verify(token: string) { return token.startsWith(\'eyJ\'); }\n``` <FileCite ref_id="turn0file0"/>',
          ],
        },
      },
    },
  },
};

describe("ChatGPT tree hydration & noise stripping", () => {
  test("isolates active branch, cleans PDF OCR text, and strips tool plumbing & UI tags", () => {
    const ir = hydrateFromMappingJson(SAMPLE_CONV);
    expect(ir.id).toBe("conv-123");
    const fullText = JSON.stringify(ir);
    expect(fullText).not.toContain("ABANDONED_FORK_SHOULD_NOT_APPEAR");
    expect(fullText).not.toContain("hidden chain of thought");
    expect(fullText).not.toContain("[L2]");
    expect(fullText).not.toContain("https://t.me/SPPU_TE_BE_COMP");
    expect(fullText).not.toContain("files.find");
    expect(fullText).not.toContain("<badge");
    expect(fullText).not.toContain("<FileCite");
    expect(fullText).toContain("Priority");
    expect(fullText).toContain("Q5) a) Explain Amortized Analysis.");
    expect(ir.turns.length).toBe(4);
  });

  test("parses conversations.json export array sorted by recency", () => {
    const summaries = parseChatGptExportJson([
      { ...SAMPLE_CONV, conversation_id: "older", title: "Old", update_time: 10 },
      { ...SAMPLE_CONV, conversation_id: "newer", title: "New", update_time: 500 },
    ]);
    expect(summaries.length).toBe(2);
    expect(summaries[0]?.id).toBe("newer");
  });
});

describe("Secret & PII redactor", () => {
  test("redacts API keys, DB passwords, and PII while keeping placeholders allowlisted", () => {
    const ir = hydrateFromMappingJson(SAMPLE_CONV);
    const { ir: redacted, findings } = redactConversationIR(ir, { includePii: true });
    const serialized = JSON.stringify(redacted);

    expect(serialized).not.toContain("sk-proj-RealSecretKey1234567890abcdef");
    expect(serialized).not.toContain("Sup3rS3cretPass!");
    expect(serialized).not.toContain("dev@acme.io");
    expect(serialized).toContain("[REDACTED_API_KEY_1]");
    expect(serialized).toContain("postgres://admin:[REDACTED_DB_CREDENTIALS_1]@db.internal:5432/app");
    expect(findings.length).toBe(3);

    const emailFinding = findings.find((f) => f.category === "EMAIL")!;
    const selective = redactConversationIR(ir, {
      includePii: true,
      ignoredFindingIds: new Set([emailFinding.id]),
    });
    expect(JSON.stringify(selective.ir)).toContain("dev@acme.io");
  });
});

describe("Stage A + Stage B Compaction", () => {
  test("collapses superseded code drafts, groups repeated media, and builds clean handoff", () => {
    const ir = hydrateFromMappingJson(SAMPLE_CONV);
    const { ir: redacted } = redactConversationIR(ir, { includePii: true });
    const stageA = runStageACompaction(redacted, {
      keepLatestArtifactsOnly: true,
      compressAssistantFiller: true,
      includeCustomInstructions: true,
      includeDocumentExtracts: true,
    });

    expect(stageA.stats.supersededArtifacts).toBe(1);
    expect(stageA.latestArtifacts.length).toBe(1);
    expect(stageA.latestArtifacts[0]?.content).toContain("token.startsWith");
    expect(stageA.documentExtracts.length).toBe(1);
    expect(stageA.mediaManifest.some((m) => m.label === "security_spec.pdf")).toBe(true);

    // Two generic unavailable uploaded images should be grouped into one entry with count: 2
    const groupedImg = stageA.mediaManifest.find((m) => m.label === "Uploaded Image");
    expect(groupedImg?.count).toBe(2);

    const packet = buildZeroKeyHandoffPacket(stageA, { requireHandshake: true });
    expect(packet.handoffMarkdown).toContain("# Context Handoff: Auth Service Migration");
    expect(packet.handoffMarkdown).toContain("## Attached Document Extracts");
    expect(packet.handoffMarkdown).toContain("Q5) a) Explain Amortized Analysis.");
    expect(packet.handoffMarkdown).toContain("Uploaded Image (x2)");
    expect(packet.handoffMarkdown).toContain("security_spec.pdf");
    expect(packet.handoffMarkdown).toContain("_[Pinned above in Latest Artifacts: file:auth.ts]_");
    expect(packet.handoffMarkdown).not.toContain("Let me know if you need anything else!");
    expect(packet.primingPrompt).toContain("Continue this ongoing thread");
  });
});

describe("Universal pasted transcript parser", () => {
  test("parses multi-turn pasted chats from any LLM", () => {
    const ir = parsePastedConversationText(
      "User: Build a rate limiter\n\nClaude: Here is a token bucket:\n```ts\nconst limit = 10;\n```",
      "Rate Limiter"
    );
    expect(ir.title).toBe("Rate Limiter");
    expect(ir.turns.length).toBe(2);
    expect(ir.turns[0]?.role).toBe("user");
    expect(ir.turns[1]?.role).toBe("assistant");
    expect(ir.turns[1]?.blocks[1]?.kind).toBe("code");
  });
});

describe("Multi-chat context combiner", () => {
  test("merges two chats from different LLMs with source boundaries and artifact dedup", () => {
    const chatA = parsePastedConversationText(
      "User: Design auth schema.\nAssistant:\n```ts\nexport const v = 1;\n```",
      "Backend Auth"
    );
    const chatB = parsePastedConversationText(
      "User: Update auth schema and build UI.\nAssistant:\n```ts\nexport const v = 2;\n```",
      "Frontend UI"
    );

    const merged = mergeConversationsIR(
      [
        { ir: chatA, assets: [] },
        { ir: chatB, assets: [] },
      ],
      { title: "Fullstack Auth Spec" }
    );

    expect(merged.ir.title).toBe("Fullstack Auth Spec");
    expect(merged.ir.sourcePlatform).toBe("combined");
    expect(merged.ir.sourceThreads?.length).toBe(2);
    expect(merged.ir.turns.length).toBe(4);

    const stageA = runStageACompaction(merged.ir, {
      keepLatestArtifactsOnly: true,
      compressAssistantFiller: true,
      includeCustomInstructions: true,
      includeDocumentExtracts: true,
    });
    const packet = buildZeroKeyHandoffPacket(stageA, { requireHandshake: true });

    expect(packet.handoffMarkdown).toContain("## Combined Sources");
    expect(packet.handoffMarkdown).toContain("### Source 1: Backend Auth");
    expect(packet.handoffMarkdown).toContain("### Source 2: Frontend UI");
    expect(packet.primingPrompt).toContain("all 2 combined chat threads");
  });
});

describe("ZIP archive roundtrip", () => {
  test("creates a valid ZIP (including >200KB payload without stream deadlock) and reads it back", async () => {
    const bigText = "Line of PDF/markdown content for stress testing deflate stream.\n".repeat(4000);
    const payload = JSON.stringify([SAMPLE_CONV]);
    const zipBlob = await createZipBlob([
      { name: "conversations.json", data: new TextEncoder().encode(payload) },
      { name: "large_handoff.md", data: new TextEncoder().encode(bigText) },
    ]);
    const zipBytes = new Uint8Array(await zipBlob.arrayBuffer());
    const extracted = await readZipFileEntry(zipBytes, "conversations.json");
    const extractedBig = await readZipFileEntry(zipBytes, "large_handoff.md");
    expect(extracted).not.toBeNull();
    expect(new TextDecoder().decode(extracted!)).toBe(payload);
    expect(new TextDecoder().decode(extractedBig!)).toBe(bigText);
  });
});
