<div align="center">

<img src="./docs/assets/banner.svg" alt="periscope" width="100%" />

<p>
  <a href="./README.md">English</a> · <strong>简体中文</strong>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <a href="#架构">架构</a> ·
  <a href="#harness-支持情况">支持列表</a> ·
  <a href="#安全边界">安全边界</a> ·
  <a href="#快速部署">快速部署</a> ·
  <a href="#配套-skill">配套 Skill</a>
</p>

</div>

---

本地 Coding Agent 写代码很快，但自己审自己不太靠谱。一轮跑完总结写着“测试全过”，翻开日志可能只跑了单个文件，或者上下文压缩（compaction）后悄悄丢了前面的要求；手动复制日志和 diff 贴给网页端大模型又太打断节奏。

**Periscope** 在你的本地机器和云端助手（**Claude.ai**、**ChatGPT**、**Gemini**）之间架了一层只读 MCP 桥，支持 **Claude Code**、**Codex CLI** 和 **Antigravity**。云端模型可以直接看运行时间线、单步输出、`git diff` 和仓库源码；讨论完要怎么改，再由它把结论写进项目根目录唯一的 `feedback.md`。

<table>
  <tr>
    <td width="33%" valign="top">
      <strong>👤 你（拍板）</strong><br /><br />
      定方向、在本地点权限和回答提问，决定什么时候把意见交回给 Agent。
    </td>
    <td width="33%" valign="top">
      <strong>🔭 云端助手（审计）</strong><br /><br />
      翻折叠时间线、展开可疑步骤、核对真实 diff 和周边调用方，对齐后写 <code>feedback.md</code>。
    </td>
    <td width="33%" valign="top">
      <strong>⚙️ 本地 Agent（执行）</strong><br /><br />
      在本机改代码、跑命令。下一轮直接按 <code>feedback.md</code> 执行修改。
    </td>
  </tr>
</table>

> [!NOTE]
> **只读观测接口，外加唯一一个写操作。** 通过远程 MCP 接口，Periscope 不转发权限审批（忽略 `PermissionRequest`）、不远程代答问题、不执行命令、不往运行中的 Agent 注入指令。唯一的写操作是原子覆盖会话项目根目录下的那一个反馈文件（默认 `feedback.md`，可在本机用 `FEEDBACK_FILENAME` 改名）。

## 架构

<p align="center">
  <img src="./docs/assets/architecture.svg" alt="Periscope 架构图" width="100%" />
</p>

