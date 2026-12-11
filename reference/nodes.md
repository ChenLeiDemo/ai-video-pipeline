# 节点对照与消歧

两个工作流有重复节点号。任何一条指令都必须写成 `Qwen/67` 或 `H3/67`。

## 号重复且含义完全不同（最危险）

| 节点 | Qwen 工作流 | H3 工作流（源画布 `H3_hybrid_b25-49_单采_三LoRA.json` 已去节点 78 改双 LoRA / 备选二采） |
|---|---|---|
| 1 | UNETLoader（`qwen-image-2.1-turbo`） | UNETLoader（`Minimax\minimax_h3_hybrid_fl2va_ref2va_b25-49-int8`） |
| 2 | CLIPLoader（`qwen3vl_8b`） | CLIPLoader（`qwen3vl_32b_minimax_h3`） |
| 3 | VAELoader（`qwen_image_2.1_vae`） | VAELoader（`minimax\minimax_h3_audio_vae_fp32`） |
| 60 | KSamplerSelect（`euler_ancestral`） | （原画布 PrimitiveStringMultiline 提示词，API 中已直写进 `9.prompt`） |
| **67** | **RandomNoise（`noise_seed` 生图种子）** | **PrimitiveFloat（视频时长秒数）** |
| 69 | VAEDecode（生图解码） | （原画布 SetNode，API 已移除） |
| 70 | SamplerCustomAdvanced | （原画布 SetNode，API 已移除） |
| 83 | PrimitiveStringMultiline（生图提示词） | （原画布 GetNode，API 已移除） |

## Qwen 工作流（`YZ金鱼-Qwen_image_2.1-超强多合一.json`）

模板 `qwen_edit.json`（30 节点，经 S01 堂屋 A/B 实测切为默认：已去除 `355/356`、`62` 直连 `354` 并配反灰雾 `negative_prompt` 与 `cfg=1.6`；含 `355/356` 旧版备份为 `qwen_edit_bfs.json`）：

| 节点 | 类型 | 作用 |
|---|---|---|
| 1 / 2 / 3 | UNETLoader / CLIPLoader / VAELoader | qwen-image-2.1-turbo-int8 + qwen3vl_8b_uc + vae |
| 339 | QwenImage21Cache | 模型缓存 |
| 354 | LoraLoaderModelOnly | 一致性 0.5（直连 `62`，去除 `355 bfs_head` / `356 bfs_body_swap` 防残影与道具叠影） |
| 54 / 127 / 129 / 141 / 142 / 143 / 144 / 145 | LoadImage | 参考图 1~8（按需保留前 N 槽，多余整条删除） |
| 318~325 | 图像缩放范围孤海 | 长边限制 2048 / 32 对齐（与 1~8 槽一一对应） |
| 83 | PrimitiveStringMultiline | 提示词输入 |
| 125 | TextEncodeQwenImage21GH | `image_01..10` 插槽、prompt、anti-haze `negative_prompt`、latent 尺寸（现行规格集仅横屏 `1920×1088`，Qwen 统一 16:9 出图；`check_graph` 按 `--width/--height` 与 `--seed` 对账，旧规格包须重新导出） |
| 62 | CFGGuider | cfg 1.6（提升暗部黑位与微反差） |
| 67 | RandomNoise | 种子（换卡只改这里） |
| 60 / 68 | KSamplerSelect / ManualSigmas | euler_ancestral，9 步 sigma 串 |
| 70 / 69 / 64 | SamplerCustomAdvanced / VAEDecode / SaveImage | 采样、解码、保存 |

**模板里被丢弃的节点**：`126/128/130/132/139/140/143`（SetNode 无线变量，API 不可用）、`133/144~148`（GetNode）、`122`（GoohaiRatioAndResolution，API 中直接用字面量宽高）、`124`（GoohaiRouteBlocker，遮罩阻断）、`9/16/15/22/60(文生图分支)` 等 bypass 分支、`284 LayerUtility: ColorImage`（该节点类未安装，已 bypass）、`Reroute/Note/孤海注释`（前端节点）。

参考图数量规则：`<imageN>` 有几个，就保留几条 `LoadImage → 图像缩放 → 125.image_0N`，其余整条删掉。

## H3 工作流（默认一采源自 `H3_hybrid_b25-49_单采_三LoRA.json`，已去节点 `78` 改双 LoRA / 备选二采 `8G工作流_V10分块二采.json`）

默认模板 `h3_pass1.json`（28 节点）保留：

