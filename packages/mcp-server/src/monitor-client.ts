/** Where the monitor listens unless YARDMASTER_MONITOR_URL says otherwise (config default). */
export const DEFAULT_MONITOR_URL = "http://127.0.0.1:4317";

/** Thrown when nothing answers at the monitor's address. */
export class MonitorUnreachableError extends Error {
  override readonly name = "MonitorUnreachableError";
  constructor(baseUrl: string, cause: unknown) {
    super(
      `Can't reach the Yardmaster monitor at ${baseUrl}. Start it with \`yardmaster up\` (or set YARDMASTER_MONITOR_URL if it runs elsewhere), then try again.`,
      { cause },
    );
  }
}

/** Thrown when the monitor answers with an error; the message is the monitor's own. */
export class MonitorError extends Error {
  override readonly name = "MonitorError";
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * A small client for the monitor's loopback REST API. The MCP server keeps no task state of its
 * own; every tool call is one or two requests here (ADR 0004).
 */
export class MonitorClient {
  readonly baseUrl: string;

  constructor(
    baseUrl: string = DEFAULT_MONITOR_URL,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  /** GETs a JSON resource. The monitor is ours, so its shapes are trusted. */
  async get<T>(path: string): Promise<T> {
    return (await this.#request("GET", path)).json() as Promise<T>;
  }

  /** GETs a text resource, such as a diff. */
  async getText(path: string): Promise<string> {
    return (await this.#request("GET", path)).text();
  }

  /** POSTs a JSON body and returns the JSON reply. */
  async post<T>(path: string, body: unknown = {}): Promise<T> {
    return (await this.#request("POST", path, body)).json() as Promise<T>;
  }

  async #request(method: string, path: string, body?: unknown): Promise<Response> {
    let response: Response;
    try {
      response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method,
        ...(body === undefined
          ? {}
          : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new MonitorUnreachableError(this.baseUrl, error);
    }
    if (!response.ok) {
      throw new MonitorError(response.status, await errorMessage(response));
    }
    return response;
  }
}

async function errorMessage(response: Response): Promise<string> {
  const text = await response.text();
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && "error" in parsed) {
      return String(parsed.error);
    }
  } catch {
    // Not JSON (e.g. a proxy's HTML page): fall through to the raw text.
  }
  return `The monitor answered ${response.status}: ${text.slice(0, 200) || response.statusText}`;
}
