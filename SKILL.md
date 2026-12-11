---
name: comfyui-drama-pipeline
description: 用本地 ComfyUI 的 REST API 按分镜文档投产 AI 短剧：Qwen-Image-2.1 多参考图生母图，MiniMax H3 默认 0.7MP 一采 + RTXVideoSuperResolution 2× 直出（1280×2304 / 2304×1280，≤8s / 192 帧），>8s 长镜头备选二采分块。覆盖体检、校验、提交、轮询、质检门禁、抽帧与归档，已在 RTX 5060 8GB 上实测跑通。任何能执行 shell 的 agent 可直接使用。
---

# ComfyUI 短剧投产（API 执行版）

纯执行层：驱动本地 ComfyUI 按上游 `comfy-production 2.7.0` 导出的投产包（`production-E##/`，V2.1 `batch-plan.json` 作业级契约）串行出片。**上游 `ai-drama-skills` 负责全部前期（大纲/角色/美术/剧本/站位/分镜/投产卡与提示词），本技能不改戏、不改分镜、不重写提示词，只管"怎么跑、怎么验、怎么归档"。**

## 0. 五条铁律

1. **只提交 `templates/*.json` 里的 `.prompt`（API 格式）。** 画布 JSON 提交会 HTTP 500，且错误不可读。
2. **JSON 以 UTF-8 文件发送**（用 `scripts/comfy_run.mjs`），提交前先过 `scripts/check_graph.mjs`。
3. **串行**：一次一个 prompt，前一个打印"完成"后再提交下一个。
4. **不改**采样器、CFG、LoRA、模型加载器、分辨率，除非 §7 明确要求。
5. **节点号必须带工作流前缀**：`Qwen/67`、`H3/67`、`Qwen/1`、`H3/1`。两个工作流有重复节点号（如 `67` 在 Qwen 是种子、在 H3 是视频秒数），裸写会改错节点。

## 1. 开工体检（失败就停）
新机器第一次开工先跑 `node scripts/doctor.mjs`：Node / ffmpeg / 目录 / 节点类 / 模型一次查完。

```bash
curl -s 127.0.0.1:8188/system_stats            # 有 devices[0]
curl -s 127.0.0.1:8188/queue                   # running / pending 都为空
curl -s 127.0.0.1:8188/object_info/LoadImage   # image 列表里要有模板中的全部文件名
```

- 服务没开：让用户跑 `run_nvidia_gpu.bat`（portable）或启动 Desktop；命令行方式见 `reference/constants.md`。
- 模板里任何 `LoadImage.image` 不在列表 → `POST /upload/image`（`file=…, type=input`）或复制到 `D:\ComfyUI_windows_portable\ComfyUI\input`。
- 跨工作流（Qwen → H3）前可手动 `POST /free {"unload_models":true,"free_memory":true}`（实测 3.8GB → 6.9GB）；`comfy_run.mjs`（未传 `--keep-loaded` 时）与 `batch.mjs` 结束时也会自动执行 `/free` 释放显存。

## 2. 每镜执行链（默认直吃 `comfy-production` 投产包）

对上游 `production-E##/` 投产包：2.1 包以包内 `batch-plan.json` 的作业为执行单位（分片级，段卡 `index.md` 只是给人看的执行说明，不要拿段级时长/帧数当作业）；没有 batch-plan.json 的 1.x 旧包才按每个 `E##-##/index.md` 段卡执行。

