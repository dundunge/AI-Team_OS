# ai-team-mcp：五席位多模型统一编排网关

供 **Antigravity 2.0 桌面端**（通过 `~/.gemini/config/plugins/ai-team/` 原生插件挂载，含右侧栏实时看板）与 **Claude Code / Codex** 共用的统一 stdio MCP 编排服务。

## 核心工具

| 工具名 | 作用 |
| :--- | :--- |
| `delegate_task` | 单任务或 `tasks: [...]` 批量派单至 `claude`、`codex`、`astra`、`grok`、`dsh`，秒返 `job_id` |
| `task_wait` | 阻塞等待任务完成（`mode: "all" \| "any"`，上限 `150s`，严格低于 AGY 180s MCP 超时线） |
| `task_status` | 查指定任务实时步骤与 `changedFiles`；传 `{}` 时返回全席位多账号 5h/7d 实时额度与最近任务 |
| `task_cancel` | 按进程组干净杀停排队或运行中任务并释放槽位 |
| `open_ai_team_board` | 仅对 UI 宿主（Antigravity 桌面端）暴露：在右侧辅助栏或左侧栏打开多账号额度与任务实时看板 |

## Claude 额度保护、会话续接与对账账本

为确保通过 `ai-team` 调用 Claude 的 5h 额度消耗与 AICall 保持一致（避免跨任务滚雪球跨过 200k 翻倍计价线、高水位并发撞墙白烧及默认 `high` 空转思考）：

- **默认档位与环境清洗**：`claude` 席位默认 `effort` 对齐 AICall 为 `medium`（攻坚时显式传 `effort: "high"`）。`buildClaudeEnv` 在剥离宿主 `CLAUDE*` / `ANTHROPIC_*` / `NODE_OPTIONS` 的同时明确剔除 `ELECTRON_RUN_AS_NODE`。**全部 Claude 账号默认写 `CLAUDE_CODE_ENTRYPOINT=ai-call`**（可通过 `CLAUDE_AI_CALL_ACCOUNTS` 指定逗号分隔子集或设 `off` 关闭）。
- **高水位禁并发防白烧**：当某账号 5h 用量 `>= 70%`（`CLAUDE_HIGH_WATER_5H`）时，该账号并发上限自动从 `2` 收紧为 `1`（自动选号优先分流至低水位健康账号；若手动锁号或其余号均忙则串行排队），防止高水位并跑两单同时撞 `100%` 失败作废。
- **精确对账账本（`claude-usage-ledger.jsonl`）**：每次尝试结束时，同时在任务输出尾部（`[claude-mcp] meter: ...`，看板解析回复时自动剥离）、`lineage.json`（`claudeMeter`）以及 `~/.cache/ai-team-accounts/claude-usage-ledger.jsonl` 记录当次 `entrypoint`、**本轮真实增量 `turnCostUsd`**（续接会话时自动扣除上轮累计 `total_cost_usd`）、精确到 `0.1%` 的 `5h` 前后差值、无并发时的 `pct5hPerUsd`（`%/$1`）及同号并发重叠标记 `overlap=clean|concurrent`。
- **会话续接（默认仅显式 `sessionId` 续接，关闭跨任务目录级无脑热续接）**：
  - **不传 `sessionId`**：默认**直接开干净新会话**（`CLAUDE_AUTO_HOT_RESUME` 默认关闭），避免同一 `cwd` 下无关子任务滚雪球叠成 20 万+ 上下文并粘滞薅干单账号。若显式设 `CLAUDE_AUTO_HOT_RESUME=1` 开启目录级热续接，网关仅在同 `cwd`（`realpath`）、同模型、同 `mode`、55 分钟内且上下文不超过 `80,000` tokens（`CLAUDE_HOT_CACHE_MAX_CONTEXT`，硬封顶 `180,000`，严禁触碰 200k 翻倍线）时自动续接；`freshSession: true` 或 `mode: "worktree"` 始终开新会话。
  - 热续接的这一轮如果还没写任何东西就失败了，该会话标记为不再自动续接：`account: "auto"` 时改新会话重跑一次（不计入换号上限）；手动锁死 `account` 时仅会话本身恢复失败才重跑，遇 `quota` / `capacity` / `auth` 直接返回失败。
  - **传了 `sessionId`，但会话已闲置超过 55 分钟**（最后活跃时间取账号状态记录和 `.jsonl` 修改时间中较晚者）：不再 `--resume`，改开新会话并在任务前附精简交接（最初任务、改过的文件、上一轮结论，脱敏后最多 6000 字）。未手动锁号时可去任意健康账号；`forceResume: true` 仍原样 `--resume`。
  - 没过期的 `sessionId` 照旧续接，运行期间通过 `inUseBy` 令牌 + 工作进程/CLI 进程组存活检测独占该会话。

