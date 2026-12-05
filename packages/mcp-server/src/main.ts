#!/usr/bin/env node
// Entry point Claude Code starts over stdio. stdout carries the MCP protocol, so diagnostics go
// to stderr only.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DEFAULT_MONITOR_URL, MonitorClient } from "./monitor-client.js";
import { createServer } from "./server.js";

const monitorUrl = process.env["YARDMASTER_MONITOR_URL"] ?? DEFAULT_MONITOR_URL;
try {
  await createServer(new MonitorClient(monitorUrl)).connect(new StdioServerTransport());
} catch (error) {
  console.error("[yardmaster-mcp] could not start:", error);
  process.exit(1);
}
