# Security Model

Connecting a local development machine to a cloud LLM introduces two main risks: **unauthorized access to the public endpoint** and **prompt injection or hallucination causing the remote model to exfiltrate secrets or modify local files**.

Periscope enforces every boundary below in code rather than relying on model prompts. These controls reduce risk; they do not guarantee that no secret can ever leave the machine. Read [Residual Risks](#6-residual-risks) before deploying.

Scope: "read-only" describes the **remote MCP interface**. Through it, a cloud model can read sandboxed project data and make exactly one kind of write (the feedback file). Periscope's local components still write their own state (for example the ingest token and installed releases), and the local coding agent keeps whatever permissions its harness gives it.

---

## 1. Public Internet → Hub (Northbound `/mcp`)

- **Loopback bind only:** The northbound HTTP server binds strictly to `127.0.0.1:8787` and is published only through `tailscale funnel`.
- **OAuth 2.1 Resource Server (RFC 9728 + RFC 8707):**
  - Serves protected resource metadata on both `/.well-known/oauth-protected-resource` and `/.well-known/oauth-protected-resource/mcp`.
  - Every `POST`, `GET`, and `DELETE` to `/mcp` requires a valid `Authorization: Bearer <JWT>`.
  - Verifies signature via cached JWKS (`jose`), plus `iss`, `aud` (bound to `PUBLIC_MCP_URL`), and `exp`.
  - Missing or invalid tokens return `401 Unauthorized` with `WWW-Authenticate`.
- **Fail-closed single-user allowlist:**
  - Startup refuses to run if neither `ALLOWED_USER_SUB` nor `ALLOWED_USER_EMAIL` is configured.
  - A valid JWT for any other user returns `403 Forbidden` (not `401`, avoiding client re-login loops).
  - If `ALLOWED_USER_EMAIL` is used and `email_verified` is present in claims, it must be `true`.
- **No token passthrough:** Bearer tokens are discarded immediately after verification and are never logged or forwarded to daemons.
- **Host header check:** Requests with an unexpected `Host` header are rejected (`421`).
- **Dev bypass guard:** `DEV_DISABLE_AUTH=true` is honored only when `PUBLIC_MCP_URL` is `http://127.0.0.1...` or `http://localhost...` and is silently ignored for any non-local URL.

---

## 2. Hub ↔ Daemons (Southbound WebSocket)

- **Strict bind hard-check:** On startup, the hub rejects `SOUTHBOUND_HOST` values outside Tailscale CGNAT (`100.64.0.0/10`), Tailscale IPv6 (`fd7a:115c:a1e0::/48`), or `127.0.0.1` (for tests). Wildcard binds (`0.0.0.0`, `::`), LAN IPs, and hostnames cause startup to fail.
- **Peer address check:** Incoming WebSocket connections are verified to originate from a tailnet or loopback address.
- **Transport security:** Encryption and device admission are delegated to Tailscale WireGuard (plus optional Tailscale ACLs restricting port `8788` to dev machines).
- **No per-daemon credential:** Daemons do not authenticate to the hub beyond their tailnet address. Any device that can reach `8788` can register a host name, including one already in use (it replaces the existing connection). See [Residual Risks](#6-residual-risks).
- **Schema & size caps:** All wire frames are validated with `zod` and size-capped; RPCs time out at `15 s` and fail fast (`HOST_OFFLINE` / `HOST_DISCONNECTED`) when a host drops.

---

## 3. Hook CLI → Local Daemon

- **Loopback only:** The ingest endpoint binds strictly to `127.0.0.1:${DAEMON_PORT}`.
- **Per-machine ingest token:** On startup, the daemon writes a random token to `~/.periscope/ingest-token` with mode `0600`, and rejects ingest requests missing that token. This prevents other local users on a shared machine from injecting fake session events.
- **Zero interference with the harness:** Hooks never write unexpected stdout (which Claude Code injects into model context), always exit `0`, and abort after `300 ms` if the daemon is down.
- **Session snapshots at rest:** To survive restarts, the daemon writes its session state to `~/.periscope/state/<session>/` (`session.json`, one `run-<id>.json` per run and one `run-<id>.<page>.json` per 200 steps). Only what the daemon already holds is written: redacted before storage and bounded by the storage limits (32 MB per session, 128 MB in total). Directories are `0700` and must be real directories owned by the user (a symlinked state directory is refused); files are `0600`, written atomically (`O_EXCL|O_NOFOLLOW` temp file, then rename). Session ids that are not plain tokens become hashed directory names, so an id cannot escape the state directory. On load, files are validated (zod, schema `version: 2` or `1`; other versions are skipped untouched), every text field is redacted again with the current patterns and re-capped, and sessions whose `cwd` no longer exists are skipped. Snapshots are deleted when a session is evicted (24 h after its last activity), and on load once they are that old.
- **Local review commands (`periscope sessions | view | expand`):** another agent on the same machine reads these snapshots directly, as the invoking user.
  - **Read-only:** nothing in the state directory is ever written, re-permissioned or deleted, even expired or damaged files.
  - **No token, no network:** the commands hold no ingest token and open no connection, so a reviewer agent cannot inject events.
  - **No new access:** the commands give no access beyond what the user's account already has. The snapshots, and the unredacted transcripts they derive from, are readable by any process running as the user.
  - **Same checks as the daemon:** the same zod validation and fresh redaction apply on load, and a symlinked state directory is refused. Ownership is not checked here, because harness sandboxes may remap user ids.
  - **Terminal safety:** agent and tool text is printed with terminal escape sequences removed and other control characters replaced, so viewing a hostile transcript cannot retitle the terminal or write to the clipboard. `--json` escapes them.

---

## 4. Remote Model → Local Workspace (Daemon Sandbox)

All tool execution happens inside the daemon on the dev machine and is scoped to the target session's `cwd`:

### Path Sandbox
- Every file path (`read_file`, `list_files`, `search_code`, `get_git_state`) is resolved via `path.resolve` followed by `fs.realpathSync` and must equal `cwd` or start with `cwd + path.sep`.
- This blocks `../` traversal, prefix-sibling tricks (`/work/proj2` vs `/work/proj`), and symlinks pointing outside the project root.

### Sensitive File Blocklist
Reads and searches refuse files matching:
- `.env` and `.env.*` **except** `.env.example`, `.env.sample`, and `.env.template`
- Private keys and certificates: `*.pem`, `*.key`, `*.p12`, `*id_rsa*`, `*id_ed25519*`
- Credential stores and configs: `.npmrc`, `.netrc`, `.pypirc`, `.pgpass`, `.git/config`, `.git-credentials`, `credentials.json`
- Sensitive directories: `.ssh/`, `.aws/`, `.gnupg/`, `.azure/`, `.kube/`, `.docker/`

Matching is case-insensitive and applies at any depth. In-root symlinks pointing to blocked files are also rejected.

One policy (`isSensitivePath()` in `packages/daemon/src/sandbox.ts`) is applied to every tool: `read_file`, `list_files`, `search_code` (ripgrep pre-excludes the same names; results are filtered again), and `get_git_state`. For git, status entries are dropped when **either** side of a rename is blocked, and the diff is built only from changed paths that pass the policy (listed exactly, without rename pairing). Blocked paths are omitted entirely, including deleted files and the blocked side of a rename; the response only notes how many were omitted. The blocklist matches **names**, not contents: a secret stored under an innocuous name is readable (subject to redaction).

### Unified Secret Redaction
All outbound text — file contents, search matches, git status and diffs, TUI timeline entries, agent narration recovered from transcripts, step inputs/outputs, tool names, subagent names/types/models/messages, compaction triggers, branch/project names, and final responses — passes through `redactSecrets()` before leaving the daemon (and before being stored). Text is redacted before it is truncated, so a secret cut at a length limit cannot survive as an unrecognizable prefix. Redacted patterns include `sk-*`, `ghp_*`, `github_pat_*`, `AIza*`, `AKIA*`/`ASIA*`, `Bearer <token>`, JWTs, PEM private key blocks, and credentialed database URLs.

Redaction is **pattern-based**: it cannot recognize arbitrary secrets such as a plain password in an ordinary config file or a token in an unknown format.

### Images (Opt-In Only)
`read_file` returns PNG/JPEG/GIF/WebP files (magic-byte sniffed, ≤ 2 MB) as MCP image blocks **only** when the daemon is started with `PERISCOPE_ALLOW_IMAGES=1`. It is disabled by default because pixel data cannot be secret-redacted. Path sandbox and blocklist checks still apply.

Images inside recorded tool results (Codex `view_image`, Claude Code `Read`, Anthropic and MCP image blocks) are never stored or sent, whatever this setting: the hook and the daemon replace them with a placeholder such as `[image omitted: image/png, ~120 KB base64]`. Only structured image blocks are replaced; base64 printed by a command is ordinary text output.

### Single Write Channel (`write_feedback`)
- Accepts **no path argument**.
- Always targets `<session.cwd>/<FEEDBACK_FILENAME>` (default `feedback.md`; the name is set in the daemon's local environment, never by the remote side, and must be a plain, non-blocked file name), refuses symlink targets, enforces a `256 KB` cap, and replaces the file atomically via same-directory temp file + `rename`.

### Subprocess & Metadata Restrictions
- **Git:** Runs with external diff, textconv, and fsmonitor disabled so untrusted repo configs cannot execute arbitrary hooks during `get_git_state`.
- **Transcripts:** Async transcript enrichment reads only files under known harness data directories (`.claude`, `.codex`, `.gemini/antigravity*`).
- **Host info (`get_host_info`):** Returns a fixed allowlist of technical fields (OS distro/kernel, arch, time/offset, tz, locale, shell basename, CPU, RAM, deployed release, Node and harness versions). Never returns environment variable dumps, usernames, home directories, network identifiers, or arbitrary command output.

---

## 5. Deliberate Non-Goals as Security Boundaries

- **No `PermissionRequest` forwarding:** Permission prompts stay strictly on the local machine so a compromised or prompt-injected cloud model can never approve local command execution.
- **No remote question answering:** Pending `AskUserQuestion` / `request_user_input_async` / `ask_question` prompts are displayed read-only; only the human answers locally.
- **No Antigravity `PreToolUse` hook:** Because Antigravity has no neutral `PreToolUse` response (`{}` denies, `allow` skips confirmation prompts), Periscope never hooks it and keeps the adapter's fail-safe output at `{"decision":"ask"}`.
- **No direct prompt injection into running agents:** Feedback lands only in `feedback.md` and is picked up when the human chooses.

---

## 6. Residual Risks

These are known limits of the design, not bugs to be fixed silently. Decide whether they are acceptable for your setup.

- **Pattern-based redaction and name-based blocklist.** Secrets that do not match a known token pattern and live in files with ordinary names (for example `config.yaml`, `settings.py`, test fixtures, shell history copied into the repo) can be read by the cloud model. Keep real secrets in blocked files or outside the project.
- **Trusted tailnet.** Any device on your tailnet that can reach the hub's southbound port is trusted: it can register as a host (including under an existing host name), show fabricated sessions to your chat client, and receive tool calls addressed to that host, including `write_feedback` content. Restrict port `8788` to your dev machines with Tailscale ACLs, and keep the tailnet to devices you control.
- **Trusted hub, IdP account, and cloud provider.** The hub sees all redacted session data in plaintext. Anyone who controls the allowlisted IdP account can read sessions and write feedback. Data you let the cloud model read is processed under that provider's terms.
- **Local race window.** Paths are checked with `realpath` before they are opened, so a process with write access to the project could swap in a symlink between check and open. The remote side cannot create files (except the feedback file), so exploiting this requires local write access.
- **Redacted session data on disk.** Snapshots in `~/.periscope/state` hold the same redacted text the hub can see (prompts, tool input/output, narration, final responses) for up to 24 h after a session's last activity. Any process running as your user can read them, as it can the harness transcripts they were derived from (which are unredacted). Redaction is pattern-based (see above), so treat the directory as sensitive.
- **A local reviewer reads another agent's text.** `periscope view`/`expand` print prompts, narration and tool output written by an agent that may have read hostile content (possible prompt injection). The reviewer must treat it as data; the local auditor skill says so, but the reviewing agent's own permission prompts remain the real boundary.
- **Images are never redacted.** With `PERISCOPE_ALLOW_IMAGES=1`, a screenshot or image that shows a secret is sent as-is. The option is off by default.
- **Feedback is model-written input.** `feedback.md` is produced by a cloud model that has read untrusted repository content and agent output (possible prompt injection). Review it before asking your local agent to act on it; the agent's own permission prompts remain your last line of defense.
- **Harness payloads change.** Hook and transcript formats are undocumented in places and can change between harness versions; observability may degrade until adapters are updated. See [`harness-adapters.md`](./harness-adapters.md).
