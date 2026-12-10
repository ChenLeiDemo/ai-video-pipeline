# comfyui-drama-pipeline

用本地 ComfyUI 的 **REST API** 把 AI 短剧从设定文档跑到可审片成片：资产定妆照（MOSS 文生图）→ 关键帧母图（Qwen 多图编辑）→ 分镜视频（MiniMax H3 默认 0.7MP 一采 + RTX VSR 2× 直出，≤8s；长镜头备选二采）→ 提交校验 → 批量执行 → 总装（画幅/底噪/响度/EDL）。

面向 agent 自动化，不依赖手动点画布。

## 能力

- **纯 API**：只提交 API 格式图；画布 JSON 提交会 500。
- **五个模板**：`templates/` 里主用与 A/B 对照 API 图，每步只改 4–6 个字段。
- **两道门禁**：`check_graph` 提交前拦占位符/缺图/参考图数不符/帧数不符/缺分块/种子与 latent 规格不符；`verify_output` 事后验帧数、时长、分辨率、音轨。
- **可批量**：`batch.mjs` 使用外部 plan 跑整批，支持 `--plates-only` 先图后片停机验收、`--stop-after-plate` 逐段停机续跑、`--seed` 整批覆盖种子（优先级：`--seed` > 作业 `seed` > 计划 `defaultSeed` > 召回 > 剧名哈希 > 常量兜底并日志明示）、`--crop-face` 46% 头像裁切、`--qwen-template bfs` 旧版回退、`t2i` / `image`（含 `@tail` 借尾帧）/ `video` / `tail`，断点续跑、逐镜校验。
- **可总装**：`assemble.mjs` 按 plan 拼片，统一画幅、`trimHead`/`trimTail`、淡入淡出、底噪、响度归一、封装 `mov_text` / `--burn-srt` 字幕、输出 CMX3600 EDL。
- **可体检**：`doctor.mjs` 一条命令查 Node / ffmpeg / 节点类 / 模型。
- **实测**：RTX 5060 Laptop 8GB / ComfyUI 0.46.x；Moody Moss 1080p（`1920×1088` 两采）= 65s（热）/ 70s（冷），Qwen 四图 1376×768 = 188s（历史规格实测），Qwen 现行统一横屏 `1920×1088` 五参考图生成 255.6s、显存峰值 7376MiB 无 OOM（2026-12-10 复测），H3 0.7MP 一采 192 帧（8s）= 586s，H3 二采 243 帧 = 682s，无 OOM。

## 要求

- ComfyUI 0.46.x，Node ≥ 18。
- 节点包与模型清单：`reference/requirements.json`（`doctor` 读它），安装步骤见 `INSTALL.md`。
- ffmpeg：用 ComfyUI venv 里 `imageio_ffmpeg` 自带二进制（系统 PATH 通常没有）。

## 安装

```bash
# 1. 安装 ComfyUI 节点包与模型（见 INSTALL.md）
# 2. 体检
node scripts/doctor.mjs
# 3. 自检：应失败并提示占位符未填
node scripts/check_graph.mjs templates/h3_pass1.json
```

## 快速开始（四条产线）

```bash
# A. 资产定妆照（Moody Moss V5 Spectrum 1080p 文生图）
cp templates/moss_t2i.json ch01.json      # 改 627.text / 649.seed / 698.width,height（基础尺寸×1.5）/ 732.filename_prefix
node scripts/check_graph.mjs ch01.json
node scripts/comfy_run.mjs ch01.json --timeout 300

# B. 关键帧母图（Qwen 多图编辑）
cp templates/qwen_edit.json kf.json       # 改 83.value / 54,127,129,141.image / 125.image_0N / 67.noise_seed
node scripts/check_graph.mjs kf.json --images 4
node scripts/comfy_run.mjs kf.json --timeout 600

# C. 分镜视频（H3 默认 0.7MP 一采 + RTX VSR 2× 直出，≤8s / 192 帧）
cp templates/h3_pass1.json shot.json       # 改 9.prompt / 67.value / 15.seed / 57,206,209.image / 116.filename_prefix
node scripts/check_graph.mjs shot.json --pictures 3 --frames 192
node scripts/comfy_run.mjs shot.json --timeout 900
node scripts/verify_output.mjs out.mp4 --frames 192 --audio --width 1280 --height 2304

# D. 总装
node scripts/assemble.mjs assemble_plan.json --dry   # 先看时间轴
node scripts/assemble.mjs assemble_plan.json         # --reuse 复用已标准化片段
```