1. **备资产母稿（仅首次）**：新角色/场景/道具母稿走 §3（MOSS 文生图），**出图后必须先过 §8 资产图严格质检，不合格重抽，禁止带病入库**，定稿命名为 `<编号>.png`（如 `S04.png`、`C01.png`）。
2. **默认 0.7MP 一采 + RTX VSR 2× 直出 Ref2VA 视频**：用 `scripts/batch.mjs --production-dir <DIR> --assets <ASSETS>`（目录里有 batch-plan.json 时自动读它，直接传 batch-plan.json 文件等价），默认走 `templates/h3_pass1.json` 一采 + `201 RTXVideoSuperResolution` 2× 直出（`1280×2304` 竖屏 / `2304×1280` 横屏，一采上限 `8s / 192 帧`，§5/§6），**无需逐镜先跑 Qwen 生关键帧**；新版包逐作业照 `renderMode` 执行、超限分片生产侧已切好，**不要加 `--pass2`**；`--pass2` 只对旧包的 >8s 长镜头有效（切回 `templates/h3_pass2.json`）。
3. **可选锚图（仅少数段）**：仅当投产卡显式指定 `anchorFrame`（或同角色换装/局部修复）时，才按 §4 跑 Qwen 多图编辑并过 §8 关键帧质检。
4. **质检与归档**：成片自动过 `verify_output`（时长/帧数/音轨）并抽帧质检（§8）；不通过只换 `15.seed`，连败 2 次转取证、累计达 3 次停损改镜；通过即按 `archiveFile` 归档进 `assets/<作业id>/<作业id>_p1.mp4`（或二采 `assets/<作业id>/<作业id>_p2.mov`），由于一采成片已内置 2× VSR 到 `1280×2304`，后续 `assemble-plan.json` 总装只需保持原尺寸或下采样至 1080p，无需再放大（§9）。
5. **可选尾帧接力**：投产卡声明 `tailFrom` 时，从上游段成片抽末帧（`-sseof -0.2`）作为本段 `Picture 1`。

不要跳步、不要并发；跑 `--pass2` 长镜头（>192 帧）时不要为了省时间关掉 `34`（V10 时间分块）。

## 3. 资产母稿（MOSS 文生图：Moody Moss V5 Spectrum 1080p）

角色定妆照、配角、场景空景、道具的**从零生成**走 `templates/moss_t2i.json`（基于 `Moody Moss 4k HD Workflow V5 Spectrum (1) (1).json`，保留双阶段 Latent 1.5× 精修与 Spectrum 加速，**已剔除 4K SeedVR2 放大与默认旁路的 Detailer/Skin Contrast 分支**）。提示词来源是资产库（如 `v3.x_项目总控_大纲与资产提示词库.md`）里该资产的整段代码块——**整段复制，不要缩写**，MOSS 对长描述的执行优于短关键词。

| 字段 | 填什么 |
|---|---|
| `627.text` | 资产库那一项的完整提示词（中文/中英长段） |
| `649.seed` | 换卡换整数（`771` 会自动给二采 `858` 算 `seed - 7`，只改 `649` 即可）；同一角色换装时沿用 seed 更稳 |
| `698.width/height` | 一采基础尺寸（经 `647` 放大 1.5× 出成图）：默认横屏 `1280×720` → 实出 **`1920×1088`**（32 对齐，进 Qwen 零二次缩放）；竖构图 `720×1280` → 实出 **`1088×1920`** |
| `732.filename_prefix` | `MOSS/CH-01` 之类 |

```bash
node scripts/check_graph.mjs ch01.json
node scripts/comfy_run.mjs ch01.json --timeout 300
```

- 实测：一采 `1280×720`（15 步）→ Latent 1.5× → 二采 **`1920×1088`**（20 步 + Spectrum 加速）= **65s/张（热模型）/ 70s（冷启动）**，横竖连跑 2 张无 OOM。
- 负面提示词用模板 `859.text` 里的英文串，不要改中文。
- **身份一致性**：同一角色的新造型优先「已有母稿 + Qwen 多图编辑」（§4），不要重新 T2I，否则脸会变。
- 生成的 PNG 在 `output/MOSS/`，**必须逐张用看图工具按 §8 做严格质检（人物造型、身体构造、场景/道具布局合理性、三视图一致性），确认全部合格后再放进 ComfyUI input**；有硬伤必须换 seed 重抽或先修再入库，严禁带病资产污染后续关键帧。

