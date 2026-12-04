/**
 * Fast local token estimation for live budget visibility.
 * Uses word/punctuation-aware heuristics so code-heavy turns don't undercount.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  const trimmed = text.trim();
  if (!trimmed) return 0;

  // Code and punctuation tokenize denser (~3.2 chars/token) than prose (~4.1 chars/token).
  const nonWordMatches = trimmed.match(/[^\sA-Za-z0-9]/g);
  const symbolRatio = (nonWordMatches?.length ?? 0) / trimmed.length;
  const charsPerToken = symbolRatio > 0.14 ? 3.2 : 4.0;
  return Math.max(1, Math.ceil(trimmed.length / charsPerToken));
}

export function formatTokenCount(tokens: number): string {
  if (tokens >= 1000) {
    return `${(tokens / 1000).toFixed(1)}k`;
  }
  return String(tokens);
}