批量（资产 → 母图 → 视频 → 尾帧接力）：

```bash
node scripts/batch.mjs plan.json --assets ./assets --prefix EP01
```


## 新版投产包（comfy-production 2.1+）直接执行

包头带 `schemaVersion: "2.1"` + `executorContract: "ai-video-pipeline-batch-plan"` 时，执行器按包内契约跑，不再看 `--pass2`：

```bash
node scripts/batch.mjs production-E01/batch-plan.json --assets <母稿目录> --prefix E01
# 等价写法：--production-dir 指向包目录时自动优先读包内 batch-plan.json（段卡解析只作 1.x 旧包回退）
node scripts/batch.mjs --production-dir production-E01 --assets <母稿目录> --prefix E01 --plates-only
node scripts/batch.mjs --production-dir production-E01 --assets <母稿目录> --prefix E01
node scripts/assemble.mjs production-E01/assemble-plan.json --dir <产物根>
```

- 作业级：`renderMode`（`h3_pass1` / `h3_pass2`）逐作业照标执行，`requiresPass2` 生产侧已判好，不要再按秒数自己改档。
- 帧数：按 `video.expectedFrames` 精确落图（反推 `expectedFrames / 24` 并保持 `66.expression` 的 `17k+5` 公式不变）；`check_graph.mjs` 同时支持字面量帧数的 `17k+5` 合法性校验且无告警噪音。
- 参考图：`refs` 里的 `@plate` 取同名 `*_plate` 站位定格帧作业产出，`@tail` 取 `firstFrame.from` 的尾帧，`dedupeFrames` 生成阶段不裁（总装按 `trimHead` / `trimTail` 同步裁剪音画，并自动封装 `plan.srt` 软字幕或 `--burn-srt` 硬字幕）。
- 产物单一事实源：所有 V2.1 作业（正常分片、局部返修、上游 `comfy-production assets --batch-plan` 资产计划）均写出 `archiveFile`，`batch.mjs` 一律按 `path.resolve(OUT_ROOT, job.archiveFile)` 落盘与断点复用（缺省退回 `<out>/<作业id>/<作业id>_p1.mp4`），总装按 `assemble-plan.json` 的 `file` 字段逐字读取，`--dir` 指向产物根。
- 产出根与分区（P5 产出集中，2026-12-10）：未传 `--out` 时产出根 = 计划所在目录下的 `<PREFIX>` 子目录，不再缺省落进 `COMFY_OUTPUT`（该变量只作 ComfyUI 读写源图的根）；归档文件统一收进产出根的 `assets/` 分区（`archiveFile` 自带 `assets/` 前缀，总装 `--dir` 指向产出根逐字读取）；中间产物分区存放——`_logs/`（batch.log、batch_runs.jsonl、seeds.jsonl、batch_report.json）、`_graphs/`（各作业图谱 JSON）、`_tmp/`（裁脸与尾帧等中间文件），启动时自动建立；`seeds.jsonl` 召回先读 `_logs/`，旧位置（产出根根部 / 当前目录 / 资产目录）兼容存量继续认。
- 目录探测：`--production-dir` 传入外层目录（如 `07-投产包/`）时自动探测唯一的子目录 `batch-plan.json`；若仅存在未解压的 `.zip` 或未导出的 `production.json`，给出清晰排错提示。
- 无 `schemaVersion` 的旧包继续走 `legacy_pass2`（段级 + `--pass2` 二采），两条路互不影响。
不给 `--assets` 时脚本会自己找：当前目录（或 `--production-dir` 的上一级）下的 `05-资产/母稿` → `05-资产` → 当前目录。

`plan.json` 示例见 `examples/plan.example.json`：`t2i` 直接出资产，`image` 出母图，`video` 出成片，`@kf` / `@tail` 引用本镜母图与指定段末帧。

