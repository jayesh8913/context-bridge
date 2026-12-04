import { describe, expect, test } from "bun:test";
import {
  hydrateFromMappingJson,
  parseChatGptExportJson,
  type RawChatGptConversation,
} from "../src/adapters/source/chatgpt";
import { runStageACompaction } from "../src/core/compactor/stage_a";
import { buildZeroKeyHandoffPacket } from "../src/core/compactor/stage_b";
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
      children: ["n4"],
      message: {
        id: "n3",
        author: { role: "assistant" },
        create_time: 125,
        content: { content_type: "thoughts", parts: ["hidden chain of thought"] },
      },
    },
    n4: {
      id: "n4",
      parent: "n3",
      children: ["n5"],
      message: {
        id: "n4",
        author: { role: "user" },
        create_time: 130,
        content: {
          content_type: "multimodal_text",
          parts: [
            {
              content_type: "image_asset_pointer",
              asset_pointer: "file-service://file-abc123",
            },
            "Update `auth.ts` to verify JWTs.",
          ],
        },
        metadata: {
          attachments: [
            { id: "file-abc123", name: "arch.png", mime_type: "image/png" },
            { id: "file-pdf999", name: "security_spec.pdf", mime_type: "application/pdf" },
          ],
        },
      },
    },
    n5: {
      id: "n5",
      parent: "n4",
      children: [],
      message: {
        id: "n5",
        author: { role: "assistant" },
        create_time: 140,
        content: {
          content_type: "text",
          parts: [
            "Certainly! Here is `auth.ts`:\n```ts\nexport function verify(token: string) { return token.startsWith('eyJ'); }\n```",
          ],
        },
      },
    },
  },
};

describe("ChatGPT tree hydration", () => {
  test("isolates active branch and prunes abandoned forks & thinking traces", () => {
    const ir = hydrateFromMappingJson(SAMPLE_CONV);
    expect(ir.id).toBe("conv-123");
    expect(ir.branchStats.prunedBranches).toBe(1);
    const fullText = JSON.stringify(ir);
    expect(fullText).not.toContain("ABANDONED_FORK_SHOULD_NOT_APPEAR");
    expect(fullText).not.toContain("hidden chain of thought");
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

    // Unchecking a finding restores it
    const emailFinding = findings.find((f) => f.category === "EMAIL")!;
    const selective = redactConversationIR(ir, {
      includePii: true,
      ignoredFindingIds: new Set([emailFinding.id]),
    });
    expect(JSON.stringify(selective.ir)).toContain("dev@acme.io");
  });
});

describe("Stage A + Stage B Compaction", () => {
  test("collapses superseded code drafts, trims assistant filler, and builds Zero-Key packet", () => {
    const ir = hydrateFromMappingJson(SAMPLE_CONV);
    const { ir: redacted } = redactConversationIR(ir, { includePii: true });
    const stageA = runStageACompaction(redacted, {
      keepLatestArtifactsOnly: true,
      compressAssistantFiller: true,
      includeCustomInstructions: true,
    });

    expect(stageA.stats.supersededArtifacts).toBe(1);
    expect(stageA.latestArtifacts.length).toBe(1);
    expect(stageA.latestArtifacts[0]?.content).toContain("token.startsWith");
    expect(stageA.mediaManifest.some((m) => m.label === "security_spec.pdf")).toBe(true);

    const packet = buildZeroKeyHandoffPacket(stageA, { requireHandshake: true });
    expect(packet.handoffMarkdown).toContain("# Project Handoff Packet: Auth Service Migration");
    expect(packet.handoffMarkdown).toContain("security_spec.pdf");
    expect(packet.handoffMarkdown).not.toContain("Let me know if you need anything else!");
    expect(packet.primingPrompt).toContain("Handshake Verification");
  });
});

describe("ZIP archive roundtrip", () => {
  test("creates a valid ZIP and reads back conversations.json", async () => {
    const payload = JSON.stringify([SAMPLE_CONV]);
    const zipBlob = await createZipBlob([
      { name: "conversations.json", data: new TextEncoder().encode(payload) },
      { name: "notes.txt", data: new TextEncoder().encode("hello") },
    ]);
    const zipBytes = new Uint8Array(await zipBlob.arrayBuffer());
    const extracted = await readZipFileEntry(zipBytes, "conversations.json");
    expect(extracted).not.toBeNull();
    expect(new TextDecoder().decode(extracted!)).toBe(payload);
  });
});
