# colab-mcp：用 MCP 管 Google Colab 的 GPU 机器与多模态排队集群

Claude Code、agy（Antigravity）都能调。底层是本机的 `google-colab-cli`（`~/.local/bin/colab`），后台任务层和 codex、grok、claude 桥共用 `../mcp-jobs/jobs.mjs`：一次调用立即拿 `job_id`，MCP 重启、会话断了任务照跑，结果落在 `<项目>/tmp/ai-jobs/colab-*/`，菜单栏和 `watch.mjs` 也能看到。

## 工具

| 工具 | 作用 |
|---|---|
| `colab_start {action, ...}` | 起一个动作，立即返回 `job_id` |
| `colab_wait {job_id}` | 最多等约 4 分钟；没完就返回进度，再调 |
| `colab_result {job_id}` | 不等，直接看结果；不带 id 列最近的任务 |
| `colab_cancel {job_id}` | 取消（杀本地进程；**不会关 Colab 机器**，开着的机器要再调 `stop` / `stop_all` / `*_down`） |
| `colab_run {action, ...}` | start 加一次 4 分钟的 wait，快的动作（`sessions`、`usage`、`*_status`、`*_make_batch`）直接用它 |

所有相对路径按 `cwd` 解析，默认是当前项目根（全局登记带 `AI_BRIDGE_ROOTS=1`，用 MCP roots 找项目）。

---

## 五大动作组总览

| 分组 | 文件 | 模型与能力 | 默认会话名 | 默认显卡 |
|---|---|---|---|---|
| **通用** | `actions/core.mjs` | `sessions`、`usage`、`status`、`new`、`stop`、`stop_all`、`exec`、`upload`、`download`、`ls`、`rm`、`log`、`restart_kernel`、`run` | 必填 | 按参数 |
| **图转3D** | `actions/trellis.mjs` | **TRELLIS**（`microsoft/TRELLIS-image-large`，MIT）：四格裁图 → 1～4 视角图转带贴图 `.glb` + 四向预览总表 | `trellis` | `L4` |
| **生图** | `actions/image.mjs` | **Z-Image-Turbo**（文生图，Apache-2.0，中英文 8 步秒出）+ **Qwen-Image-Edit**（1～3 图指令改图/图生图，Apache-2.0，24G 自动 4bit+offload） | `image` | `L4` |
| **生视频** | `actions/video.mjs` | **MiniMax-H3**（ComfyUI int8 首尾帧生视频 `frames` / 参考图生视频 `ref`）+ **LatentSync 1.6**（视频+配音口型同步） | `video` | `G4`（H3）/ `L4`（口型） |
| **生音频** | `actions/audio.mjs` | **CosyVoice 3**（零样本克隆 & instruct2）+ **VoxCPM 2**（续写克隆 & 情绪括号控制）+ **Qwen3-TTS**（自然语言捏嗓音 VoiceDesign & 零样本克隆） | `audio` | `L4` |

所有排队模型均为**免 HF 门禁权重**（绝不隐式读取本机 HF token）。默认不上传本机 rclone 凭据。仅当显式设置 `COLAB_RCLONE_CONF` 为专用配置文件路径时，整个文件会被上传到 Colab VM。请只给它必要的权限，可用 `COLAB_NO_RCLONE=1` 禁用上传。启用后，开机装环境时优先从 `gdrive:models/` 高速拉取已缓存权重（失败或无 rclone 时自动退回 Hugging Face 下载，并在有 rclone 时自动回存 Drive 供后续机器复用）。

---

## 标准流水线顺序（四大模态通用）

以 `<模态>` 代表 `trellis` / `image` / `video` / `audio`：

1. **本地造件（不开机不花钱）**：`<模态>_make_batch {batch, id, ...}`（可连续调多次往同一 `batch` 塞多件）。
2. **开机预热**：`colab_start {action: "<模态>_up", ...}` → 循环 `colab_wait` 等机器装好环境并拉起常驻工人。
3. **推入队列**：`<模态>_push {batch}`。
4. **立刻挂看门狗（防空转烧钱）**：`<模态>_guard_start {batch}`（交给 macOS `launchd`，即使终端或会话断掉，空闲满 `idleMin=15` 分钟或开机满 `maxHours=4` 小时仍会自动关机）。
5. **查进度**：`<模态>_status {batch}`，看到末行 `排队 0｜在跑 0` 即全部跑完。
6. **拉回结果**：`<模态>_pull {batch}` → 成功件落 `<batch>/out/<id>/`，失败日志落 `<batch>/failed/<id>/`，并自动生成汇总清单 `<batch>/manifest.json` 及预览总表 `<batch>/sheet.png`（3D/生图/生视频）。
7. **安全关机**：`<模态>_down {batch}`（会先自动跑一次 `pull`，确认无误再关机并核对 `colab sessions`）→ `<模态>_guard_stop {batch}` → `sessions` 最终确认无残留会话。

