# grok-mcp

请 Grok 只读审代码的 stdio MCP 服务，写法照 `../gemini-mcp`。命令行参数照 `../meeting-room/src/adapters/grok-cli.mjs` 的 `buildArgs`，只有一处不同：会议室把工具全关了，审代码得能读文件，所以这里只给 `read_file`、`grep`、`list_dir` 三个工具。

- 工具：`grok_run { task, cwd?, model?, effort?, sessionId?, maxTurns?, timeoutMs? }`。默认 `grok-4.7`、high、最多 80 轮；超时默认 60 分钟（只防 CLI 卡死，上限 3 小时）。
- 主要用途：代码是 GPT 写的（`dsh_run` 兜底到 gpt-6.1-sol，或者用了 `/codex:rescue`）时做交叉审计，避免同一家自己审自己。
- 底层：`grok --prompt-file … --output-format json --tools read_file,grep,list_dir --disallowed-tools search_tool,use_tool,Agent --disable-web-search --no-subagents --no-plan --no-auto-update --max-turns N --cwd <cwd> -m <model> --reasoning-effort <effort> --rules <AGENTS.md + 只读说明> [--deny Read(<目录>/**)] [-r <sessionId>]`。
- 环境变量（只对这一次调用生效，不改 `~/.grok/config.toml`）：`GROK_MEMORY=0`、`GROK_WORKFLOWS=0`，另外关掉从 `~/.claude` 兼容读进来的钩子、MCP 和技能（`GROK_CLAUDE_HOOKS_ENABLED`、`GROK_CLAUDE_MCPS_ENABLED`、`GROK_CLAUDE_SKILLS_ENABLED` 都设成 false）。
- 登记时用的环境变量：`GROK_DEFAULT_CWD`（默认工作目录）、`GROK_DENY_READ`（逗号分隔的目录，加上禁止读取的规则；这个项目填的是 `output/`）、`GROK_CLI_PATH`。

## 后台任务

用 `grok_start` 提交，再用 `grok_wait`、`grok_result` 或 `grok_cancel` 跟进。任务记录保存在工作目录下的 `tmp/ai-jobs/`。可通过 `AI_BRIDGE_PROXY` 显式配置代理或指定 `off` 直连。

在 macOS 上用真实路径配置禁读目录。目录名及文件名仍可能可见，请只在允许模型访问的项目里使用。
