import type { ContentBlock, ConversationIR, TurnNode } from "./ir";

export type RedactionCategory =
  | "API_KEY"
  | "PRIVATE_KEY"
  | "JWT"
  | "BEARER_TOKEN"
  | "DB_CREDENTIALS"
  | "ENV_SECRET"
  | "EMAIL"
  | "PHONE"
  | "IP_ADDRESS"
  | "CARD_NUMBER";

export interface RedactionFinding {
  id: string;
  category: RedactionCategory;
  label: string;
  placeholder: string;
  /** Masked preview safe to display in UI (e.g., "sk-proj...8xQz"). */
  maskedPreview: string;
  rawValue: string;
  isPii: boolean;
  occurrences: number;
}

export interface RedactionOptions {
  includePii: boolean;
  /** Finding IDs explicitly allowed/unmasked by the user in the review drawer. */
  ignoredFindingIds?: Set<string>;
}

interface RuleDef {
  category: RedactionCategory;
  label: string;
  isPii: boolean;
  pattern: RegExp;
  /** Capture group index to redact instead of the whole match (defaults to 0). */
  secretGroup?: number;
  requiresEntropy?: boolean;
  luhnCheck?: boolean;
}

const PLACEHOLDER_SUBSTRINGS = [
  "example",
  "sample",
  "dummy",
  "placeholder",
  "your_api_key",
  "your-api-key",
  "your_token",
  "changeme",
  "replace_me",
  "redacted",
  "xxxxxx",
  "localhost",
  "127.0.0.1",
  "0.0.0.0",
];