| 组件 | 运行位置 | 职责 |
| :--- | :--- | :--- |
| **`periscope hook`** | 开发机（随事件触发） | 把各 Harness 的 stdin JSON 标准化后 POST 到 `127.0.0.1:47891`。不输出多余 stdout（Antigravity 返回其必需的 JSON），永远 exit `0`，`300 ms` 超时即放弃。 |
| **`periscope daemon`** | 开发机（常驻服务） | 每会话保存最多 32 MB 历史（入库脱敏；长 run 按每页 200 步分页：`r3.1`、`r3.2` ……），并快照到 `~/.periscope/state`，重启后不丢失；折叠时间线，按需从本地 transcript 补全字段，并通过 Tailscale 暴露沙箱化的只读工具。 |
| **`periscope hub`** | 常驻 Tailnet 节点 | 双端口隔离：南向 WebSocket（`:8788`）仅绑 Tailscale IP；北向 `/mcp`（`127.0.0.1:8787`）走 `tailscale funnel` + OAuth 2.1。 |
| **`periscope sessions` / `view` / `expand`** | 开发机（按需运行） | 只读的[本机审查](#本机审查同一台机器)：供同一台机器上的另一个 Agent 使用，直接从磁盘读取 daemon 的快照，不连接 daemon，也不需要 token。 |

## Harness 支持情况

三家 Coding Agent 的钩子事件和 transcript 格式差异很大，Periscope 统一映射到同一套时间线与实时状态模型：

| 能力 | Claude Code | Codex CLI | Antigravity (`agy`) |
| :--- | :---: | :---: | :---: |
| **生命周期钩子** | ✅ 原生支持 | ✅ 原生（需 `/hooks` 信任） | ✅ 原生（不挂 `PreToolUse`¹） |
| **运行中工具 (`in_flight`)** | ✅ `PreToolUse` | ✅ `PreToolUse` | ✅ 轮询 transcript |
| **待回答提问** | ✅ `AskUserQuestion` | ✅ `request_user_input_async` | ✅ `ask_question` |
| **上下文压缩 (Compaction)** | ✅ 含原生摘要 | ◐ 仅触发状态（无摘要） | ◐ 完成后记录，含摘要（取自 transcript） |
| **子 Agent 追踪** | ✅ 按 agent 聚合统计 | ◐ 按 `agent_id` 配对 | ✅ 按 `rootConversationId` 归并 |
| **Shell 退出码** | ✅ 原生失败钩子 | ✅ 从 rollout transcript 补齐 | ✅ 从 transcript 补齐 |
| **会话结束** | ✅ `SessionEnd` | ✅ `SessionEnd` | ◐ 空闲淘汰（12h / 24h） |

<sub>¹ Antigravity 的 `PreToolUse` 没有中性放行返回值（`{}` 会直接拒绝，`allow` 会自动跳过确认弹窗），因此 Periscope 从不挂载该钩子，适配器默认兜底返回 `ask`。各家详细实测记录见 [`docs/harness-adapters.md`](./docs/harness-adapters.md)（英文）。</sub>

**验证情况。** 实测过的 Harness：Claude Code、Codex CLI，以及 Antigravity 的 **`agy` CLI**（Antigravity App/IDE 读取同一个钩子文件，但尚未验证）。已知不足：Codex 的非 Shell 工具（MCP、自定义工具）没有失败信号，只有从 transcript 补齐的 Shell 退出码；Codex 子 Agent 的 start/stop 配对已实现并用抓取的真实 payload 核对过，但还没在同一次实测中同时观察到同一个子 Agent 的 start 和 stop。

**云端客户端。** Claude.ai 和 ChatGPT 已端到端验证（OAuth 登录、审计工具、`write_feedback`）。Gemini 在开发期间接入过，并绕开了两处互通问题，但修复后尚未重新完整验证，请视为**实验性**支持；其他 MCP 客户端未测试。Periscope 新增或修改 MCP 工具后，需要在各客户端刷新或重连 connector——仅新开对话往往仍沿用缓存的工具元数据。

## 安全边界

以下每条边界都在代码层强制执行，而不是靠提示词。完整威胁模型与残余风险见 [`docs/security.md`](./docs/security.md)（英文）。

| 边界 | 强制措施 |
| :--- | :--- |
| **公网 → Hub** | 仅通过 `tailscale funnel` 暴露 `127.0.0.1:8787`。用 IdP 的 JWKS 校验 Bearer JWT（`iss`、`aud`、`exp`），再过单用户白名单（缺/错 Token 返 `401`，非白名单返 `403`）。Token 不落日志、不转发。 |
| **Hub ↔ Daemon** | 南向启动时直接拒绝 `0.0.0.0`、`::`、局域网 IP 和主机名，仅允许 Tailscale IP（测试允许 `127.0.0.1`），建连时校验对端地址。 |
| **Hook → Daemon** | 仅走本机回环，用 `0600` 权限的每机独立 Token（`~/.periscope/ingest-token`）鉴权。 |
| **本机审查方 → 快照** | `periscope sessions/view/expand` 只读取 `~/.periscope/state`（读取时重新脱敏），不持有 token，无法注入事件；Agent 文本中的终端转义序列会被去除。 |
| **远端模型 → 磁盘** | 所有路径经 `realpath` 校验锁死在会话 `cwd` 内。屏蔽敏感文件（`.env*` 仅放行 `.env.example/.sample/.template`，拦截私钥/证书、`.npmrc`、`.netrc`、`.git/config`、`.ssh/`、`.aws/` 等），所有工具（包括 git status 和 diff）按文件名统一屏蔽。所有出站文本经过基于模式匹配的密钥脱敏。`write_feedback` 不接路径参数，原子替换那一个配置好的反馈文件。 |

> [!WARNING]
> **这是风险缓解，不是保证。** 脱敏只能识别常见的 Token 格式，黑名单也只按文件名匹配；写在普通文件（比如 `config.yaml`）里的密码或少见格式的 Token 仍可能被云端模型读到。Tailnet 内凡是能访问 Hub 南向端口的设备都被视为可信，请用 Tailscale ACL 加以限制。图片读取（需手动开启）不做任何脱敏。`feedback.md` 是模型写的内容，让 Agent 执行之前请先自己过一遍。

## 快速部署

需要 **Node.js ≥ 22.18**（直接运行 `.ts`，无需编译）、**git** 和 **Tailscale**。[`ripgrep`](https://github.com/BurntSushi/ripgrep)（`rg`）可选。

### 1. 在 Hub 和开发机上安装

```bash
git clone https://github.com/iks-ran/periscope.git periscope && cd periscope
npm install
npm link -w @periscope/cli
npm run typecheck && npm test
```

### 2. 启动 Hub（常驻 Tailnet 机器）

```bash
export SOUTHBOUND_HOST=$(tailscale ip -4)
export PUBLIC_MCP_URL=https://hub.<your-tailnet>.ts.net/mcp
export OAUTH_ISSUER=https://<your-idp-issuer>/
export ALLOWED_USER_SUB=<your-idp-user-id>
periscope hub

# 只暴露北向端口：
tailscale funnel --bg --https=443 http://127.0.0.1:8787
```

### 3. 安装本地发布版并生成钩子（每台开发机）

```bash
scripts/install-local.sh
export HUB_WS_URL=ws://<hub-tailscale-ip>:8788/ws/agent
node ~/.local/share/periscope/current/packages/cli/src/periscope.ts daemon

# 生成带绝对路径的钩子配置（支持 claude-code | codex | antigravity）：
periscope hook-config claude-code \
  --cli ~/.local/share/periscope/current/packages/cli/src/periscope.ts
```

> [!TIP]
> Daemon 和钩子建议指向 `scripts/install-local.sh` 安装的 `~/.local/share/periscope/current`，不要直接跑工作区代码，避免改仓库时把正在跑的 Agent 钩子搞崩。**Logto Cloud / OIDC 配置**、**`systemd` 服务**、**Codex `/hooks` 信任**及全部环境变量见 [`docs/setup.md`](./docs/setup.md)（英文）。

## 配套 Skill

如果不给指引，云端模型经常只看一眼 `final_response` 就直接复述。仓库自带 [`skills/periscope-auditor/SKILL.md`](./skills/periscope-auditor/SKILL.md)，让云端助手做你的独立审查者：

1. 有运行历史的会话：把你的要求、Agent 的叙述、diff、测试步骤和 `final_response` 互相对照；新会话：拿项目文档去核对代码。
2. 先报告实时状态（`in_flight`、待回答提问、compaction、子 Agent），再逐条列出问题和证据，标明已核实还是待验证。
3. 和你对齐后才写文件：`feedback.md` 只写问题、建议和署名，并按目标仓库的工作语言写。

支持 Skill 的客户端直接导入；其他客户端可直接粘贴到 **Claude Projects**、**ChatGPT Custom GPT** 或 **Gemini Gems** 里。

## 本机审查（同一台机器）

同一台机器上的另一个 Agent（比如用 Codex 检查 Claude Code 在同一仓库里做的事）不经过 Hub 也能审查会话：

```bash
periscope sessions                         # 当前目录、所在 git 仓库及其 worktree 的会话
periscope view [<session>] [<run_id>]      # prompt、带叙述的时间线、实时状态、最终回复
periscope expand [<session>] <run_id> <step_id>
```

`scripts/install-local.sh` 会在 `~/.local/bin` 放一个 `periscope` 命令（调用已安装版本的包装脚本），并把 [`periscope-local-auditor`](./skills/periscope-local-auditor/SKILL.md) Skill 链接到本机已安装的 Claude Code、Codex 和 Antigravity 中（`--no-agent-tools` 可跳过这两步）。这些命令直接读取 `~/.periscope/state` 中已脱敏的快照：不连接 daemon，也不需要 ingest token，所以在屏蔽 loopback 的 Harness 沙箱里也能用，而且不改动任何文件。各 Harness 的沙箱说明见 [`docs/setup.md`](./docs/setup.md#6-local-review-same-machine)（英文）。

<details>
<summary><strong>可选：放进项目 <code>CLAUDE.md</code> / <code>AGENTS.md</code> 的 4 行说明</strong></summary>

```markdown
## External Review (`feedback.md`)
When asked to check `feedback.md`, treat it as an independent review from an external auditor.
Weigh each issue and suggestion against the code, and raise disagreements with the user
instead of applying them blindly.
```

</details>

<details>
<summary><strong>MCP 工具一览（<code>/mcp</code> 共 10 个工具）</strong></summary>

| 工具 | 用途 |
| :--- | :--- |
| `list_sessions` | 列出所有在线主机上的会话、`pairing_token`、`session_key` 和实时 `activity` |
| `connect_session` | 按 pairing token 或 `host:session_id` 绑定会话，返回元数据和最新一轮 run |
| `get_run_tui_view` | 返回 prompt、折叠时间线（含 agent 在工具调用之间说的完整原话，显示为 `says:` 行；单次返回超过 32 KB 时较早的会截短）、最终回复、最近 run ID、长 run 的分页（`r3.1`、`r3.2`），以及 `in_flight`、`compacting`、`subagents` |
| `expand_run_step` | 展开单个步骤完整的脱敏参数、输出及其前面的叙述 |
| `list_files` | 查看目录树（自动跳过 `.git`、`node_modules` 和敏感文件） |
| `search_code` | 只读代码搜索（优先 `rg`，无则回退 Node） |
| `read_file` | 按行读取（单次最多 400 行）；`PERISCOPE_ALLOW_IMAGES=1` 时支持图片 |
| `get_git_state` | 返回分支、`HEAD`、`git status --short` 和可选脱敏 `git diff` |
| `get_host_info` | 返回白名单宿主机/运行时信息（OS、内核、架构、时间/时区、locale、shell、CPU、内存、发布版、Node 与 Harness 版本） |
| `write_feedback` | 原子覆盖项目反馈文件（默认 `feedback.md`；唯一写操作） |

</details>

## 文档

| 文档 | 内容 |
| :--- | :--- |
| [`docs/setup.md`](./docs/setup.md) | Hub/Daemon 部署、Logto Cloud 与 OIDC 配置、各 Harness 钩子与完整环境变量（英文） |
| [`docs/security.md`](./docs/security.md) | 威胁模型、网络隔离、路径沙箱、敏感文件黑名单与脱敏机制（英文） |
| [`docs/harness-adapters.md`](./docs/harness-adapters.md) | Claude Code、Codex CLI、Antigravity 钩子与 transcript 实测差异（英文） |
| [`skills/periscope-auditor/SKILL.md`](./skills/periscope-auditor/SKILL.md) | 云端助手配套审计 Skill（英文） |

## 开源协议

[MIT](./LICENSE)
