# Harness adapters: research notes (2026-12-03)

Sources: the official Codex hooks docs (https://developers.openai.com/codex/hooks, which redirects to learn.chatgpt.com/docs/hooks), the Antigravity hooks docs (https://antigravity.google/docs/hooks/), https://atamel.dev/posts/2026/07-16_where_agy_hooks/, and the structure (keys/types only) of local transcripts written by the installed codex and agy.

## Claude Code
- Events used: `SessionStart`, `UserPromptSubmit`, `PostToolUse` (`tool_name`, `tool_input`, `tool_response`, `tool_use_id`), `PostToolUseFailure` (`error`), `Stop` (`last_assistant_message`, may be absent), `SessionEnd`.
- Common fields: `session_id`, `cwd`, `transcript_path`, `hook_event_name`.
- **Hook stdout is injected into the model context.** Print nothing, exit 0.
- Transcript fallback for the final response: JSONL lines with `type:"assistant"`; text is in `message.content[].text`.

## Codex CLI
- Config: `~/.codex/hooks.json` or `<repo>/.codex/hooks.json` (or `[hooks]` in config.toml). Same nesting as Claude Code: event → `{matcher, hooks:[{type:"command", command, timeout}]}`.
- **New or changed hooks must be trusted in `/hooks` before they run** (trust is keyed to the hook's hash).
- **Live check (2026-12-03, interactive codex, hooks trusted):** `tool_input` arrives as a JSON-encoded **string** (the daemon decodes it); `tool_response` is a string; `last_assistant_message` is present on Stop; hook commands must use an absolute `node` path (Codex's hook PATH lacks nvm → exit 127). Fixture: `packages/hook/test/fixtures/codex-live.json`.
- Payload fields match Claude Code: `session_id`, `cwd`, `transcript_path`, `hook_event_name`, `turn_id`; `UserPromptSubmit.prompt`; `PostToolUse.tool_name/tool_use_id/tool_input/tool_response`; `Stop.last_assistant_message` (string|null); `SessionEnd.reason`. There's no PostToolUseFailure.
- Stdout: plain text is injected for SessionStart/UserPromptSubmit; Stop needs JSON *if* there is output. Empty stdout + exit 0 = success. SessionEnd timeout defaults to 1 s.
- Transcript ("rollout", explicitly not a stable interface): JSONL `{timestamp, type, payload}`. The assistant text is in `type:"response_item"` with `payload.type:"message"`, `payload.role:"assistant"`, `payload.content[].text`.

## Antigravity (agy: App / IDE / CLI)
- Config: `<workspace>/.agents/hooks.json` or `~/.gemini/config/hooks.json`. Shape: `{ "<hook-name>": { "<Event>": [...] } }`. SessionStart/PreInvocation/PostInvocation/Stop take a handler array directly; Pre/PostToolUse take `[{matcher, hooks:[...]}]`. Handler: `{type:"command", command, timeout(s, default 30)}`.
- Events: SessionStart, PreToolUse, PostToolUse, PreInvocation, PostInvocation, Stop. There's **no session-end event**.
- Payload is camelCase: `conversationId`, `workspacePaths[]`, `transcriptPath`, `cwd` (may be empty), `lastUserInput`, `hookEventName` (**reported missing in practice**, so the adapter takes the event name from argv). PostToolUse: `toolCall{id,name,args}` (may be null), `stepIdx`, `error`. Stop: `terminationReason`, `fullyIdle`, `continuationActive`, `executionNum`.
- Docs say hooks carry no tool output and no final response. **Live check (2026-12-03, agy CLI):** `PostToolUse` *does* include an undocumented `result` string (the tool output), and `hookEventName` *is* present. `stepIdx` equals the transcript `step_index` of the `GENERIC` **result** step. `Stop` → `{"decision":"stop"}` + exit 0 ends the turn normally. The final response still has to come from the transcript (last `PLANNER_RESPONSE` without tool_calls). Fixture: `packages/hook/test/fixtures/antigravity-live.json`.
- Stdout is JSON. PostToolUse → `{}`. Stop requires `decision`: `"continue"` keeps the agent running and any other value allows the stop, so the adapter prints `{"decision":"stop"}`. Exit code semantics are undocumented.
- Transcript: `<app_data>/brain/<conversationId>/.system_generated/logs/transcript.jsonl` (+ `transcript_full.jsonl`, untruncated), where app_data is `~/.gemini/antigravity{,-cli,-ide}`. Lines look like `{step_index, source(USER_EXPLICIT|MODEL|SYSTEM), type, status(DONE|ERROR|RUNNING), created_at, content, ...}`.
  - Types seen: `USER_INPUT`, `PLANNER_RESPONSE` (`tool_calls[{name,args}]`, `content`, `thinking`), `GENERIC` (tool result: `content` text, `error`), `SYSTEM_MESSAGE`.
  - Verified on local data: step_index is contiguous, and a PLANNER_RESPONSE with N tool_calls is followed by exactly N GENERIC results, in order. The final answer is a PLANNER_RESPONSE with content and no tool_calls.
  - Hooks may fire before the transcript is written, so enrichment retries with backoff.

## v2 capture: Claude Code 2.1.335 (2026-12-03, live, raw hook-payload capture)

Event names were first checked in the installed binaries. Claude Code knows PreToolUse, PreCompact, PostCompact, SubagentStart, SubagentStop, Notification, PermissionRequest and an async hook option. Codex 0.173.0's hook-event enum lists PreToolUse, PermissionRequest, PostToolUse, PreCompact, PostCompact, SessionStart, SessionEnd, SubagentStart and SubagentStop.

Claude Code payloads observed:
- **PreToolUse** has the same fields as PostToolUse minus `tool_response`/`duration_ms`. It includes `tool_use_id`, so starts and ends pair by id.
- **Subagents** keep the PARENT `session_id`. Their PreToolUse/PostToolUse(Failure) events add `agent_id` + `agent_type`.
  - SubagentStart fields: `agent_id, agent_type, cwd, prompt_id, session_id, transcript_path`.
  - SubagentStop fields: `agent_id, agent_type, agent_transcript_path, background_tasks, stop_hook_active, …`. No final-message field was observed.
  - Before the fix, subagent tool calls landed in the main timeline (v1 bug). They are now tagged `agent` by the adapter and only tallied by the daemon.
- **Background `Agent` call**: PostToolUse(Agent) fires right away (`tool_response.isAsync`, `status`, `agentId`), BEFORE SubagentStart. The subagent's lifetime is SubagentStart..SubagentStop, not the Agent tool call.
- **AskUserQuestion**:
  - PreToolUse `tool_input.questions[] = {question, header, options[{label, description}], multiSelect}`. It is the only event that has the question while it's pending.
  - PostToolUse adds `answers`, `annotations` (also in `tool_response`).
- **Subagent hand-back / task notifications** reach the parent as UserPromptSubmit, so each one starts a new run whose prompt is the injected `<agent-message …>` text. Not changed yet.

Compaction and Codex (captured after the user ran `/compact` and trusted the Codex hooks):
- **Claude Code PreCompact**: `trigger` ("manual"/"auto"), `custom_instructions`.
- **Claude Code PostCompact**: `trigger`, **`compact_summary`** (native summary text, ~3.6 KB here), so no transcript parsing is needed.
  - Compaction itself runs as an internal subagent: a SubagentStop with `agent_type: ""` and `last_assistant_message` = the summary, with NO SubagentStart.
  - Other internal helpers also emit such SubagentStops. So the subagent overview must key on SubagentStart and ignore unmatched Stops.
- **Claude Code SubagentStop** can carry `last_assistant_message`.
- **Codex** (all payloads have `turn_id` and `model`):
  - PreToolUse: same shape as PostToolUse minus `tool_response`. `tool_use_id` is present (`exec-…` for shell, `call_…` for others). `tool_input` arrived as an object this time.
  - PreCompact/PostCompact: only `trigger`. No summary and no custom instructions.
  - Subagents: tool `collaborationspawn_agent`. Its `tool_input.message` is opaque/encrypted, so the subagent's task text is not readable. `tool_response` = `{"task_name": …}`.
  - SubagentStart: `agent_id`, `agent_type`, `model`.
  - No SubagentStop and no subagent-internal tool events reached the parent session in this capture.
  - Later capture (2026-12-03, interactive Codex): a SubagentStop DID arrive on the parent `session_id`, with `agent_id`, `agent_type: "default"`, `agent_transcript_path`, `model`, `turn_id`, `stop_hook_active` and `last_assistant_message`. Its `agent_id` equals the subagent's own thread id, whose rollout has `parent_thread_id` = the parent session. Adapter + store pair it with SubagentStart by `agent_id` (checked against the raw payload; raw capture deleted afterwards). Not yet seen: SubagentStart and SubagentStop of the same subagent in one live run.
- Sanitized shapes: `packages/hook/test/fixtures/v2-capture.json`.

### Codex shell failures (2026-12-03, live `codex exec`)
- Codex 0.173 has no PostToolUseFailure. PostToolUse(Bash) `tool_response` is the plain output, with no exit code. Without help, a failed command looks like success.
- The rollout transcript has `event_msg` / `item_completed` with `item.type = "CommandExecution"`, `item.id` = the hook's `tool_use_id` (`exec-…`), `status` ("failed"/"completed") and `exit_code`.
- The daemon now fills in `exit_code` + `is_error` from it (`codexExecResult`, with retries). Verified live: `ls /missing` -> `EXIT 2 (…)`, `echo ok` -> `EXIT 0`.
- Non-shell Codex tools (e.g. `exec` JS custom tool calls, MCP) still have no failure signal.

### Codex questions (2026-12-03, live interactive codex)
- Tool `request_user_input_async`. Input: `{questions: [{title, options: ["Label — description", …]}]}` (options are plain strings).
- PreToolUse fires, then PostToolUse right away with output `{"accepted":true}`. The question is still unanswered at that point.
- The human's answer arrives as **UserPromptSubmit** wrapped like this: `<send_user_message_question_reply>[{"answer","question","questionItemId":"[\"request_user_input_async\",\"<call_id>\",0]"}]</send_user_message_question_reply>`.
- The daemon keeps the question pending (`awaiting_reply`) past Stop, until that next prompt. Reply runs get `origin: question_reply`.
- A second, duplicate call in the same turn never got a PostToolUse. It was cleared by the reply prompt (the confirmed end).
- Second live run (after the fix): the question stayed pending across Stop (`awaiting_reply`), and Codex also printed a text fallback ("Please choose one: …") as its final answer. The question UI appeared after the turn ended. This time the human's answer arrived as a PLAIN prompt (`read`) without the reply wrapper. It still cleared the question (any prompt is the confirmed end); only the `question_reply` label is missing.

### Antigravity v2 (2026-12-03, live, agy 1.5.23)

- **PreToolUse has no neutral output.** Tested in scratch workspaces with session-only `--settings` deny rules: `{}` denies every call ("tool call denied by pre-tool hook"); `{"decision":"allow"}` auto-approves (skips ask prompts; a user deny rule still wins); `ask`/`force_ask` add prompts. periscope therefore never hooks agy PreToolUse; the adapter's stdout for it is the fail-safe `{"decision":"ask"}` in case someone hooks it by hand.
- **Running tools come from the transcript.** An entry also ends when its result step is written, so a missing PostToolUse cannot leave it stuck. A `PLANNER_RESPONSE` with N `tool_calls` at step k is followed by exactly N `GENERIC` result steps k+1…k+N; the result step appears only when the call returns (or is backgrounded, `status: RUNNING`). The result step index equals PostToolUse `stepIdx`. The light `transcript.jsonl` stores each arg JSON-encoded (`"\"ls\""`, `"30"`); `transcript_full.jsonl` has real values. The daemon polls the tail while a session is `working` (1 s, backing off to 5 s).
- **Questions**: tool `ask_question`, args `questions: [{question, options: [string], is_multi_select}]`; the answer arrives as the GENERIC result (`A1: …`). Treated like any other pending question.
- **Subagents**: each subagent is its own conversation with `rootConversationId` = the parent's id (no `parentConversationId` in payloads). It fires its own SessionStart / PreInvocation / PostToolUse / PostInvocation / Stop(fullyIdle). The parent's tool is `invoke_subagent`; the child reports back with `send_message`. The parent gets an intermediate `Stop` with `fullyIdle:false` while the child still runs. periscope folds child events into the root session (SessionStart/Stop → subagent start/stop, PostToolUse → subagent tool tally).
- **Compaction**: `/compact` exists only in the interactive TUI (in `-p` it is sent to the model as text); `agy conversations compact` shrinks *idle* conversations on disk. No hook was found. A finished compaction does leave a `CHECKPOINT` row in the transcript, which periscope reports (see the 2026-12-24 check below).

### Narration between tool calls (2026-12-05)
Hooks never carry the text an agent writes between tool calls. The daemon recovers it from the transcript and attaches it to the call that followed it.
- **Claude Code:** `text` blocks between the previous `tool_use` (or the prompt) and the call's `tool_use` (matched by `tool_use_id`). Fetched at PreToolUse, so a running call shows it. Known gap: Claude Code does not write every text block to the transcript, so some narration is never available.
- **Codex:** assistant `message` rows with `phase: "commentary"` (`final_answer` is the turn's answer). A hook shell id (`exec-…`) appears only on its `item_completed` row, written when the command ends, and has no link to the model's `call_…` row; rows are in order, though (commentary → call row → its items), so the text goes to the first command of that call. Non-shell calls match by `call_id`.
- **Antigravity:** visible text comes as separate text-only `PLANNER_RESPONSE` steps mid-turn and, seen since 2026-12-20, as `content` on the `PLANNER_RESPONSE` that carries the `tool_calls`. Both go to that planner's first call (result step k+1), in transcript order. `thinking` is private and not shown. Fetched by the transcript poller for running calls.

### Transcript format check (2026-12-24: Claude Code 2.1.358, Codex 0.180.0, agy 1.6.4)
Structure (types and keys) of the local transcripts, compared with the versions above. Hook payloads were not re-captured.
- **Claude Code:** new `call-started` rows (`toolUseId`, `name`, `input`, since 2.1.352), usually written just before the matching `tool_use` row. The `tool_use`/`text`/`tool_result` rows periscope reads are unchanged.
- **Codex:** new `attached_thread` in the `session_meta` of some forked threads. A thread can continue in a second file, `rollout-<time>-<thread id>_<id>.jsonl`, whose `history_base` points at the earlier file; the hook's `transcript_path` follows it, so exit codes and narration are still recovered. Commands typed by the human (`source: "user_shell"`) have ids without the `exec-` prefix.
- **Antigravity, exit codes:** `GENERIC` rows of finished `run_command` calls have a structured `exit_code` (first seen 2026-12-13). A failed command still has no `error`, neither in the row nor from the hook, so it used to show as `OK`. The daemon now reads the code from the transcript (`agyExecResult`). Gap: a command sent to the background (`status: RUNNING`) has none, and its later exit is not reported.
- **Antigravity, narration:** text beside tool calls (see above).
- **Antigravity, compaction:** an interactive `/compact` is a turn of its own (prompt and `Stop` hooks fire) and writes `USER_INPUT` (`/compact`), sometimes a `SYSTEM_MESSAGE` (background tasks stopped), then a `CHECKPOINT` row (`source: SYSTEM`) whose `content` is the full summary in `transcript_full.jsonl`. Seen twice (2026-12-23 and 24). The daemon turns the row into a `Compact` step (`agyCheckpoints`, from the poller and on Stop). The trigger is `manual` when the turn's prompt is `/compact`, otherwise unknown. Gaps: no live `compacting` state, since the row appears only when the compaction is done; an automatic compaction has not been seen yet, and is assumed to write the same row.
- **Antigravity, final response:** a turn can end without an answer (`/compact` does). The lookup now stops at the turn's `USER_INPUT`; before, such a run showed the previous turn's answer as its own.

### Session lifecycle and versions (2026-12-03)

- **Run end vs. session end.** A run ends on Stop (agy: only `fullyIdle:true`). A session has no native end event in agy (Claude Code and Codex have SessionEnd). Policy for every harness: a session with no activity for 12 h is marked `ended`; it is evicted 24 h after its LAST ACTIVITY (not 24 h after being marked ended).
- **Daemon restart (2026-12-15).** Sessions are snapshotted to `~/.periscope/state` and restored on start, so a restart keeps their runs. A call that was running when the daemon stopped is restored as `unknown` with its original `since` (a Codex async question awaiting the human's reply keeps its state), and a restored compaction is `unknown` too: either may have ended while the daemon was down. Nothing is guessed finished: the next matching end event, Stop, new prompt or session end clears them, or the 12 h stale rule ends the session. Events missed while the daemon was down are not recovered.
- **Harness version.** Session-recorded: Claude Code writes `"version"` on transcript lines; Codex writes `cli_version` in the rollout's first line (`session_meta`). agy records none in payloads or transcripts, so only the installed binary (`agy --version`) is known, labeled as such.
- **agy subagent metadata.** The parent's `invoke_subagent` args carry `Role` (e.g. "File Reader") and `TypeName` (e.g. "research"); its result text says `Created the following subagent:` with the child's `"conversationId"`. The child's `send_message` args are `{Message, Recipient}` with Recipient = the root conversation id. periscope exposes the latest such message as `last message to parent`: content only, not a confirmed final report.