## 分辨率说明

生成端默认 0.7MP 一采（`640×1152` / `1152×640`）经内置 `RTXVideoSuperResolution` 2× 直出：竖屏 **`1280×2304`**、横屏 **`2304×1280`**（上限 8s / 192 帧；`>8s` 长镜头切 `--pass2` 跑一采 `352×608` → 二采 `704×1216`）。总装三档：

| mode | 行为 | 用途 |
|---|---|---|
| `native` | 保持源码尺寸，不放大 | 交付/送审，最干净 |
| `fit` | 等比放进 1920×1080，补黑边 | 统一工程（默认，仅下采样不放大） |
| `crop` | 填满 1920×1080，裁约 3% 边缘 | 必须满屏 |

成片已由内置 RTX VSR 完成 2× 超分，后续总装无需再做放大。

## 环境变量

| 变量 | 默认（作者机器） |
|---|---|
| `COMFY_BASE` | `http://127.0.0.1:8188` |
| `COMFY_INPUT` | `D:/ComfyUI_windows_portable/ComfyUI/input` |
| `COMFY_OUTPUT` | `D:/ComfyUI_windows_portable/ComfyUI/output` |
| `COMFY_FFMPEG` | `python_embeded/Lib/site-packages/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v9.0.2.exe` |

换机器只改这四个变量，不改代码。

## 目录

| 路径 | 说明 |
|---|---|
| `SKILL.md` | 执行规范：体检、每镜执行链、字段表、质检门禁、总装、排错 |
| `INSTALL.md` | 新机器安装与验收 |
| `templates/moss_t2i.json` | 17 节点，Moody Moss V5 Spectrum 文生图（1080p 两采，定妆照/场景/道具） |
| `templates/qwen_edit.json` | 30 节点，Qwen 多参考图编辑（默认主用：去 `355/356`、`cfg=1.6` + 反灰雾抑制，支持 1–8 槽） |
| `templates/qwen_edit_bfs.json` | 32 节点，保留 `355/356` `bfs_head`/`bfs_body_swap` 的旧版备份模板 |
| `templates/h3_pass1.json` | 28 节点，**默认** H3 0.7MP 一采（含节点 8 `spark-attn` 稀疏注意力）+ RTX VSR 2× 直出（≤8s，1280×2304 MP4） |
| `templates/h3_pass2.json` | 33 节点，**备选**一采 + 二采分块直出（>8s 长镜头用） |
| `scripts/doctor.mjs` | 环境体检 |
| `scripts/check_graph.mjs` | 提交前校验 |
| `scripts/comfy_run.mjs` | 提交 / 轮询 / 报错 / 记账（结束自动 `/free`） |
| `scripts/verify_output.mjs` | 产物校验 |
| `scripts/batch.mjs` | 批量执行（plan 驱动） |
| `scripts/assemble.mjs` | 总装（画幅/底噪/响度/EDL） |
| `scripts/probe.mjs` | ffmpeg 元数据读取 |
| `reference/requirements.json` | 节点类与模型清单（单一事实源） |
| `reference/nodes.md` | 源工作流节点对照与撞号消歧 |
| `reference/constants.md` | 路径、启动命令、实测耗时、错误原文 |
| `examples/plan.example.json` | 批量 plan 示例 |

## 已知限制

- 模板不携带提示词和参考图：`REPLACE_WITH_PROMPT` 与 `REPLACE_WITH_REF*.png` 都是占位，未填会被 `check_graph` 和 `comfy_run` 拒绝，自检会列出具体字段。
- 模板绑定当前模型文件名；换模型要同步改模板里的加载器字段（`requirements.json` 会提示缺哪个）。
- 台词/音频内容无法自动核验，只能确认有音轨、无明显错嘴。
- 画面内中文小字可能糊化（如「隔离专用梯」），需人工抽帧检查。
- 总装成片可能比理论帧数少 1–2 帧（拼接口取整），EDL 以画面切点为准。
- `reference/nodes.md` 的节点号对应作者的源工作流，仅作排查参考；模板本身不依赖画布文件。
