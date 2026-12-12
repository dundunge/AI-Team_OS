# mcp-jobs：各个 AI 桥共用的后台任务层

`grok-mcp`、`gemini-mcp`、`codex-mcp`、`dsh-mcp` 的 `server.mjs` 都从这里引入 `runBridge`。每个桥只负责两件事：`prepare`（检查参数）和 `execute`（跑 CLI、整理结果）。其余的 MCP 协议、任务、队列和落盘都由 `jobs.mjs` 处理。

## 为什么

2026-10-24 12:35，同时发出两次 `grok_run`，每次约 14 分钟，结果都返回 "[Tool result missing due to internal error]"，结果全丢了。原因是一次工具调用阻塞太久，被 MCP 客户端丢掉了。现在任何一次工具调用最多阻塞约 4 分钟。

## 工具（`<p>` 是 grok / gemini / codex / dsh）

| 工具 | 作用 |
|---|---|
| `<p>_start` | 立即返回 `job_id`。参数和原来的 `<p>_run` 一样，多一个可选的 `idempotencyKey` |
| `<p>_wait { job_id }` 或 `{ job_ids: [...] }` | 最多阻塞 `timeoutSec` 秒（默认 240，上限 280）。完成了就直接返回完整结果；没完成就返回 "Not finished" 和进度，接着再调即可。传 `job_ids` 时，哪个先完成就先返回哪个 |
| `<p>_result { job_id }` | 不等待，直接返回结果或当前状态。不带 `job_id` 时列出最近 12 个任务 |
| `<p>_cancel { job_id }` | 取消排队中或运行中的任务，会把 CLI 整个进程组杀掉 |
| `<p>_run` | 兼容旧写法，等于 start 加一次 4 分钟的 wait。短任务直接拿到结果，长任务返回 `job_id` |

运行中，`_wait` 如果收到 `progressToken`，每 15 秒发一次 `notifications/progress`。进度通知只是附带的，判断任务状态以轮询为准。

## 怎么做到 MCP 服务重启后还能取回

- `_start` 会把 `server.mjs --job-worker <任务目录>` 作为 **detached** 子进程启动，标准输出和错误都写进文件，然后 `unref`。MCP 服务退出（会话断开、重启、被 kill -9）都不影响它。
- 任务根目录在 MCP 服务里解析成绝对路径，再通过 `AI_JOBS_DIR` 交给 worker；worker 一律以"自己任务目录的上一级"为根，不再从 `process.cwd()` 推导。
- worker 在自己的进程里排队、跑 CLI、写结果。CLI 再开一个独立的进程组：先由一个小 `sh` 把"组号 + 启动时间"追加到任务目录的 `cli-groups`，再 `exec` 真正的 CLI，所以 worker 哪怕刚 spawn 完就被杀，这个组也有记录。超时或取消时杀整个进程组。
- 落盘位置：`<AI_JOBS_DIR>/<job_id>/`，默认 `<项目>/tmp/ai-jobs/`：
  - `job.json`：规范化以后的参数
  - `status.json`：状态（queued / running / done / failed / cancelled / lost）、时间、workerPid、进度
  - `stdout.log`、`stderr.log`：CLI 原始输出
  - `worker.log`、`worker.pid`、`worker.json`（pid + 启动时间）、`worker-gate`（worker 启动握手，见下）、`cli-groups`（CLI 进程组）
  - `result.json`：返回给调用方的完整文本
  - `final.md`：模型的最终回复
