import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export class WayContextClientError extends Error {
  constructor(tool, message) {
    super(message);
    this.name = "WayContextClientError";
    this.tool = tool;
  }
}

/**
 * Connects to the WayContext MCP server over stdio (or a supplied transport)
 * and exposes the UI-index tools as the duck-typed client generateOutline uses.
 */
export async function createWayContextClient({
  project,
  command = "waycontext-mcp",
  args = [],
  transport,
} = {}) {
  if (!project) throw new WayContextClientError("connect", "createWayContextClient requires a project");

  const mcp = new Client({ name: "waydocs-ai", version: "0.1.0" });
  try {
    await mcp.connect(transport ?? new StdioClientTransport({ command, args }));
  } catch (err) {
    // Close the half-open connection (and any spawned server) before reporting.
    await mcp.close().catch(() => {});
    throw new WayContextClientError("connect", `failed to connect to WayContext MCP server: ${err.message}`);
  }

  async function call(tool, toolArgs) {
    let result;
    try {
      result = await mcp.callTool({ name: tool, arguments: toolArgs });
    } catch (err) {
      throw new WayContextClientError(tool, err.message);
    }
    const block = Array.isArray(result.content) ? result.content.find((c) => c.type === "text") : null;
    if (result.isError) {
      throw new WayContextClientError(tool, block?.text || "tool call failed");
    }
    if (!block) throw new WayContextClientError(tool, "tool returned no text content");
    try {
      return JSON.parse(block.text);
    } catch {
      throw new WayContextClientError(tool, "tool returned non-JSON text content");
    }
  }

  let closing = null;
  return {
    findUiElement(text, screen) {
      const toolArgs = { project, text };
      if (screen !== undefined && screen !== null) toolArgs.screen = screen;
      return call("find_ui_element", toolArgs);
    },
    getUiContext(elementId) {
      return call("get_ui_context", { project, element_id: elementId });
    },
    close() {
      closing ??= mcp.close();
      return closing;
    },
  };
}
