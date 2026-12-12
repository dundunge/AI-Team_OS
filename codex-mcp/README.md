# codex-mcp

把一件事（主要是画图）交给本机 Codex CLI 的 stdio MCP 服务，写法同 `../dsh-mcp`。

- 工具：`codex_run { task, cwd, images?, sessionId?, model?, reasoningEffort?, timeoutMs? }`
- 底层：`codex exec --json`（续接时用 `codex exec resume <sessionId>`），workspace-write 沙箱，根目录是 cwd，不弹审批。
- 委派运行里默认关掉 config.toml 中会递归委派或常离线的 MCP（见 `server.mjs`），可用环境变量 `CODEX_DISABLED_MCP` 改。
- 返回：Codex 最后一条回复、本次对话生成的 PNG（`~/.codex/generated_images/<sessionId>/`）、跑过的命令、`sessionId`、token 用量。
- CLI 路径用 `CODEX_CLI_PATH` 指定（默认 macOS ChatGPT.app 里自带的 codex），模型和推理强度默认读 `~/.codex/config.toml`。

## 后台任务

工具：`codex_start` / `codex_wait` / `codex_result` / `codex_cancel`，`codex_run` 只留给短任务（start 加一次最多 4 分钟的 wait）。任务在独立进程里跑，状态和输出落在 `<项目>/tmp/ai-jobs/<job_id>/`（或 `AI_JOBS_DIR`），MCP 服务重启后照样取得回。细节见 `../mcp-jobs/README.md`。

## 多账号调度（`CODEX_ACCOUNTS`，可选）

不设 `CODEX_ACCOUNTS` 时只用默认的 `CODEX_HOME`（`~/.codex`）。

- `CODEX_ACCOUNTS=acc1,acc2,acc3`：每单从 `~/.codex-accN`（各自 `codex login` 过的账号目录）里挑一个跑，`CODEX_HOME` 换成那个目录。也可以写绝对路径，`名字:数字` 给手动优先级。
- 选号顺序（reset_5h_first）：手动优先级 → 5 小时窗口重置早的 → 7 天用量低的 → 编号小的；没开窗或时间未知的排最后。
- 不选：冷却中（429）、凭据失效（401，停 6 小时）、5 小时用量 ≥ `CODEX_AUTOPAUSE_5H`（默认 90）、并发已满（`CODEX_ACCOUNT_MAX_CONCURRENT`，默认 4）。
- 都不能用：`CODEX_ACCOUNTS_FALLBACK=relay`（默认，回退到默认的 `CODEX_HOME`，代码里称为 relay，并发由 `CODEX_MAX_CONCURRENT` 管）、`wait`（排队）、`fail`（直接失败并写明最早恢复时间）。并发满时一律排队。
- 跑到一半撞 429/401：没写过文件就换下一个账号重跑，最多换 2 次；写过文件就判失败，列出账号、文件、恢复时间。
- 带 `sessionId` 的返工固定回原账号；原账号用不了时只等（`relay`/`wait`）或报错（`fail`），不换号。不认识的 sessionId 当作默认 `CODEX_HOME` 的会话。
- 额度数据：每单跑完读该账号 `sessions/**/*.jsonl` 里最后一条 `rate_limits`；过旧时派单前查一次 `CODEX_WHAM_URL`（`off` 可关）。状态在 `<任务目录>/_codex_accounts.json`，带锁更新。状态文件里的用量和冷却可能是旧的；解除本机冷却可删掉该账号的 `cooldownUntil`（和 `modelCooldown`）。
- 回复末尾一行 `[codex-mcp] account: acc2; 5h: 31%→38% (resets 14:00); 7d: 18%→19%`；`result.json` 多一个 `meta`。`codex_result` 不带 job_id 时列出各账号额度。回复会去掉邮箱和令牌形状的串。
- 代码：`accounts.mjs`（排序、过滤、读用量、状态文件），`server.mjs` 的 `executeMulti`。
- 出图报 `fetch failed` 时，若你的网络需要代理：Node 的 fetch 默认不走 `HTTPS_PROXY`，需同时设 `NODE_USE_ENV_PROXY=1`（设了代理变量时 `applyProxyDefaults()` 会自动补上）。

## 中转出图（可选，必须显式配置）

`image-relay-server.mjs`（MCP 名 `codex-image-relay`，工具前缀 `codeximgr`）+ `relay-images.mjs`：把出图交给一个 **OpenAI 兼容** 中转的标准出图接口。

- **没有缺省中转**：`CODEXIMG_RELAY_URL`（如 `https://your-relay.example/v1`）和 `CODEXIMG_RELAY_KEY_FILE`（密钥文件路径）都必须显式设置；任一缺失时直接报错，不发出任何请求。
- 不登记 `.mcp.json`，按需经 `../mcp-jobs/call.mjs` 起。
- 自己一套槽位（`_slots/codeximgr`），默认同时 20 个（`CODEXIMG_RELAY_MAX_CONCURRENT`），与 `codeximg` 互不相干。
- 密钥只从文件读，所有输出过 `scrub` 并去掉密钥原文。模型 `CODEXIMG_RELAY_MODEL`（默认 `gpt-image-2`；调用方传 `gpt-image-*` 时用调用方的）。
- 参数、结果文字跟 `codeximg_start` 一样；有参考图走 `/images/edits`（multipart，每张一个 `image[]`），没有走 `/images/generations`。一件 n 张一个请求，超时 10 分钟（`CODEXIMG_RELAY_TIMEOUT_MS`），不重试。
- 结果的 “Prompt as the image tool saw it (中转原样)” 照写原提示词，结尾行 `[codeximg] backend: relay; model: …`。
- 错误归类同 `imagegen.mjs`：401/403 auth，429 quota，503 / “No available compatible accounts” / 超时 overload，400/404 bad。

## 代理

默认不注入任何代理。已有 `HTTPS_PROXY`/`HTTP_PROXY` 时沿用；`AI_BRIDGE_PROXY=http://host:port` 显式指定，`AI_BRIDGE_PROXY=off` 强制直连。见 `../mcp-jobs/README.md` 的"代理"一节。

## 测试

```bash
node --test codex-mcp/test/   # 全离线：假 codex CLI、假 fetch、临时目录
```
