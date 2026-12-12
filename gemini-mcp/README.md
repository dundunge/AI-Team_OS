# gemini-mcp

通过 Antigravity CLI（`agy -p`）调用 Gemini 的三个 MCP 桥：

| 入口 | 工具 | 用途 |
| --- | --- | --- |
| `server.mjs` | `gemini_*` | 看图评审（图片复制到临时目录，项目不作为 agy 工作区） |
| `audit-server.mjs` | `gemaudit_*` | 只读代码审计（项目快照到临时目录） |
| `image-server.mjs` | `gemimg_*` | 出图（agy 内置生图子代理，图片拷回项目） |

需要先安装并登录 `agy`（路径可用 `AGY_CLI_PATH` 指定）。

## 账号：sub 与 key

- `sub`（默认）：agy 已登录的订阅，不额外花钱。
- `key`：同一个 agy 走 Gemini API key，**会花钱**。代码不内置 key，只从 `GEMINI_BRIDGE_API_KEY` / `GEMINI_API_KEY` 或文件 `GEMINI_API_KEY_FILE`（默认 `~/.config/ai-team/gemini-api-key`，建议 `chmod 600`）读取，不写日志。
- `account: "auto"` 默认**只用 sub**；只有设置 `AGY_KEY_AUTO=1` 才会在 sub 额度用完 / 未登录时自动换 key 重跑。显式传 `account: "key"` 照常可用。
- key 用量按 agy 报的 token 估算记入 `key-ledger.jsonl`（`AGY_KEY_LEDGER` 可改，请勿提交），本月累计到 `AGY_KEY_MONTH_BUDGET_USD`（默认 $5）后不再派给 key。

`agy-key` 脚本：用 key 临时跑一次 agy（不改 settings.json）。`node gemini-mcp/api.mjs --check` 查 key 可用模型（会联网，不生成内容）。

## 测试

全部离线，使用 `test/fake-agy.mjs`，不会读真实 key、不会调用 Google：

```sh
node --test gemini-mcp/test/
```
