<div align="center">

<img src="./docs/assets/banner.svg" alt="periscope" width="100%" />

<p>
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#architecture">Architecture</a> ·
  <a href="#harness-support">Harnesses</a> ·
  <a href="#security">Security</a> ·
  <a href="#quickstart">Quickstart</a> ·
  <a href="#companion-skill">Skill</a>
</p>

</div>

---

Coding agents are fast at writing code and bad at grading their own homework. A turn summary can say "all tests pass" while hiding a narrowed test command, a quiet retry, or constraints dropped during compaction.

**Periscope** bridges local coding agents (**Claude Code**, **Codex CLI**, **Antigravity**) to cloud chat models (**Claude.ai**, **ChatGPT**, **Gemini**) over MCP. The cloud model reads the execution timeline, step outputs, `git diff`, and repo files. After you talk through what's wrong, it writes the agreed instructions to a single file: `feedback.md`.

<table>
  <tr>
    <td width="33%" valign="top">
      <strong>👤 You</strong><br /><br />
      Set direction, answer local prompts, approve permissions, and decide when to send feedback back.
    </td>
    <td width="33%" valign="top">
      <strong>🔭 Cloud Assistant</strong><br /><br />
      Inspects folded timelines, expands suspicious steps, checks real diffs and callers, then drafts <code>feedback.md</code>.
    </td>
    <td width="33%" valign="top">
      <strong>⚙️ Local Agent</strong><br /><br />
      Edits code and runs commands in your local workspace. Executes next turn from <code>feedback.md</code>.
    </td>
  </tr>
</table>

> [!NOTE]
> **A read-only observation interface with one write.** Through its remote MCP interface, Periscope does not forward permission prompts (`PermissionRequest` is ignored), does not answer pending agent questions, does not run commands, and does not inject prompts into running agents. Its only write is an atomic overwrite of a single feedback file in the session's project root (`feedback.md` by default; the name is set locally with `FEEDBACK_FILENAME`).

## Architecture

<p align="center">
  <img src="./docs/assets/architecture.svg" alt="Periscope Architecture" width="100%" />
</p>