| 环境变量 | 默认 | 作用 |
| :--- | :--- | :--- |
| `CLAUDE_DEFAULT_EFFORT` | `medium` | Claude 默认推理档位（与 AICall 对齐，难题显式传 `high`） |
| `CLAUDE_AI_CALL_ACCOUNTS` | `all` | 写入 `CLAUDE_CODE_ENTRYPOINT=ai-call` 的账号范围（默认 `all` 全部开启；可传逗号分隔账号名或 `off`） |
| `CLAUDE_HIGH_WATER_5H` | `70` | 5h 用量达到该百分比时，单账号并发上限自动收紧为 `1` |
| `CLAUDE_AUTO_HOT_RESUME` | `0`（关） | 设 `1` 开启同 `cwd` 自动热续接（默认关闭防跨任务滚雪球） |
| `CLAUDE_HOT_CACHE_TTL_MIN` | `55` | 热缓存有效期（分钟），给 1h 缓存留 5 分钟余量 |
| `CLAUDE_HOT_CACHE_MAX_CONTEXT` | `80000` | 自动续接允许的最大上下文 tokens（范围 `20000..180000`，硬锁低于 200k 翻倍线） |
| `CLAUDE_EXPIRED_RESUME` | — | 设 `raw` 时，过期的 `sessionId` 也按原样 `--resume` |

## 看板前端（`ui/`）：AGY 侧边栏 + `http://127.0.0.1:7312/` 网页版同源共用

`board-app.html` 是构建产物，不要手改。源码在 `ui/`：`board.css`、`board.js`、`mcp-ext-apps-sdk.js`（从旧版看板切出的 `@modelcontextprotocol/ext-apps` 打包，挂在 `window.__MCP_EXT_APPS__`）。改完运行：

```zsh
node ai-team-mcp/ui/build-board.mjs
```

构建脚本把三个文件内联成单文件，并做语法检查和外链检查（Antigravity 的 MCP App 默认 CSP 是 `default-src 'none'`，不能引用任何外部脚本或样式）。同一份 `board-app.html` 支持双模自动切换：
- **Antigravity 侧边栏**（`ui://ai-team/board.html`）：走 MCP App `ai_team_app_poll` / `ai_team_app_cancel`；
- **任意浏览器 / Claude Code / Codex / SwiftBar / AICall Preview**（`http://127.0.0.1:7312/`，由 `node mcp-jobs/board/open.mjs` 拉起）：自动切走本地同源 `/api/ai-team/{poll,cancel,reveal-file}`（强制校验 `Host` 与 `x-ai-team-board: 1` 头；旧版极简页保留在 `/legacy`）。
- 顶部额度矩阵同步显示 **Claude 1..3**、**Codex 1..2**、**Grok 4.7**（读取 `~/.grok/auth.json` 查询官方账单接口的 `7d` 实时额度与重置时间，`GROK_BILLING_URL=off` 可关）与 **DSH V4.1**。

## 离线测试

```zsh
node --test ai-team-mcp/test/ai-team.test.mjs
```
