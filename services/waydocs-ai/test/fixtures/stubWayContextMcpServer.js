#!/usr/bin/env node
/**
 * Stub WayContext MCP server over stdio for the CLI end-to-end test: answers
 * `find_ui_element` with one application-owned "Log In" candidate on the
 * fixture login screen (route "/"), and `get_ui_context` with `null`.
 * Never touches the network or a real index.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const CANDIDATE = {
  element_id: "el-login",
  title: "Log In",
  match_score: 0.9,
  visible_text: "Log In",
  ownership: "application",
  screens: [{ screen_id: "scr-login", route: "/", page_title: "Login", menu_title: null }],
};

const text = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });

const server = new McpServer({ name: "stub-waycontext", version: "0.0.0" });
server.tool("find_ui_element", { project: z.string(), text: z.string(), screen: z.string().optional() }, async () =>
  text({ enabled: true, status: "ok", candidates: [CANDIDATE] }),
);
server.tool("get_ui_context", { project: z.string(), element_id: z.string() }, async () => text(null));

await server.connect(new StdioServerTransport());
