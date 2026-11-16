/**
 * CLI success path end to end (ruling R19), with no test-only hook in
 * production code: the real CLI runs as a subprocess against
 *   - a stub WayContext MCP server over stdio (test/fixtures/stubWayContextMcpServer.js),
 *   - a local HTTP stub of the Anthropic Messages API (ANTHROPIC_BASE_URL),
 *   - the local TTS provider, a no-op fixture reset command, and
 *   - the same local login fixture page the executor tests use.
 * Steps that hit the in-process stubs use async `spawn` so this process can
 * keep serving them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { startLoginFixtureServer } from "./fixtures/loginFixtureServer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "src", "cli.js");
const STUB_MCP = path.join(__dirname, "fixtures", "stubWayContextMcpServer.js");
const DUMMY_API_KEY = "dummy-anthropic-key-for-e2e";

function baseEnv() {
  const env = { ...process.env };
  for (const k of Object.keys(env)) {
    if (k.startsWith("WAYDOCS_AI_") || k.startsWith("ANTHROPIC_") || k === "OPENAI_API_KEY") delete env[k];
  }
  return env;
}

function runCli(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

function loginPlan(baseUrl) {
  return {
    title: "Getting Started",
    language: "en",
    steps: [
      { action: "goto", url: `${baseUrl}/`, narration: "Open the login page." },
      { action: "type", target: "Username", value: "testuser", narration: "Enter your username." },
      { action: "click", target: "Log In", narration: "Log in." },
    ],
  };
}

// Minimal Anthropic Messages API stub: every POST /v1/messages returns the plan.
function startAnthropicStub(planJson) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, body });
      if (req.method !== "POST" || !req.url.startsWith("/v1/messages")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: "not found" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "msg_stub",
          type: "message",
          role: "assistant",
          model: "stub-model",
          content: [{ type: "text", text: JSON.stringify(planJson) }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        }),
      );
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        url: `http://127.0.0.1:${server.address().port}`,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function json(result, label) {
  assert.equal(result.code, 0, `${label}: exit ${result.code}\n${result.err}`);
  return JSON.parse(result.out);
}

test("CLI drives a run from trigger to published through every gate", { timeout: 240000 }, async (t) => {
  const fixture = await startLoginFixtureServer();
  t.after(() => fixture.close());
  const anthropic = await startAnthropicStub(loginPlan(fixture.url));
  t.after(() => anthropic.close());

  const work = fs.mkdtempSync(path.join(os.tmpdir(), "waydocs-ai-cli-e2e-"));
  const seedsFile = path.join(work, "seeds.json");
  fs.writeFileSync(seedsFile, JSON.stringify([{ section: "Getting Started", workflow: "Login", text: "Log In" }]));
  const env = {
    ...baseEnv(),
    WAYDOCS_AI_RUNS_DIR: path.join(work, "runs"),
    WAYDOCS_AI_MEDIA_DIR: path.join(work, "media"),
    WAYDOCS_AI_WAYCONTEXT_PROJECT: "stub-project",
    WAYDOCS_AI_WAYCONTEXT_CMD: process.execPath,
    WAYDOCS_AI_WAYCONTEXT_ARGS: STUB_MCP,
    WAYDOCS_AI_STAGING_BASE_URL: fixture.url,
    WAYDOCS_AI_STAGING_ALLOWLIST: "127.0.0.1",
    WAYDOCS_AI_FIXTURE_RESET_CMD: "true",
    WAYDOCS_AI_TTS_PROVIDER: "local",
    ANTHROPIC_BASE_URL: anthropic.url,
    ANTHROPIC_API_KEY: DUMMY_API_KEY,
  };

  const started = json(await runCli(["run", "Getting Started", "--seeds", seedsFile, "--language", "en", "--advance"], env), "run --advance");
  assert.equal(started.waitingOn, "outline");
  assert.equal(started.stage, "awaiting_outline_approval");
  const id = started.id;

  json(await runCli(["approve", id, "--gate", "outline", "--approved-by", "e2e"], env), "approve outline");
  const planned = json(await runCli(["advance", id], env), "advance to plan");
  assert.deepEqual(planned, { id, stage: "awaiting_plan_approval", waitingOn: "plan" });
  assert.equal(anthropic.requests.length, 1, "exactly one planner call");
  assert.match(anthropic.requests[0].url, /^\/v1\/messages/);
  assert.match(anthropic.requests[0].body, /Log In/, "the planner prompt carries the approved outline");

  const shown = json(await runCli(["show-plan", id], env), "show-plan");
  assert.equal(shown.id, id);
  assert.ok(shown.planHash);
  assert.equal(shown.plan.steps.length, 3);
  assert.equal(shown.plan.language, "en");

  json(await runCli(["approve", id, "--gate", "plan", "--approved-by", "e2e"], env), "approve plan");
  const assembled = json(await runCli(["advance", id], env), "advance to publish");
  assert.deepEqual(assembled, { id, stage: "awaiting_approval", waitingOn: "publish" });
  assert.equal(fixture.lastDashboardUser(), "testuser", "the plan really executed against the fixture");

  const status = json(await runCli(["status", id], env), "status");
  assert.equal(status.fixturesReset, true);
  assert.ok(status.assembly.outputPath.endsWith(".mp4"));
  assert.ok(fs.existsSync(status.assembly.outputPath), "the output mp4 exists");

  json(await runCli(["approve", id, "--gate", "publish", "--approved-by", "e2e"], env), "approve publish");
  const done = json(await runCli(["advance", id], env), "advance to done");
  assert.deepEqual(done, { id, stage: "published", done: true });
});
