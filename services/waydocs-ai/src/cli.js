#!/usr/bin/env node
// WayDocs AI CLI: node src/cli.js <command> [args...]
//
// This is the "operator request at handoff time" trigger (spec §6.2.7,
// Generate mode) -- the only trigger this phase implements. Maintenance
// mode's CI-on-deploy trigger is explicitly "(later phase)" in the spec
// and is out of scope here (see contracts.md, Phase 2).
import { triggerRun, getRun, listRuns } from "./orchestrator/runStore.js";

const HELP = `Usage: waydocs-ai <command> [args...]

Commands:
  run <target> [--requested-by NAME] [--notes TEXT]   Trigger a run
  status <runId>                                      Print one run as JSON
  list                                                 Print every run as JSON
  help                                                 Show this help
`;

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      flags[key] = args[i + 1];
      i++;
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

function printJson(data) {
  console.log(JSON.stringify(data, null, 2));
}

export function main(argv) {
  const [cmd, ...rest] = argv;

  switch (cmd) {
    case "run": {
      const { flags, positional } = parseFlags(rest);
      const target = positional[0];
      const run = triggerRun({
        target,
        requestedBy: flags["requested-by"],
        notes: flags.notes,
      });
      printJson(run);
      return 0;
    }

    case "status": {
      const [runId] = rest;
      if (!runId) {
        console.error("status requires a run id");
        return 1;
      }
      const run = getRun(runId);
      if (!run) {
        console.error(`No such run: ${runId}`);
        return 1;
      }
      printJson(run);
      return 0;
    }

    case "list": {
      printJson(listRuns());
      return 0;
    }

    case "help":
    case undefined:
      console.log(HELP);
      return 0;

    default:
      console.error(`Unknown command: ${cmd}\n`);
      console.log(HELP);
      return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  let exitCode;
  try {
    exitCode = main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message || String(err));
    exitCode = 1;
  }
  process.exit(exitCode);
}
