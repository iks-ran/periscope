#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
/**
 * periscope <command>
 *   hook <harness> <Event>   called by coding-harness hooks (stdin: hook JSON)
 *   daemon                   local daemon (ingest on 127.0.0.1 + WS client to the hub)
 *   hub                      hub (northbound MCP on 127.0.0.1 + southbound WS on a Tailscale IP)
 *   hook-config <harness> [--cli <abs path>]
 *                            print a hook config (JSON) using absolute paths to node + this CLI
 *                            (--cli: e.g. the stable ~/.local/share/periscope/current/... path)
 *   sessions | view | expand local, read-only audit of sessions on this machine, read from the
 *                            daemon's snapshots on disk (`periscope sessions --help`)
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
      const daemon = await startDaemon(process.env);
      // systemd stop/restart sends SIGTERM: write pending session snapshots, then exit 0.
      let stopping = false;
      const stop = () => {
        if (stopping) return;
        stopping = true;
        setTimeout(() => process.exit(0), 3000).unref(); // close() flushes first; don't hang on sockets
        daemon.close().then(
          () => process.exit(0),
          (e: unknown) => {
            process.stderr.write(`periscope daemon: shutdown: ${e instanceof Error ? e.message : String(e)}\n`);
            process.exit(1);
          },
        );
      };
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
      return;
    }
    case "sessions":
    case "view":
    case "expand": {
      const { runLocalAudit } = await import("@periscope/daemon/local-audit");
      process.stdout.on("error", (e: NodeJS.ErrnoException) => process.exit(e.code === "EPIPE" ? 0 : 1)); // e.g. piped into head
      process.exitCode = runLocalAudit(cmd, rest, {
        env: process.env,
        cwd: process.cwd(),
        out: (s) => process.stdout.write(s),
        err: (s) => process.stderr.write(s),
      });
      return;
    }
    case "hub": {
      const { startHub } = await import("@periscope/hub");
      await startHub(process.env);
      return;
    }
    default:
      process.stderr.write(
        "usage: periscope hook <claude-code|codex|antigravity|generic> <Event> | hook-config <harness> | daemon | hub | sessions | view | expand\n",
      );
      process.exit(cmd === undefined || cmd === "help" || cmd === "--help" ? 0 : 2);
  }
}

main().catch((err: unknown) => {
  if (cmd === "hook") process.exit(0); // fail open
  process.stderr.write(`periscope ${cmd}: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
