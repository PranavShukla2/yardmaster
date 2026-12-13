/** Longest command output line kept in the log; the full output stays in the worktree's history. */
const MAX_OUTPUT_LINE = 200;
/** Command output lines shown per command. */
const MAX_OUTPUT_LINES = 5;

interface CodexItem {
  type?: string;
  command?: string;
  exit_code?: number | null;
  aggregated_output?: string;
  text?: string;
  message?: string;
}

interface CodexEvent {
  type?: string;
  item?: CodexItem;
  message?: string;
  error?: { message?: string };
  usage?: { input_tokens?: number; cached_input_tokens?: number; output_tokens?: number };
}

/**
 * Turns `codex exec --json` stdout (one JSON event per line) into readable log lines, and
 * remembers whether the turn failed. Shapes follow recorded output (fixtures/README.md);
 * anything unrecognised passes through raw rather than being dropped.
 */
export class CodexEventRenderer {
  /** True once Codex reported `turn.failed` or a top-level `error`. */
  failed = false;

  /** The log lines for one stdout line; empty for bookkeeping events. */
  render(line: string): string[] {
    const event = parse(line);
    if (!event) return [line];
    switch (event.type) {
      case "thread.started":
      case "turn.started":
        return [];
      case "item.started":
        return event.item?.type === "command_execution" && event.item.command !== undefined
          ? [`$ ${unwrapShell(event.item.command)}`]
          : [];
      case "item.completed":
        return event.item ? renderItem(event.item, line) : [line];
      case "turn.completed":
        return [usageLine(event.usage)];
      case "turn.failed":
        this.failed = true;
        return [`turn failed: ${event.error?.message ?? line}`];
      case "error":
        this.failed = true;
        return [`error: ${event.message ?? line}`];
      default:
        return [line];
    }
  }
}

function parse(line: string): CodexEvent | null {
  if (!line.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === "object" && value !== null ? (value as CodexEvent) : null;
  } catch {
    // Not JSON after all (e.g. a stray log line): the caller shows it as-is.
    return null;
  }
}

function renderItem(item: CodexItem, raw: string): string[] {
  if (item.type === "agent_message" && item.text !== undefined) return item.text.split("\n");
  if (item.type === "command_execution") {
    const output = (item.aggregated_output ?? "").replace(/\n$/, "");
    const lines = output === "" ? [] : output.split("\n");
    const shown = lines.slice(0, MAX_OUTPUT_LINES).map((l) => `  ${truncate(l)}`);
    if (lines.length > MAX_OUTPUT_LINES) {
      shown.push(`  … ${lines.length - MAX_OUTPUT_LINES} more lines`);
    }
    return [...shown, `  (exit ${item.exit_code ?? "?"})`];
  }
  const text = item.text ?? item.message;
  return text !== undefined ? [`[${item.type ?? "item"}] ${text}`] : [raw];
}

function usageLine(usage: CodexEvent["usage"]): string {
  const input = usage?.input_tokens ?? 0;
  const cached = usage?.cached_input_tokens ?? 0;
  const output = usage?.output_tokens ?? 0;
  return `tokens: ${input} in (${cached} cached), ${output} out`;
}

function truncate(line: string): string {
  return line.length > MAX_OUTPUT_LINE ? `${line.slice(0, MAX_OUTPUT_LINE)}…` : line;
}

/**
 * Codex reports commands as the shell call it made, e.g. `/bin/zsh -lc "printf 'hi' > a.txt"`.
 * Shows just the script when it's a simple quoted argument; otherwise the call as given.
 */
export function unwrapShell(command: string): string {
  const match = /^\S*\b(?:ba|z)?sh -lc (.+)$/s.exec(command);
  const script = match?.[1];
  if (script === undefined) return command;
  if (/^'[^']*'$/.test(script)) return script.slice(1, -1);
  if (/^"(?:[^"\\]|\\.)*"$/s.test(script)) return script.slice(1, -1).replace(/\\(["\\$`])/g, "$1");
  return script;
}