const RULES: RuleDef[] = [
  {
    category: "PRIVATE_KEY",
    label: "PEM Private Key",
    isPii: false,
    pattern: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]{20,}?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  },
  {
    category: "API_KEY",
    label: "OpenAI Key",
    isPii: false,
    pattern: /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    category: "API_KEY",
    label: "Anthropic Key",
    isPii: false,
    pattern: /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g,
  },
  {
    category: "API_KEY",
    label: "Google / Gemini Key",
    isPii: false,
    pattern: /\bAIza[0-9A-Za-z_-]{35}\b/g,
  },
  {
    category: "API_KEY",
    label: "GitHub Token",
    isPii: false,
    pattern: /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  },
  {
    category: "API_KEY",
    label: "AWS Access Key",
    isPii: false,
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    category: "API_KEY",
    label: "Slack / Stripe Token",
    isPii: false,
    pattern: /\b(?:xox[baprs]-[0-9A-Za-z-]{16,}|(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,})\b/g,
  },
  {
    category: "JWT",
    label: "JWT Token",
    isPii: false,
    pattern: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  },
  {
    category: "DB_CREDENTIALS",
    label: "Database Password",
    isPii: false,
    pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^:\s/]+:([^@\s/]{4,})@/gi,
    secretGroup: 1,
  },
  {
    category: "BEARER_TOKEN",
    label: "Bearer / Auth Token",
    isPii: false,
    pattern: /\bAuthorization\s*:\s*Bearer\s+([A-Za-z0-9._~+/=-]{16,})/gi,
    secretGroup: 1,
  },
  {
    category: "ENV_SECRET",
    label: "Env Secret",
    isPii: false,
    pattern: /\b(?:API_KEY|SECRET_KEY|ACCESS_TOKEN|AUTH_TOKEN|PRIVATE_KEY|DB_PASSWORD|DATABASE_PASSWORD|OPENAI_API_KEY|GEMINI_API_KEY)\s*[:=]\s*["']?([A-Za-z0-9._~+/=-]{12,})["']?/gi,
    secretGroup: 1,
    requiresEntropy: true,
  },
  {
    category: "EMAIL",
    label: "Email Address",
    isPii: true,
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    category: "PHONE",
    label: "Phone Number",
    isPii: true,
    pattern: /(?<!\w)(?:\+?\d{1,3}[-.\s]?)?(?:\(\d{3}\)|\d{3})[-.\s]\d{3}[-.\s]\d{4}\b/g,
  },
  {
    category: "IP_ADDRESS",
    label: "IPv4 Address",
    isPii: true,
    pattern: /\b(?:(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\.){3}(?:25[0-5]|2[0-4]\d|[01]?\d\d?)\b/g,
  },
  {
    category: "CARD_NUMBER",
    label: "Payment Card",
    isPii: true,
    pattern: /\b(?:\d[ -]*?){13,19}\b/g,
    luhnCheck: true,
  },
];

export function shannonEntropy(value: string): number {
  if (!value) return 0;
  const counts = new Map<string, number>();
  for (const ch of value) {
    counts.set(ch, (counts.get(ch) ?? 0) + 1);
  }
  let entropy = 0;
  const len = value.length;
  for (const count of counts.values()) {
    const p = count / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

export function passesLuhn(raw: string): boolean {
  const digits = raw.replace(/\D/g, "");
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alt = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = Number(digits[i]);
    if (alt) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alt = !alt;
  }
  return sum % 10 === 0;
}

function isLikelyPlaceholder(value: string): boolean {
  const lower = value.toLowerCase();
  if (PLACEHOLDER_SUBSTRINGS.some((token) => lower.includes(token))) {
    return true;
  }
  // Trivial sequential/repeated placeholder strings (not substrings inside high-entropy keys)
  if (/^(?:0+|123456\d*|987654\d*)$/.test(value)) {
    return true;
  }
  // Repeated single character like "aaaaaaaaaaaa"
  if (/^(.)\1{6,}$/.test(value)) {
    return true;
  }
  return false;
}

function makeMaskedPreview(value: string): string {
  const clean = value.replace(/\s+/g, " ").trim();
  if (clean.length <= 10) {
    return `${clean.slice(0, 2)}***${clean.slice(-2)}`;
  }
  return `${clean.slice(0, 5)}...${clean.slice(-4)}`;
}

function hashValue(value: string): string {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export interface RedactResult {
  ir: ConversationIR;
  findings: RedactionFinding[];
}

export function redactConversationIR(
  ir: ConversationIR,
  options: RedactionOptions
): RedactResult {
  const activeRules = RULES.filter((r) => options.includePii || !r.isPii);
  const findingsByRaw = new Map<string, RedactionFinding>();
  const categoryCounters = new Map<RedactionCategory, number>();

  const getOrCreateFinding = (rule: RuleDef, rawValue: string): RedactionFinding => {
    const existing = findingsByRaw.get(rawValue);
    if (existing) {
      existing.occurrences += 1;
      return existing;
    }
    const nextNum = (categoryCounters.get(rule.category) ?? 0) + 1;
    categoryCounters.set(rule.category, nextNum);

    const finding: RedactionFinding = {
      id: `${rule.category}-${hashValue(rawValue)}`,
      category: rule.category,
      label: rule.label,
      placeholder: `[REDACTED_${rule.category}_${nextNum}]`,
      maskedPreview: makeMaskedPreview(rawValue),
      rawValue,
      isPii: rule.isPii,
      occurrences: 1,
    };
    findingsByRaw.set(rawValue, finding);
    return finding;
  };

  const redactString = (input: string): string => {
    let output = input;

    for (const rule of activeRules) {
      const re = new RegExp(rule.pattern.source, rule.pattern.flags);
      output = output.replace(re, (...args: any[]) => {
        const fullMatch = args[0] as string;
        const target = rule.secretGroup ? (args[rule.secretGroup] as string | undefined) : fullMatch;
        if (!target) return fullMatch;

        // Avoid re-matching already inserted placeholders
        if (target.startsWith("[REDACTED_")) return fullMatch;
        if (isLikelyPlaceholder(target)) return fullMatch;
        if (rule.requiresEntropy && shannonEntropy(target) < 3.0) return fullMatch;
        if (rule.luhnCheck && !passesLuhn(target)) return fullMatch;

        const finding = getOrCreateFinding(rule, target);
        if (options.ignoredFindingIds?.has(finding.id)) {
          return fullMatch;
        }

        if (rule.secretGroup) {
          return fullMatch.replace(target, finding.placeholder);
        }
        return finding.placeholder;
      });
    }

    return output;
  };

  const redactBlock = (block: ContentBlock): ContentBlock => {
    switch (block.kind) {
      case "text":
        return { ...block, text: redactString(block.text) };
      case "code":
        return { ...block, code: redactString(block.code) };
      case "canvas":
        return { ...block, content: redactString(block.content) };
      case "audio":
        return block.transcript ? { ...block, transcript: redactString(block.transcript) } : block;
      case "file":
        return block.referencedSummary
          ? { ...block, referencedSummary: redactString(block.referencedSummary) }
          : block;
      case "tool_summary":
        return { ...block, summary: redactString(block.summary) };
      default:
        return block;
    }
  };

  const redactTurn = (turn: TurnNode): TurnNode => ({
    ...turn,
    blocks: turn.blocks.map(redactBlock),
  });

  const redactedHidden = ir.hiddenContext
    ? {
        customInstructions: ir.hiddenContext.customInstructions
          ? {
              aboutUser: ir.hiddenContext.customInstructions.aboutUser
                ? redactString(ir.hiddenContext.customInstructions.aboutUser)
                : undefined,
              responseStyle: ir.hiddenContext.customInstructions.responseStyle
                ? redactString(ir.hiddenContext.customInstructions.responseStyle)
                : undefined,
            }
          : undefined,
        memoryEntries: ir.hiddenContext.memoryEntries?.map(redactString),
      }
    : undefined;

  return {
    ir: {
      ...ir,
      hiddenContext: redactedHidden,
      turns: ir.turns.map(redactTurn),
    },
    findings: Array.from(findingsByRaw.values()),
  };
}