## 4. 可选锚图、换装与站位定格帧（Qwen 多图编辑，含去灰与旧版对比）

复制 `templates/qwen_edit.json`（已默认移除 `355/356` `bfs` LoRA 并内置 `cfg=1.6` + 反灰雾负向提示词；含 `bfs` 旧版备份为 `templates/qwen_edit_bfs.json`）到工作目录，只改这几处：

| 字段 | 填什么 |
|---|---|
| `83.value` | 分镜文档「编辑提示词」整段，原样 |
| `54/127/129/141/142/143/144/145.image` | 本项目参考图文件名（现为 `REPLACE_WITH_REF*` 占位）；**使用几张就留几个 LoadImage + 318..325 + `125.image_0N`，其余删掉**（最多支持 8 槽） |
| `125.image_01..0N` | 与文档 `<image1..N>` 一一对应，**数量必须相等**（上游 `blockingPlate` 已由编译器将 `<Picture N>` 机械转写为 `<imageN>`） |
| `67.noise_seed` | 换卡就换整数 |
| `64.filename_prefix` | `EP01/KF-05A` 之类 |
| `125.latent_width/height` | 默认 1920×1088（统一 16:9 横屏出图；`batch` 链路经 `check_graph` 规格集校验仅此一项）；手动单图局部修复可用 1024×576，不经批量规格校验 |

- `batch.mjs` 默认使用优化版 `qwen_edit.json`（无 `355/356`、`cfg=1.6` + `negative_prompt` 去灰）；仅需对比旧版时可传 `--qwen-template bfs`，叠加 `--crop-face` 从 16:9 角色三区设定板左栏（46%）自动裁出清晰正面半身像送入 Qwen。

```bash
node scripts/check_graph.mjs kf.json --images 4
node scripts/comfy_run.mjs kf.json --timeout 600
```

实测：4 图 1376×768 = 187s；1 图 672×384 = 20s。参考图少于提示词里的 `<imageN>` **不会报错**，会退化成纯文字生成——`check_graph` 就是拦这个。

## 5. 视频生成（H3 0.7MP 一采直出，默认主流程）

基于 `H3_hybrid_b25-49_单采_三LoRA.json`（`Minimax\minimax_h3_hybrid_fl2va_ref2va_b25-49-int8` + 节点 `65/79` 串联双 LoRA：`MysticXXX_MMH3-V5-ref2va (0.5)` + `pika_h3_flex_ref2va_v1_bf16 (1.0)` + 节点 `5` `ModelAttentionBackend (comfy kitchen attention)`，节点 `8` `BlockSparseAttention (spark-attn, keep_percent=20, 0.2~0.9, dense_blocks=0-2,-1)` 已正式启用，插在 SigmaShift 与 LoRA 链之间（2026-12-10 E02-15 A/B 验证：569.52s vs 基线 594.39s、抽帧无网格纹理）），投产默认走 `templates/h3_pass1.json` 一采直出；只改这几处：

| 字段 | 填什么 |
|---|---|
| `9.prompt` | 文档「视频生成提示词」整段（含首行 `<Picture 1>…` 或 `subject_definitions:`；不要写入 `Audio gate`/`Dialogue format`/`No human voice` 等元指令，以免被当台词念出） |
| `67.value` | 文档秒数原样（如 `5` / `6` / `8`，一采上限 **`8s / 192 帧`**），**不要四舍五入**；`>8s` 长镜头改走 `templates/h3_pass2.json` |
| `15.seed` | 整数，自己生成；不要用 -1 |
| `57/206/209.image` | Picture 1/2/3 对应文件（现为 `REPLACE_WITH_REF*` 占位）；只用 1 张就删掉 `ref_images.ref_image_1/2` 与对应 LoadImage；需第 4~8 张则补 `212..216` 连到 `9.ref_images.ref_image_3..7` |
| `116.filename_prefix` | `EP01/SEG05_p1`（若改跑备选 `h3_pass2.json`，则改 `114.filename_prefix`） |

