# 实测常量与错误原文

全部数据来自 2026-11-21 在本机的真实提交，环境：ComfyUI 0.46.2 / Desktop 1.1.10 / torch 2.12.1+cu130 / RTX 5060 Laptop 8124MB / 32GB RAM。

## 耗时

| 任务 | 规模 | 耗时 |
|---|---|---|
| Qwen 单图编辑 | 1 参考图，672×384，9 sigma | 19.7s |
| Qwen 四图合成 | 4 参考图，1376×768（历史规格），9 sigma | 187.5s（约 18s/步） |
| H3 默认一采 + VSR 2×（`hybrid_b25-49 + 双LoRA`，2026-11-21 历史基线含旧三 LoRA） | 124 帧（5.17s），`640×1152` → `1280×2304`，6 步 | **285.4s**（含 VSR 2× 全程） |
| H3 默认一采（8s 极限对照） | 192 帧（8s），`640×1152`（0.7MP），6 步 | **585.8s**（显存余 ~834MB，`match`） |
| H3 一采（`ref_image_size="max"` 对照） | 192 帧（8s），`640×1152`，6 步 | 841.0s（显存仅剩 ~100MB，不建议） |
| H3 备选二采（`>8s` 长镜头） | 243 帧，352×608 → 704×1216 | 约 682s |
| `RTXVideoSuperResolution` 2× 单独超分 | 124 帧，`640×1152` → `1280×2304`（含加载封装） | **10.0s**（稳态约 0.070s/帧） |
| 模型热切换 | Qwen ↔ H3 / `/free` 后 | 20–40s（`/free` 后 VRAM 约回 6.76–6.9GB） |

agent 侧超时建议：生图 600s，一采 900s，二采 1800s。

## 分辨率

- **默认一采 + VSR 2×（`h3_pass1.json`）**：`12.megapixels = 0.7` 采样（`640×1152` / `1152×640`）→ `201 RTXVideoSuperResolution` 2× 直出竖屏 **`1280×2304`**（横屏 **`2304×1280`**），单采极限 **`8s / 192 帧`**，总装无需再放大
- **备选二采（`h3_pass2.json`）**：`12.megapixels = 0.2` → 一采 `352×608` × 2 → **`704×1216`**（横屏 **`1216×704`**）
- Qwen 母图：统一 16:9 横屏 `1920×1088`（2MP，不随项目画幅切竖屏；2026-12-10 五参考图实测：生成 255.6s，显存峰值 7376MiB / 总 8151MiB，无 OOM，输出尺寸精确）；历史规格 1376×768（1MP）与竖屏 1088×1920 仅存量旧包使用，`check_graph` 按现行规格集拦截，单图修复可降到 1024×576

## 帧数

公式（`66` 号节点）：`max(5, round(a*24)) + (5 - (max(5, round(a*24)) % 17)) % 17`

| 输入秒数 | 帧数 | 实际时长 |
|---|---|---|
| 5.17 | 124 | 5.167s |
| 8 | 192 | 8.0s |
| 10.13 | 243 | 10.125s |
| 5.2（被四舍五入的结果） | 141 | 5.875s ← 多出 0.7s |

秒数必须原样传文档里的值，四舍五入会改变成片长度。

## 时间分块（二采）

- `34`：`chunk_length=153`、`temporal_overlap=17`、`anchor_strength=0.99`
- 243 帧 → 采样分 2 块（日志可见两次 4 步，3:08 + 2:09）
- 3D 放大节点自带一层分块：`[MinimaxH3-3D] temporal chunking: T=72 chunks=3 overlap=5`
- 二采阶段显存最低余量 **970MB**；`/free` 后回到 6.9GB
- 全程 **0 次 OOM**（含 243 帧）

## 二采 sigma 预设（`8G工作流最终版.json`）

- Node `45`（`ManualSigmas`）：`0.5064, 0.3781, 0.2323, 0.0889, 0.0000`（4 步）

