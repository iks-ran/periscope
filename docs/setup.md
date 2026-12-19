# Setup & Deployment Guide

This guide covers deploying `periscope hub` on an always-on tailnet host, configuring an OAuth 2.1 identity provider, running `periscope daemon` on dev machines, installing harness hooks, and connecting cloud chat clients.

## Prerequisites

Every machine (hub and dev machines) needs:

- **Node.js ≥ 22.18** (TypeScript runs directly through Node's type stripping; there is no build step).
- **git**
- **Tailscale** joined to the same tailnet, with **Funnel** enabled on the hub host.
- **ripgrep (`rg`)** on dev machines (optional; without it, `search_code` falls back to a slower Node implementation).

---

## 1. Hub Machine (Always On)

Install dependencies on the hub host:

```bash
git clone https://github.com/iks-ran/periscope.git periscope && cd periscope
npm ci --omit=dev
```

Set the required environment variables and start the hub:

```bash
export SOUTHBOUND_HOST=$(tailscale ip -4)             # e.g. 100.101.102.103 (never 0.0.0.0)
export PUBLIC_MCP_URL=https://hub.<your-tailnet>.ts.net/mcp
export OAUTH_ISSUER=https://<your-idp-issuer>/
export ALLOWED_USER_SUB=<your-user-id-at-idp>         # and/or ALLOWED_USER_EMAIL
node packages/cli/src/periscope.ts hub
```

Publish **only** the northbound loopback port via Tailscale Funnel (run once):

```bash
tailscale funnel --bg --https=443 http://127.0.0.1:8787
```

Do **not** expose port `8788` with `funnel` or `serve`. Dev machines reach `8788` directly over the tailnet. You can tighten access further with a Tailscale ACL so only your dev machines can reach `hub:8788`.

### Example `systemd` unit (Hub)

Store secrets and env vars in `~/.config/periscope/hub.env` (`chmod 600`):

```ini
SOUTHBOUND_HOST=100.x.y.z
PUBLIC_MCP_URL=https://hub.<your-tailnet>.ts.net/mcp
OAUTH_ISSUER=https://<your-idp-issuer>/
ALLOWED_USER_SUB=<your-user-id>
```

`/etc/systemd/system/periscope-hub.service`:

```ini
[Unit]
Description=Periscope MCP Hub
After=network-online.target tailscaled.service
Wants=network-online.target

[Service]
Type=simple
User=<your-user>
WorkingDirectory=/home/<your-user>/periscope
EnvironmentFile=/home/<your-user>/.config/periscope/hub.env
ExecStart=/path/to/node /home/<your-user>/periscope/packages/cli/src/periscope.ts hub
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

---

## 2. Identity Provider (OAuth 2.1)

The hub is strictly an OAuth 2.1 **resource server**. It works with any standard IdP that:

- Issues asymmetrically signed JWT access tokens with a discoverable `jwks_uri`.
- Sets `aud` to your `PUBLIC_MCP_URL` (the hub accepts the URL with or without a trailing slash).
- Lets MCP clients (Claude.ai, ChatGPT, Gemini) register via Client ID Metadata Documents (CIMD) or dynamic client registration with PKCE `S256`.

### Example: Logto Cloud

Logto Cloud is the only IdP validated end to end so far; other standards-compliant IdPs (Auth0, Clerk, …) are expected to work but are untested.

1. **Create an API resource** (Console → API resources → Create API resource). Set **API identifier** to your exact `PUBLIC_MCP_URL` (e.g. `https://hub.<tailnet>.ts.net/mcp`). Logto will then issue JWT access tokens with `aud` set to that identifier when clients pass `resource=<URL>`. No scopes/permissions are needed on the API resource because the hub authorizes by user allowlist.
2. **Create a Dynamic app (CIMD)** (Console → Applications → *Third-party apps* → Create application → *Dynamic app*). Under its **Permissions** tab, grant the user permissions advertised by the hub (`openid`, `profile`, `email` by default; requesting an ungranted permission fails). To advertise fewer scopes, set `OAUTH_SCOPES_SUPPORTED` (e.g. `"openid profile"`). ChatGPT requests `offline_access`; if refresh tokens do not appear, check *Client compatibility* in the dynamic app settings.
3. **Configure the hub env:**

   ```bash
   export OAUTH_ISSUER=https://<tenant-id>.logto.app/oidc
   export ALLOWED_USER_SUB=<your-user-id>   # Console → User management → your user
   ```

   Use `ALLOWED_USER_SUB`: Logto access tokens include `sub` by default, not `email`. EC (ES256/384/512) and RSA signing keys both work.

### Local development without an IdP

Set `DEV_DISABLE_AUTH=true` together with `PUBLIC_MCP_URL=http://127.0.0.1:8787/mcp` (or `http://localhost:...`). The flag is ignored for any non-local URL.

---

## 3. Dev Machines (Daemon & Local Releases)

Run the daemon and hooks from an installed release snapshot rather than your working tree, so editing the repo never breaks hooks for active coding agents.

```bash
scripts/install-local.sh
export HUB_WS_URL=ws://<hub-tailscale-ip>:8788/ws/agent
node ~/.local/share/periscope/current/packages/cli/src/periscope.ts daemon
```

`scripts/install-local.sh` exports a committed revision into `~/.local/share/periscope/releases/<sha>` (with `npm ci --omit=dev`), swaps the `current` symlink atomically, and keeps the 2 most recent older releases.

It then sets up the tools for [local review](#6-local-review-same-machine) (`scripts/install-agent-tools.sh`; skip with `--no-agent-tools`):

- **`periscope` command:** `~/.local/bin/periscope` (`$PERISCOPE_BIN_DIR`), a small wrapper that runs `current` with the `node` found at install time.
- **Skill:** `periscope-local-auditor` is linked into the user skills directory of each harness found on the machine: `~/.claude/skills` (`$CLAUDE_CONFIG_DIR`), `~/.codex/skills` (`$CODEX_HOME`) and `~/.gemini/config/skills` (Antigravity).

Both point at `current`, so they follow upgrades and rollbacks. The script never replaces a file or link it did not create; it reports those and leaves them alone. To remove them, delete `~/.local/bin/periscope` and the `periscope-local-auditor` links.

- **Upgrade:** `scripts/install-local.sh --restart` (hooks pick up the new symlink immediately; `--restart` restarts `periscope-daemon` if running as a user systemd service).
- **Roll back:** `scripts/install-local.sh <older-sha> --restart`. Releases from before run pages read only version 1 snapshots, and a session is rewritten as version 2 when it first changes after the upgrade. After such a rollback, rewritten sessions are missing, and if one of them continues, the old release **overwrites its recorded history**. Copy `~/.periscope/state` first if you need it.

Starting the daemon creates `~/.periscope/ingest-token` (`0600`) automatically for local hook authentication. Session state is snapshotted to `~/.periscope/state` (redacted; see [`security.md`](./security.md)), so restarts and upgrades keep recorded runs; on `SIGTERM`/`SIGINT` (e.g. `systemctl --user restart`) the daemon writes pending snapshots before exiting.

**Storage limits:** 32 MB of recorded text per session and 128 MB in total (least recently active sessions are trimmed first), and at most 200 runs per session. Over a limit, inputs and outputs larger than 1 KB are dropped from the oldest steps first; their timeline lines, narration and exit status stay. If that is not enough, the oldest runs go, then the oldest pages of the current run. The newest page of each session is never trimmed.

### Example `systemd` user unit (Daemon)

`~/.config/systemd/user/periscope-daemon.service`:

```ini
[Unit]
Description=Periscope Local Daemon
After=network-online.target

[Service]
Type=simple
Environment=HUB_WS_URL=ws://<hub-tailscale-ip>:8788/ws/agent
# Optional: include ~/.local/bin or nvm bin in PATH if you want get_host_info
# to detect installed claude/codex/agy binary versions.
ExecStart=/path/to/node %h/.local/share/periscope/current/packages/cli/src/periscope.ts daemon
Restart=always
RestartSec=3

[Install]
WantedBy=default.target
```

Enable and start:

```bash
systemctl --user daemon-reload
systemctl --user enable --now periscope-daemon
```

---

## 4. Harness Hooks

Generate hook configs using `periscope hook-config <harness>` with `--cli` pointing to the stable `current` symlink. The generator writes **absolute paths** to `node` and the CLI because harnesses run hooks under their own minimal `PATH` (for example, Codex does not see an nvm-installed `node`, causing exit `127`). The files in `configs/` illustrate the JSON shape only.

```bash
CLI=~/.local/share/periscope/current/packages/cli/src/periscope.ts
periscope hook-config claude-code --cli "$CLI"
periscope hook-config codex       --cli "$CLI"
periscope hook-config antigravity --cli "$CLI"
```

- **Claude Code:** Merge the generated JSON into `~/.claude/settings.json`.
- **Codex CLI:** Write or merge into `~/.codex/hooks.json`, then **review and trust the hooks via `/hooks`** inside Codex. Untrusted hooks do not run, and changing the hook command path requires re-trusting.
- **Antigravity (`agy` CLI; App / IDE unverified):** Write or merge into `~/.gemini/config/hooks.json` (or `<workspace>/.agents/hooks.json`). Only the `agy` CLI has been live-tested; the App and IDE read the same hook file but have not been validated. `PreToolUse` is deliberately omitted; live running tools and `ask_question` are read from transcript polling. Details are in [`docs/harness-adapters.md`](./harness-adapters.md).

Re-run `hook-config` after moving Node versions or upgrading Periscope (newer releases may hook additional events).

For Claude Code and Codex, the generated config hooks `PreToolUse`, `PreCompact`/`PostCompact`, and `SubagentStart`/`SubagentStop`. `PreToolUse` runs synchronously (~65 ms per tool call on a typical Linux desktop), prints nothing, and always exits `0`, so it never alters permission decisions.

---

## 5. Connect a Chat Client

1. Add `https://hub.<your-tailnet>.ts.net/mcp` as a custom MCP connector in **Claude.ai** or **ChatGPT** (developer mode), and complete OAuth sign-in. Both are validated end to end. **Gemini** is experimental: it connected during development and two interoperability issues were worked around (it opens new MCP sessions for most calls, so pass `session_key` explicitly), but a full round trip has not been re-validated. Other MCP clients are untested.
2. Optionally load [`skills/periscope-auditor/SKILL.md`](../skills/periscope-auditor/SKILL.md) (or paste it into Claude Projects / Custom GPT / Gemini Gems).
3. Start a chat with something like: *"List my periscope sessions, connect to `<pairing-token>`, and audit the last run."*

> **Tip:** Whenever Periscope adds or updates an MCP tool, refresh/reconnect the connector in each chat client — opening a new chat alone often reuses cached tool metadata.

---

## 6. Local Review (Same Machine)

Another agent on the same machine can review a session without the hub or a chat client, for example Codex checking what Claude Code did in the same repository. Run these from the project directory:

```bash
periscope sessions [--all]                                       # sessions for this directory (see below)
periscope view [<session>] [<run_id>]                            # prompt, timeline with narration, live state, final response
periscope expand [<session>] <run_id> <step_id> [--max-chars N]  # one step's full input and output
```

`periscope` is the wrapper that `scripts/install-local.sh` puts in `~/.local/bin` ([section 3](#3-dev-machines-daemon--local-releases)). Without it, run `node ~/.local/share/periscope/current/packages/cli/src/periscope.ts`.

- **Matching:** `sessions` lists sessions whose directory is this one, a subdirectory, a parent (not your home directory or `/`), or in the same git repository, worktrees included. `--all` lists every session.
- **Choosing a session:** `<session>` is an id or a unique prefix of one. Without it, `view` and `expand` pick the most recently active matching session that is not the caller's own. A session is the caller's own when its id is in the caller's environment, such as Claude Code's `CLAUDE_CODE_SESSION_ID` or Antigravity's `ANTIGRAVITY_CONVERSATION_ID`.
- **Started by another agent:** a reviewer launched by another agent inherits that agent's id. `view` says it skipped that session, and naming the session views it anyway.
- **Long runs:** `r3` shows the latest 200 steps of run 3. `r3.1` is always steps 1-200, `r3.2` steps 201-400, and so on. Step numbers count across the whole run, so `periscope expand r3 450` needs no page.
- **JSON:** add `--json` for machine-readable output.

The commands read the daemon's snapshots in `~/.periscope/state` (`$PERISCOPE_HOME/state`) directly. They do not contact the daemon, need no ingest token, and never change anything. Live state is as of the last snapshot: written about every 1.5 s while an agent works, and at once on Stop.

The reviewing agent should use [`skills/periscope-local-auditor/SKILL.md`](../skills/periscope-local-auditor/SKILL.md). `scripts/install-local.sh` links it into Claude Code, Codex and Antigravity when they are installed; for any other harness, paste it into the prompt.

Harness sandboxes, as tested on Linux with Claude Code, Codex 0.177 and `agy` 1.5.30:

| Reviewer harness (sandbox on) | Works? |
| :--- | :--- |
| Claude Code (bash sandbox) | Yes. Loopback to the daemon is refused there, which is why the commands read files instead. |
| Codex (`codex sandbox` profiles `:workspace` and `:read-only`) | Yes. |
| Antigravity (`agy` with the terminal sandbox) | Only when started with `--add-dir ~/.periscope/state --add-dir ~/.local/share/periscope`; otherwise both directories are hidden. The shell then started in the last added directory, so `cd` to the project before running the commands. |

---

## 7. Configuration Reference

| Variable | Component | Default / Notes |
| :--- | :--- | :--- |
| `SOUTHBOUND_HOST` | hub | **required** — Tailscale IP (`100.64.0.0/10` or `fd7a:115c:a1e0::/48`), or `127.0.0.1` for tests. Refuses `0.0.0.0` / `::` / LAN IPs. |
| `SOUTHBOUND_PORT` | hub | `8788` |
| `NORTHBOUND_PORT` | hub | `8787` (always binds `127.0.0.1`) |
| `PUBLIC_MCP_URL` | hub | **required** — canonical HTTPS URL with path, no trailing slash (e.g. `https://hub.<tailnet>.ts.net/mcp`) |
| `OAUTH_ISSUER` | hub | **required** — OIDC / OAuth AS issuer URL |
| `OAUTH_AUDIENCE` | hub | defaults to `PUBLIC_MCP_URL` (accepts with/without trailing slash) |
| `OAUTH_JWKS_URI` | hub | discovered from `OAUTH_ISSUER` metadata; set to override |
| `OAUTH_SCOPES_SUPPORTED` | hub | `openid email profile` (advertised in RFC 9728 metadata) |
| `ALLOWED_USER_SUB` | hub | **at least one of `ALLOWED_USER_SUB` or `ALLOWED_USER_EMAIL` required** |
| `ALLOWED_USER_EMAIL` | hub | requires `email_verified: true` when present in JWT |
| `DEV_DISABLE_AUTH` | hub | off — allowed only when `PUBLIC_MCP_URL` starts with `http://127.0.0.1` or `http://localhost` |
| `HUB_WS_URL` | daemon | **required** — e.g. `ws://<hub-tailscale-ip>:8788/ws/agent` |
| `DAEMON_PORT` | daemon, hook | `47891` (binds `127.0.0.1` only) |
| `HOST_NAME` | daemon | `os.hostname()` |
| `FEEDBACK_FILENAME` | daemon | `feedback.md` — the one file `write_feedback` overwrites in each project root (plain name, not on the blocklist) |
| `PERISCOPE_HOME` | daemon, hook, local review | `~/.periscope` (stores `ingest-token` and the `state/` snapshots) |
| `PERISCOPE_RG` | daemon | `rg` resolved from `PATH` |
| `PERISCOPE_ALLOW_IMAGES` | daemon | off — set to `1` to allow `read_file` to return PNG/JPEG/GIF/WebP (≤ 2 MB) as MCP image blocks (images are **not** secret-redacted) |
| `BRIDGE_HOOK_TIMEOUT_MS` | hook | `300` |
