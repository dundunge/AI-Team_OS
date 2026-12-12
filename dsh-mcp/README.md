# dsh-mcp

把源码版 DSH 命令行（DeepSeek 等模型）包装成 MCP 后台任务桥接，支持按 `models/*.yml` 限流回退，以及可选的自动转 Codex。

## 准备

1. 自行检出并构建 DSH 源码（默认位置 `~/dsh`），凭据由 DSH 自己从 `~/.dsh` 读取。
2. 按所需模型配置 DSH 的 headless profile。模型文件中的 `example` 是提供商占位符，需要替换为自己的配置名。
3. 注册 MCP：

```zsh
claude mcp add dsh -- node /path/to/dsh-mcp/server.mjs
```

| 变量 | 默认 | 说明 |
|---|---|---|
| `DSH_ROOT` | `~/dsh` | DSH 源码根目录 |
| `DSH_CLI_PATH` | `$DSH_ROOT/apps/cli/lib/bin.js` | DSH CLI 入口 |
| `DSH_NODE_PATH` | 当前 Node | 运行 DSH 的 Node |
| `DSH_DEFAULT_CWD` | 当前目录 | 默认工作目录 |
| `DSH_MAX_CONCURRENT` | `2` | 并发上限 |
| `DSH_CODEX_MCP_CONFIG` | `<cwd>/.mcp.json` | 自动转 Codex 时启动 Codex 桥接用的配置 |
| `AI_JOBS_DIR` | `<cwd>/tmp/ai-jobs` | 任务目录 |

命令行单跑（不走 MCP、不自动换模型）：

```zsh
dsh-mcp/dsh-headless.sh cn_deepseek-v4.1-flash -- "任务描述"
```

## 离线测试

```zsh
node --test dsh-mcp/test/all.mjs
```

测试使用 `test/fake-*.mjs` 假命令行与假 Codex 桥接，不联网。
