#!/usr/bin/env node
// CLI: node src/cli.js <command> [args...]
// Run `node src/cli.js help` for the full command list.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { initDb, listProjects, getEmbeddingUsage, getProject, deleteProject, pool } from "./db.js";
import { migrationStatus } from "./migrate.js";
import { embeddingModelId, clearStaleEmbeddings } from "./embeddings.js";
import { embedMissing } from "./indexer.js";
import { embedFixCommits } from "./knowledge/clusters.js";
import { getChangedFiles } from "./gitDiff.js";
import { backfillProjectIdentity, identityBackfillStatus } from "./backfillIdentity.js";
import { listCandidates, setRuleState } from "./knowledge/rules.js";
import { exportKnowledge, importKnowledge } from "./knowledge/knowledgeFiles.js";
import { importProfile, removeProfile } from "./browser/profileStore.js";
import { shutdownBrowserSessions, getSessionManager } from "./browser/ops.js";
import { captureLogin, promptForEnter, DEFAULT_LOGIN_TIMEOUT_SECONDS, MAX_LOGIN_TIMEOUT_SECONDS } from "./browser/loginCapture.js";
import { NAME, VERSION } from "./version.js";
import { operations, findOperation, parseCliArgs, usageLine } from "./operations.js";
import {
  helpLines, generateBash, installCompletion, removeCompletion,
  SECTIONS, OP_HELP, MANUAL_COMMANDS, PAD, rowsFor,
} from "./completion.js";
import { config } from "./config.js";
import { reportError } from "./friendlyError.js";
import { extractExistingName, removeGlobalSection } from "./claudeMdInit.js";
import {
  selectTargets, skippedTargets, planMarkdownWrite, mergeVscodeMcp, VSCODE_MCP_PATH,
  MARKDOWN_TARGETS,
} from "./initTargets.js";
import {
  findProjectMarker, needsProjectName, fillArgs, projectFromIndexedRoot,
} from "./projectResolve.js";
import { upsertHook, removeHook } from "./hookInit.js";
import { mergeGateSettings, removeGateSettings, mergeGitignore } from "./gateInit.js";
import {
  writeProjectCache, readProjectCache, cachePath, cacheDir, HOOK_MODES, DEFAULT_MODE, DEFAULT_MCP_NAME,
} from "./projectCache.js";
import { ensureService, restartService, restartOutcome, serviceStatus, stopService, serviceStateDir } from "./serviceManager.js";
import { removeUpdateCron, removeUpdateCheckFiles, removeIfEmpty } from "./uninstall.js";
import { detectInstall, checkForUpdate, updatePlan, describeCheck, npmGlobalWritable } from "./selfUpdate.js";
import { createInterface } from "node:readline/promises";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// --debug is global, not per-command, so it's stripped before the argv split --
// otherwise it would be parsed as a positional argument by whichever operation
// was being run.
const DEBUG =
  process.env.WAYCONTEXT_DEBUG === "1" || process.argv.includes("--debug");
const argv = process.argv.filter((a) => a !== "--debug");
const [, , cmd, ...args] = argv;

function printJson(data) {
  // An operation that already returned text -- compose_context with
  // format=markdown -- is printed as-is. JSON-encoding it would hand the user a
  // single escaped line with literal \n in it, which is unreadable and
  // un-pasteable, and the point of that format is pasting it somewhere.
  if (typeof data === "string") {
    console.log(data);
    return;
  }
  console.log(JSON.stringify(data, null, 2));
}

function usageAndExit(msg) {
  console.error(msg);
  process.exit(1);
}

// Spinner + elapsed-time indicator for commands that hit the DB/network.
// Animates on stderr only (so stdout JSON stays pipeable), and only starts
// rendering after a short delay so near-instant queries don't flicker.
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

function startSpinner(label) {
  const start = Date.now();
  const tty = Boolean(process.stderr.isTTY);
  let frame = 0;
  let interval = null;
  let delay = null;

  // Split out so callers with their own interleaved log lines (e.g.
  // index_project's per-file progress) can pause/resume the animation
  // around each print instead of only getting a stop() at the very end.
  function begin() {
    if (!tty || interval || delay) return;
    delay = setTimeout(() => {
      interval = setInterval(() => {
        const secs = ((Date.now() - start) / 1000).toFixed(1);
        frame = (frame + 1) % SPINNER_FRAMES.length;
        process.stderr.write(`\r${SPINNER_FRAMES[frame]} ${label}… ${secs}s`);
      }, 80);
    }, 150);
  }

  function pause() {
    if (delay) { clearTimeout(delay); delay = null; }
    if (interval) {
      clearInterval(interval);
      interval = null;
      process.stderr.write("\r\x1b[K");
    }
  }

  begin();

  function stop(ok = true) {
    pause();
    const secs = ((Date.now() - start) / 1000).toFixed(1);
    process.stderr.write(`${ok ? "✔" : "✖"} ${label} (${secs}s)\n`);
  }
  stop.pause = pause;
  stop.resume = begin;

  return stop;
}

async function withSpinner(label, fn) {
  const stop = startSpinner(label);
  try {
    const result = await fn();
    stop(true);
    return result;
  } catch (e) {
    stop(false);
    throw e;
  }
}

// The operation lines are generated from src/operations.js, so a new
// capability shows up in `help` automatically and the usage strings can't
// drift from what the parser actually accepts. Their placement and one-line
// gloss come from OP_HELP in completion.js -- see the note there on why the
// terse wording is separate from the registry description.
function buildHelp() {
  const out = [
    `${NAME} <command> [args...]`,
    "",
    `Run \`${NAME} help <command>\` for the full description of any command,`,
    "or add --debug to any command to see the underlying stack trace on failure.",
    "",
    `Inside a repo that has been through \`${NAME} init\`, <project> can be left`,
    `off — it is read from CLAUDE.md — and \`${NAME} index\` needs no arguments.`,
  ];

  for (const { key, title } of SECTIONS) {
    const rows = [
      ...operationRows(key),
      ...helpLines(key),
    ];
    if (!rows.length) continue;
    out.push("", `${title}:`, ...rows);
  }
  return out.join("\n");
}

/** Rendered rows for the registry operations belonging to one section. */
function operationRows(section) {
  return operations
    .filter((op) => OP_HELP[op.name]?.section === section)
    .flatMap((op) => {
      const { short } = OP_HELP[op.name];
      const aliases = op.cli.aliases?.length ? ` (alias: ${op.cli.aliases.join(", ")})` : "";
      const usage = usageLine(op);
      const help = `${short}${aliases}`;
      if (usage.length >= PAD) return [`  ${usage}`, `  ${"".padEnd(PAD)}${help}`];
      return [`  ${usage.padEnd(PAD)}${help}`];
    });
}