帧数不用算：`66` 的公式自动出 `17k+5`（8 → 192）。`9` 的 width/height/length 由连线决定，`9.ref_image_size` 保持 `"match"`。

## 6. 一采内置 VSR 超分与备选二采

`templates/h3_pass1.json`（默认主流程）：单阶段 `er_sde / simple` 6 步、`shift_video=6 / shift_audio=3`、`12.megapixels=0.7`（采样 `640×1152` 竖屏 / `1152×640` 横屏）→ `201` **`RTXVideoSuperResolution`（2× `ULTRA`）** → `115` `CreateVideo` + `116` `SaveVideo`（`mp4 / h264` 单文件直出，默认 9:16 **`1280×2304`**、横屏 **`2304×1280`**、24fps + 音轨）。

- **总装无需再放大**：内置 VSR 2× 后成片分辨率已高于 1080p，总装阶段（`assemble.mjs`）直接 `native` 保留或 `fit`/`crop` 下采样到 1080p 即可。
- **一采时长上限为 `8s / 192 帧`**（RTX 5060 8GB 实测 `124f` 含 VSR 2× 全程仅 `285.4s`；`192f` 一采耗时约 `585.8s`）。分镜尽量控制在 ≤ 6–8s 内。
- **`9.ref_image_size` 保持 `"match"`**：实测改为 `"max"` 会将 8s 一采拖慢到 `841.0s`（显存仅剩 `~100 MB`），且画质无明显提升。
- **备选二采（仅 `> 8s` 长镜头）**：使用 `templates/h3_pass2.json`（同款 `hybrid_b25-49 + 双LoRA` 与 `comfy kitchen attention`，叠加节点 `8` `BlockSparseAttention (sol-attn)` + `29` 3D 2× 放大 + `34` `MMH3TemporalSplitParamsV10` (`124/22/0.999`) + `31/45` 4 步二采，`0.2MP → 704×1216`，输出节点 `114` `mov/prores`）。**帧数 > 192 跑二采时必须保留 `34`**，否则大概率 OOM。

```bash
node scripts/check_graph.mjs shot.json --pictures 3 --frames 192
node scripts/comfy_run.mjs shot.json --timeout 900
```

## 7. 需要改分辨率时

- **默认一采 + VSR 2×（`h3_pass1.json`）**：`12.megapixels=0.7` 采样（`640×1152` / `1152×640`）经 `201 RTXVideoSuperResolution`（2×）直出竖屏 **`1280×2304`**（横屏 **`2304×1280`**），RTX 5060 8GB 下 ≤8s / 192 帧稳态。
- **备选二采（`h3_pass2.json`）**：`12.megapixels=0.2` → 一采 `352×608` × 2 → **`704×1216`**（横屏 **`1216×704`**），适合 >8s 长镜头。
- 其它分辨率相关字段不要动；总装阶段用 `fit`/`crop` 统一到 1080p（下采样）或 `native` 原尺寸交付。

## 8. 质检门禁（资产母稿与关键帧均强制执行）

判定顺序固定，**先过硬伤门禁，不准只看“大致对味”就放行**；所有出图（**包括前期资产母稿 §3 和后续根据资产图生成的关键帧 §4**）出图后都必须逐张实际看图检查，未全项通过**一律重抽**，严禁带着缺陷进下游：

