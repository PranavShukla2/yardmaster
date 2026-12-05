import type { YardmasterBus } from "@yardmaster/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";

/** Where Claude Code's `type: "http"` hooks POST their events (hooks/README.md). */
export const CLAUDE_HOOKS_PATH = "/api/hooks/claude-code";

/** Hook payloads can carry whole file contents in tool_response; accept them, keep little. */
const HOOK_BODY_LIMIT = 16 * 1024 * 1024;

const short = z.string().min(1).max(200);
/** The fields Yardmaster keeps from a hook event; everything else in the payload is dropped. */
const HookEvent = z.looseObject({
  hook_event_name: short,
  session_id: short,
  agent_id: short.optional(),
  agent_type: short.optional(),
  tool_name: short.optional(),
});

/**
 * Receives Claude Code hook events and republishes them as `claude.hook`, so subagent work
 * shows on the dashboard next to delegated tasks. The reply is always an empty 2xx (or a 400
 * for a malformed body): per the hooks reference, neither can block or change what Claude
 * does. Only identity fields are kept, never prompts or tool inputs and outputs.
 */
export function registerClaudeHooks(
  app: FastifyInstance,
  bus: YardmasterBus | undefined,
  now: () => string = () => new Date().toISOString(),
): void {
  app.post(CLAUDE_HOOKS_PATH, { bodyLimit: HOOK_BODY_LIMIT }, async (request, reply) => {
    const event = HookEvent.parse(request.body);
    bus?.emit("claude.hook", {
      event: event.hook_event_name,
      session_id: event.session_id,
      agent_id: event.agent_id ?? null,
      agent_type: event.agent_type ?? null,
      tool_name: event.tool_name ?? null,
      at: now(),
    });
    return reply.code(204).send();
  });
}
