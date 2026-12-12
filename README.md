# AI Team

**让你已经订阅的 AI 在同一个项目里分工。**

我手上有好几份 AI 订阅。可写代码时，在哪个窗口开了头，就很容易在那个窗口一路做到交付。想让另一家帮我看一眼，得把需求、改动和测试结果搬过去，再把它找到的问题搬回来。

我做 AI Team，就是想省下这段来回传话的工夫。现在，我可以在 **Antigravity、Claude 或 Codex** 里直接这样分工。

> 让 Claude 给组件库加上浅色、深色和跟随系统三种主题，补上测试。等它做完，让 Codex 在同一目录只读复核。特别帮我看一下，按 Esc 关掉菜单后，焦点能回到原来的按钮吗？

AI Team 是运行在本机的 MCP 网关。你在常用的客户端里分配任务，网关调用你已安装并授权的命令行工具（CLI）。打开同一张看板，就能看到谁还在跑、改了哪些文件、复核发现了什么。

[快速开始](#快速开始) · [三个客户端的看板](#三个客户端的看板) · [模型与调度](#模型与调度) · [数据与费用](#数据与费用)

![AI Team 网页看板，Claude 已完成主题切换，Codex 正在复核键盘导航](docs/images/web.png)

## 各开一个窗口不就行了？

当然可以。麻烦在交接。Claude 改的是哪个目录？Codex 该看哪次改动？发现问题后，是只提意见，还是可以顺手修？

拿上面的深色主题来说，接好网关后，可以把下面两段话依次发给客户端。

**第一步，让 Claude 实现。**

> 用 `delegate_task` 派给 `claude`，在当前项目目录用 `workspace-write` 实现主题切换。保留现有组件 API，补上切换和刷新页面后的测试。不要提交。完成后列出实际改动的文件、运行过的测试和结果。

拿到 `job_id` 表示任务已受理。用 `task_status` 查进度，或用 `task_wait` 等待。确认实现成功后，再开始复核。

**第二步，请 Codex 找反例。**

> 用 `delegate_task` 派给 `codex`，把 `mode` 设为 `read-only`，`cwd` 填 Claude 刚才的工作目录，`auditOfJobId` 填第一步的 `job_id`。检查纯键盘操作、关闭菜单后的焦点位置和两套配色的文字对比度。发现问题请给出文件、行号和复现步骤。没法验证的部分单独列出，不改文件。

**任务 ID 关联两次工作，工作目录决定复核方能看到什么。** `auditOfJobId` 让网关检查复核方与实现方是否来自不同模型家族。它不会自动复制前一个会话或冻结代码。若实现用了独立的 Git 工作树，复核也要指向那棵工作树。

### 哪些事可以一起做？

写这份 README 时，我就请 Codex、Claude Opus、Gemini Carbon 和 Grok 围绕同一个问题各写一版。把四个开头放在一起读，可以先挑讲清楚“为什么要做”的开头，再选一份最容易照着操作的安装说明。

选方案、找边界条件、从不同角度审一份改动，都可以这样并行。用网关的 `tasks` 数组一次派发多个独立任务。如果几个模型都要改代码，先划分文件范围，或用 `mode: "worktree"` 隔离改动。

这次写作也用到了网关以外的工具。Carbon 走 Gemini API，Grok 用会议室的文字通道。想了解哪些模型可以直接派单，见[模型与调度](#模型与调度)。

## 快速开始

先选一个你已经在用的 CLI，确认它能独立完成任务。**只接一家就能试跑。** 以下命令在 macOS 终端的 zsh 中执行，工作目录为仓库根目录，需要 Node.js 24 或更高版本。

想先看看多模型讨论的样子？运行 `node meeting-room/scripts/demo.mjs`，打开 [离线会议室](http://127.0.0.1:4188/)。成员和工具均由本机模拟，无需账号或密钥。按 Control+C 停止演示。

### 1. 生成本机配置

```zsh
node setup.mjs
```

脚本生成两份配置，已有文件会跳过。`global-mcp.json` 只包含 `ai-team` 网关，`meeting-room/bridges-mcp.json` 供会议室单独使用。

网关默认查找独立的多账号目录。如果 Claude 和 Codex 各用一个账号，注册前可按下面的示例修改 `global-mcp.json` 中的 `mcpServers.ai-team.env`。保留 `AI_BRIDGE_ROOTS`，按需选择账号设置，把示例路径换成已登录的 Codex 配置目录绝对路径。

```json
{
  "AI_BRIDGE_ROOTS": "1",
  "CLAUDE_ACCOUNTS": "single",
  "CODEX_ACCOUNTS": "/absolute/path/to/.codex"
}
```

### 2. 选一个客户端注册

**Antigravity（AGY）** 在客户端的 MCP 配置中添加名为 `ai-team` 的 stdio 服务，使用生成文件中该条目的 `command`、`args` 和 `env`。支持 MCP App 的界面可以调用 `open_ai_team_board` 打开侧栏。

**Claude Code** 先运行 `node register-global.mjs` 预览服务名。核对配置后，运行下面的命令添加用户级服务。已有同名服务不会被覆盖。

```zsh
node register-global.mjs --apply
```

**Codex** 可以直接用 CLI 注册。下面的命令假设 Claude 使用单账号，Codex 已登录的目录为 `$HOME/.codex`。这条命令直接传入配置，若上一步使用了其他路径，请同步调整 `--env`。

```zsh
codex mcp add ai-team --env AI_BRIDGE_ROOTS=1 --env CLAUDE_ACCOUNTS=single \
  --env "CODEX_ACCOUNTS=$HOME/.codex" -- "$(command -v node)" "$PWD/ai-team-mcp/server.mjs"
```

### 3. 先跑一个只读任务

在客户端的 MCP 工具列表中找到 `delegate_task`，用下面的参数调用。把 `cwd` 改成不含敏感文件的测试项目绝对路径。只接了 Claude 时，把 `seat` 换成 `claude`。

```json
{
  "seat": "codex",
  "mode": "read-only",
  "cwd": "/absolute/path/to/test-project",
  "task": "找出项目的测试入口，给出对应文件和运行命令。不要执行测试或修改文件。"
}
```

把返回的 `job_id` 传给 `task_status`。确认最终回复里的文件和命令属于预期项目，再试上面的写入任务。需要中止时用 `task_cancel`，已写入的文件不会因此自动回滚。

## 三个客户端的看板

截图保留各客户端的原生界面和标志，用户名、项目、任务与交付内容均使用演示数据。

### Antigravity

调用 `open_ai_team_board` 后，在 MCP App 侧栏查看 Claude 的改动和测试结果。

![Antigravity 欢迎页和右侧 AI Team 内嵌看板](docs/images/agy.png)

### Claude

在仓库根目录启动本地网页看板。服务会在后台运行，已启动时复用现有服务。

```zsh
node mcp-jobs/board/open.mjs --no-browser
```

在 Claude 的内置浏览器里打开 [本地看板](http://127.0.0.1:7312/)。左侧新建会话、选择工作环境时，右侧可以继续查看交付结果。

![Claude 新会话的环境选择器和右侧 AI Team 网页看板](docs/images/claude.png)

### Codex

在 Codex 的内置浏览器或普通浏览器中打开[同一地址](http://127.0.0.1:7312/)。选中正在运行的复核任务，查看最近一步操作和执行轨迹。

![Codex 旁的 AI Team 看板展示键盘导航复核进度](docs/images/codex.png)

## 模型与调度

**你或主控会话选择哪一家接单。** `delegate_task` 支持五个席位，分别对应下面的 `seat` 值。

| 席位 | 适合交给它的任务 |
| --- | --- |
| [`claude`](claude-mcp/README.md) | 实现功能、补测试、只读分析 |
| [`codex`](codex-mcp/README.md) | 写代码、复核改动、处理图片任务 |
| `astra` | 复用 Codex 通道，固定只读，适合深入复核 |
| [`grok`](grok-mcp/README.md) | 固定只读，检查边界条件和异常路径 |
| [`dsh`](dsh-mcp/README.md) | 通过 DSH 调用 DeepSeek 等模型，适合整理材料和批量任务 |

如果你为 Claude 或 Codex 配置了多个已授权账号，可以指定账号，也可以用 `account: "auto"` 让网关根据可用状态和并发情况分配。用空参数 `{}` 调用 `task_status`，可查看最近任务和能获取的额度信息。各家额度独立计算，网关不会在某家额度耗尽后自动改派给另一家。

**独立工具按需接入。** [Gemini](gemini-mcp/README.md) 支持看图、审计和生图，[Vertex AI](vertex-mcp/README.md) 支持文本和媒体生成，[Colab](colab-mcp/README.md) 负责云端 GPU 任务。这些桥需要单独配置，不能直接把名字填进 `seat`。

更多用法见 [统一网关](ai-team-mcp/README.md) · [后台任务](mcp-jobs/README.md) · [多模型会议室](meeting-room/README.md)。

## 数据与费用

- 网关在本机运行。真实任务会把提示词和相关内容发送给所选服务。能否使用已有订阅取决于账号、模型权限和授权方式。API、云端计算及第三方服务可能单独计费。
- 打开看板或查询账号状态时可能联网获取用量。可在对应进程的环境中分别设置 `CODEX_WHAM_URL=off` 和 `GROK_BILLING_URL=off` 关闭这两项查询。
- 写入任务可以执行命令和修改文件。只在可信目录中授权。使用 Gemini 审计时请提供干净副本，审计快照不会自动遵守 `.gitignore`。
- 任务输入、回复和日志可能保存在工作项目的 `tmp/ai-jobs/`。请勿公开本机配置、密钥、会议数据和日志，或将看板和会议室暴露到公网。分享源码时建议用 Git 归档导出已提交的文件。

## 开发与许可

在仓库根目录运行离线测试并重新构建看板。Colab 的 Python 测试另需 Python 3 和 Pillow，部分 macOS 测试会启动临时 launchd 任务。

```zsh
node --test --test-concurrency=1 test/*.test.mjs */test/*.test.mjs
node ai-team-mcp/ui/build-board.mjs
```

原创代码使用 [MIT 许可证](LICENSE)。第三方组件见 [许可声明](THIRD_PARTY_NOTICES.md)。模型权重、CLI 与在线服务由各自提供方分发。