| Component | Runs on | What it does |
| :--- | :--- | :--- |
| **`periscope hook`** | Dev machine (per event) | Normalizes harness stdin JSON and POSTs to `127.0.0.1:47891`. Prints nothing (except JSON required by Antigravity), always exits `0`, times out at `300 ms`. |
| **`periscope daemon`** | Dev machine (service) | Keeps up to 32 MB of redacted history per session (long runs in pages of 200 steps: `r3.1`, `r3.2`, ...), snapshotted to `~/.periscope/state` so a restart keeps them; folds timelines, enriches missing fields from transcripts, and serves sandboxed tools over Tailscale. |
| **`periscope hub`** | Always-on tailnet host | Dual-port isolated server: Tailscale-only southbound WebSocket (`:8788`) and loopback northbound `/mcp` (`127.0.0.1:8787`) behind `tailscale funnel` + OAuth 2.1. |
| **`periscope sessions` / `view` / `expand`** | Dev machine (on demand) | Read-only [local review](#local-review-same-machine) for another agent on the same machine: reads the daemon's snapshots from disk, with no daemon connection and no token. |

## Harness Support

Hook payloads and transcript formats differ heavily across harnesses. Periscope normalizes them into one timeline and live-activity model:

| Capability | Claude Code | Codex CLI | Antigravity (`agy`) |
| :--- | :---: | :---: | :---: |
| **Lifecycle hooks** | ✅ Native | ✅ Native (trust via `/hooks`) | ✅ Native (`PreToolUse` omitted¹) |
| **Live `in_flight` calls** | ✅ `PreToolUse` | ✅ `PreToolUse` | ✅ Transcript polling |
| **Pending questions** | ✅ `AskUserQuestion` | ✅ `request_user_input_async` | ✅ `ask_question` |
| **Compaction tracking** | ✅ + native summary | ◐ Trigger only (no summary) | ◐ When finished, with summary (from transcript) |
| **Subagent tracking** | ✅ Tallied per agent | ◐ Paired by `agent_id` | ✅ Folded via `rootConversationId` |
| **Shell exit codes** | ✅ Native failure hook | ✅ From rollout transcript | ✅ From transcript |
| **Session end** | ✅ `SessionEnd` | ✅ `SessionEnd` | ◐ Idle eviction (12h / 24h) |

<sub>¹ Antigravity has no neutral `PreToolUse` response (`{}` denies, `allow` auto-approves), so Periscope never hooks it and keeps the adapter's fail-safe at `ask`. Full field-level notes: [`docs/harness-adapters.md`](./docs/harness-adapters.md).</sub>

**Validation status.** Live-tested harnesses: Claude Code, Codex CLI, and the Antigravity **`agy` CLI** (the Antigravity App/IDE read the same hook file but have not been validated). Known gaps: Codex reports no failure signal for non-shell tools (MCP or custom tools), only shell exit codes recovered from its transcript; Codex subagent start/stop pairing is implemented and checked against captured payloads, but a start and stop of the same subagent have not yet been observed in one live run.

**Cloud clients.** Claude.ai and ChatGPT are validated end to end (OAuth sign-in, audit tools, `write_feedback`). Gemini connected during development and two interoperability issues were worked around, but a full round trip has not been re-validated: treat it as **experimental**. Other MCP clients are untested. After Periscope adds or changes an MCP tool, refresh or reconnect the connector in each client: a new chat alone often reuses cached tool metadata.

## Security

Every boundary below is enforced in code, not by model prompts. Full threat model and residual risks: [`docs/security.md`](./docs/security.md).

| Boundary | Enforcement |
| :--- | :--- |
| **Public → Hub** | Only `127.0.0.1:8787` is published via `tailscale funnel`. Bearer JWT verified against your IdP's JWKS (`iss`, `aud`, `exp`), then checked against a fail-closed single-user allowlist (`401` on missing/bad token, `403` on wrong user). Tokens are never logged or forwarded. |
| **Hub ↔ Daemons** | Southbound refuses `0.0.0.0`, `::`, LAN IPs, and hostnames at startup. Only Tailscale IPs (or `127.0.0.1` in tests) are accepted, and peer IPs are verified on connect. |
| **Hook → Daemon** | Loopback only, authenticated with a `0600` per-machine token (`~/.periscope/ingest-token`). |
| **Local reviewer → Snapshots** | `periscope sessions/view/expand` only read `~/.periscope/state` (redacted again on load) and hold no token, so they cannot inject events; terminal escape sequences in agent text are stripped. |
| **Remote model → Disk** | All paths go through `realpath` and must stay inside the session `cwd`. Secret files (`.env*` except `.env.example/.sample/.template`, keys/certs, `.npmrc`, `.netrc`, `.git/config`, `.ssh/`, `.aws/`, etc.) are blocked by name in every tool, including git status and diffs. All outbound text passes through pattern-based secret redaction. `write_feedback` takes no path argument and atomically replaces the one configured feedback file. |

> [!WARNING]
> **Mitigation, not a guarantee.** Redaction recognizes common token formats, and the blocklist matches file names. A password in an ordinary file (say, `config.yaml`) or an unusual token format can still reach the cloud model. Every device on your tailnet that can reach the hub's southbound port is trusted, so restrict it with Tailscale ACLs. Image reads (opt-in) are never redacted. Treat `feedback.md` as model-written input and review it before your agent acts on it.

## Quickstart

Requires **Node.js ≥ 22.18** (runs `.ts` directly via type stripping, no build step), **git**, and **Tailscale**. [`ripgrep`](https://github.com/BurntSushi/ripgrep) (`rg`) is optional.

### 1. Install on hub and dev machines

```bash
git clone https://github.com/iks-ran/periscope.git periscope && cd periscope
npm install
npm link -w @periscope/cli
npm run typecheck && npm test
```

### 2. Start the Hub (always-on tailnet machine)

```bash
export SOUTHBOUND_HOST=$(tailscale ip -4)
export PUBLIC_MCP_URL=https://hub.<your-tailnet>.ts.net/mcp
export OAUTH_ISSUER=https://<your-idp-issuer>/
export ALLOWED_USER_SUB=<your-idp-user-id>
periscope hub

# Publish ONLY the northbound port:
tailscale funnel --bg --https=443 http://127.0.0.1:8787
```

### 3. Install a local release and hooks (each dev machine)

```bash
scripts/install-local.sh
export HUB_WS_URL=ws://<hub-tailscale-ip>:8788/ws/agent
node ~/.local/share/periscope/current/packages/cli/src/periscope.ts daemon

# Generate hook config with absolute paths (claude-code | codex | antigravity):
periscope hook-config claude-code \
  --cli ~/.local/share/periscope/current/packages/cli/src/periscope.ts
```

> [!TIP]
> Point the daemon and hooks at `~/.local/share/periscope/current` (installed by `scripts/install-local.sh`), not your working tree, so editing the repo never breaks active sessions. Full setup for **Logto Cloud / OIDC**, **`systemd` units**, **Codex `/hooks` trust**, and **all env vars** is in [`docs/setup.md`](./docs/setup.md).

## Companion Skill

By default, cloud models often read `final_response` and stop there. This repo ships [`skills/periscope-auditor/SKILL.md`](./skills/periscope-auditor/SKILL.md) to make the assistant your independent reviewer:

1. For a session with history, trace the ask, the agent's narration, the diff, the test steps and `final_response` against each other. For a new session, check the project's docs against its code.
2. Report the live state (`in_flight`, pending questions, compaction, subagents), then each bug with its evidence, marked verified or suspected.
3. Agree with you before writing anything: `feedback.md` holds only issues, suggestions and a sign-off, in the target repo's language.

Load it directly in clients that support skills, or paste it into **Claude Projects**, **ChatGPT Custom GPTs**, or **Gemini Gems**.

## Local Review (Same Machine)

A second agent on the same machine, such as Codex checking Claude Code's work in the same repository, can review a session without the hub:

```bash
periscope sessions                         # sessions for this directory, its git repo and worktrees
periscope view [<session>] [<run_id>]      # prompt, timeline with narration, live state, final response
periscope expand [<session>] <run_id> <step_id>
```

`scripts/install-local.sh` puts this `periscope` command in `~/.local/bin` (a wrapper around the installed release) and links the [`periscope-local-auditor`](./skills/periscope-local-auditor/SKILL.md) skill into Claude Code, Codex and Antigravity, whichever are installed (`--no-agent-tools` skips both). The commands read the daemon's redacted snapshots in `~/.periscope/state` directly. They need no daemon connection and no ingest token, so they work inside harness sandboxes that block loopback, and they change nothing. Sandbox notes for each harness are in [`docs/setup.md`](./docs/setup.md#6-local-review-same-machine).

<details>
<summary><strong>Optional: local agent note for <code>CLAUDE.md</code> / <code>AGENTS.md</code></strong></summary>

```markdown
## External Review (`feedback.md`)
When asked to check `feedback.md`, treat it as an independent review from an external auditor.
Weigh each issue and suggestion against the code, and raise disagreements with the user
instead of applying them blindly.
```

</details>

<details>
<summary><strong>MCP tool reference (10 tools on <code>/mcp</code>)</strong></summary>

| Tool | Purpose |
| :--- | :--- |
| `list_sessions` | Active sessions across connected hosts with `pairing_token`, `session_key`, and live `activity` |
| `connect_session` | Bind chat to a session by pairing token or `host:session_id`; returns metadata and latest run |
| `get_run_tui_view` | Prompt, folded timeline (with the agent's full text between tool calls as `says:` lines; older ones are clipped past 32 KB per response), final response, recent run IDs, pages of long runs (`r3.1`, `r3.2`), plus `in_flight`, `compacting`, `subagents` |
| `expand_run_step` | Full redacted arguments, output and preceding narration of one step |
| `list_files` | Project directory tree (excludes `.git`, `node_modules`, and blocked files) |
| `search_code` | Read-only code search via `rg` (Node fallback if absent) |
| `read_file` | Read up to 400 lines per call; optional image support when `PERISCOPE_ALLOW_IMAGES=1` |
| `get_git_state` | Branch, `HEAD`, `git status --short`, and optional redacted `git diff` |
| `get_host_info` | Allowlisted host/runtime context (OS, kernel, arch, time/tz, locale, shell, CPU, RAM, release, Node & harness versions) |
| `write_feedback` | Atomically overwrite the project's feedback file (`feedback.md` by default; only write tool) |

</details>

## Documentation

| Doc | Contents |
| :--- | :--- |
| [`docs/setup.md`](./docs/setup.md) | Hub/Daemon deployment, Logto Cloud & OIDC config, harness hooks, full env reference |
| [`docs/security.md`](./docs/security.md) | Threat model, network isolation, path sandbox, secret blocklist, redaction |
| [`docs/harness-adapters.md`](./docs/harness-adapters.md) | Live-tested hook & transcript quirks for Claude Code, Codex CLI, and Antigravity |
| [`skills/periscope-auditor/SKILL.md`](./skills/periscope-auditor/SKILL.md) | Companion skill / system prompt for cloud chat assistants |

## License

[MIT](./LICENSE)
