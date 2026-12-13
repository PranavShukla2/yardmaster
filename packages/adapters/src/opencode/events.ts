/** Longest tool error kept in a log line. */
const MAX_ERROR_CHARS = 300;
/** OpenCode appends its whole permission ruleset to a denial; the sentence before it is enough. */
const RULES_SUFFIX = " Here are some of the relevant rules";

/**
 * Turns one stdout line of `opencode run --format json` into readable log lines: the agent's
 * text, each finished tool call with its status, and errors. Step markers render as nothing.
 * Lines that aren't OpenCode events (or are events this version doesn't know) pass through raw,
 * so nothing the CLI prints is lost.
 */
export function renderOpenCodeLine(line: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return [line];
  }
  const event = view<RawEvent>(parsed);
  const part = view<RawPart>(event.part);

  switch (event.type) {
    case "step_start":
    case "step_finish":
      return [];
    case "text":
      return (str(part.text) ?? "").split("\n").filter((text) => text.trim() !== "");
    case "tool_use": {
      const state = view<RawToolState>(part.state);
      const status = str(state.status) ?? "unknown";
      const target = str(state.title) ?? describeInput(state.input);
      const head = `[${str(part.tool) ?? "tool"}] ${status}${target ? `: ${target}` : ""}`;
      const error = str(state.error);
      return error ? [`${head}: ${truncate(firstLine(error))}`] : [head];
    }
    case "error":
      return [`error: ${describeError(event.error)}`];
    default:
      return [line];
  }
}

/** The fields of OpenCode's JSON events that the renderer reads; all unchecked until used. */
interface RawEvent {
  type?: unknown;
  part?: unknown;
  error?: unknown;
}
interface RawPart {
  text?: unknown;
  tool?: unknown;
  state?: unknown;
}
interface RawToolState {
  status?: unknown;
  title?: unknown;
  error?: unknown;
  input?: unknown;
}
interface RawError {
  name?: unknown;
  data?: unknown;
}

/** Reads an unknown JSON value through a view of optional unknown fields ({} if not an object). */
function view<T extends object>(value: unknown): T {
  return (isRecord(value) ? value : {}) as T;
}

function describeInput(input: unknown): string {
  if (!isRecord(input)) return "";
  for (const key of ["filePath", "path", "pattern", "command", "url"]) {
    const value = str(input[key]);
    if (value) return value;
  }
  return "";
}

function describeError(error: unknown): string {
  if (!isRecord(error)) return String(error);
  const { name, data } = view<RawError>(error);
  const message = str(view<{ message?: unknown }>(data).message);
  const label = str(name) ?? "Error";
  return message ? `${label}: ${message}` : label;
}

function firstLine(text: string): string {
  const line = text.split("\n", 1)[0] ?? "";
  const rules = line.indexOf(RULES_SUFFIX);
  return rules === -1 ? line : line.slice(0, rules);
}

function truncate(text: string): string {
  return text.length > MAX_ERROR_CHARS ? `${text.slice(0, MAX_ERROR_CHARS)}…` : text;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
