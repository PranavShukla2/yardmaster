/** Tool output lines shown per step; the rest is summarized as a count. */
const MAX_OUTPUT_LINES = 20;

/** Step types with nothing worth a log line: the prompt echo, bookkeeping, token counts. */
const QUIET_STEPS = new Set(["user_input", "agent_response", "checkpoint", "system_message"]);

type Json = Record<string, unknown>;

/**
 * Turns `agy --output-format stream-json` lines into readable log lines and remembers the final
 * `result` status. agy exits 0 even when a turn ends in ERROR or a tool was auto-denied, so the
 * status recorded here, not agy's exit code, decides whether a run succeeded.
 */
export class AgyStreamReader {
  /** The `status` of the last `result` event, or null if none arrived. */
  status: string | null = null;

  /** Renders one stdout line. Lines that aren't agy events pass through unchanged. */
  read(line: string): string[] {
    const event = parseObject(line);
    if (!event || typeof event["event"] !== "string") return [line];
    switch (event["event"]) {
      case "init":
        return renderInit(object(event["init"]));
      case "step_update":
        return renderStep(object(event["step_update"]));
      case "result":
        return this.#renderResult(object(event["result"]));
      default:
        return [line];
    }
  }

  #renderResult(result: Json): string[] {
    this.status = text(result["status"]) || "UNKNOWN";
    const lines = splitLines(text(result["response"]));
    const usage = object(result["usage"]);
    const duration =
      typeof result["duration_seconds"] === "number" ? result["duration_seconds"] : 0;
    const turns = typeof result["num_turns"] === "number" ? result["num_turns"] : 0;
    const tokens = typeof usage["total_tokens"] === "number" ? usage["total_tokens"] : 0;
    lines.push(
      `agy: result ${this.status} in ${duration.toFixed(1)}s, ${turns} turn(s), ${tokens} tokens`,
    );
    const error = result["error"];
    if (error !== undefined && error !== null && error !== "") {
      lines.push(`agy: error: ${typeof error === "string" ? error : JSON.stringify(error)}`);
    }
    for (const denied of Array.isArray(result["denied_actions"]) ? result["denied_actions"] : []) {
      const { action, display_name: name } = object(denied);
      lines.push(
        `agy: denied ${text(action) || "an action"}${name ? ` (${text(name)})` : ""}: headless mode can't ask for approval`,
      );
    }
    return lines;
  }
}

function renderInit(init: Json): string[] {
  const details = [`permissions ${text(init["permission_mode"]) || "unknown"}`];
  if (init["model"]) details.push(`model ${text(init["model"])}`);
  return [`agy: started in ${text(init["cwd"])} (${details.join(", ")})`];
}

function renderStep(step: Json): string[] {
  const type = text(step["step_type"]);
  const state = text(step["state"]);
  // Every tool step arrives twice, ACTIVE then a final state; log it once, when it ends.
  if (QUIET_STEPS.has(type) || state === "ACTIVE") return [];
  if (type !== "tool") return [`agy: ${type || "step"} ${state}`];

  const info = object(step["tool_info"]);
  const subject = summarize(object(info["parameters"]));
  const lines = [
    `agy: ${text(step["tool_name"]) || "tool"}${subject ? ` ${subject}` : ""} ${state}`,
  ];
  const error = text(object(info["error"])["message"]);
  if (error) lines.push(`  error: ${splitLines(error)[0] ?? ""}`);
  const output = splitLines(text(info["output"]));
  for (const out of output.slice(0, MAX_OUTPUT_LINES)) lines.push(`  | ${out}`);
  if (output.length > MAX_OUTPUT_LINES) {
    lines.push(`  | ... ${output.length - MAX_OUTPUT_LINES} more line(s)`);
  }
  return lines;
}

/** The parameter that says what a tool acted on: a command line or a path, else the first string. */
function summarize(parameters: Json): string {
  for (const key of ["CommandLine", "Path", "AbsolutePath", "TargetFile", "Url", "Query"]) {
    if (typeof parameters[key] === "string") return parameters[key];
  }
  const first = Object.values(parameters).find((value) => typeof value === "string");
  return typeof first === "string" ? first.slice(0, 200) : "";
}

function parseObject(line: string): Json | null {
  if (!line.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Json)
      : null;
  } catch {
    // Not JSON after all (e.g. a log line that starts with "{"): pass it through as text.
    return null;
  }
}

function object(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function splitLines(value: string): string[] {
  const trimmed = value.replace(/\r/g, "").trimEnd();
  return trimmed === "" ? [] : trimmed.split("\n");
}
