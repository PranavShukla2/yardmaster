import { describe, expect, it } from "vitest";
import { REDACTED, redact } from "./redact.js";

// Built at runtime so no literal token-shaped string sits in the repo for scanners to flag.
const fake = (prefix: string, n: number, ch = "a") => prefix + ch.repeat(n);

describe("redact", () => {
  it.each([
    ["Anthropic key", fake("sk-ant-api03-", 40)],
    ["OpenAI key", fake("sk-proj-", 40)],
    ["Google API key", fake("AIza", 35, "B")],
    ["Google OAuth token", fake("ya29.", 40)],
    ["GitHub token", fake("ghp_", 36, "C")],
    ["GitHub fine-grained PAT", fake("github_pat_", 40, "D")],
    ["AWS key id", fake("AKIA", 16, "E")],
    ["Slack token", fake("xoxb-", 30, "1")],
    ["JWT", `${fake("eyJ", 20)}.${fake("", 20, "b")}.${fake("", 20, "c")}`],
  ])("hides a bare %s", (_label, token) => {
    const out = redact(`error: request with ${token} failed`);
    expect(out).toBe(`error: request with ${REDACTED} failed`);
  });

  it("hides private key blocks across lines", () => {
    const pem = "-----BEGIN RSA PRIVATE KEY-----\nMIIabc\ndef\n-----END RSA PRIVATE KEY-----";
    expect(redact(`key:\n${pem}\nnext`)).toBe(`key:\n${REDACTED}\nnext`);
  });

  it("keeps the auth scheme but hides the credential", () => {
    expect(redact(`Authorization: Bearer ${fake("", 30, "x")}`)).toBe(
      `Authorization: Bearer ${REDACTED}`,
    );
  });

  it.each([
    ["GEMINI_API_KEY=abcdef123456", `GEMINI_API_KEY=${REDACTED}`],
    ['{"password": "hunter2hunter2"}', `{"password": "${REDACTED}"}`],
    ["client_secret: s3cr3tvalue", `client_secret: ${REDACTED}`],
    ["export GITHUB_TOKEN='abc123def456'", `export GITHUB_TOKEN='${REDACTED}'`],
  ])("hides assigned secret values: %s", (input, expected) => {
    expect(redact(input)).toBe(expected);
  });

  it("redacts every occurrence", () => {
    const t = fake("ghp_", 36, "Z");
    expect(redact(`${t} and ${t}`)).toBe(`${REDACTED} and ${REDACTED}`);
  });

  it.each([
    "✓ 42 tests passed in 1.2s",
    "src/auth/login.ts:12:3 - error TS2322",
    "token count: 1234",
    "skipping sk-learn install",
    "commit 3f9a2b1c4d5e6f708192a3b4c5d6e7f8091a2b3c",
  ])("leaves ordinary output alone: %s", (line) => {
    expect(redact(line)).toBe(line);
  });

  it("is idempotent", () => {
    const once = redact(`API_KEY=${fake("sk-proj-", 30)}`);
    expect(redact(once)).toBe(once);
  });
});
