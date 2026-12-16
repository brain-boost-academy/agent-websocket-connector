# agent-connector

Daemon that runs next to the user's coding agents (Claude Code via `claude-agent-acp`, `opencode acp`), speaks [ACP](https://agentclientprotocol.com) to them and dials out to one or more **channel gateways** (Telegram today) over WebSocket. The protocol between connector and gateway lives in [`packages/protocol`](packages/protocol/PROTOCOL.md).

```
claude-agent-acp ─┐ stdio ACP                      WSS (outbound only)
opencode acp ─────┤──► agent-connector daemon ───────────────────────► gateway(s)
                  │      ├ SQLite state (bindings, notify outbox, kv)
                  │      └ unix socket (control, 0600) ◄── agent-connector mcp / CLI / hooks
```

## Install

Requirements: Node ≥ 24, a logged-in `claude` CLI (default `~/.local/bin/claude`), optionally `opencode` ≥ 2.

```sh
npm i -g https://github.com/brain-boost-academy/agent-websocket-connector/releases/download/v0.2.0/agent-connector-0.2.0.tgz
agent-connector install-integrations            # Claude Code plugin + opencode plugin
mkdir -p ~/.config/agent-connector && chmod 700 ~/.config/agent-connector
# config.json and the gateway token (both 0600), see below
cp "$(npm root -g)/agent-connector/deploy/agent-connector.service" ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now agent-connector
```

The tgz bundles the protocol package and pins `@agentclientprotocol/claude-agent-acp` exactly; the default `claude` agent runs that pinned entrypoint with the daemon's Node (no global `claude-agent-acp` needed).

## Configuration

`~/.config/agent-connector/config.json` (mode 0600; `AGENT_CONNECTOR_CONFIG` overrides the path). Every key is optional; a missing file means defaults and no gateways.

```json
{
  "cwd": "~/work",
  "uploads_dir": "~/work/uploads",
  "default_agent": "claude",
  "agents": {
    "claude":   { "command": "claude-agent-acp", "env": { "CLAUDE_CODE_EXECUTABLE": "~/.local/bin/claude" } },
    "opencode": { "command": "opencode", "args": ["acp"] }
  },
  "gateways": [
    { "name": "telegram", "url": "wss://gateway.example/v1/connect", "token_file": "~/.config/agent-connector/telegram.token" }
  ],
  "default_channel": "telegram",
  "permission_timeout_s": 1800,
  "session_lifecycle": { "mode": "after_turn", "max_open_sessions": 3, "idle_close_minutes": 30, "busy_hold_minutes": 10 }
}
```

| Key | Default | Notes |
|---|---|---|
| `cwd` | `~/work` | Agents run here; new sessions and `/sessions` use it. Created if missing. |
| `uploads_dir` | `<cwd>/uploads` | Inbound files go to `<uploads_dir>/YYYY-MM-DD/<name>`, never overwritten (`name-1.ext`, `name-2.ext`). |
| `agents` | claude + opencode | If present, replaces the default set; the ids `claude`/`opencode` inherit default command/env/kind. `command: "claude-agent-acp"` = the bundled adapter. Optional `title`, `kind` (`claude` enables transcript checks). |
| `gateways[]` | none | `token_file` holds the connector token issued by the gateway admin (0600). Re-read on every connect. |
| `default_channel` | first gateway | Target of `send_message` without `channel`. |
| `permission_timeout_s` | 1800 | Unanswered permission → `reject_once`. Questions (elicitations) have no timeout. |
| `session_lifecycle.mode` | `after_turn` | `after_turn`: `session/close` after every turn (like cloudcli); `lru`: keep up to `max_open_sessions` per agent, close after `idle_close_minutes`. |

