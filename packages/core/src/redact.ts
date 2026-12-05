/** What redacted text is replaced with. */
export const REDACTED = "[REDACTED]";

/**
 * Token formats with a recognisable shape. Order matters: specific prefixes come before the
 * generic `sk-` pattern so each match is replaced once.
 */
const TOKEN_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-ant-[A-Za-z0-9_-]{10,}/g, // Anthropic
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g, // OpenAI
  /\bAIza[0-9A-Za-z_-]{35}\b/g, // Google API key
  /\bya29\.[0-9A-Za-z_-]{20,}/g, // Google OAuth access token
  /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{22,}\b/g, // GitHub fine-grained PAT
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key id
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, // JWT
];

/** `Authorization: Bearer <x>` style headers. Keeps the scheme, hides the credential. */
const BEARER = /\b(Bearer|Basic|token)\s+[A-Za-z0-9._~+/-]{16,}=*/gi;

/** `api_key=...`, `"password": "..."`, `SECRET: ...`. Keeps the name, hides the value. */
const ASSIGNMENT =
  /\b([A-Za-z0-9_]*(?:api[_-]?key|secret|token|passw(?:or)?d|credential|auth)[A-Za-z0-9_]*)(["']?\s*[:=]\s*["']?)([^\s"',;]{6,})/gi;

/**
 * Hides anything that looks like a key or token, so worker output can be stored, logged and
 * shown in the dashboard (CLAUDE.md §2.6). Errs toward over-redacting: losing a log fragment is
 * cheap, leaking a credential isn't.
 */
export function redact(text: string): string {
  let out = text;
  for (const pattern of TOKEN_PATTERNS) out = out.replace(pattern, REDACTED);
  out = out.replace(BEARER, `$1 ${REDACTED}`);
  out = out.replace(ASSIGNMENT, (match, name: string, sep: string, value: string) =>
    // Already redacted, or a header like `Authorization: Bearer [REDACTED]` (scheme, not secret).
    value === REDACTED || /^(?:bearer|basic|token)$/i.test(value)
      ? match
      : `${name}${sep}${REDACTED}`,
  );
  return out;
}