- 进程身份 = pid + 启动时间（`ps -o lstart`）。pid 还在但启动时间对不上（重启后 pid 被复用），按"已死"处理，也不会给它发信号。
- 如果 worker 进程没了却没写结果（比如机器重启，或者被 kill -9），读状态的时候会标成 `lost`，并停掉它留下的 CLI 进程组：先 TERM，4 秒内没清空就 KILL。标成 lost 之后 10 分钟内，每次读状态还会再查一遍 `cli-groups`，晚登记的组也会被杀。
- 任务已经发布、但 MCP 服务在启动 worker 之前就死了（状态里没有任何 pid），30 秒后（`AI_JOBS_SPAWN_GRACE_MS`）判 `lost`，不会挡住后面的队列。判之前和 worker 抢同一个 `worker-gate` 文件（原子 `link`，只能建一次）：worker 一启动、写任何东西之前先建它；读者过了宽限期还没看到 pid，也去建它。worker 先建到，读者就按这个 worker 的 pid 和启动时间判断它活没活；读者先建到，晚来的 worker 看到后直接退出，不跑 CLI。所以启动慢的 worker 不会被误判成 lost 又接着跑。worker 启动失败（spawn `error`）直接判 `failed`。对这种还没有 worker 的任务调 `_cancel`，当场标成 `cancelled`。
- 取消：worker 先 TERM 所有 CLI 进程组，等它们清空（最多 4 秒），再 KILL 并等清空（最多 3 秒），之后才写 `cancelled`、释放并发槽。进程组包括 `cli-groups` 里记录过的，以及 worker 自己 spawn 出来、还没退出的每个 wrapper（它的 pid 就是组号，还没来得及登记也能杀到，`exec` 不到 CLI）。KILL 之后还有组活着，就不写 cancelled、不放槽，状态里写 `cancelling`，每 2 秒再 KILL 一次，直到清空。DSH 的模型回退循环在取消后不会再启动下一个模型。
- 桥自己的超时（grok、codex、gemini、dsh）：TERM 整组，5 秒后 KILL，再过 5 秒还等不到 CLI 的管道关闭（有进程脱离了进程组还占着管道），就不再等，直接按超时返回。
- 结束超过 14 天的任务会在服务启动时自动清掉。

## 并发和幂等

- 每个桥的并发槽是 `_slots/<p>/<n>` 锁文件，里面记着持有者的 pid、启动时间和一个随机 token。锁文件先写完整的临时文件再 `link` 过去，所以不会出现空文件或半截 JSON；旧代码留下的、读不出来的锁文件超过 10 秒就当垃圾回收。释放时只删 token 是自己的锁。持有者死了，要回收这把锁，得先抢到针对这个 token 的 `.reclaim-*` 认领文件，抢到后再读一遍，token 没变才删，所以两个回收者不会删掉对方刚建的新锁。排队的 worker 按 job_id（也就是创建时间）先来先得。
- 默认上限：grok 1，gemini、codex、dsh 各 2。可以用 `GROK_MAX_CONCURRENT`、`GEMINI_MAX_CONCURRENT`、`CODEX_MAX_CONCURRENT`、`DSH_MAX_CONCURRENT` 改。
- `idempotencyKey`：`_keys/<p>-<sha256 前 24 位>.json` 记录 key 对应哪个任务。同一个 key 再 start 时，返回已有的任务；如果那个任务是 failed、cancelled 或 lost，就重开一个。key 文件和槽锁用同一套锁文件：先建好任务目录和状态，再用 `link` 原子地占 key，占到了才启动 worker；两个 MCP 进程同时用同一个 key 时，输的一方删掉自己没启动的任务，返回赢家的 job_id。MCP 服务启动时清理"指向已删除任务"的 key，也走同一套认领协议：别的服务刚把这个 key 换成新任务，token 已经变了，就不删。

## 全局登记

桥已登记成 Claude Code 的用户级 MCP，任何项目打开就能用，不用再在项目里写 `.mcp.json`，也不用告诉 Claude 桥在哪。

- 原稿是仓库根目录的 `global-mcp.json`（七个：`dsh`、`codex`、`codex-image`、`grok`、`gemini`、`gemini-audit`、`gemini-image`）。改完跑 `node register-global.mjs` 写进 `~/.claude.json`；`--remove` 全部撤掉。
- 项目自己的 `.mcp.json` 里有同名的桥时，那个项目用它自己的。
- 全局登记没法写死项目目录，启动目录也不可靠：桌面版有时先在 `~/.claude/spares/…` 里起会话再切到项目。所以登记里带 `AI_BRIDGE_ROOTS=1`，这时 `runBridge` 先跑一个前置进程（`jobs.mjs` 的 `runFront`）：握手和列工具自己答，不建任何目录；第一次调工具时用 MCP 的 `roots/list` 向 Claude 要项目目录，在那个目录里起真正的服务，之后只转发。Claude 不回（等 5 秒）或不支持 roots 时用启动目录。给了 `AI_JOBS_DIR` 或没开这个开关时完全照旧。
- 结果：任务目录还是 `<项目>/tmp/ai-jobs`，各桥的默认 `cwd` 是当前项目；只连上没调过工具的项目里不会出现 `tmp/ai-jobs`。
- dsh 转 Codex 时原来读项目 `.mcp.json` 的 `codex` 段，全局登记下改读 `global-mcp.json`（登记里的 `DSH_CODEX_MCP_CONFIG`）。
- 全局登记没有带 `GROK_DENY_READ`（它是按项目配的）；哪个项目要拦目录，就在那个项目的 `.mcp.json` 里单独登记 grok。
- 验证过：`claude -p` 在别的目录里调全局桥，任务目录落在那个目录；故意让桥从另一个目录启动，仍然落在项目目录（靠 roots）。测试 `test/front.test.mjs` 4 条。没在桌面版"预热后切项目"的真实场景里观察过。

