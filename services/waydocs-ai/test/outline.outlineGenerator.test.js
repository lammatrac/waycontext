import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  OutlineGenerationError,
  isApplicationOwned,
  pickBestCandidate,
  generateOutline,
  formatOutlineText,
  runOutlineStage,
} from "../src/outline/outlineGenerator.js";
import { triggerRun, getRun } from "../src/orchestrator/runStore.js";

function tmpRunsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "waydocs-ai-outline-test-"));
}

function candidate(overrides = {}) {
  return {
    element_id: "el-1",
    title: "Log In",
    match_score: 0.8,
    visible_text: "Log In",
    ownership: "application",
    screens: [{ screen_id: "scr-login", route: "/wp-login.php", page_title: "Login", menu_title: null }],
    ...overrides,
  };
}

// -- isApplicationOwned -------------------------------------------------

test("isApplicationOwned returns true for an application-owned candidate", () => {
  assert.equal(isApplicationOwned(candidate({ ownership: "application" })), true);
});

test("isApplicationOwned returns false for a framework-owned candidate", () => {
  assert.equal(isApplicationOwned(candidate({ ownership: "framework" })), false);
});

test("isApplicationOwned returns false for a candidate with no ownership field", () => {
  assert.equal(isApplicationOwned(candidate({ ownership: null })), false);
});

// -- pickBestCandidate ----------------------------------------------------

test("pickBestCandidate picks the highest match_score among application-owned candidates", () => {
  const candidates = [
    candidate({ element_id: "el-1", match_score: 0.5 }),
    candidate({ element_id: "el-2", match_score: 0.9 }),
  ];
  assert.equal(pickBestCandidate(candidates).element_id, "el-2");
});

test("pickBestCandidate excludes framework-owned candidates even if higher scored", () => {
  const candidates = [
    candidate({ element_id: "el-fw", match_score: 0.95, ownership: "framework" }),
    candidate({ element_id: "el-app", match_score: 0.5, ownership: "application" }),
  ];
  assert.equal(pickBestCandidate(candidates).element_id, "el-app");
});

test("pickBestCandidate breaks ties deterministically by element_id", () => {
  const candidates = [
    candidate({ element_id: "el-b", match_score: 0.7 }),
    candidate({ element_id: "el-a", match_score: 0.7 }),
  ];
  assert.equal(pickBestCandidate(candidates).element_id, "el-a");
});

test("pickBestCandidate returns null when no candidate is application-owned", () => {
  assert.equal(pickBestCandidate([candidate({ ownership: "framework" })]), null);
});

test("pickBestCandidate returns null for an empty/missing candidate list", () => {
  assert.equal(pickBestCandidate([]), null);
  assert.equal(pickBestCandidate(undefined), null);
});

// -- generateOutline --------------------------------------------------------

function fakeClient(byText) {
  return {
    findUiElement: async (text) => byText[text] || { enabled: true, status: "not_found", candidates: [] },
  };
}

test("generateOutline groups matched seeds into sections, preserving seed order", async () => {
  const client = fakeClient({
    "Log In": { enabled: true, status: "ok", candidates: [candidate({ element_id: "el-login" })] },
    "Add new property": {
      enabled: true,
      status: "ok",
      candidates: [candidate({ element_id: "el-add-property", title: "Add New" })],
    },
  });

  const outline = await generateOutline(client, [
    { section: "Getting Started", workflow: "Login", text: "Log In" },
    { section: "Properties", workflow: "Add a property", text: "Add new property" },
  ]);

  assert.equal(outline.sections.length, 2);
  assert.equal(outline.sections[0].title, "Getting Started");
  assert.equal(outline.sections[0].workflows[0].title, "Login");
  assert.equal(outline.sections[0].workflows[0].elementId, "el-login");
  assert.equal(outline.sections[1].title, "Properties");
  assert.equal(outline.sections[1].workflows[0].elementId, "el-add-property");
});

test("generateOutline keeps multiple workflows for the same section in seed order", async () => {
  const client = fakeClient({
    "Log In": { enabled: true, status: "ok", candidates: [candidate({ element_id: "el-login" })] },
    "Dashboard": { enabled: true, status: "ok", candidates: [candidate({ element_id: "el-dashboard" })] },
  });

  const outline = await generateOutline(client, [
    { section: "Getting Started", workflow: "Login", text: "Log In" },
    { section: "Getting Started", workflow: "Dashboard overview", text: "Dashboard" },
  ]);

  assert.equal(outline.sections.length, 1);
  assert.deepEqual(
    outline.sections[0].workflows.map((w) => w.title),
    ["Login", "Dashboard overview"],
  );
});

