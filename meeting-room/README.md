# 本地多模型会议室

在仓库根目录用 Node.js 24+ 启动。无需安装 npm 依赖。

| 终端命令 | 行为 |
| --- | --- |
| `node meeting-room/scripts/demo.mjs` | 在 4188 端口运行模拟会议，成员和工具均为模拟，数据放在临时目录 |
| `node meeting-room/server.mjs` | 在 4173 端口运行本机服务，使用持久化配置与真实成员 |
| `node --test meeting-room/test/*.test.mjs` | 运行测试 |

打开终端打印的本机地址，在“设置 → 模型”里配置服务商、登录方式与成员，再新建会议。按 Control+C 停止。真实服务可能产生调用费用。

- 服务端可读取 `.env`，变量名参考 [.env.example](.env.example)。面板中保存的值优先。首次启动从 `members.json` 初始化成员。
- 若要让成员执行项目任务，请先在仓库根目录运行 `node setup.mjs`，再检查 `meeting-room/bridges-mcp.json`。工作目录内可能执行命令、写入文件或调用外部服务。
- `data/` 可能包含服务商密钥、登录状态、会议记录和上传资料。请保护好本机文件和备份，不要公开这些目录或将端口转发到公网。