## 看进度（只读，不碰任务）

任务不再按前缀清单认，凡是名字像 `<前缀>-YYYYMMDD-HHMMSS-<6 位十六进制>` 的任务目录都算（`job-roots.mjs`）。找任务目录（三处取并集）和解析 `stdout.log` 的步骤（`job-steps.mjs`）由看板、菜单栏、`watch.mjs` 共用一份：认 dsh、codex、claude、grok 的 JSON 输出，agy（gemini 三件套）的 `step_update` 事件，colab 的纯文本进度。vertex、codeximg 不输出逐步过程，只能看状态说明和结果。

都读 `<jobsRoot>`（默认项目的 `tmp/ai-jobs`）里每个任务的 `status.json`、`job.json`、`stdout.log`。单号和"任务内容"一句话是从派单原文猜的（`job-cards.mjs`），派单原文里点名单号最准。卡片标题是"单号 · agent · 模型 · 状态"，模型也由 `job-cards.mjs` 的 `modelOf` 读：dsh 依次看 `final.md` 结尾 `[dsh-mcp] model:` 行、`lineage.json` 最后一次 attempt、`status.json` 的 `progress.note`（回退换模型时显示最后实际用的）、派单 `args.model`；codex 只看派单 `args.model`；grok 看 `final.md` 的 `model:` 行、再看 `args.model`；claude 看 `result.json` `meta.wireModel`、再看 `args.model`、默认 `claude-opus-5-5`；都查不到显示"默认"，不猜。

- **任务看板（主要用这个）**：`board/`，样子仿 t3code（`github.com/pingdotgg/t3code`，MIT；只借了配色、布局和时间线的样式，代码是自己写的，不依赖它）。左边按项目列出所有任务目录里的全部任务（能搜、能只看进行中或失败），右边是任务的每一步：派单内容像用户消息靠右，模型说的话照常显示，连着的工具调用收成一组（超过 8 步只露最后 8 步），最后是结果（markdown 排版，结果里点名的图片、视频、音频直接显示）。在跑的任务每秒取一次新步骤、自动跟到最新一步；已结束的也能回看。
  - 打开：菜单栏点"打开任务看板"，或 `node board/open.mjs`（没在跑就先在后台起 `board/server.mjs`，日志 `~/Library/Logs/ai-jobs-board.log`，再用默认浏览器打开 `http://127.0.0.1:7312`）。直接起：`node board/server.mjs [--port 7312] [--root <任务目录>]… [--no-discover]`。演示（造两个假任务一步步写，不碰真实任务）：`node board/demo.mjs --port 7313`。
  - 只读。只听 127.0.0.1，Host 不是本机就拒；文件只给"这个任务的结果里点名的媒体文件"；"在访达中打开"要带自定义请求头，别的网站跨域发不过来。派单参数里的账号对象（vertex 的 `acc`，有邮箱）不显示。
  - 第一次打开一个任务时 `stdout.log` 最多从结尾往前读 4 MB，更早的不显示。
  - 测试：`test/board.test.mjs` 11 条（全离线，临时目录里造假任务）。
