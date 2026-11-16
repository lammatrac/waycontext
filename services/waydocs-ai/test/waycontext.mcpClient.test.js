import { test } from "node:test";
import assert from "node:assert/strict";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import { createWayContextClient, WayContextClientError } from "../src/waycontext/mcpClient.js";
import { generateOutline } from "../src/outline/outlineGenerator.js";

const FIXTURE = {
  enabled: true,
  status: "ok",
  candidates: [
    {
      element_id: "el-1",
      title: "Publish",
      match_score: 0.9,
      visible_text: "Publish",
      ownership: "application",
      screens: [{ screen_id: "s1", route: "/posts", page_title: "Posts", menu_title: null }],
    },
  ],
};

async function setup({ failTool } = {}) {
  const calls = [];
  const server = new McpServer({ name: "fake", version: "0.0.0" });
  const reply = (tool, args) => {
    calls.push({ tool, args });
    if (failTool === tool) return { isError: true, content: [{ type: "text", text: "boom" }] };
    return { content: [{ type: "text", text: JSON.stringify(tool === "find_ui_element" ? FIXTURE : { ctx: args.element_id }) }] };
  };
  server.tool("find_ui_element", { project: z.string(), text: z.string(), screen: z.string().optional() }, async (a) => reply("find_ui_element", a));
  server.tool("get_ui_context", { project: z.string(), element_id: z.string() }, async (a) => reply("get_ui_context", a));
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = await createWayContextClient({ project: "p", transport: clientT });
  return { client, calls };
}

test("findUiElement forwards project/text/screen and returns parsed JSON", async () => {
  const { client, calls } = await setup();
  const result = await client.findUiElement("Publish", "Posts");
  assert.deepEqual(calls[0], { tool: "find_ui_element", args: { project: "p", text: "Publish", screen: "Posts" } });
  assert.deepEqual(result, FIXTURE);
  await client.close();
});

test("findUiElement omits screen when not given", async () => {
  const { client, calls } = await setup();
  await client.findUiElement("Publish");
  assert.deepEqual(calls[0].args, { project: "p", text: "Publish" });
  await client.close();
});

test("getUiContext passes element_id", async () => {
  const { client, calls } = await setup();
  const result = await client.getUiContext("el-9");
  assert.deepEqual(calls[0].args, { project: "p", element_id: "el-9" });
  assert.deepEqual(result, { ctx: "el-9" });
  await client.close();
});

test("tool error surfaces as WayContextClientError", async () => {
  const { client } = await setup({ failTool: "find_ui_element" });
  await assert.rejects(
    () => client.findUiElement("x"),
    (err) => err instanceof WayContextClientError && err.tool === "find_ui_element" && /boom/.test(err.message),
  );
  await client.close();
});

test("close is safe to call twice", async () => {
  const { client } = await setup();
  await client.close();
  await client.close();
});

test("works as the generateOutline client", async () => {
  const { client } = await setup();
  const outline = await generateOutline(client, [{ section: "Posts", workflow: "Publish a post", text: "Publish" }]);
  assert.equal(outline.sections.length, 1);
  await client.close();
});

test("a failed handshake closes the transport before rethrowing", async () => {
  let closeFinished = false;
  const transport = {
    async start() {},
    async send() {
      throw new Error("handshake refused");
    },
    async close() {
      // A real stdio transport waits for the spawned server to exit.
      await new Promise((resolve) => setTimeout(resolve, 20));
      closeFinished = true;
      this.onclose?.();
    },
  };
  await assert.rejects(
    () => createWayContextClient({ project: "p", transport }),
    (err) => err instanceof WayContextClientError && err.tool === "connect" && /handshake refused/.test(err.message),
  );
  assert.equal(closeFinished, true, "the half-open connection (and any spawned server) is closed before the error surfaces");
});