1. **把提示词与设定板拆成可核对项**，逐张必查四大重点质检点：
   - **人物造型与配饰连接**：脸型五官、发型、服装款式/颜色/叠穿、随身配饰（位置/左右/连接方式）须与设定板及提示词一致；重点严查配饰穿插进皮肤或耳孔、三视图左右矛盾（带硬伤的资产母稿必须先修再进关键帧）。
   - **身体构造与逐指清点**：手部特写与持物镜头**必须逐根清点指头与指节**，严查残缺指、融合粘连指、多指、悬空手、反关节、远景五官崩坏；持物左右手须与提示词及前后镜动作连戏。
   - **建筑几何、文字控字与空间合理性**：门框/门板、窗框、桌椅、墙角等硬质结构**不得出现歪斜扭曲变形**；透视比例、左右站位锁、光线方向、时段天气（如雪前无雪）须合理；**画面内匾额、告示、单据文字只允许 ≤4 个常用简体汉字且必须清晰无乱码，其余非核心长篇文字须置于景深虚化或倾斜遮挡中**（不再放过明显入画且糊成错字的招牌/标语）。
   - **提示词逐条兑现**：场景/机位/景别/主体数/动作状态每一条都能在图里找到对应，缺项即不合格，与画质好坏无关。
2. **逐项判定**，只写"符合"或"偏离（差在哪）"，不写形容词。
3. **资产图门禁（§3）**：若设定板本身存在造型或构造硬伤（如三视图左右翻转、配饰插进身体、场景误出积雪/错位），**必须重抽或先局部修复后再放行**；不能把带缺陷的资产母稿直接喂给 Qwen 出关键帧。
4. **站位定格帧停机核验（`--plates-only` 全量先图后片，或 `--stop-after-plate` 逐段停机；查看 `plates-review.md`，未全过前禁止启动 H3 视频）**：
   0. **同桌/同地标实边对齐**（逐人对照本镜投影出的固定实边与空边，杜绝换座或挤向桌角）；
   1. 目标切在场人数准确（不缺人，也不混入后续切才出场的人物）；
   2. 左右站位、距离及朝向/视线轴线与分镜/账本一致；
   3. 冻结时刻为目标切 `t=0.0s` 起手静态瞬间（无运动残影、非高潮后态）；
   4. 坐/站/半起身姿态与手持/桌面道具准确无穿插；
   5. 景别及机位空景几何与本镜一致，无多余文字乱码（汉字 ≤4 字或虚化）；
   6. 五官清晰还原角色设定板左栏正面半身像，未误抓右栏无五官简化轮廓；
   7. **人数逐一清点**：成图人数与板面计数句 N 一致（主角逐个对名、群演逐个计数）；
   8. **群演不得克隆**：群演无人与主角同脸、群演之间长相衣着互不相同、无清晰面部特写。
   - 不合格先改提示词/换 `67.noise_seed`（必要时可启用 `--crop-face` 强化面部细节）；同一失败连败 2 次立即停改提示词转取证（先看成图与尾帧接触条定位变量），每次只改 1 个主变量；累计返修达 3 次仍不合格强制停损退回上游改镜、调整机位或补 `anchorFrame`（无放宽档）。
5. 结果按 `段号/资产 | 核对项 | 符合/偏离 | 差异` 记到 ledger 旁边。

- **视频（一采直出 / 备选二采）**：抽 1fps 网格 + 切点前后 0.2s。先核动作/走位/台词口型是否按提示词发生，再看手部完整度、面部崩解、画外人声错嘴。不通过只换 `15.seed`，最多 3 次。

抽帧（系统 PATH 里没有 ffmpeg）：

```bash
FF="D:\ComfyUI_windows_portable\python_embeded\Lib\site-packages\imageio_ffmpeg\binaries\ffmpeg-win-x86_64-v9.0.2.exe"
"$FF" -ss 5.2 -i in.mp4 -frames:v 1 shot.png      # 单帧
"$FF" -sseof -0.2 -i in.mp4 -frames:v 1 tail.png  # 尾帧
```

## 9. 归档
- 产物路径取 `comfy_run.mjs` 打印的 fullpath（或 `GET /history/<id>`）。
- 命名：`<集>_<段>_KF-<号>.png`、`<集>_<段>_p1_<序号>.mp4`（备选二采为 `_p2_<序号>.mov`，或经总装输出 `EPxx.mp4`）。
- 每次运行自动记账到 `comfy_runs.jsonl`（cwd），含 prompt_id、耗时、seed、产物。