/** Greedy word wrap. The registry descriptions run to several hundred characters. */
function wrap(text, width) {
  const out = [];
  let line = "";
  for (const word of String(text).split(/\s+/)) {
    if (line && line.length + 1 + word.length > width) {
      out.push(line);
      line = word;
    } else {
      line = line ? `${line} ${word}` : word;
    }
  }
  if (line) out.push(line);
  return out;
}

/**
 * Per-command help: the registry description in full, which is the text an MCP
 * client sees. There was previously no way to read it from a terminal at all.
 */
function commandHelp(name) {
  const op = findOperation(name);
  if (op) {
    const lines = [`Usage: ${NAME} ${usageLine(op)}`];
    if (op.cli.aliases?.length) lines.push(`Aliases: ${op.cli.aliases.join(", ")}`);
    lines.push("", ...wrap(op.description, 78));
    return lines.join("\n");
  }
  const manual = MANUAL_COMMANDS.find(
    (c) => c.name === name && !c.hidden,
  );
  if (manual) {
    return rowsFor(manual)
      .map((r) => `Usage: ${NAME} ${r.usage}${r.help ? `\n  ${r.help}` : ""}`)
      .join("\n");
  }
  return null;
}

const HELP = buildHelp();

/**
 * The project to act on when the argument was omitted.
 *
 * Only guesses when there is exactly one indexed project. With several, naming
 * one for the user would be a coin flip that silently confirms a rule in the
 * wrong place, so it lists them and stops instead.
 */
async function defaultProjectName() {
  const projects = await listProjects();
  if (projects.length === 1) return projects[0].name;
  if (!projects.length) usageAndExit("No indexed projects yet. Run `waycontext index <name> <path>` first.");
  usageAndExit(
    `Several projects are indexed — name one: ${projects.map((p) => p.name).join(", ")}`
  );
}

/**
 * Relative when it is below cwd, absolute otherwise.
 *
 * A marker found in a parent directory prints in full on purpose: "../CLAUDE.md"
 * from three levels down tells you nothing about which repo answered.
 */
function displayPath(abs) {
  const rel = path.relative(process.cwd(), abs);
  if (!rel) return ".";
  return rel.startsWith("..") ? abs : `./${rel}`;
}

/**
 * A readline `completer` offering shell-style Tab completion of directories,
 * resolved against `cwd` the same way a shell resolves a relative path
 * against its own working directory. Only directories are offered -- this
 * exists for the `init` path prompt, which never asks for a file -- and
 * dotfiles are hidden unless the typed text itself starts with `.`, matching
 * ordinary shell completion.
 */
function completeDirectory(cwd) {
  return (line) => {
    // Split the typed text itself before resolving anything -- resolving
    // first and reading dirname/basename back off the result collapses a
    // bare "." or ".." into cwd's own name, which then gets searched for in
    // cwd's *parent* instead of listing what's inside "." like a shell does.
    const sep = line.lastIndexOf(path.sep);
    const prefix = sep === -1 ? "" : line.slice(0, sep + 1);
    const base = sep === -1 ? line : line.slice(sep + 1);
    const dir = path.resolve(cwd, prefix || ".");

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return [[], line];
    }

    const matches = entries
      .filter((e) => e.isDirectory() && e.name.startsWith(base))
      .filter((e) => base.startsWith(".") || !e.name.startsWith("."))
      .map((e) => `${prefix}${e.name}${path.sep}`);
    return [matches.length ? matches : [line], line];
  };
}

/** Ask until a non-empty name is given. Shared with the `init` command. */
async function promptProjectName(rl) {
  let name = "";
  while (!name) {
    const answer = await rl.question("Project name for WayContext indexing: ");
    name = answer.trim();
    if (!name) console.log("Project name cannot be empty.");
  }
  return name;
}

/**
 * `rootPath` relative to `cwd` -- the form written into CLAUDE.md/AGENTS.md.
 *
 * Those files are committed and cloned onto other machines, so the absolute
 * path `init` resolved the answer to would be wrong the moment anyone else
 * checks the repo out somewhere else. `./` for the common case (project root
 * == where the file lives), `../sibling` or `packages/foo` when an explicit
 * `init <name> <path>` argument named a different root.
 */
function relativeRootPath(cwd, rootPath) {
  const rel = path.relative(cwd, rootPath);
  if (!rel) return "./";
  return rel.startsWith("..") ? rel : `./${rel}`;
}

/**
 * Ask for the project's root path, once -- unlike `promptProjectName` this
 * never loops, because the path (unlike the name) always has a sensible
 * default: the directory `init` was run in.
 */
async function promptProjectPath(rl, cwd) {
  const answer = await rl.question(`Project root path for WayContext indexing [${cwd}]: `);
  const trimmed = answer.trim();
  return trimmed ? path.resolve(trimmed) : cwd;
}

/**
 * Offer to write the just-typed name into the repo's agent files.
 *
 * Reuses init's writer so the section body cannot drift, and skips any file
 * already configured for a different project -- silently repointing someone's
 * CLAUDE.md from a query command would be a genuinely bad surprise. Changing it
 * stays `waycontext init`'s job, which asks about each file by name.
 */
async function offerToSave(rl, name, root) {
  const plans = selectTargets(root)
    .map((target) => ({ target, ...planMarkdownWrite(root, target, name) }))
    .filter((p) => p.changed);

  const conflicts = plans.filter((p) => {
    const current = extractExistingName(p.existing);
    return current && current !== name;
  });
  for (const p of conflicts) {
    console.log(
      `${p.target.path} is configured for project "${extractExistingName(p.existing)}" — ` +
      "left unchanged. Run `waycontext init` to change it."
    );
  }

  const writable = plans.filter((p) => !conflicts.includes(p));
  if (!writable.length) return;

  const list = writable.map((p) => p.target.path).join(", ");
  const answer = await rl.question(`Save this to ${list} so you aren't asked again? (y/N) `);
  if (!/^y(es)?$/i.test(answer.trim())) return;

  for (const p of writable) {
    fs.mkdirSync(path.dirname(p.abs), { recursive: true });
    fs.writeFileSync(p.abs, p.content);
    console.log(`${p.mode === "created" ? "Created" : "Updated"} ${p.target.path}`);
  }
}

