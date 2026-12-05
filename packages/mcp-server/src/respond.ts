import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

/** Runs a tool body and turns any failure into an MCP error result Claude can read. */
export async function respond(body: () => Promise<string>): Promise<CallToolResult> {
  try {
    return { content: [{ type: "text", text: await body() }] };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { isError: true, content: [{ type: "text", text: message }] };
  }
}
