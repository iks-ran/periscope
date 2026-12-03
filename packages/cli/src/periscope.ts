#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/**
 * periscope <command>
 *   hook <harness> <Event>   called by coding-harness hooks (stdin: hook JSON)
 *   daemon                   local daemon (ingest on 127.0.0.1 + WS client to the hub)
 *   hub                      hub (northbound MCP on 127.0.0.1 + southbound WS on a Tailscale IP)
 *   hook-config <harness> [--cli <abs path>]
 *                            print a hook config (JSON) using absolute paths to node + this CLI
 *                            (--cli: e.g. the stable ~/.local/share/periscope/current/... path)
 *
 * Subcommands are imported lazily so `hook` doesn't pay for the daemon/hub deps.
 */
const [cmd, ...rest] = process.argv.slice(2);

async function main(): Promise<void> {
  switch (cmd) {
    case "hook": {
      // Hard ceiling: whatever happens (stdin never closing, a stuck socket), exit 0 quickly.
      const ceiling = (Number(process.env.BRIDGE_HOOK_TIMEOUT_MS) || 300) + 700;
      setTimeout(() => process.exit(0), ceiling).unref();
      const { runHook } = await import("@periscope/hook");
      await runHook({ argv: rest, stdin: process.stdin, stdout: process.stdout, env: process.env });
      process.exit(0);
    }
    case "hook-config": {
      const { HOOK_HARNESSES, hookConfig } = await import("./hook-config.ts");
      const harness = rest[0] as (typeof HOOK_HARNESSES)[number];
      if (!HOOK_HARNESSES.includes(harness)) {
        process.stderr.write(`usage: periscope hook-config <${HOOK_HARNESSES.join("|")}>\n`);
        process.exit(2);
      }
      const { fileURLToPath } = await import("node:url");
      const i = rest.indexOf("--cli");
      const cli = i >= 0 ? rest[i + 1] : fileURLToPath(import.meta.url);
      if (!cli || !cli.startsWith("/")) {
        process.stderr.write("hook-config: --cli needs an absolute path\n");
        process.exit(2);
      }
      process.stdout.write(JSON.stringify(hookConfig(harness, process.execPath, cli), null, 2) + "\n");
      return;
    }
    case "daemon": {
      const { startDaemon } = await import("@periscope/daemon");
      await startDaemon(process.env);
      return;
    }
    case "hub": {
      const { startHub } = await import("@periscope/hub");
      await startHub(process.env);
      return;
    }
    default:
      process.stderr.write("usage: periscope hook <claude-code|codex|antigravity|generic> <Event> | hook-config <harness> | daemon | hub\n");
      process.exit(cmd === undefined || cmd === "help" || cmd === "--help" ? 0 : 2);
  }
}

main().catch((err: unknown) => {
  if (cmd === "hook") process.exit(0); // fail open
  process.stderr.write(`periscope ${cmd}: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