`~` is expanded in paths and agent env values. Other paths: state `~/.local/state/agent-connector/state.db` (`AGENT_CONNECTOR_STATE_DIR`), control socket `$XDG_RUNTIME_DIR/agent-connector.sock` or `<state dir>/agent-connector.sock` (`AGENT_CONNECTOR_SOCKET`), log level `AGENT_CONNECTOR_LOG=debug|info|warn|error`. `agent-connector check-config` prints the effective config.

## Pairing

Pair a channel account (e.g. your Telegram) with this connector:

- in a terminal: `agent-connector pair [--channel telegram]` prints a one-time link (10 min);
- or ask the agent in an interactive session ("подключи телеграм"): it calls the MCP tool `pair_channel`.

`agent-connector channels` shows connection/pairing state, `agent-connector unpair` removes it. The gateway pushes every pairing change (`pairing.changed`).

## Integrations

`agent-connector install-integrations [--claude] [--opencode] [--json] [--dry-run]` (both when no flag). It reads the current state first and writes only what differs:

- **Claude Code** (state from `claude plugin marketplace list --json` / `claude plugin list --json`, every write with `--scope user`):
  - marketplace `agent-connector` missing → `claude plugin marketplace add <pkg>/integrations/claude-plugin`;
  - registered from another directory, a path that no longer exists (e.g. the package moved after a node upgrade under nvm) or a non-directory source → `marketplace remove` + `marketplace add` (Claude Code uninstalls the plugin with the marketplace, so it is installed again);
  - plugin missing → `claude plugin install agent-connector@agent-connector`; installed version ≠ this package's version → `marketplace update` + `plugin update`, then the version is checked again and a mismatch is an error. Plugin changes therefore reach hosts only with a version bump;
  - no `claude` on PATH: without flags the Claude part reports `unchanged` with a warning and opencode is still processed; with `--claude` it is an error;
  - checked against Claude Code 2.1.316; an unexpected `claude plugin … --json` output is an error, not a silent re-registration. After `marketplace add` the list is read again: a marketplace that still does not point at this package is an error. Every `claude` / `opencode` call times out after 120 s.

  The plugin ships
  - MCP server `connector` → `agent-connector mcp` with tools `send_message`, `pair_channel`, `list_channels`;
  - `PreToolUse` hook, matcher `^mcp__plugin_agent-connector_connector__(send_message|list_channels)$` → `agent-connector hook pre-tool-use`: allows the call and adds `caller_session_id`, `caller_cwd`, `caller_agent` to the tool input. `pair_channel` is not auto-allowed (normal permission flow);
  - `SessionEnd` hook → `agent-connector hook session-end` (releases sessions marked as running elsewhere).
