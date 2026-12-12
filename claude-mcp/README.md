# claude-mcp

把本机 Claude Code CLI（`claude`）包装成 MCP 后台任务桥接，支持多账号调度（按 7 天额度先重置优先）。

## 快速使用

```zsh
claude mcp add claude-bridge -- node /path/to/claude-mcp/server.mjs
```

常用环境变量（均可选）：

| 变量 | 说明 |
|---|---|
| `CLAUDE_CLI_PATH` | `claude` 可执行文件路径，不设时自动查找常见安装位置 |
| `CLAUDE_ACCOUNTS` | 账号配置目录列表（逗号分隔，别名 `acc1,acc2,...`） |
| `CLAUDE_CASE_DIR` | CASE 账号隔离目录根，用于自动发现账号 |
| `CLAUDE_USAGE_PROBE_SCRIPT` | 可选的 CASE 额度探针脚本路径；不设则跳过探针，仅用流事件与 `.claude.json` 缓存 |
| `CLAUDE_PYTHON_PATH` | 运行探针的 Python，默认 `/usr/bin/python3`；`CLAUDE_USAGE_PROBE=off` 可整体关闭探针 |
| `AI_JOBS_DIR` | 任务目录，默认 `<cwd>/tmp/ai-jobs` |
| `CLAUDE_DEFAULT_MODEL` / `CLAUDE_DEFAULT_EFFORT` | 默认模型 / 推理强度 |

请将账号目录和任务日志留在本机，分享看板截图前检查账号标签和任务内容。

## 离线测试

```zsh
cd claude-mcp/test && node --test
```

测试只用 `test/fake-claude.*` 假命令行，不联网。