## 一采 / 二采的选用

- **投产默认走 `templates/h3_pass1.json`（0.7MP 一采直出）**：节点 `8` `BlockSparseAttention (spark-attn, keep_percent=20, 0.2~0.9, dense_blocks=0-2,-1, sink=exact_kv_and_rows)` 已正式启用（2026-12-10 E02-15 / 175f A/B：0.48.1 冷启动 569.52s vs 0.47.1 基线 594.39s，采样 424.78s vs 450.30s，抽帧无网格纹理；同条件含 MLP 分块收益，勿单独归因 Spark）；稳定支持 `≤ 8s / 192 帧`。PCIe 采样（Gen5×8）稳态接收中位数约 36MB/s，无持续大搬运。
- **仅 `> 8s` 长镜头切 `--pass2`（`templates/h3_pass2.json`）**：同一提交内二采复用一采 latent（`23 ← 13.denoised_output`），含时间分块防 OOM。

## 错误原文对照

| HTTP | 原文 | 原因 |
|---|---|---|
| 400 | `{"error":{"type":"prompt_outputs_failed_validation"},"node_errors":{"54":{... "details":"image - Invalid image file: 椅子2.png"}}}` | input 目录没有该文件 |
| 500 | `Server got itself in trouble` + 日志 `AttributeError: 'str' object has no attribute 'get'`（Goohaitools `展示任意 GH.py` on_prompt） | 提交的是画布 JSON，不是 API 图 |
| 500 | 日志 `UnicodeDecodeError: 'utf-8' codec can't decode byte 0xd2` | 中文被 shell 转成 GBK 发送 |
| 200 但产物缺失 | `Failed to validate prompt for output 114 ... Output will be ignored` | 部分输出校验失败，其余仍会执行 |
| 日志 WARNING | `Lora "H3-Licon-VBVR-I2V.safetensors" not found, skipping` | 该 LoRA 不存在（模板已剔除节点） |
| 日志 WARNING | `lora key not loaded: diffusion_model.transformer_blocks.N.img_mlp.gate_up.lora_A/B.weight` | Qwen 换头/换体 LoRA 与 UC 底模部分键不匹配，属已知情况 |

## 模板与工作流的差异（不要"修回去"）

- 模板不含任何 `SetNode/GetNode/Reroute/Note/Label/忽略多组孤海` —— 这些是前端虚拟节点，API 里不存在。
- 模板中 `65/79` 两个 LoRA（`MysticXXX` / `pika_h3_flex`）**已启用**（已移除 `78 Singularity v2`）；仅旁路未使用的 `80`、旧 `91~96` `VHS_VideoCombine` 多文件保存，以及 `204` `RelayVSR Video Upscaler`。
- 默认一采模板 `h3_pass1.json` 已内置 `8`（`BlockSparseAttention (spark-attn)`）插在 SigmaShift(7) 与 LoRA 链(65) 之间，不要拆掉或改参数。
- `9` 的 `prompt` 前缀（`For the target video, at 0.00 seconds…` 或 `subject_definitions:`）必须整段保留，删掉会失去参考图指令；`ref_image_size` 保持 `"match"`。
- `9` 的 width/height/length widget 值是死值，实际由 `12` 和 `66` 的连线决定。

## 输入目标准路径

`D:\ComfyUI_windows_portable\ComfyUI\input`（LoadImage 只认这里，或 `POST /upload/image` 的返回值）

## 产物路径

- 默认一采（`115/116` `SaveVideo`）：`D:\ComfyUI_windows_portable\ComfyUI\output\<filename_prefix>_00001_.mp4`（单文件含音轨）
- 备选二采（`113/114` `SaveVideo`）：`<filename_prefix>_00001_.mov`（`mov / prores`）
- `GET /history/<prompt_id>` 的 `outputs.*[].fullpath` 是最可靠的取值方式
- 图片（SaveImage）**没有** `fullpath`，只有 `filename` + `subfolder`。设 `COMFY_OUTPUT=D:/ComfyUI_windows_portable/ComfyUI/output`，`comfy_run.mjs` 才会打印绝对路径；否则打印 `subfolder/filename`。