- **opencode** (v2 only; on opencode 1.x the installer stops and asks to upgrade, see [migrate-v1](https://opencode.ai/v2/docs/migrate-v1/)):
  - merges `mcp.servers.connector = {type: "local", command: ["agent-connector", "mcp"], environment: {CLAUDE_CODE_SESSION_ID: ""}}` into `~/.config/opencode/opencode.json` (plain JSON only; a `.jsonc`-only config or a v1-style `mcp.<name>` entry makes it stop and leave the file alone). The empty `CLAUDE_CODE_SESSION_ID` stops an opencode service started from a Claude Code shell from passing that Claude session to our MCP server;
  - copies `integrations/opencode/agent-connector.js` to `~/.config/opencode/plugin/`. The v2 plugin hooks `execute.before` for `connector_send_message` / `connector_list_channels` and adds `caller_session_id` (the root session when a subagent calls), `caller_cwd` (the session directory) and `caller_agent: "opencode"`. On `session.execution.succeeded|failed|interrupted` it runs `agent-connector hook session-end`. Its `session.hook("context")` adds the gateway's channel instructions to the system prompt (opencode has no ACP `systemPrompt`): once per turn it asks `agent-connector hook session-instructions`, which answers only while the connector runs a turn of that session, so TUI turns get nothing;
  - "changed" is decided by value: `mcp.servers.connector` is compared with the entry above (key order and formatting do not matter, so a config rewritten by another tool stays `unchanged`) and the plugin file by bytes. `$schema` is added only to a file the installer creates. opencode.json is written atomically next to its real path: a symlink (dotfiles) stays a symlink and the file mode is kept (owner, ACLs and hard links are not);
  - a running opencode service picks up the config and the plugin without a restart;
  - the opencode background service (e.g. a systemd unit) must find `agent-connector` on **its own** PATH. The installer only sees the PATH of the shell it runs in: it warns when the command is missing there, and no warning does not prove the service finds it. To check, open opencode in a project and ask the agent to call `list_channels`; or look in `~/.local/share/opencode/log/` for `mcp connected server=connector`. `opencode mcp list` is not a reliable check on a freshly started service.

`agent-connector uninstall-integrations [--claude] [--opencode] [--json] [--dry-run]` reverses it: `claude plugin uninstall agent-connector@agent-connector` + `claude plugin marketplace remove agent-connector` (user scope; no `claude` on PATH → `unchanged`), removes `mcp.servers.connector` from opencode.json (and `servers` / `mcp` if that left them empty; the file itself stays) and deletes `plugin/agent-connector.js`. An `opencode.jsonc` is never touched. Full rollback: also `systemctl --user disable --now agent-connector`.

Result and exit codes (both commands):

- `--json` prints exactly one line on stdout, only for the selected integrations: `{"claude":"changed"|"unchanged","opencode":"changed"|"unchanged"}`; all messages and warnings go to stderr. Without `--json` stdout gets the messages and `claude: changed` / `opencode: unchanged` lines;
- `unchanged` means the installer ran no writing `claude plugin` command and did not touch its files (opencode.json, `plugin/agent-connector.js`);
- `--dry-run` computes the same result and changes nothing;
- error → exit 1, message on stderr, **no JSON**. It stops at the first error; steps done before it stay done and are not reported, so the next run may say `unchanged` for a change the failed run applied. Unknown option (e.g. `--dryrun`) → exit 2, nothing done.

Ansible (the daemon's node bin dir must be on PATH, e.g. under nvm). Name the integrations explicitly: without flags a `claude` missing from the task's PATH (e.g. the native install in `~/.local/bin`) only gives a warning and `"claude":"unchanged"`, so the play stays green without the plugin; with `--claude` it fails. Hosts without Claude Code get `--opencode` only:

```yaml
- name: agent-connector integrations
  ansible.builtin.command:
    cmd: "agent-connector install-integrations --claude --opencode --json {{ '--dry-run' if ansible_check_mode else '' }}"
  environment:
    PATH: "{{ node_bin_dir }}:{{ ansible_env.HOME }}/.local/bin:{{ ansible_env.PATH }}"
  check_mode: false   # runs in --check too, with --dry-run
  register: r
  changed_when: r.rc == 0 and ((r.stdout | from_json).values() | select('equalto', 'changed') | list | length > 0)
```

## CLI

```
agent-connector daemon | pair | unpair | status | channels [--json] | mcp | hook pre-tool-use|session-end|session-instructions
agent-connector install-integrations|uninstall-integrations [--claude] [--opencode] [--json] [--dry-run] | check-config | --help | --version
```

Control socket (newline-delimited JSON-RPC 2.0, used by CLI/MCP/hooks): `send_message {text?, files?, channel?, caller_session_id?, caller_cwd?, caller_agent?, env_session_id?, env_cwd?}`, `pair_channel {channel?}`, `list_channels`, `unpair {channel?}`, `status`, `session_end {session_id}`, `session_instructions {session_id}` → `{text}` (channel instructions of the turn the connector runs in that session, else `null`). Errors carry `error.data.code` (`not_paired`, `too_large`, `offline`, `file_not_found`, `unknown_channel`, ...).

## What the connector does (gateway-visible behaviour)

- **Handshake**: `hello` (agents with caps from their last `initialize`) → `welcome` → `sync` after every welcome, then resend of unacked durables (`turn.ended`, `permission.request`, `elicitation.request` from memory, except requests already in `sync.pending`; `notify` from the SQLite outbox with its files re-sent as fresh blobs first). Durables are kept until `delivered {id: durableKey}`; a `notify` answered with `error not_paired|too_large|invalid_message` is dropped and logged.
- **Bindings** `(gateway, conversation_id) → (agent_id, session)` persist. `conversation.prompt` without a binding creates a session (default or `agent.select`ed agent, config `cwd`); with `session` (reply) it rebinds the conversation to that session. `prompt.accepted.queued_position` is 0 when the turn starts now, else the queue length. Attachments must be blob ids stored on the same link earlier (each usable once).
- **Turns** are pinned to the conversations bound at start plus the senders of the merged prompts; every gateway with such a conversation gets `turn.started`, `session.update` (ACP as is, `turn_id` set), `turn.ended {text, cost_usd, tool_calls, duration_ms, stop_reason}` or `turn.error`. `steps` = tool calls. Updates outside a turn go to bound conversations without `turn_id` (`available_commands_update` outside a turn is not forwarded).
- **Channel instructions**: `welcome.gateway.agent_instructions` of the link a prompt / `session.new` / `session.attach` came on goes to `session/new` and `session/load` as ACP `systemPrompt` (append) when the agent advertises it; for Claude Code also as `_meta.claudeCode.options.systemPrompt` with `snapshot: false`, so the text is not frozen into the session (a terminal resume does not see it, a terminal session picked up from the channel does). An open session started with other instructions is reloaded, except one that never ran or has background tasks. opencode gets them through its plugin; other agents without `systemPrompt` get nothing (one warning per agent process).
- **Voice**: a prompt with `origin: "voice"` reaches the agent with the suffix `[Голосовое сообщение, автоматическая расшифровка — возможны ошибки распознавания]` after its text.
- **Queue**: prompts arriving during a turn (or while the session is `foreign`) queue FIFO and are merged into one prompt (`\n\n`-joined; channel instructions of the first one). `session.state` is sent on binding/busy/queue/mode/title changes.
- **Permissions** fan out to every bound conversation on every gateway; first `permission.respond` wins, all target gateways get `permission.resolved {by: user|timeout|cancelled, outcome}`. Timeout picks the `reject_once` option. Elicitations (form mode) likewise, no timeout, `elicitation.resolved {by: user|cancelled}`.
- **`session.cancel`** cancels the running turn (pending permission → `cancelled`, pending question → `cancel`) and drops queued prompts; `cancelled: true` if there was a turn or a queue.
- **History** (R4): a session not open in the agent process is opened with `session/load`; replayed updates are swallowed, the last agent message becomes `last_assistant_text`. `session.attach` of a closed session loads it for the preview (and closes it again in `after_turn`). `warning: "active_elsewhere"` when the Claude transcript changed < 60 s ago, not by this connector, and no turn runs here.
- **Lost session** (protocol 1.4.0): when `session/load` of a bound session fails with `resourceNotFound` (for Claude also no transcript, e.g. Claude Code's cleanup deleted it), the connector starts a new session, rebinds the conversations and holds the prompt; `session.lost` asks the user to send it there or cancel. `/stop` or a new prompt drops it. A reply to a message of the lost session goes to the new one. A gateway older than 1.4.0 gets `turn.error` instead.
- **lru mode** (R13): before prompting an open Claude session the transcript mtime+size is compared; a change → close + load.
- **Proactive** (`send_message`): caller = hook fields → `CLAUDE_CODE_SESSION_ID` of the MCP process → none. If the connector runs the caller session, the notify goes to its bound conversations; otherwise to the owner conversation (`pairing.conversation_id`) of the channel, which is rebound to the caller session (`switched: true` when it changed) and the session is `foreign` (prompts queue) until its SessionEnd hook or 15 min without transcript changes. Files: absolute or relative to `caller_cwd`; any file over `limits.max_outbound_file_bytes` → `too_large` before anything is sent. Known-unpaired channel → `not_paired` immediately, nothing queued. Offline gateway → persisted, reported `queued`. Waits ≤ 15 s for `delivered`, then reports `queued`.
- **Agent crash** → `turn.error` for its running turns, pending interactions resolved `cancelled`, restart with backoff (1 s → 60 s); sessions reload on the next prompt; a session created by `session.new` but never prompted is unbound (`session.state` with `session: null`).
- **Link**: ping every 30 s, 2 missed pongs → reconnect; backoff 1 s → 60 s ×2 ±20 %, reset after 60 s connected; close 4401 / HTTP 401 → next attempt ≥ 5 min; 4409 → error log ("another agent-connector uses this token") and normal backoff; 4400 → ≥ 5 min. Invalid inbound frames → `error invalid_message` (with `re` when known), link stays up.

## Troubleshooting

- `agent-connector status` — gateways (`connected`, `last_error`, `next_retry_at`, outbox size), agents (`running`, caps, `last_error`), sessions.
- Logs: `journalctl --user -u agent-connector -f`; `AGENT_CONNECTOR_LOG=debug` includes agent stderr.
- `unauthorized` in status: wrong/revoked token in `token_file`; the daemon retries at most every 5 min (restart the unit after fixing the token to retry now).
- Repeated `CONNECTION REPLACED (4409)`: two connectors use the same token.
- MCP tool says "daemon is not running": the unit is down or `AGENT_CONNECTOR_SOCKET`/`XDG_RUNTIME_DIR` differ between the daemon and the agent.
- Unix socket paths are limited to ~107 bytes; keep `AGENT_CONNECTOR_SOCKET` short.

## Development

```sh
npm ci
npm run typecheck        # protocol + connector (src and tests)
npm test                 # protocol tests + connector unit/integration tests (fake ACP agent, fake gateways)
npm run test:adapters    # opt-in, real claude-agent-acp (and opencode if on PATH); costs a few cents
npm run build            # dist/ (prepack runs it)
```

`test:adapters` is required before bumping the pinned `@agentclientprotocol/claude-agent-acp`. Releases: tag `vX.Y.Z` → `agent-connector-X.Y.Z.tgz`; tag `protocol-vX.Y.Z` → `brain-boost-academy-agent-protocol-X.Y.Z.tgz` (gateway pins `https://github.com/brain-boost-academy/agent-websocket-connector/releases/download/protocol-vX.Y.Z/brain-boost-academy-agent-protocol-X.Y.Z.tgz`).

## Verified (2026-11-01): installer, Claude Code 2.1.316

Throwaway HOME, real `claude` 2.1.316, `node src/cli/main.ts`:
- `claude plugin … --json` shapes: marketplace entry `{name, source: "directory", path, installLocation}`; plugin entry `version` = plugin.json version (`0.2.0`, no suffix); writing commands print `{command, outcome: "ok"|"failed", message, failureCode?}` and exit 1 on failure; `marketplace remove` also uninstalls the plugin; a dead marketplace path is still listed;
- `install-integrations --json` → `{"claude":"changed","opencode":"changed"}`; again → both `unchanged`, mtimes of opencode.json and the plugin unchanged;
- opencode.json rewritten with sorted keys and indent 4 → `unchanged`;
- the package copied elsewhere and run from there → `claude` `changed`, `marketplace list` shows the new path, plugin 0.3.0 installed from it;
- plugin uninstalled by hand → `--dry-run --json` says `changed` and installs nothing;
- `uninstall-integrations --json` → both `changed`, again → both `unchanged`; opencode.json keeps only `$schema`, marketplace list empty.

## Verified (2026-10-19)

**Spike (b), Claude Code 2.1.303 plugin hook** — `claude -p --model haiku --plugin-dir integrations/claude-plugin/plugin` against a stub control socket, asked to call `list_channels`, `send_message` and `Bash echo hi`:
- exact tool names: `mcp__plugin_agent-connector_connector__list_channels`, `mcp__plugin_agent-connector_connector__send_message` (matcher unchanged);
- `PreToolUse` fired exactly twice (our two tools), not for `Bash` or `ToolSearch`; `SessionEnd` fired once with the session id;
- `updatedInput` reached the MCP server: the daemon received `send_message {text, caller_session_id, caller_agent: "claude", caller_cwd}` (low-level MCP `Server`, no schema stripping); our tools ran in `-p` without `--allowedTools` thanks to the hook's `allow`;
- the MCP process also had `CLAUDE_CODE_SESSION_ID` equal to the session id.
- Found and fixed during the spike: socket paths over 108 bytes fail (`EINVAL`); readline re-emitted socket errors crashed the MCP server.

**Spike (c), opencode 1.19.3** (historical: the v1 plugin, replaced by the v2 one above; scratch install, isolated XDG dirs, free default model): MCP tool names `connector_send_message` / `connector_list_channels`; with the plugin mutating `output.args` in place, the daemon received `caller_session_id: "ses_…"`, `caller_cwd`, `caller_agent: "opencode"`; `session.idle` triggered `hook session-end`. (Reassigning `output.args` does not work.) An opencode process started from inside a Claude Code shell inherits `CLAUDE_CODE_SESSION_ID`; the daemon strips it from agent environments and hook fields take precedence.

**opencode 2.0.24 (2026-10-31)**, isolated XDG dirs, free default model, both through the background service and `opencode acp`:
- one plugin instance per directory: `ctx.location.directory` = the session directory = the MCP process cwd;
- `execute.before` mutating `e.input` reaches the MCP server, also through Code Mode (`execute` → nested `connector_send_message`);
- after `install-integrations --opencode`, the log shows `loading plugin …/agent-connector.js` and `mcp connected server=connector`. `send_message` reached a stub control socket as `{text, caller_session_id: "ses_…", caller_cwd, caller_agent: "opencode", env_cwd}` with no `env_session_id`, even though the parent env had `CLAUDE_CODE_SESSION_ID`;
- the turn end (`session.execution.succeeded`) ran `hook session-end {session_id, cwd, agent: "opencode"}`;
- a subagent's call carries the child session id; its record has `parentID`, and the plugin reports the root;
- `session/new` and `session/load` return no `modes`; modes come as a `configOptions` select `{id: "mode", category: "mode"}` (`build`/`plan`), which the connector maps to `session.state.modes` and sets with `session/set_config_option`;
- `session/load` with another cwd fails (`session … does not belong to cwd`).

**`npm run test:adapters`** (claude-agent-acp 0.93.0 through the full connector stack, haiku): caps `load_session/list_sessions/images`; turn with `cost_usd`; ACP sessionId = jsonl name; after_turn reload keeps context with no replayed update reaching the gateway; preview from load; `session/list` sees a `claude -p` session and attach previews it; Bash permission offers `allow_once`/`reject_once`, reject reaches the agent; AskUserQuestion → form with `question_0` + `question_0_custom`, custom answer reaches the agent; `/stop` → `stop_reason: cancelled` < 3 s. opencode 2.0.24 (isolated home, no credentials): caps, turn, modes `build`/`plan` + set_mode across a reload, reload with context, list.

Not verified: opencode permission/elicitation shapes (default config allows tools), exact Claude background-task lifecycle (the adapter reports `async_task_*` only to clients declaring a vendor capability). Instead a tool call with `rawInput.run_in_background: true` holds the session open after the turn until `busy_hold_minutes` without activity; observed in e2e that without this hold a background `sleep 60` was killed by the after-turn close.