- **菜单栏（平时用）**：`swiftbar/ai-jobs.5s.mjs`，由 SwiftBar（`/Applications/SwiftBar.app`，插件目录就是 `swiftbar/`）每 5 秒跑一次。标题显示在跑的个数，超过 10 分钟没动静标 ⚠；任务结束用 `osascript` 弹系统通知（上次状态记在 `~/Library/Caches/ai-jobs-bar/seen.json`）。点进行中的卡片会打开"终端"跑 `watch.mjs <job_id>`，点已结束的卡片在访达里打开任务目录；最上面一项"打开任务看板"打开上面的网页。全局扫：任务目录来自三处取并集——桥启动时登记到 `~/Library/Caches/ai-jobs-bar/roots.json` 的 jobsRoot（`jobs.mjs` 的 `runBridge`，临时目录不登记）、`~/.claude.json` 里各项目下存在的 `tmp/ai-jobs`、环境变量 `AI_JOBS_DIR`；有多个项目的任务时卡片前标 `[项目名]`。
- **终端逐步看**：`node watch.mjs [--jobs-dir …] [--all] [--from-start] [job_id 片段]`，每步一行。
- **网页（旧版，备用）**：`node dashboard.mjs --port 7311`，只看一个目录、只有卡片，被上面的任务看板取代。
- Grok 桥用的是 `--output-format json`，跑完前没有中间步骤可看（CLI 支持 `streaming-json`，暂未切换）。
- 任务登记在别的 `AI_JOBS_DIR`（比如测试用的 `/tmp/...`）就看不到。

## 设计参考（只借思路，没有抄代码）

- benzkittisak/claude-codex-mcp（无许可证）：start、wait、await-any，串行队列，任务持久化（它用 SQLite，这里用 JSON 文件，不加依赖）。
- Rakeen70210/peer-agents-mcp（无许可证）：Grok 和 Antigravity 的后台任务按 id 轮询。
- maikunari/grok-mcp（MIT）：后台模式加一个 result 工具。

## 测试工具

- `call.mjs <server.mjs> <tool> '<json>' [...]`：用 stdio 起一个服务，按顺序调用，打印结果。
- `smoke-wait-loop.sh <server.mjs> <prefix> '<start json>'`：start 以后，每一轮 wait 都换一个新的服务进程，相当于每轮重启一次，直到任务完成。
- `stub-grok.sh`：假的 grok CLI，按提示里的 `sleep=N` 睡 N 秒，用 `GROK_CLI_PATH` 指过去。
- `node --test mcp-jobs/test/`（在仓库根目录跑）：入口 `test/jobs.test.mjs`（`test/package.json` 让目录指向它），跑 `fi-tests.mjs after`，再用小桥 `test/grace-bridge.mjs` 测取消收尾钩子 `cancelGraceMs`。
- **取消收尾钩子 `cancelGraceMs`（可选）**：取消时先停 CLI 进程组，再给 `execute()` 最多这么久收尾，它返回的结果写成 `result.json`、`final.md`，状态仍是 `cancelled`。只有 dsh 设了（8 秒）；codex、grok 没设，取消后照旧立刻退出、不写结果。
- `test/fi-tests.mjs <before|pref234|after> [用例...]`：P1 修复和复审 F2/F3/F4 修复的故障注入验收（假 CLI，不调真实模型），结果写到 `/tmp/p1fix-fi/<impl>/results.txt`。退出码：全 OK 为 0，有 BUG 为 1，有 ERROR（含注入没命中）为 2。`test/fi-hook.mjs` 是通过 `NODE_OPTIONS=--import` 注入的故障钩子（在 fs / child_process 调用前后 kill 自己、暂停，或者停在同步屏障 gate 上等测试放行；每次命中都记日志，测试会检查注入真的发生了），`test/fake-cli.mjs` 是各种不听话的假 CLI，`test/slot-race.mjs` 测槽锁回收竞态。

## 代理

- codex、codex-image、grok、gemini 启动时都调 `mcp-jobs/proxy.mjs` 的 `applyProxyDefaults()`。**默认不注入任何代理**：环境里没有代理变量、也没设 `AI_BRIDGE_PROXY` 时，环境原样不动（直连）。
- 已有 `HTTPS_PROXY`/`HTTP_PROXY`（大小写皆可）时沿用它，补齐其余三个变量、`NO_PROXY=localhost,127.0.0.1,::1,.local`（已有则不动）和 `NODE_USE_ENV_PROXY=1`（让 Node 的 fetch 也走代理）。任务进程和各家 CLI 继承这份环境。
- `AI_BRIDGE_PROXY=http://host:port` 显式指定（盖过继承来的），`AI_BRIDGE_PROXY=off` 清掉所有代理变量直连。
- dsh 和中转出图（`codex-image-relay`）不调它。
- 测试：`node --test mcp-jobs/test/proxy.test.mjs`（全离线）。