## 本机依赖路径

| 用途 | 路径 |
|---|---|
| Node | `C:\Program Files\nodejs\node.exe`（≥18，脚本用 fetch/ESM） |
| Python（ComfyUI 自带） | `D:\ComfyUI_windows_portable\python_embeded\Scripts\python.exe` |
| ffmpeg | `…\python_embeded\Lib\site-packages\imageio_ffmpeg\binaries\ffmpeg-win-x86_64-v9.0.2.exe` |
| 工作流（参考） | `…\ComfyUI\user\default\workflows\` |
| 输入 / 输出 | `D:\ComfyUI_windows_portable\ComfyUI\input` / `…\output` |
| 分镜文档 | `D:\AI短剧《暴雪前七天，我换了铁皮小卖部》\storyboard-baixue-ep01-10.md` |

## 服务启动

双击 `D:\ComfyUI_windows_portable\run_nvidia_gpu.bat`（便携版自带参数，input/output/models 都在 `ComfyUI\` 下，无需额外参数）。

需要命令行时：

```bat
cd /d D:\ComfyUI_windows_portable
python_embeded\python.exe -s ComfyUI\main.py
```

- `python_embeded` 是便携 Python，**没有 venv**，ffmpeg 也在它下面。
- 启动到 `/system_stats` 返回 200 约需 20–40s；默认端口 8188。
- **不要同时跑 Desktop 版与 portable 版**，8188 会冲突。

## 环境变量（覆盖默认值，不改代码）

| 变量 | 默认 | 用途 |
|---|---|---|
| `COMFY_BASE` | `http://127.0.0.1:8188` | 服务地址（远程需 `--listen`） |
| `COMFY_INPUT` | `D:/ComfyUI_windows_portable/ComfyUI/input` | 素材目录 |
| `COMFY_OUTPUT` | `D:/ComfyUI_windows_portable/ComfyUI/output` | 产物根目录（图片没有 fullpath 时靠它拼绝对路径） |
| `COMFY_FFMPEG` | `python_embeded\…\imageio_ffmpeg\binaries\ffmpeg-win-x86_64-v9.0.2.exe` | 抽帧与元数据读取 |

## MOSS 文生图（Moody Moss V5 Spectrum 1080p）

| 项 | 实测值（2026-11-28） |
|---|---|
| 分辨率 | 基础 `1280×720` → 1.5× 二采 **`1920×1088`**（横构图默认，32 对齐）；竖构图 `720×1280` → **`1088×1920`** |
| 采样 | 一采 `er_sde / simple / cfg 3 / 18 步 (0→15)` → `LatentUpscaleBy (bicubic 1.5×)` → 二采 `er_sde / simple / cfg 3 / 25 步 (5→25)`，二采种子自动 `seed - 7` |
| 加速 | `ModelAttentionBackend (comfy kitchen attention)` + `SpectrumMOSSImageAdaptive` + `ModelSamplingAuraFlow (shift=5)` |
| 耗时 | **70.1s**（`--free` 冷启动含加载模型）；**65.1s/张**（模型已热） |
| 连续出图 | 横屏 `1920×1088` + 竖屏 `1088×1920` 连跑 2 张无 OOM，换尺寸不重建模型 |
| 模型 | `Moss\Moody-Moss-Mix-V6_00001__clean-fp8` + `qwen3.5_9b_ultra_uncensored_heretic_int8_convrot` + `flux2-vae`（不挂 LoRA，不走 4K SeedVR2） |
| 身份一致性 | 同角色换装不要重 T2I，改走 Qwen 多图编辑（§4） |
