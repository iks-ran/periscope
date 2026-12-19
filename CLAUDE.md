# CLAUDE.md

Guidance for coding agents and contributors working in this repository.

## Commands

- `npm run typecheck`: `tsc -p tsconfig.json` (typecheck only; nothing is emitted).
- `npm test`: run all vitest suites.
  - Single file: `npx vitest run packages/daemon/test/sandbox.test.ts`
  - Single test: `npx vitest run -t "<pattern>"`
- Tests live in `packages/<pkg>/test/*.test.ts` and import sources with `.ts` extensions.
- Packages import each other through workspace subpath exports (e.g. `@periscope/shared/redact`). Add new entry points to the package's `exports` field in `package.json`.

## Runtime & TypeScript Rules

- **Node.js ≥ 22.18** runs `.ts` files directly via native type stripping; there is no build step.
- Code must use erasable TypeScript syntax only (`erasableSyntaxOnly`): no `enum`, `namespace`, or constructor parameter properties.
- Relative imports must include `.ts` extensions.
- Keep `packages/hook` free of `zod` at runtime so hook startup stays fast (~65 ms per `PreToolUse`).

## Layout

- `packages/shared` — wire protocol (`protocol.ts`, zod-validated frames), secret redaction (`redact.ts`) and inline-image omission (`images.ts`, zod-free: the hook loads it).
- `packages/hook` — CLI hook entrypoint and harness adapters (`claude-code`, `codex`, `antigravity`).
- `packages/daemon` — session store with byte limits (snapshotted to `~/.periscope/state` by `persist.ts`), TUI folding, path sandbox, read-only tools + atomic `write_feedback`, transcript enrichment, host info, Tailscale WS client, local audit commands (`local-audit.ts`: `periscope sessions/view/expand`, read-only over the snapshots).
- `packages/hub` — bind-address hard checks, OAuth 2.1 resource server, host registry & RPC router, per-session MCP server (10 tools).
- `packages/cli` — unified `periscope` bin (lazy-imports `hook` / `daemon` / `hub` / `hook-config` / local audit).
- `docs/` — setup (`setup.md`), security (`security.md`), harness payload research (`harness-adapters.md`), SVG visuals (`assets/`).
- `skills/periscope-auditor/SKILL.md` — companion auditor skill for cloud chat assistants; `skills/periscope-local-auditor/SKILL.md` — the same role for a reviewer agent on the same machine (local audit commands).
- `configs/` — example hook JSON shapes (`periscope hook-config <harness>` generates real absolute-path configs).

## Non-Negotiable Security Invariants

Do not weaken any of these, and keep automated test coverage for all of them:

- **Hub bind & auth:** Refuse to start if `SOUTHBOUND_HOST` is not a Tailscale IP (or `127.0.0.1` in tests), or if no user allowlist (`ALLOWED_USER_SUB` / `ALLOWED_USER_EMAIL`) is set. Return `401` + `WWW-Authenticate` for missing/invalid tokens and `403` for valid tokens from non-allowlisted users. Never log or forward bearer tokens. Honor `DEV_DISABLE_AUTH` only for localhost `PUBLIC_MCP_URL`.
- **Daemon sandbox:** Every path goes through `realpath` and must remain inside the session `cwd`. Sensitive files (`.env*` except `.env.example/.sample/.template`, keys/certs, `.npmrc`, `.netrc`, `.git/config`, `.ssh/`, `.aws/`, `.gnupg/`, `.azure/`, `.kube/`, `.docker/`, `.pypirc`, `.git-credentials`, `credentials.json`, `.pgpass`) are blocked. `isSensitivePath()` in `packages/daemon/src/sandbox.ts` is the single policy: every tool (read, list, search, git status/diff) filters through it; never add a parallel exclusion list. All outbound text, including display metadata (tool/subagent names, models, triggers), passes through `redactSecrets()` before truncation.
- **Single write channel:** `write_feedback` takes no path parameter, refuses symlinks, and atomically overwrites one fixed feedback file in the project root (max 256 KB).
- **Local ingest auth:** Daemon writes a `0600` per-machine token to `~/.periscope/ingest-token`; hooks authenticate loopback POSTs with it.

## Key Design Decisions

- **Role split:** Human decides, cloud assistant (or a reviewer agent on the same machine, through the local audit commands) observes/advises, local agent executes. Periscope only carries information. `PermissionRequest` forwarding, remote question answering, live stdout streaming, and hook prompt injection are intentionally out of scope.
- **Live observability rules:** Keep `SessionStatus` as `idle | working | ended` and express live state in optional fields (`activity`, `in_flight`, `compacting`, `subagents`). Never guess that a long-running tool finished via fixed timeouts; report `running`/`unknown` with timestamps until a matching end event, `Stop`, or a new prompt arrives. Handle out-of-order/duplicate events by `use_id`.
- **Session snapshots:** The daemon persists only what its store already holds (redacted, bounded) as versioned files (`version: 2`): `session.json`, one file per run and one per page of 200 steps, rewriting only what changed. Version 1 is still read and is rewritten when the session changes. Change the format only with a new version. A restored running call becomes `unknown` (keeping `since`) rather than being guessed finished.
- **Run pages & storage limits:** `r3.2` is a fixed page (steps 201-400) of run `r3`, never a run of its own; step ids count across the run. Limits are in bytes (`LIMITS` in `session-store.ts`): 32 MB per session, 128 MB in total, 200 runs. Trimming drops large inputs/outputs of the oldest pages first, then whole oldest runs, then the oldest pages of the only run left, never a session's newest page, and views always say what was dropped.
- **Local audit commands:** `periscope sessions/view/expand` read the snapshots straight from disk: no daemon connection and no ingest token (reviewer sandboxes often block loopback, and the token can inject events). They never write, chmod or delete under the state directory, re-redact on load, show live state as written with the snapshot's age (no "finished" guesses), and strip terminal escapes from agent text.
- **Antigravity `PreToolUse`:** Antigravity has no neutral `PreToolUse` output (`{}` denies, `allow` auto-approves). Periscope never hooks it, and the adapter's fail-safe output remains `{"decision":"ask"}`. Live tools and `ask_question` come from transcript polling; subagents fold into the root via `rootConversationId`.
- **Images:** `read_file` returns PNG/JPEG/GIF/WebP (magic-byte sniffed, ≤ 2 MB) only when `PERISCOPE_ALLOW_IMAGES=1` (off by default because image bytes cannot be redacted).
- **Host info:** `get_host_info` returns a fixed allowlist of technical fields only; never dump env vars, usernames, home paths, or network IDs. Binary version probes run at most once per daemon lifetime, never per hook event.
- **Local release deployment:** On dev machines, run the daemon and hooks from `~/.local/share/periscope/current` (installed from a committed ref via `scripts/install-local.sh`), never from a live working tree. The same script (through `scripts/install-agent-tools.sh`) puts a `periscope` wrapper in `~/.local/bin` and links the local auditor skill into each harness found; both follow `current`, and it never replaces files it did not create.