/** What to print when nothing on disk and nothing in the database settles it. */
function noProjectMessage(op, projects) {
  return [
    "Could not determine which project to use.",
    "",
    `  - No WayContext section in ${MARKDOWN_TARGETS.map((t) => t.path).join(", ")},`,
    `    searching up from ${process.cwd()} to the repo root`,
    projects.length
      ? `  - ${projects.length} projects are indexed: ${projects.map((p) => p.name).join(", ")}`
      : "  - No projects are indexed yet",
    "",
    "Run `waycontext init <name>` in this repo, or name the project explicitly:",
    `  ${NAME} ${usageLine(op)}`,
  ].join("\n");
}

/**
 * The positional arguments to actually run with.
 *
 * Order: the name written into the repo's agent files, then the indexed project
 * whose stored root contains cwd, then the sole indexed project, then a prompt,
 * then an error. The prompt is skipped without a TTY --
 * an agent, a CI job or a piped invocation must fail with a message rather than
 * block forever on a question nobody can answer.
 */
async function resolveArgs(op) {
  const wantsName = needsProjectName(op, args);
  if (!wantsName && !op.cli?.rootDefault) return args;

  const marker = findProjectMarker(process.cwd());
  let root = marker?.root ?? process.cwd();
  let name = marker?.name ?? null;
  let source = marker ? `from ${displayPath(marker.file)}` : null;
  let rl = null;

  try {
    if (wantsName && !name) {
      // A fresh install has no schema yet, and `index` is the command that
      // creates it -- so a failure to read the project list is "none", not fatal.
      const projects = await listProjects().catch(() => []);
      const indexed = projectFromIndexedRoot(process.cwd(), projects);
      if (indexed) {
        name = indexed.name;
        root = indexed.root;
        source = `indexed at ${displayPath(indexed.root)}`;
      } else if (projects.length === 1) {
        name = projects[0].name;
        source = "the only indexed project";
      } else if (process.stdin.isTTY) {
        rl = createInterface({ input: process.stdin, output: process.stdout });
        name = await promptProjectName(rl);
        source = "you just entered it";
      } else {
        usageAndExit(noProjectMessage(op, projects));
      }
    }

    const { argv, usedProject, usedRoot } = fillArgs(op, args, { name, root });
    if (usedProject) console.error(`· project "${name}" (${source})`);
    if (usedRoot) console.error(`· path ${displayPath(root)}`);
    if (rl) await offerToSave(rl, name, root);
    return argv;
  } finally {
    rl?.close();
  }
}

function priceFor(provider) {
  if (provider === "voyage") return config.voyage.pricePerMTokens;
  if (provider === "openai") return config.openai.pricePerMTokens;
  return null;
}

function printServiceStatusHuman(status) {
  const state = status.running ? "running" : "stopped";
  const managed = status.managed ? "managed" : "unmanaged";
  const pid = status.pid ?? "-";
  const version = status.version ?? "-";
  const alive = status.alive ? "alive" : "not running";
  const symbol = status.running ? "OK" : "WARN";

  console.log(`[${symbol}] WayContext service: ${state}`);
  console.log(`  URL:     ${status.url}`);
  console.log(`  Mode:    ${managed}`);
  console.log(`  PID:     ${pid} (${alive})`);
  console.log(`  Version: ${version}`);
}

function printServiceStopHuman(result) {
  if (!result.stopped && result.reason) {
    console.log(`[WARN] WayContext service: ${result.reason}`);
    return;
  }
  const symbol = result.terminated ? "OK" : "WARN";
  console.log(`[${symbol}] WayContext service: stop requested`);
  console.log(`  PID:        ${result.pid ?? "-"}`);
  console.log(`  Terminated: ${result.terminated ? "yes" : "no"}`);
}

/**
 * Run one operation from src/operations.js.
 *
 * Argument names, defaults, validation ranges and the usage line all come
 * from the declaration -- this function knows nothing about any specific
 * command, so adding an operation needs no change here.
 */
async function runOperation(op) {
  const argv = await resolveArgs(op);

  let parsed;
  try {
    parsed = parseCliArgs(op, argv);
  } catch (e) {
    const detail = e.issues
      ? e.issues.map((i) => `  ${i.path.join(".") || "(argument)"}: ${i.message}`).join("\n")
      : e.message;
    usageAndExit(`Usage: ${usageLine(op)}\n${detail}`);
  }

  if (op.cli.ensureSchema) await initDb();

  // A streaming operation prints its own milestones, so the spinner has to
  // step aside for each line rather than fight it for the same terminal row.
  if (op.cli.streams) {
    const t0 = Date.now();
    const stop = startSpinner(op.cli.label(parsed));
    const log = (m) => {
      stop.pause();
      console.log("·", m);
      stop.resume();
    };
    let result;
    try {
      result = await op.handler(parsed, { log, surface: "cli", correlationId: randomUUID() });
    } catch (e) {
      stop(false);
      throw e;
    }
    stop(true);
    try {
      writeProjectCache({ projects: await listProjects() });
    } catch { /* the hook cache going stale must not fail an index */ }
    console.log(`Done in ${((Date.now() - t0) / 1000).toFixed(1)}s:`, result);
    return;
  }

  printJson(await withSpinner(op.cli.label(parsed), () => op.handler(parsed, { log: () => {}, surface: "cli", correlationId: randomUUID() })));
}