整片总装用 `scripts/assemble.mjs`（plan 驱动）：

```json
{
  "clips": [
    {"id": "SEG-01", "file": "…/SEG-01_p1_00001_.mp4"},
    {"id": "SEG-07", "file": "…", "trimHead": 0, "trimTail": 7},
    {"id": "POST-01", "file": "…", "tailBlurFrames": 3},
    {"id": "SEG-11", "file": "…", "noFadeOut": true},
    {"id": "POST-02", "file": "…", "noFadeIn": true, "noGrade": true}
  ],
  "lead": 2.0,
  "srt": "E01.srt",
  "burnSubtitles": false,
  "output": {"file": "<项目>/output/EP01.mp4", "width": 1920, "height": 1080,
             "mode": "fit", "fps": 24, "crf": 16},
  "grade": {"grain": 5, "vignette": true},
  "audio": {"roomTone": true, "lufs": -14, "truePeak": -1},
  "edl": "<项目>/output/EP01_timeline.edl"
}
```

```bash
node scripts/assemble.mjs plan.json --dry             # 先看时间轴、trimHead/trimTail、帧数与字幕条数
node scripts/assemble.mjs plan.json                   # 默认将 plan.srt 无损封装为 mov_text 默认中文字幕轨
node scripts/assemble.mjs plan.json --burn-srt        # 需要硬字幕发布版时烧录进画面
```

- `mode`：`fit`（默认，保比例补边）、`crop`（填满裁边）、`native`（不放大，保持源尺寸）。
- 尾帧接力链：前段 `trimTail` 扣尾部重复，或后段 `trimHead` 扣开头重复（两者均同步裁剪音画、绝不引发漂移）。
- `noGrade` / `noFadeIn` / `noFadeOut` 用于 POST 黑卡与刀切归零。
- EDL 是 CMX 3600，可直接导入剪映/达芬奇。
- 成片总帧数可能比理论少 1–2 帧（拼接口取整），以成片为准；EDL 若差 2 帧，按画面切点对齐。

## 10. 故障排查

| 现象 | 原因 | 处理 |
|---|---|---|
| 400 + `node_errors` | LoadImage/SaveVideo 指向的文件或模型不在目录 | 上传/复制参考图，或核对模型子目录名 |
| 500 `Server got itself in trouble` | 提交了画布 JSON，或中文未按 UTF-8 发送 | 用模板 + runner |
| `execution_error` / OOM | 单采超过 8s/192 帧未切 `--pass2`，或二采 >192 帧缺 `34` | ≤8s 用一采，>8s 加 `--pass2` 并保留 `34`、`/free` |
| 出图像纯文字生成 | `<imageN>`/`<Picture N>` 多于实际连线 | 补齐连线或删掉多余引用 |
| 成片时长不对 | 秒数被四舍五入（5.2 → 141 帧） | 传文档原值（5.17 → 124 帧） |

## 11. 不要做的

- 不要提交 UI 画布 JSON，不要试图"点开关"。
- 不要随意拆掉模板中已启用的双 LoRA 链（`65/79`，`78 Singularity v2` 已移除）；一采模板的 `Node 8`（`BlockSparseAttention (spark-attn)`）已正式启用，不要拆掉或改其参数（keep 20% / 0.2~0.9 / dense_blocks 0-2,-1 / sink exact_kv_and_rows）；也不要启用已旁路的 `204` RelayVSR。
- Qwen：不要碰 `34/35`（提示词优化器，与主链无关）；默认使用已验证的 `qwen_edit.json`（去 `355/356`、`62` 连 `354`、`cfg=1.6` + 去灰负向词），需要回退 `bfs` LoRA 时再传 `--qwen-template bfs`。
- 不要给 `15`（或 Qwen `67`）填 -1：API 只认字面值，随机由 agent 自己生成。