| 节点 | 类型 | 作用 |
|---|---|---|
| 1 / 2 / 3 / 4 | UNETLoader / CLIPLoader / VAELoader×2 | `Minimax\minimax_h3_hybrid_fl2va_ref2va_b25-49-int8` + `qwen3vl_32b` + `minimax\` 音视频 VAE |
| 5 → 7 → 8 → 65 → 79 | ModelAttentionBackend → SigmaShift → BlockSparseAttention → Lora×2 | `comfy kitchen attention` + `6,3` + `spark-attn` (keep 20%, 0.2~0.9, dense 0-2,-1, sink exact_kv_and_rows) + 串联双 LoRA：`MysticXXX (0.5)` → `pika_h3_flex (1.0)` |
| 57 / 206 / 209 | LoadImage | Picture 1 / 2 / 3（默认保留 3 槽，按需增删 `212..216` 至 8 槽） |
| 12 | ResolutionSelector | `9:16 (Portrait Widescreen)`, `0.7MP`, `32`（一采 `640×1152`；横屏改 `16:9` → `1152×640`） |
| 67 → 66 | PrimitiveFloat → ComfyMathExpression | 秒数 → `17k+5` 帧数（一采上限 `8s / 192 帧`） |
| 9 | MiniMaxH3ReferenceToVideo | prompt、`ref_image_size="match"`、width/height/length、`ref_images.ref_image_0..N` |
| 15 → 19 / 21 / 22 / 14 / 13 | 采样链 | `Seed` (`15`) → `RandomNoise`、`er_sde`、`simple` 6 步、`BasicGuider`、`SamplerCustomAdvanced` |
| 91 / 92 / 201 / 115 / 116 | VAEDecode×2 / RTXVideoSuperResolution / CreateVideo / SaveVideo | `201` 对解码帧做 2× `ULTRA` 超分（`1280×2304` / `2304×1280`）→ 24fps 音视频合成 `mp4 / h264`（产出节点 `116`） |

**备选二采模板 `h3_pass2.json`（34 节点，仅 `> 8s` 长镜头用）额外包含**：
- `8`（`BlockSparseAttention`，`sol-attn`）、`12` 改为 `0.2MP`（一采 `352×608` → 二采 `704×1216`）
- `23 / 29 / 30 / 34`：分离 AV → 3D 2× 放大（`minimax_h3_latent_upscaler_3d_fp16`）→ `MMH3TemporalSplitParamsV10`（`124/22/0.999`）
- `40 / 45 / 31` + `46 / 47 / 113 / 114`：负条件 + 4 步 sigma + `MMH3SplitUpscale` → `SaveVideo`（`114`，`mov / prores`）

**模板里被丢弃或旁路的节点**：

- `SetNode` / `GetNode` / `忽略多组孤海`（Node `84`）：前端虚拟节点，API 里直接连线。
- `60/61/62`（提示词中转）：API 里直接把提示词写入 `9.prompt`。
- `8`（`BlockSparseAttention`）：一采模板已启用 `spark-attn` 变体（2026-12-10 E02-15 A/B 抽帧验证无网格纹理），不要拆掉或改回 `sol-attn`。
- `80`（空置第 4 个 `LoraLoaderModelOnly`）：原工作流内已旁路（`78 Singularity v2` 已移除，当前启用 `65/79` 两个 LoRA）。
- `96` 等旧 `VHS_VideoCombine` 多文件预览节点：已统一精简为 `115/116`（或二采 `113/114`）原生 `CreateVideo + SaveVideo` 单文件直出。
- `204`（`RelayVSR Video Upscaler` 子图）：原工作流已旁路；如需 2× 超分可另接 `RTXVideoSuperResolution`。

## MOSS 文生图（`Moody Moss 4k HD Workflow V5 Spectrum (1) (1).json`）

模板 `moss_t2i.json` 保留的 17 个节点（保留原画布 599~926 节点号，与 Qwen/H3 零冲突）：

| 节点 | 类型 | 作用 |
|---|---|---|
| 761 / 755 / 757 | UNETLoader / CLIPLoader / VAELoader | `Moss\Moody-Moss-Mix-V6_00001__clean-fp8` + `qwen3.5_9b_ultra_uncensored_heretic_int8_convrot` (`moss_image`) + `flux2-vae` |
| 856 → 926 → 899 | ModelAttentionBackend → SpectrumMOSSImageAdaptive → ModelSamplingAuraFlow | `comfy kitchen attention` + Spectrum 自适应加速 + AuraFlow `shift=5` |
| 627 / 859 | CLIPTextEncode | 正向 / 负向提示词 |
| 698 | EmptyFlux2LatentImage | 一采基础尺寸（默认 1280×720，竖构图 720×1280） |
| 649 / 773 / 771 | Seed (rgthree) / PrimitiveInt(-7) / SimpleMath+(a+b) | 种子入口（只改 `649.seed`，二采自动错开 `-7`） |
| 599 | KSamplerAdvanced | 一采构图：`er_sde` / `simple` / cfg 3 / 18 步跑 0→15 / 保留残余噪声 |
| 647 | LatentUpscaleBy | `bicubic` 1.5× 放大（`1280×720` → `1920×1088`，`720×1280` → `1088×1920`） |
| 858 | KSamplerAdvanced | 二采精修：`er_sde` / `simple` / cfg 3 / 25 步跑 5→25 / 关闭残余噪声 |
| 610 / 732 | VAEDecode / SaveImage | 解码与保存 |

**剔除的节点**：`850`（ResolutionSelector，API 直接在 `698` 填基础宽高）、`924`（未启用的 8 步 LoRA 加载器）、`609/650/651`（一采/二采 UI 预览）、`789/790/792/787/798`（Auto Detailer，画布已 bypass）、`734/735/731/718`（Manual Detailer，画布已 bypass）、`702/703/711`（Skin Contrast，画布已 bypass）、`710/713/714/881/883/884/885`（4K SeedVR2 放大分支，画布已 bypass）、`SetNode/GetNode/Reroute/Image Comparer/Fast Bypasser/MarkdownNote`。

注意：MOSS 的提示词节点是 **627**，种子节点是 **649**，与 Qwen（`83`/`67`）和 H3（`9`/`15`）完全无号冲突。