---

## 多机多开（跨模态并存 & 同批次多机分片加速）

Colab Pro+ / Ultra 支持同时开启多台 GPU 机器（默认 `maxMachines: 5`，最高可设 `10`）：

1. **跨模态同时在线**：
   - 四个模态默认会话名互不冲突（`trellis`、`image`、`video`、`audio`），每台机器拥有独立的会话锁 `.colab_<session>.lock` 和独立的 `launchd` 看门狗 `org.ai-team.cq.guard.<session>`，可同时在线并行干活。
2. **同一批次多机分片并行（`machines` / `sessions`）**：
   - 大批量出图、出视频、出配音或转 3D 时，直接传 `machines: 3`（自动命名为 `<session>-1`、`<session>-2`、`<session>-3`）或显式传 `sessions: ["video-a", "video-b"]`：
     - `*_up {machines: 3}`：**并发同时开机**、并发装环境拉权重。
     - `*_push {batch, machines: 3}`：跨多机去重，按引擎亲和度与队列长度**自动均匀分片**并发入队，并把集群列表记入 `<batch>/.sessions.json`。
     - 后续 `*_guard_start {batch}`、`*_status {batch}`、`*_pull {batch}`、`*_down {batch}` 只需传 `{batch}`，会自动识别 `<batch>/.sessions.json` 中的全部机器并发汇总，拉回同一套 `<batch>/out/` 与 `<batch>/sheet.png`。
3. **一键全关兜底**：
   - `colab_run {action: "stop_all", all: true}`（或传 `sessions: [...]`）可并发关掉指定或账号下全部在线会话并核对余额。

---

## 各模态 `make_batch` 常用参数速查

### 1. 生图与改图（`image_make_batch`）
- **文生图（Z-Image-Turbo）**：`{batch, id, prompt, width: 1024, height: 1024, seeds: [1, 2]}`（默认 `imageEngine: "zimage"`，9 步 `cfg=0`）。
- **指令改图（Qwen-Image-Edit）**：`{batch, id, prompt, images: ["原图.png"], seeds: [1, 2]}`（传了 `images` 自动切 `qwen_edit`，支持 1～3 张参考图）。

### 2. 生视频与口型（`video_make_batch`）
- **MiniMax-H3 首(尾)帧生视频**：`{batch, id, videoEngine: "h3", prompt, first: "kf.jpg", last: "可选尾帧.jpg", sec: 5, seeds: [1001, 2002]}`。
- **MiniMax-H3 参考图生视频**：`{batch, id, videoEngine: "h3", prompt, refs: ["r1.jpg", "r2.jpg"], sec: 5}`。
- **LatentSync 1.6 对口型**：`{batch, id, videoEngine: "latentsync", video: "无声或原片.mp4", audio: "配音.wav", seeds: [1247]}`。

### 3. 生音频与克隆（`audio_make_batch`）
- **CosyVoice 3 零样本克隆**：`{batch, id, ttsEngine: "cosyvoice3", text: "台词", refAudio: "干声.wav", refText: "干声原话", seeds: [1007, 2007]}`。
- **VoxCPM 2 续写/情绪引导克隆**：`{batch, id, ttsEngine: "voxcpm2", text: "台词", refAudio: "干声.wav", refText: "干声原话", instruct: "可选表演情绪"}`。
- **Qwen3-TTS 捏嗓音（无参考音）**：`{batch, id, ttsEngine: "qwen3_tts", text: "台词", instruct: "25岁青年男声，低沉磁性，震惊颤抖"}`（若传 `refAudio + refText` 则自动走 Qwen3-TTS Base 克隆）。

---

## 加新动作与离线自测

动作放在 `actions/*.mjs`，启动时自动加载。离线单元测试（不开机、不花钱）：

```bash
cd colab-mcp
AI_JOBS_DIR=/tmp/colab-test/jobs node ../mcp-jobs/call.mjs server.mjs \
  tools/list '{}' \
  colab_run '{"action":"trellis_selftest"}' \
  colab_run '{"action":"pipelines_selftest"}'
```

加了动作后，已打开的 Claude Code、agy 会话需要重开（或重连 MCP）才会加载最新工具定义。