## 12. 给其它 agent 的接入说明

- **技能根目录** = 本 SKILL.md 所在目录。下面的 `templates/`、`scripts/`、`reference/` 都相对它。
- 依赖：Node ≥ 18（`node` 在 PATH 即可），无需 npm install。没有 Node 就用 `curl --data-binary @body.json` 手工提交，但 UTF-8 与轮询要自己实现。
- ComfyUI 不在本机：所有命令加 `--base http://<host>:8188`（服务端需 `--listen`）。
- 素材必须在 ComfyUI 的 input 目录：`cp <项目>/assets/SC-01.png "$COMFY_INPUT/"`，或 `POST /upload/image`。
- 分镜文档由调用方指定（示例：`<项目>/v3.x_EPxx_场面调度_剧本与投产分镜.md`）；换集只换这一个路径。
- 机器相关路径、启动命令、实测常量都在 `reference/constants.md`，换机器只改那一处。
- 路径用环境变量覆盖，不改代码：`COMFY_BASE`、`COMFY_INPUT`、`COMFY_OUTPUT`、`COMFY_FFMPEG`（默认值见 `reference/constants.md`）。
- 自检：`node scripts/check_graph.mjs templates/h3_pass1.json` 应当**失败**并列出 `占位符未填: …`，失败即说明脚本在工作。

## 13. 批量与校验（直接执行 `comfy-production` 投产包）

`scripts/batch.mjs` 支持直接消费上游 `comfy-production` 导出的投产包目录（`production-E01/`）：目录里有 `batch-plan.json`（2.1）时按作业级契约执行（分片作业、站位定格帧作业、逐作业 `renderMode` / `expectedFrames`，详见 README「新版投产包」节）；没有时回退解析 `E01-xx/index.md` 段卡（1.x 旧包）。内置：分阶段先图后片停机验收（`--plates-only` 全量先图后片，或 `--stop-after-plate` 逐段停机：新出一段视频后、下一段定格帧生成即停并写核验单）、断点续跑（跳过已产出作业）、产物校验（时长/帧数/音轨）、新版产物按 `<out>/assets/<作业id>/<作业id>_p1.mp4` 落盘供总装逐字读取。产出根缺省为计划所在目录下的 `<PREFIX>` 子目录（`--out` 可改），不再缺省落进 `COMFY_OUTPUT`；中间产物分区存放在产出根的 `_logs/`（日志、种子账、批报告）、`_graphs/`（图谱 JSON）、`_tmp/`（裁脸、尾帧）下，换目录跑批不再散落。种子确定性优先级：`--seed` > 作业 `seed` > 计划级 `defaultSeed`（整剧主种子）> `seeds.jsonl` 召回 > 剧名哈希兜底（与编译层逐字同算法）> 常量 `202612091`（仅计划缺剧名信息时触发并日志明示），不再随机；实际种子回写 `seeds.jsonl` 供召回，干跑头部输出 `planSeed` 预览。视频画幅自动规范化（`9:16` → `9:16 (Portrait Widescreen)`）。定格帧作业（`kind: image`）可用 `@tail` 借上一段成片末尾 5 帧（另存接触条 `*_tailf_strip.png` 供复核）。Qwen 图统一 16:9 横屏 `1920×1088` 出图，不随项目画幅切竖屏（作业显式宽高优先）。

```bash
# 0) dry-run 核对全部作业、参考图与跳过状态
node scripts/batch.mjs --production-dir "<项目>/production-E01" --assets "<项目>/assets" --dry

# 1) 强烈推荐：先只跑资产与全部站位定格帧并停机，输出 plates-review.md 核验合格后再续跑视频
node scripts/batch.mjs --production-dir "<项目>/production-E01" --assets "<项目>/assets" --prefix EP01 --plates-only
# （可选叠加左半幅裁脸与旧版对照：--crop-face / --qwen-template bfs）

# 1b) 或逐段链式停机：跑完一段视频、下一段定格帧生成即停，核验后同命令续跑
node scripts/batch.mjs --production-dir "<项目>/production-E01" --assets "<项目>/assets" --prefix EP01 --stop-after-plate

# 2) 全部定格帧过审后去掉 --plates-only 跑视频（自动复用跳过已出图）
node scripts/batch.mjs --production-dir "<项目>/production-E01" --assets "<项目>/assets" --only E01-03,E01-04
node scripts/batch.mjs --production-dir "<项目>/production-E01" --assets "<项目>/assets" --prefix EP01
```

