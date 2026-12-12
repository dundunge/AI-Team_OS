# vertex-mcp

Google Vertex AI 的 MCP 桥（也可命令行调用）：视频（Gemini Omni / Veo 3.1）、出图（Nano Banana）、文本、配音（TTS）、配乐（Lyria）。不装 SDK，用 `gcloud auth print-access-token` 拿令牌直接调 REST。

## 认证与账号

- 不内置任何 key 或项目。默认用 **gcloud 当前登录账号和当前项目**（或环境变量 `VERTEX_PROJECT`）。
- 多账号可选：复制 `accounts.example.json` 为 `accounts.json`（或用 `VERTEX_ACCOUNTS` 指定路径），按标签写 `account` / `project`；`creditUsd` + `creditUntil` 只是本地账本估算的额度上限；`"auto": false` 的号不会被自动选中，必须显式传 `account`。`accounts.json` 请勿提交。
- 费用记在你自己项目的结算账号上，能否用赠金抵扣以 Google Cloud 官方条款为准。

## 花钱保护

- 每次先估价，超过 `maxUsd`（默认 $2）拒发；`tag` + `budgetUsd` 按标签累计限额。
- `dryRun: true` 只报价：image / video / speech / music 不联网；text 会调用免费的 countTokens（需要 gcloud 登录）。
- 账本写在 `ledger.jsonl`（`VERTEX_LEDGER` 可改），请勿提交。

## 用法

```sh
# 只报价，无账号配置也能跑
node vertex-mcp/server.mjs --cli '{"kind":"image","prompt":"一只猫","dryRun":true}' </dev/null
```

MCP 模式直接 `node vertex-mcp/server.mjs`，工具为 `vertex_start / _wait / _result / _cancel / _run`。

常用环境变量：`VERTEX_PROJECT`、`VERTEX_LOCATION`（默认 us-central1）、`VERTEX_ACCOUNTS`、`VERTEX_DEFAULT_ACCOUNT`、`VERTEX_LEDGER`、`GCLOUD_PATH`、`AI_BRIDGE_PROXY`（`off` 直连）。