test("generateOutline records a miss with reason not_found when WayContext finds nothing", async () => {
  const client = fakeClient({});

  const outline = await generateOutline(client, [
    { section: "Getting Started", workflow: "Login", text: "Log In" },
  ]);

  assert.equal(outline.sections.length, 0);
  assert.equal(outline.misses.length, 1);
  assert.equal(outline.misses[0].reason, "not_found");
  assert.equal(outline.misses[0].workflow, "Login");
});

test("generateOutline records a miss with reason framework_only when only framework-owned candidates exist", async () => {
  const client = fakeClient({
    "Log In": {
      enabled: true,
      status: "ok",
      candidates: [candidate({ element_id: "el-core-login", ownership: "framework" })],
    },
  });

  const outline = await generateOutline(client, [
    { section: "Getting Started", workflow: "Login", text: "Log In" },
  ]);

  assert.equal(outline.misses.length, 1);
  assert.equal(outline.misses[0].reason, "framework_only");
});

test("generateOutline throws OutlineGenerationError when WayContext UI indexing is disabled", async () => {
  const client = { findUiElement: async () => ({ enabled: false, status: "not_found", candidates: [] }) };

  await assert.rejects(
    () => generateOutline(client, [{ section: "Getting Started", workflow: "Login", text: "Log In" }]),
    OutlineGenerationError,
  );
});

test("generateOutline throws OutlineGenerationError when seeds is empty", async () => {
  const client = fakeClient({});
  await assert.rejects(() => generateOutline(client, []), OutlineGenerationError);
});

test("generateOutline enriches a matched workflow via getUiContext when the client provides it", async () => {
  const client = {
    findUiElement: async () => ({ enabled: true, status: "ok", candidates: [candidate({ element_id: "el-login" })] }),
    getUiContext: async (elementId) => ({ element: { element_id: elementId }, component: null }),
  };

  const outline = await generateOutline(client, [
    { section: "Getting Started", workflow: "Login", text: "Log In" },
  ]);

  assert.deepEqual(outline.sections[0].workflows[0].context, { element: { element_id: "el-login" }, component: null });
});

test("generateOutline reports seed/match/miss stats", async () => {
  const client = fakeClient({
    "Log In": { enabled: true, status: "ok", candidates: [candidate({ element_id: "el-login" })] },
  });

  const outline = await generateOutline(client, [
    { section: "Getting Started", workflow: "Login", text: "Log In" },
    { section: "Getting Started", workflow: "Ghost feature", text: "Nonexistent" },
  ]);

  assert.deepEqual(outline.stats, { seedCount: 2, matchedCount: 1, missCount: 1 });
});

// -- formatOutlineText --------------------------------------------------------

test("formatOutlineText renders REQ-006's worked-example format", async () => {
  const client = fakeClient({
    "Log In": { enabled: true, status: "ok", candidates: [candidate({ element_id: "el-login" })] },
    "Dashboard": { enabled: true, status: "ok", candidates: [candidate({ element_id: "el-dashboard" })] },
  });

  const outline = await generateOutline(client, [
    { section: "Getting Started", workflow: "Login", text: "Log In" },
    { section: "Getting Started", workflow: "Dashboard overview", text: "Dashboard" },
  ]);

  assert.equal(formatOutlineText(outline), "Getting Started → Login, Dashboard overview");
});

// -- runOutlineStage ------------------------------------------------------

test("runOutlineStage records the outline and sets stage to 'outline' on the run", async () => {
  const runsDir = tmpRunsDir();
  const run = triggerRun({ target: "Documenting login" }, { runsDir });
  const client = fakeClient({
    "Log In": { enabled: true, status: "ok", candidates: [candidate({ element_id: "el-login" })] },
  });

  const updated = await runOutlineStage(
    run.id,
    [{ section: "Getting Started", workflow: "Login", text: "Log In" }],
    { client, runsDir },
  );

  assert.equal(updated.stage, "outline");
  assert.equal(updated.outline.sections[0].workflows[0].elementId, "el-login");

  const reloaded = getRun(run.id, { runsDir });
  assert.equal(reloaded.stage, "outline");
});
