#!/usr/bin/env node
import { parseArgs } from "node:util";
import {
  DEFAULT_PORT,
  importStudyModeFile,
  invite,
  issueAgentTokenCommand,
  listAgentTokensCommand,
  loadEnv,
  memoryReport,
  metricsReport,
  perfReport,
  revokeAgentTokenCommand,
  up,
} from "./commands.js";
import { deploy, onHost } from "./deploy.js";
import { runMcpStdioBridge } from "./mcp.js";

const HELP = `myelin <command>

  up [--port ${DEFAULT_PORT}] [--host 127.0.0.1] [--data DIR] [--name me]
                                 Run the server and web app locally
  deploy <ssh-host> [--domain D] [--name me]
                                 Build and start Myelin on a host with Docker, served over HTTPS at
                                 the domain (by default the host's name), which must point at it
  invite <name> [--url URL] [--data DIR]
                                 Make a user, or a new device link for one, and print a one-time link
  token issue [user] [--label NAME] [--write-file PATH] [--data DIR]
                                 Issue a dedicated hashed MCP agent token (read-only by default)
  token list [user] [--data DIR] List issued MCP agent tokens
  token revoke <id> [--data DIR] Revoke an MCP agent token immediately
  mcp [--url URL] [--token-file PATH]
                                 Run the stdio-to-HTTP MCP bridge for T3 Code, Claude Code, or Codex
  import study-mode <path> [--user NAME] [--data DIR]
                                 Import a study-mode memory.jsonl
  metrics [name] [--data DIR]    Use after a week, predicted against actual recall, and active time
                                 per week, for one learner. For the person running the server.
  perf [--data DIR] [--last N]   Show passive p50/p90 latency waterfalls from perf.jsonl
  memory [name] [--data DIR] [--last N]
                                 Show Dream-consolidated learner.md and recent Dream logs

invite and metrics take --on <ssh-host> to run on a deployed server.

The data directory defaults to $MYELIN_DATA or ~/.myelin/data. The tutor needs a model key:
GEMINI_API_KEY for the default model, MYELIN_MODEL (provider/model) for another. Both may go in .env.
MYELIN_TRIAGE_MODEL picks a cheaper model for the page observer, and MYELIN_OBSERVE_PAUSE_MS how long
a pause in editing (15000 by default) comes before it looks. Code on pages runs with MYELIN_PYTHON
(python3 by default) for at most MYELIN_RUN_TIMEOUT_MS (30000 by default).`;

async function main(argv: string[]): Promise<number> {
  loadEnv();
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      port: { type: "string" },
      host: { type: "string" },
      data: { type: "string" },
      name: { type: "string" },
      url: { type: "string" },
      user: { type: "string" },
      domain: { type: "string" },
      on: { type: "string" },
      last: { type: "string" },
      label: { type: "string" },
      "token-file": { type: "string" },
      "write-file": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [command, ...rest] = positionals;
  if (values.help || !command) {
    console.log(HELP);
    return command || values.help ? 0 : 1;
  }
  if (values.on) {
    if (command !== "invite" && command !== "metrics") throw new Error("--on works with invite and metrics");
    return onHost(values.on, withoutOn(argv));
  }
  switch (command) {
    case "deploy": {
      const [host] = rest;
      if (!host) throw new Error("usage: myelin deploy <ssh-host> [--domain D]");
      const r = await deploy({ host, domain: values.domain, name: values.name });
      if (r.link) console.log(`Sign in on this device (the link works once): ${r.link}`);
      console.log(`Invite a friend: myelin invite <name> --on ${host}`);
      return r.served ? 0 : 1;
    }
    case "up": {
      const port = values.port ? Number(values.port) : undefined;
      const srv = await up({ port, host: values.host, data: values.data, name: values.name });
      const stop = () => void srv.close().then(() => process.exit(0));
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      return new Promise<number>(() => {});
    }
    case "invite": {
      const name = rest.join(" ");
      if (!name) throw new Error("usage: myelin invite <name>");
      const r = invite(name, { data: values.data, url: values.url });
      console.log(r.created ? `Made a user, ${r.user.name}.` : `${r.user.name} already exists. This link signs in one more device.`);
      console.log(`One-time sign-in link (valid for 7 days): ${r.link}`);
      if (r.bringsKey) console.log(`When they sign in, Myelin asks for their own ${r.bringsKey} API key. Their tutor runs on it.`);
      return 0;
    }
    case "import": {
      const [kind, path] = rest;
      if (kind !== "study-mode" || !path) throw new Error("usage: myelin import study-mode <path>");
      const r = importStudyModeFile(path, { data: values.data, user: values.user });
      console.log(`Imported into ${r.user.name}'s record: ${r.added} new events, ${r.skipped} already there.`);
      return 0;
    }
    case "metrics": {
      const r = metricsReport({ data: values.data, user: rest.join(" ") || values.user });
      console.log(r.text);
      return 0;
    }
    case "perf": {
      const last = values.last ? Number(values.last) : undefined;
      const r = perfReport({ data: values.data, last: last && Number.isFinite(last) ? last : undefined });
      console.log(r.text);
      return 0;
    }
    case "memory": {
      const last = values.last ? Number(values.last) : undefined;
      const r = memoryReport({ data: values.data, user: rest.join(" ") || values.user, last: last && Number.isFinite(last) ? last : undefined });
      console.log(r.text);
      return 0;
    }
    case "token": {
      const [sub, ...args] = rest;
      if (sub === "issue") {
        const res = issueAgentTokenCommand({
          data: values.data,
          user: args.join(" ") || values.user,
          label: values.label,
          writeFile: values["write-file"],
        });
        if (res.writtenTo) {
          console.log(`Issued MCP agent token ${res.record.id} for ${res.user.name} (${res.record.label}) -> ${res.writtenTo} (0600)`);
        } else {
          console.log(`Issued MCP agent token ${res.record.id} for ${res.user.name} (${res.record.label}):`);
          console.log(res.token);
        }
        return 0;
      }
      if (sub === "list") {
        const { tokens } = listAgentTokensCommand({ data: values.data, user: args.join(" ") || values.user });
        if (tokens.length === 0) {
          console.log("No MCP agent tokens issued yet.");
          return 0;
        }
        for (const t of tokens) {
          const status = t.revoked_at ? "revoked" : "active";
          console.log(`${t.id}  ${status.padEnd(7)}  ${t.user_name}  ${t.label}  grants=${t.grants.join(",")}`);
        }
        return 0;
      }
      if (sub === "revoke") {
        const id = args[0];
        if (!id) throw new Error("usage: myelin token revoke <token-id>");
        const ok = revokeAgentTokenCommand(id, { data: values.data });
        console.log(ok ? `Revoked token ${id}.` : `Token ${id} not found or already revoked.`);
        return ok ? 0 : 1;
      }
      throw new Error("usage: myelin token <issue|list|revoke> ...");
    }
    case "mcp": {
      return runMcpStdioBridge({
        url: values.url,
        tokenFile: values["token-file"],
      });
    }
    default:
      console.error(`unknown command ${command}\n\n${HELP}`);
      return 1;
  }
}

/** The arguments with --on and its value taken out, for the copy of myelin on the host. */
function withoutOn(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--on") i++;
    else if (!argv[i]!.startsWith("--on=")) out.push(argv[i]!);
  }
  return out;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  },
);