async function main() {
  // Operations first: anything declared in src/operations.js is dispatched
  // generically. The switch below is only for commands that are genuinely
  // CLI-shaped -- interactive prompts, a psql shell, local config.
  const op = findOperation(cmd);
  if (op) {
    try {
      await runOperation(op);
    } finally {
      // A browser session lives in this process: it ends with it (spec 6.2.1
      // "process shutdown"), and an open browser would keep the loop alive.
      await shutdownBrowserSessions({ surface: "cli" });
    }
    await pool.end();
    return;
  }

  switch (cmd) {
    case "init-db": {
      const result = await withSpinner("Ensuring schema", () => initDb());
      console.log(
        result.applied.length
          ? `Schema up to date. Applied ${result.applied.length} migration(s): ${result.applied.join(", ")}`
          : "Schema up to date. No pending migrations."
      );
      for (const w of result.warnings) console.warn(`Warning: ${w}`);
      break;
    }
    case "migrate": {
      if (args.includes("--status")) {
        const rows = await withSpinner("Reading migration ledger", () => migrationStatus());
        console.table(
          rows.map((r) => ({
            version: r.version,
            file: r.file,
            status: r.status,
            applied_at: r.applied_at ? r.applied_at.toISOString() : "",
            checksum: r.checksum_ok ? "ok" : "CHANGED",
          }))
        );
        break;
      }
      const result = await withSpinner("Applying migrations", () => initDb());
      console.log(
        result.applied.length
          ? `Applied ${result.applied.length} migration(s): ${result.applied.join(", ")}`
          : `No pending migrations (${result.skipped} already applied).`
      );
      for (const w of result.warnings) console.warn(`Warning: ${w}`);
      break;
    }
    case "rule": {
      // Deliberately NOT an entry in src/operations.js. Confirming a rule is a
      // human act: an agent that could promote its own extracted guesses into
      // injected rules is exactly the failure this phase is built to prevent.
      // Keeping it out of the registry makes it structurally absent from MCP
      // rather than filtered out of it.
      await initDb();
      const [sub, ...restArgs] = args.filter((a) => !a.startsWith("--"));

      if (sub === "candidates") {
        const [maybeProject] = restArgs;
        const rows = await listCandidates(maybeProject ?? (await defaultProjectName()));
        if (args.includes("--json")) printJson(rows);
        else if (!rows.length) console.log("No rule candidates pending review.");
        else console.table(rows.map((r) => ({
          id: r.id,
          confidence: r.confidence,
          scope: r.scope ?? "(project-wide)",
          origin: r.origin,
          statement: r.statement.length > 68 ? `${r.statement.slice(0, 65)}…` : r.statement,
        })));
        break;
      }

      if (sub === "confirm" || sub === "reject") {
        const [idOrKey, maybeProject] = restArgs;
        if (!idOrKey) usageAndExit("Usage: waycontext rule confirm|reject <id|key> [project]");
        const who = process.env.USER || process.env.USERNAME || "cli";
        printJson(await setRuleState(
          maybeProject ?? (await defaultProjectName()),
          idOrKey,
          sub === "confirm" ? "active" : "rejected",
          who
        ));
        break;
      }

      usageAndExit("Usage: waycontext rule candidates|confirm <id>|reject <id> [project]");
      break;
    }
    // Flat names rather than `knowledge export`: `knowledge` is already the CLI
    // alias of the search_knowledge operation, and operations are dispatched
    // before this switch -- so `knowledge export` would have run a *search* for
    // the word "export".
    case "knowledge-export":
    case "knowledge-import": {
      await initDb();
      const [maybeProject] = args.filter((a) => !a.startsWith("--"));
      const target = maybeProject ?? (await defaultProjectName());
      const sync = cmd === "knowledge-export" ? exportKnowledge : importKnowledge;
      printJson(await sync(target));
      break;
    }
    case "browser-profile": {
      // Deliberately NOT an entry in src/operations.js, for the same reason as
      // `rule confirm`: a profile's allowlist is policy, and an agent that could
      // widen it through a tool call could point a logged-in browser anywhere.
      // Keeping it out of the registry makes it structurally absent from MCP
      // and HTTP. Only the read (browser_profile_list) is an operation.
      const [sub, projectName, target] = args.filter((a) => !a.startsWith("--"));
      const usage =
        "Usage: waycontext browser-profile import <project> <profile.yaml>\n" +
        "       waycontext browser-profile remove <project> <profile_id>";
      if ((sub !== "import" && sub !== "remove") || !projectName || !target) usageAndExit(usage);
      await initDb();
      const ctx = { surface: "cli", correlationId: randomUUID() };
      if (sub === "import") {
        let yamlText;
        try {
          yamlText = fs.readFileSync(path.resolve(target), "utf8");
        } catch (e) {
          usageAndExit(`Cannot read ${target}: ${e.code ?? e.message}`);
        }
        printJson(await importProfile(projectName, yamlText, { ctx }));
      } else {
        printJson(await removeProfile(projectName, target, { ctx }));
      }
      break;
    }
    case "browser-login": {
      // Human-only (REQ-017), like browser-profile: NOT in src/operations.js, so it is
      // structurally absent from MCP, HTTP and the ops catalogue. A human types the
      // credentials into a headed Chromium; this process never does.
      const positional = args.filter((a) => !a.startsWith("--"));
      const [projectName, profileId] = positional;
      const tFlag = args.find((a) => a.startsWith("--timeout="));
      const timeoutSec = tFlag ? Number(tFlag.slice("--timeout=".length)) : DEFAULT_LOGIN_TIMEOUT_SECONDS;
      if (!projectName || !profileId || positional.length > 2 || !(timeoutSec > 0)) {
        usageAndExit("Usage: waycontext browser-login <project> <profile_id> [--timeout=<seconds>]");
      }
      if (timeoutSec > MAX_LOGIN_TIMEOUT_SECONDS) {
        usageAndExit(`--timeout must be between 1 and ${MAX_LOGIN_TIMEOUT_SECONDS} seconds`);
      }
      await initDb();
      const adapter = await getSessionManager().getAdapter();
      const out = await captureLogin({
        project: projectName, profileId, adapter, timeoutMs: timeoutSec * 1000,
        ctx: { surface: "cli", correlationId: randomUUID(), log() {} },
        waitForDone: () => promptForEnter(),
      });
      printJson(out);
      break;
    }
    // Human-only, like the rule and knowledge commands: starting a server is not
    // something an agent should be able to ask for through a tool call.
    case "serve": {
      const { serve } = await import("./http.js");
      const flag = (name, fallback) => {
        const hit = args.find((a) => a.startsWith(`--${name}=`));
        return hit ? hit.slice(name.length + 3) : fallback;
      };
      const { url } = await serve({
        port: Number(flag("port", 4747)),
        host: flag("host", "127.0.0.1"),
      });
      console.log(`${url}  — web UI at ${url}/, operations at ${url}/v1/ops`);
      console.log("No authentication. Bound to localhost. Ctrl-C to stop.");
      return; // hold the process open; the server owns the event loop now
    }
    case "dashboard": {
      const { url } = await ensureService({ expectedVersion: VERSION });
      const page = `${url}/settings.html`;
      console.log(page);
      try {
        const { openLocalFile } = await import("./reasoning/open.js");
        // A URL, not a file path: skip the WSL path translation.
        await openLocalFile(page, { translateToWindowsPath: async (u) => u });
      } catch {
        console.log(`Could not open a browser; open it in your browser: ${page}`);
      }
      break;
    }
    case "service": {
      const [sub] = args.filter((a) => !a.startsWith("--"));
      if (sub === "ensure") {
        const result = await ensureService({ expectedVersion: VERSION });
        if (!args.includes("--quiet")) {
          console.log(`WayContext service ${result.status} at ${result.url}`);
        }
        break;
      }
      if (sub === "status") {
        const result = await serviceStatus();
        if (process.stdout.isTTY) printServiceStatusHuman(result);
        else printJson(result);
        break;
      }
      if (sub === "stop") {
        const result = await stopService();
        if (process.stdout.isTTY) printServiceStopHuman(result);
        else printJson(result);
        break;
      }
      if (sub === "restart") {
        const { message, exitCode } = restartOutcome(await restartService());
        if (exitCode === 0) console.log(message);
        else {
          console.error(message);
          process.exitCode = exitCode;
        }
        break;
      }
      usageAndExit(
        "Usage: service ensure [--quiet]\n" +
        "       service status\n" +
        "       service stop\n" +
        "       service restart"
      );
      break;
    }
    case "backfill-identity": {
      // Symbols indexed before migration 0006 have no symbol_key and no
      // entity, so nothing durable can be attached to them yet. They would
      // acquire one anyway the next time their file changes; this does it now
      // without waiting for that, and without reparsing a line.
      await initDb();
      const [maybeProject] = args.filter((a) => !a.startsWith("--"));

      if (args.includes("--status")) {
        const target = maybeProject ? await getProject(maybeProject) : null;
        if (maybeProject && !target) usageAndExit(`Project "${maybeProject}" not found.`);
        const rows = await identityBackfillStatus(target?.id ?? null);
        // --json so this is scriptable: a table is unparseable, and CI needs
        // to assert on the numbers, not eyeball them.
        if (args.includes("--json")) printJson(rows);
        else console.table(rows);
        break;
      }

      const targets = maybeProject
        ? [await getProject(maybeProject)].filter(Boolean)
        : await listProjects();
      if (!targets.length) usageAndExit(`Project "${maybeProject}" not found.`);

      for (const project of targets) {
        const stop = startSpinner(`Backfilling identity for "${project.name}"`);
        const log = (m) => { stop.pause(); console.log("·", m); stop.resume(); };
        let result;
        try {
          result = await backfillProjectIdentity(project, { log });
        } catch (e) {
          stop(false);
          throw e;
        }
        stop(true);
        console.log(
          result.files
            ? `${project.name}: keyed ${result.symbols} symbol(s) across ${result.files} file(s).`
            : `${project.name}: already up to date.`
        );
      }
      break;
    }
    // Writes the same section into every agent-instruction file the repo's
    // clients read, not just CLAUDE.md -- Copilot and Cursor never saw the old
    // single-file output. Each file is confirmed separately: someone who
    // hand-edited one of them should not have to overwrite all of them.
    case "init": {
      const yes = args.includes("--yes") || args.includes("-y");
      const allTargets = args.includes("--all");
      const cwd = process.cwd();
      const rl = yes ? null : createInterface({
        input: process.stdin,
        output: process.stdout,
        completer: completeDirectory(cwd),
      });
      const confirm = async (question) => {
        if (yes) return true;
        const answer = await rl.question(question);
        return /^y(es)?$/i.test(answer.trim());
      };

      try {
        const positional = args.filter((a) => !a.startsWith("-"));
        let name = positional[0] ?? "";
        if (!name) {
          if (yes) usageAndExit("init --yes needs a project name: waycontext init <name> --yes");
          name = await promptProjectName(rl);
        }

        const rootPath = positional[1]
          ? path.resolve(positional[1])
          : yes ? cwd : await promptProjectPath(rl, cwd);
        const relativeRoot = relativeRootPath(cwd, rootPath);

        let wrote = 0;
        for (const target of selectTargets(cwd, { all: allTargets })) {
          const { abs, existing, content, mode, changed } = planMarkdownWrite(cwd, target, name, relativeRoot);
          if (!changed) {
            console.log(`${target.path} — already up to date.`);
            continue;
          }

          const currentName = extractExistingName(existing);
          if (currentName && currentName !== name) {
            const ok = await confirm(
              `${target.path} is configured for project "${currentName}". Replace with "${name}"? (y/N) `
            );
            if (!ok) {
              console.log(`${target.path} — left unchanged.`);
              continue;
            }
          }

          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, content);
          console.log(`${mode === "created" ? "Created" : "Updated"} ${target.path} (${target.readBy})`);
          wrote++;
        }

        for (const skipped of skippedTargets(cwd)) {
          if (allTargets) continue;
          console.log(
            `Skipped ${skipped.path} — no ${skipped.dependsOnDir}/ in this repo. Re-run with --all to create it.`
          );
        }

        // Registration, not instruction: Copilot cannot act on any of the text
        // above if the server was never connected to it in the first place.
        const vscodeAbs = path.join(cwd, VSCODE_MCP_PATH);
        const existingJson = fs.existsSync(vscodeAbs) ? fs.readFileSync(vscodeAbs, "utf8") : "";
        const { content: json, mode: jsonMode } = mergeVscodeMcp(existingJson, DEFAULT_MCP_NAME);
        if (jsonMode === "unparseable") {
          console.log(`${VSCODE_MCP_PATH} — could not parse, left unchanged. Add: "waycontext": { "command": "waycontext-mcp" }`);
        } else if (jsonMode === "unchanged") {
          console.log(`${VSCODE_MCP_PATH} — already registered.`);
        } else if (await confirm(`Register the MCP server in ${VSCODE_MCP_PATH} for VS Code/Copilot? (y/N) `)) {
          fs.mkdirSync(path.dirname(vscodeAbs), { recursive: true });
          fs.writeFileSync(vscodeAbs, json);
          console.log(`${jsonMode === "created" ? "Created" : "Updated"} ${VSCODE_MCP_PATH} (VS Code, Copilot)`);
          wrote++;
        }

        if (wrote) console.log(`\nProject "${name}" registered for WayContext indexing.`);
      } finally {
        rl?.close();
      }
      break;
    }
    case "hook": {
      // The search hook is opt-in and project-scoped by default. It used to be
      // installed globally and unattended by install.sh, which degraded every
      // project on the machine -- including ones that have nothing to do with
      // WayContext -- and denied greps outright. Now you ask for it, per
      // project, and it only advises unless you choose otherwise.
      const [sub] = args;
      const global = args.includes("--global");
      const settingsPath = global
        ? path.join(os.homedir(), ".claude", "settings.json")
        : path.join(process.cwd(), ".claude", "settings.json");
      const scope = global ? "global" : "project";

      if (sub === "uninstall") {
        if (!fs.existsSync(settingsPath)) {
          console.log(`No ${settingsPath} — nothing to remove.`);
          break;
        }
        const { settings, mode } = removeHook(JSON.parse(fs.readFileSync(settingsPath, "utf8")));
        if (mode === "absent") {
          console.log(`${settingsPath} has no WayContext search hook — nothing to remove.`);
        } else {
          fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
          console.log(`Removed the WayContext search hook from ${settingsPath}.`);
        }
        break;
      }

      if (sub === "refresh") {
        // The cache is rewritten after every index, from whichever database
        // that run used. Pointing the CLI at a different DATABASE_URL (a
        // scratch container, say) therefore leaves it describing that
        // database until the next normal index. This puts it right without
        // needing to reindex anything.
        const cache = writeProjectCache({ projects: await listProjects() });
        console.log(`Refreshed ${cachePath()} — ${cache.projects.length} project(s), mode: ${cache.mode}.`);
        break;
      }

      if (sub !== "install") {
        usageAndExit(
          "Usage: hook install [--project|--global] [--mode advise|ask|deny]\n" +
          "       hook uninstall [--project|--global]\n" +
          "       hook refresh"
        );
      }

      const modeFlag = args.indexOf("--mode");
      const hookMode = modeFlag === -1 ? DEFAULT_MODE : args[modeFlag + 1];
      if (!HOOK_MODES.includes(hookMode)) {
        usageAndExit(`Unknown --mode "${hookMode}". Expected one of: ${HOOK_MODES.join(", ")}`);
      }

      // The hook reads project roots from the cache rather than the database,
      // so seed it now -- otherwise the hook silently no-ops until the next index.
      const projects = await listProjects();
      writeProjectCache({ mode: hookMode, projects });

      const hookScriptPath = path.join(__dirname, "..", "hooks", "codectx-primary-search.sh");
      const existingSettings = fs.existsSync(settingsPath)
        ? JSON.parse(fs.readFileSync(settingsPath, "utf8"))
        : {};
      const { settings, mode: result } = upsertHook(existingSettings, hookScriptPath);

      if (result === "unchanged") {
        console.log(`${settingsPath} already has the WayContext search hook (mode: ${hookMode}).`);
      } else {
        fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
        fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
        console.log(`Installed the WayContext search hook (${scope} scope, mode: ${hookMode}) in ${settingsPath}.`);
      }
      if (hookMode === "advise") {
        console.log("Mode 'advise': grep still runs; the agent is just told WayContext is available.");
      }
      break;
    }
    case "gate": {
      // Enforces the CLAUDE.md pipeline (spec -> plan -> gate -> code -> review).
      // Global and inert until opted into per directory (see waycontext_gate.py's
      // own docstring) -- unlike the search hook above, install.sh installs this
      // one unconditionally, the same way it starts the background service.
      const [sub] = args;
      const gateHookSrc = path.join(__dirname, "..", "waycontext_gate.py");
      const gateHookDest = path.join(os.homedir(), ".claude", "hooks", "waycontext_gate.py");
      const globalSettingsPath = path.join(os.homedir(), ".claude", "settings.json");
      const repoGitignorePath = path.join(__dirname, "..", ".gitignore");

      if (sub === "uninstall") {
        if (fs.existsSync(globalSettingsPath)) {
          const { settings, mode } = removeGateSettings(JSON.parse(fs.readFileSync(globalSettingsPath, "utf8")));
          if (mode === "removed") {
            fs.writeFileSync(globalSettingsPath, JSON.stringify(settings, null, 2) + "\n");
            console.log(`Removed the gate hook entries from ${globalSettingsPath}.`);
          }
        }
        if (fs.existsSync(gateHookDest)) {
          fs.rmSync(gateHookDest, { force: true });
          console.log(`Removed ${gateHookDest}.`);
        }
        break;
      }

      if (sub !== "install") {
        usageAndExit("Usage: gate install\n       gate uninstall");
      }

      const hookSrcContent = fs.readFileSync(gateHookSrc);
      const alreadyIdentical = fs.existsSync(gateHookDest) && fs.readFileSync(gateHookDest).equals(hookSrcContent);
      if (!alreadyIdentical) {
        fs.mkdirSync(path.dirname(gateHookDest), { recursive: true });
        fs.writeFileSync(gateHookDest, hookSrcContent);
      }
      fs.chmodSync(gateHookDest, 0o755);
      console.log(`${alreadyIdentical ? "Unchanged" : "Installed"} ${gateHookDest}`);

      const gateSettings = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "settings.json"), "utf8"));
      const existingSettings = fs.existsSync(globalSettingsPath)
        ? JSON.parse(fs.readFileSync(globalSettingsPath, "utf8"))
        : {};
      const { settings, mode: settingsMode } = mergeGateSettings(existingSettings, gateSettings);
      if (settingsMode === "unchanged") {
        console.log(`${globalSettingsPath} already has the gate hook's env/hooks.`);
      } else {
        fs.mkdirSync(path.dirname(globalSettingsPath), { recursive: true });
        fs.writeFileSync(globalSettingsPath, JSON.stringify(settings, null, 2) + "\n");
        console.log(`${settingsMode === "created" ? "Created" : "Updated"} ${globalSettingsPath} with the gate hook's env/hooks.`);
      }

      const sampleContent = fs.readFileSync(path.join(__dirname, "..", ".gitignore.sample"), "utf8");
      const existingGitignore = fs.existsSync(repoGitignorePath) ? fs.readFileSync(repoGitignorePath, "utf8") : "";
      const { content: gitignoreContent, mode: gitignoreMode } = mergeGitignore(existingGitignore, sampleContent);
      if (gitignoreMode === "unchanged") {
        console.log(`${repoGitignorePath} already covers .gitignore.sample.`);
      } else {
        fs.writeFileSync(repoGitignorePath, gitignoreContent);
        console.log(`${gitignoreMode === "created" ? "Created" : "Updated"} ${repoGitignorePath} from .gitignore.sample.`);
      }
      break;
    }
    case "completion": {
      // Opt-in, like the search hook. install.sh only prints a hint -- this repo
      // walked back one unattended global install already.
      const [sub] = args;

      if (sub === "bash") {
        console.log(generateBash());
        break;
      }
      if (sub === "install") {
        const { path: target, created } = installCompletion();
        console.log(`${created ? "Wrote" : "Updated"} ${target}`);
        console.log("Open a new shell (or: exec bash) to use it.");
        break;
      }
      if (sub === "uninstall") {
        const { path: target, removed } = removeCompletion();
        console.log(removed ? `Removed ${target}` : `No completion script at ${target}.`);
        break;
      }
      usageAndExit(
        "Usage: completion bash|install|uninstall\n" +
        "       bash       print the script to stdout\n" +
        "       install    write it to the bash-completion directory\n" +
        "       uninstall  remove it"
      );
      break;
    }
    case "uninstall": {
      // Reverse everything WayContext put outside its own directory. Cheap to
      // provide, and a product that can't be cleanly removed doesn't get installed.
      const globalDir = path.join(os.homedir(), ".claude");

      // Stop the background service before its state goes, or the daemon
      // keeps running with nothing left that knows its pid.
      const service = await stopService();
      if (service.stopped) console.log(`Stopped the background service (pid ${service.pid}).`);
      if (fs.existsSync(serviceStateDir())) {
        fs.rmSync(serviceStateDir(), { recursive: true, force: true });
        console.log(`Removed ${serviceStateDir()}.`);
      }

      try {
        if (removeUpdateCron()) console.log("Removed the update-check cron entry.");
      } catch (e) {
        console.log(`Could not remove the update-check cron entry (${e.message}); run ./check-update.sh --uninstall.`);
      }
      for (const file of removeUpdateCheckFiles()) console.log(`Removed ${file}.`);
      for (const settingsPath of [
        path.join(process.cwd(), ".claude", "settings.json"),
        path.join(globalDir, "settings.json"),
      ]) {
        if (!fs.existsSync(settingsPath)) continue;
        let current = JSON.parse(fs.readFileSync(settingsPath, "utf8"));
        const removed = removeHook(current);
        if (removed.mode === "removed") current = removed.settings;
        const gateRemoved = removeGateSettings(current);
        if (gateRemoved.mode === "removed") current = gateRemoved.settings;
        if (removed.mode === "removed" || gateRemoved.mode === "removed") {
          fs.writeFileSync(settingsPath, JSON.stringify(current, null, 2) + "\n");
          console.log(`Removed the search hook and/or gate hook entries from ${settingsPath}.`);
        }
      }

      const gateHookScript = path.join(globalDir, "hooks", "waycontext_gate.py");
      if (fs.existsSync(gateHookScript)) {
        fs.rmSync(gateHookScript, { force: true });
        console.log(`Removed ${gateHookScript}.`);
      }

      const globalClaudeMd = path.join(globalDir, "CLAUDE.md");
      if (fs.existsSync(globalClaudeMd)) {
        const before = fs.readFileSync(globalClaudeMd, "utf8");
        const after = removeGlobalSection(before);
        if (after !== before) {
          fs.writeFileSync(globalClaudeMd, after);
          console.log(`Removed the WayContext Workflow section from ${globalClaudeMd}.`);
        }
      }

      // Read before deleting: it is the only list of repos init may have written to.
      const indexedRoots = readProjectCache().projects.map((p) => p.root_path).filter(Boolean);
      const cache = cachePath();
      if (fs.existsSync(cache)) {
        fs.rmSync(cache, { force: true });
        console.log(`Removed ${cache}.`);
      }
      removeIfEmpty(path.dirname(serviceStateDir()));
      removeIfEmpty(cacheDir());

      const completion = removeCompletion();
      if (completion.removed) console.log(`Removed ${completion.path}.`);

      console.log("\nStill installed (remove by hand if you want them gone):");
      console.log("  claude mcp remove --scope user waycontext");
      console.log("  npm unlink -g waycontext   # or: code-context-mcp, if installed before v0.2.0");
      console.log("  the codectx Postgres database (waycontext db, then DROP DATABASE)");
      const userConfig = process.env.WAYCONTEXT_CONFIG
        || path.join(os.homedir(), ".config", "waycontext", "config.json");
      if (fs.existsSync(userConfig)) {
        console.log(`  ${userConfig}   # your own config; holds DATABASE_URL`);
      }
      if (indexedRoots.length) {
        // Left alone on purpose: these files are committed, and the section
        // may have been edited since init wrote it.
        console.log("\nRepos that may still have a ## WayContext section from `waycontext init`");
        console.log("(CLAUDE.md, AGENTS.md, .github/copilot-instructions.md, .vscode/mcp.json):");
        for (const root of indexedRoots) console.log(`  ${root}`);
      }
      break;
    }
    case "delete_project": {
      const [project, ...rest] = args;
      if (!project) usageAndExit("Usage: delete_project <project> [--yes]");
      const skipConfirm = rest.includes("--yes");

      const existing = await getProject(project);
      if (!existing) {
        console.error(`Project "${project}" not found.`);
        process.exit(1);
      }

      if (!skipConfirm) {
        const counts = await pool.query(
          `SELECT
             (SELECT count(*) FROM files f WHERE f.project_id = $1)   AS file_count,
             (SELECT count(*) FROM symbols s WHERE s.project_id = $1) AS symbol_count,
             (SELECT count(*) FROM edges e WHERE e.project_id = $1)   AS edge_count`,
          [existing.id]
        );
        const { file_count, symbol_count, edge_count } = counts.rows[0];
        console.log(`Project "${project}": ${file_count} files, ${symbol_count} symbols, ${edge_count} edges.`);

        const rl = createInterface({ input: process.stdin, output: process.stdout });
        let answer;
        try {
          answer = await rl.question("Delete this project and all its indexed data? (y/N) ");
        } finally {
          rl.close();
        }
        if (!/^y(es)?$/i.test(answer.trim())) {
          console.log("Aborted — no changes made.");
          break;
        }
      }

      await deleteProject(project);
      console.log(`Deleted project "${project}".`);
      break;
    }
    case "reembed": {
      // Explicit rather than automatic on every index run: re-embedding a
      // WordPress install costs tens of millions of tokens, which switching
      // VOYAGE_MODEL should not spend behind the user's back. Embeddings only:
      // it never indexes code changes (see below).
      const dryRun = args.includes("--dry-run");
      const all = args.includes("--all");
      const name = args.find((a) => !a.startsWith("--"));
      if (!all && !name) usageAndExit("Usage: reembed <project>|--all [--dry-run]");
      if (!embeddingModelId()) usageAndExit("Embeddings are disabled (EMBEDDING_PROVIDER=none); nothing to re-embed with.");
      await initDb();

      let targets;
      if (all) {
        targets = await Promise.all((await listProjects()).map((p) => getProject(p.name)));
      } else {
        const p = await getProject(name);
        if (!p) {
          console.error(`Project "${name}" not found.`);
          process.exit(1);
        }
        targets = [p];
      }

      console.log(`Current embedding model: ${embeddingModelId()}`);
      for (const p of targets) {
        const stale = await clearStaleEmbeddings(p, { dryRun });
        const total = stale.symbols + stale.chunks + stale.commits;
        console.log(
          `${p.name}: ${stale.symbols} symbols, ${stale.chunks} chunks, ${stale.commits} commit messages ` +
          (dryRun ? "would be re-embedded" : "cleared")
        );
        // Code changed since the last index is deliberately left alone: a
        // full index pass here once embedded ~50M tokens of new code that
        // nobody had asked to pay for. Say so, so it is a choice, not a surprise.
        const changes = p.root_path && fs.existsSync(p.root_path)
          ? await getChangedFiles(p.root_path, p.last_indexed_sha).catch(() => null)
          : null;
        if (changes?.changed.length || changes?.deleted.length) {
          console.log(
            `  · ${changes.changed.length} changed / ${changes.deleted.length} deleted file(s) since the last ` +
            `index are not included; \`waycontext index ${p.name}\` indexes (and embeds) them`
          );
        }
        if (dryRun || !total) continue;

        // Same per-project lock as indexProject, so an index started meanwhile
        // can't embed the same NULL rows twice.
        const lock = await pool.connect();
        try {
          const got = await lock.query("SELECT pg_try_advisory_lock($1) AS ok", [p.id]);
          if (!got.rows[0].ok) {
            console.log("  · an index run holds this project; its embedding sweep will re-embed the cleared rows");
            continue;
          }
          try {
            const log = (m) => console.log("  ·", m);
            const { symbols, chunks } = await embedMissing(p, { log });
            const commits = await embedFixCommits(p, log);
            console.log(
              `  · done: ${symbols.embedded} symbols (${symbols.reused} reused), ` +
              `${chunks.embedded} chunks (${chunks.reused} reused), ${commits} commit messages` +
              (symbols.failed + chunks.failed ? `; ${symbols.failed + chunks.failed} failed, re-run to retry` : "")
            );
          } finally {
            await lock.query("SELECT pg_advisory_unlock($1)", [p.id]);
          }
        } finally {
          lock.release();
        }
      }
      break;
    }
    case "stats": {
      console.table(await withSpinner("Listing projects", () => listProjects()));
      break;
    }
    case "db": {
      const child = spawn("psql", [config.databaseUrl], { stdio: "inherit" });
      child.on("error", (e) => {
        console.error(`Failed to launch psql: ${e.message}`);
        console.error("Install it with: sudo apt install -y postgresql-client");
        process.exit(1);
      });
      child.on("exit", (code) => process.exit(code ?? 0));
      return;
    }
    case "tables": {
      const [table, limit] = args;
      if (!table) {
        const rows = await withSpinner("Listing tables", () => pool.query(`
          SELECT relname AS table, n_live_tup AS approx_rows
          FROM pg_stat_user_tables ORDER BY relname
        `).then((r) => r.rows));
        console.table(rows);
        break;
      }
      const known = await pool.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`
      );
      if (!known.rows.some((r) => r.tablename === table)) {
        usageAndExit(`Unknown table "${table}". Known tables: ${known.rows.map((r) => r.tablename).join(", ")}`);
      }
      const rows = await withSpinner(`Browsing "${table}"`, () => pool.query(
        `SELECT * FROM "${table}" ORDER BY id DESC LIMIT $1`,
        [limit ? Number(limit) : 20]
      ).then((r) => r.rows));
      console.table(rows);
      break;
    }
    case "usage": {
      const [project] = args;
      const rows = await withSpinner("Aggregating embedding usage", () => getEmbeddingUsage(project));
      if (!rows.length) {
        console.log(project ? `No embedding usage recorded for "${project}" yet.` : "No embedding usage recorded yet.");
        break;
      }
      let missingPrice = false;
      const report = rows.map((r) => {
        const price = priceFor(r.provider);
        if (price == null) missingPrice = true;
        return {
          provider: r.provider,
          model: r.model,
          input_type: r.input_type,
          requests: Number(r.requests),
          tokens: Number(r.tokens),
          est_cost_usd: price != null ? +((Number(r.tokens) / 1_000_000) * price).toFixed(4) : null,
        };
      });
      console.table(report);
      if (missingPrice) {
        console.log(
          "Set VOYAGE_PRICE_PER_1M_TOKENS / OPENAI_PRICE_PER_1M_TOKENS in .env to see estimated cost (check the provider's current pricing page — rates change)."
        );
      }
      break;
    }
    case "version":
    case "--version":
    case "-v": {
      console.log(`${NAME} ${VERSION}`);
      break;
    }
    case "update": {
      // Updates the copy this process runs from -- the same one `version`
      // reports -- whichever way it was installed (see src/selfUpdate.js).
      const checkOnly = args.includes("--check");
      const check = await withSpinner("Checking for updates", async () => checkForUpdate(detectInstall()));
      const lines = describeCheck(check);
      if (check.error) {
        console.log(lines[0]);
        console.error(lines.slice(1).join("\n"));
        process.exitCode = 1;
        break;
      }
      console.log(lines.join("\n"));
      if (!check.available) break;
      if (checkOnly) {
        console.log(`\nRun \`${NAME} update\` to install it.`);
        break;
      }

      const plan = updatePlan(check, {
        npmWritable: check.kind === "npm" ? npmGlobalWritable() : true,
      });
      if (plan.blocked) {
        console.error(`\nNot updating: ${plan.blocked}`);
        process.exitCode = 1;
        break;
      }
      let failed = false;
      for (const step of plan.steps) {
        console.log(`\n==> ${step.label}...`);
        const r = spawnSync(step.cmd, step.args, { cwd: step.cwd, stdio: "inherit" });
        if (r.status === 0) continue;
        const command = [step.cmd, ...step.args].join(" ");
        if (step.optional) {
          console.warn(`Warning: \`${command}\` failed; run it again once the cause is fixed.`);
          continue;
        }
        console.error(`\nUpdate failed at: ${command}`);
        process.exitCode = r.status || 1;
        failed = true;
        break;
      }
      if (failed) break;
      console.log(
        `\nUpdated ${NAME} to ${check.latest}. Restart your MCP clients (Claude Code, Cursor, ...) ` +
        "so they load the new server."
      );
      break;
    }
    case "help":
    case "--help":
    case "-h":
    case undefined: {
      const topic = args[0];
      if (topic) {
        const detail = commandHelp(topic);
        if (!detail) {
          console.error(`No such command: ${topic}\n`);
          console.log(HELP);
          process.exit(1);
        }
        console.log(detail);
        break;
      }
      console.log(HELP);
      break;
    }
    default:
      console.error(`Unknown command: ${cmd}\n`);
      console.log(HELP);
      process.exit(1);
  }
  await pool.end();
}

main().catch(async (e) => {
  // Close the pool so the process can exit on its own if the handler ever stops
  // calling process.exit -- an open pg pool keeps the event loop alive.
  await shutdownBrowserSessions({ surface: "cli" }).catch(() => {});
  await pool.end().catch(() => {});
  process.exit(reportError(e, { debug: DEBUG }));
});