也保留兼容外部 `plan.json` 模式（用于混合母图/尾帧接力场景）：

```json
{"jobs":[{
  "id": "EP01_SEG05",
  "seed": 20261121805,
  "image": {"prompt": "…", "refs": ["SC-01.png","CH-01.png"], "width": 1920, "height": 1088},
  "video": {"prompt": "…", "seconds": 8, "refs": ["@kf","CH-01.png","CH-05A.png"]},
  "tail": "EP01_SEG07"
}]}
```

- `@kf` = 本镜刚生成的母图；`@tail` = `tail` 指定那段的末帧。其余 refs 是文件名（在 `--assets` 或 input 里找）或绝对路径。
- 已有 `<prefix>/<id>_p1_*`（或 `--pass2` 下 `<prefix>/<id>_p2_*`）或归档视频就跳过，`--force` 才重跑。
- 母图校验尺寸，成片校验音轨/时长/帧数，不达标立即中止，不会笑着产出废片。

```bash
node scripts/batch.mjs plan.json --assets "D:/ai video/assets" --prefix EP01
```

单文件校验：

```bash
node scripts/verify_output.mjs out.mp4 --frames 192 --audio --width 1280 --height 2304
```

## 文件地图

- `templates/moss_t2i.json` — 17 节点，Moody Moss V5 Spectrum 文生图（1080p 双阶段精修，资产定妆照/场景）
- `templates/qwen_edit.json` — 30 节点，支持 1–8 参考图编辑（默认主用，去 `355/356`、`cfg=1.6` + 反灰雾负向提示词）
- `templates/qwen_edit_bfs.json` — 32 节点，保留 `355/356` `bfs_head`/`bfs_body_swap` 的旧版备份模板（通过 `--qwen-template bfs` 调用）
- `templates/h3_pass1.json` — 28 节点，**默认** 0.7MP 一采（含节点 `8` `BlockSparseAttention (spark-attn)`）+ `RTXVideoSuperResolution` 2× 直出（`1280×2304` / `2304×1280`，`mp4/h264`，≤8s）
- `templates/h3_pass2.json` — 34 节点，**备选**一采 + 二采分块直出（>8s 长镜头用，另有 4 份 `h3_pass2_*.json` 底模对比模板）
- `scripts/check_graph.mjs` — 提交前校验（占位符/类/必填/连线/参考图数/帧数/分块/前缀）
- `scripts/comfy_run.mjs` — 提交/轮询/报错/记账（结束自动 `/free`，可用 `--keep-loaded` 关闭）
- `scripts/verify_output.mjs` — 产物校验（帧数/时长/分辨率/音轨）
- `scripts/assemble.mjs` — 总装（画幅/淡入淡出/底噪/响度/EDL）
- `scripts/doctor.mjs` — 环境体检（读 reference/requirements.json）
- `reference/requirements.json` — 节点类与模型清单（单一事实源）
- `INSTALL.md` — 新机器安装与验收步骤
- `scripts/batch.mjs` — 批量执行（默认一采 + 可选 `--pass2`、断点续跑、尾帧接力、结束自动 `/free`）
- `scripts/probe.mjs` — ffmpeg 元数据读取（被上面两个脚本引用）
- `reference/nodes.md` — 节点对照与消歧
- `reference/constants.md` — 路径、启动命令、实测耗时与错误原文
