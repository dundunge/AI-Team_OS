# AI Team

在 **Antigravity、Claude 和 Codex** 里，用同一个本地 MCP 服务分配任务、跟进进度、复核结果。比如让 Claude 实现组件库的深色主题，再交给 Codex 检查键盘导航。两份任务的执行记录和交付结果都能在看板里查看。

[Antigravity](docs/images/agy.png) · [Claude](docs/images/claude.png) · [Codex](docs/images/codex.png) · [独立网页版](docs/images/web.png) · [离线演示](#先试一次离线会议)

## 三个客户端，同一个看板

以下截图保留了各客户端的界面和标志，用户名称、项目、任务和交付内容均使用演示数据。

### Antigravity（AGY）

在 Antigravity 中调用 `open_ai_team_board` 打开 MCP App 侧栏。即使左侧回到欢迎页，右侧仍可查看 Claude 的交付结果和改动记录。

![Antigravity 欢迎页和右侧 AI Team 看板中的深色主题测试结果](docs/images/agy.png)

### Claude

在 Claude 的内置浏览器打开本地看板。左侧新建会话、选择工作环境时，右侧可以查看各模型的任务和交付结果。

![Claude 新会话的环境选择器和右侧 AI Team 网页看板](docs/images/claude.png)

### Codex

在 Codex 的内置浏览器打开同一地址，选中正在运行的只读复核任务，查看进度与工具调用。

![Codex 内的 AI Team 看板展示键盘导航复核任务](docs/images/codex.png)

### 独立网页版

在 macOS 终端进入仓库根目录，使用 zsh 和 Node.js 24 或更高版本运行以下命令。它会在后台启动本地看板，已启动时复用现有服务。

```zsh
node mcp-jobs/board/open.mjs --no-browser
```

在 Claude、Codex 的内置浏览器或普通浏览器中打开 [本地看板](http://127.0.0.1:7312/)。看板会读取本机的任务记录。使用 Antigravity 内嵌侧栏时，通过 MCP 打开看板即可。

![独立网页版按项目和模型筛选任务](docs/images/web.png)

## 先试一次离线会议

在 macOS 终端进入仓库根目录，使用 zsh 和 Node.js 24 或更高版本。演示只用 Node.js 内置模块，数据写到系统临时目录，无需账号或 API 密钥。

```zsh
node meeting-room/scripts/demo.mjs
```

浏览器打开 [本机演示](http://127.0.0.1:4188)，新建会议并输入议题。按 Control+C 结束。正式模式、数据位置和服务商设置见[会议室说明](meeting-room/README.md)。

## 接入自己的 MCP 客户端

1. 选择要使用的模型，安装对应 CLI，并用自己的账号完成授权。各模块相互独立，启动网关无需先配置所有服务。
2. 在仓库根目录运行下面的命令。它按当前 Node.js 和仓库位置生成两份本机配置，遇到已有文件会跳过。第二条只预览 Claude Code 的注册名称。

```zsh
node setup.mjs
node register-global.mjs
```

3. 将 `global-mcp.json` 里的 `ai-team` 条目合并到支持 stdio 的客户端配置中。使用 Claude Code 时，也可运行 `node register-global.mjs --apply` 添加用户级服务。它会调用本机 Claude CLI。请先检查本地配置内容。会议室的独立工具列表在 `meeting-room/bridges-mcp.json`。
4. 在客户端调用 `delegate_task`，先对测试项目执行只读任务。把下面的目录改成实际绝对路径，并选用已配置的席位。拿到 `job_id` 后可用 `task_status` 或 `task_wait` 跟进。

```json
{
  "seat": "codex",
  "mode": "read-only",
  "cwd": "/path/to/project",
  "task": "概括项目的目录结构和测试入口。"
}
```

网关的模型名和账号别名可在本地配置的 `env` 中调整。可用模型取决于 CLI 版本与账号权限。使用 Codex 时可将 `CODEX_ACCOUNTS` 指向已登录的独立配置目录，Claude 可用 `CLAUDE_ACCOUNTS` 指定配置目录。切勿把凭据提交到 Git。

| 模块 | 用途 |
| --- | --- |
| [AI Team 网关](ai-team-mcp/README.md) | 派发任务、跨模型复核、任务看板 |
| [后台任务](mcp-jobs/README.md) | 作业记录、等待、取消和本地网页看板 |
| [Claude](claude-mcp/README.md) · [Codex](codex-mcp/README.md) · [Grok](grok-mcp/README.md) · [DSH](dsh-mcp/README.md) | 各 CLI 的启动参数与账号配置 |
| [Gemini](gemini-mcp/README.md) · [Vertex AI](vertex-mcp/README.md) · [Colab](colab-mcp/README.md) | 可选的模型、媒体与云端任务 |
| [会议室](meeting-room/README.md) | 本机讨论、会议纪要与任务分配 |

## 数据与权限

- 使用真实模型会把任务和相关文件发送给相应服务，可能产生费用。写入模式可以执行命令并修改项目，请只在可信目录中使用。代理默认沿用环境变量。
- 任务输入、模型回复、日志和生成文件可能保存在工作项目的 `tmp/ai-jobs/`。看板可汇总多个本机项目的任务。请勿将看板和会议室暴露到公网。
- 本机配置、账本和会议数据已加入忽略规则。分享源码前请检查 Git 暂存区，使用 Git 归档导出已提交文件，避免打包整个工作目录。
- 变更代码后可在仓库根目录运行离线测试。Colab 的 Python 测试另需 Python 3 和 Pillow，部分 macOS 测试会启动临时 launchd 任务。

```zsh
node --test --test-concurrency=1 test/*.test.mjs */test/*.test.mjs
node ai-team-mcp/ui/build-board.mjs
```

## 许可证

项目原创代码使用 [MIT](LICENSE)。第三方组件声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。模型权重、CLI 与在线服务由各自提供方分发。
