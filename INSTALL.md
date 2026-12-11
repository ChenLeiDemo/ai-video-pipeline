# 安装与验收

新机器上从零装到能跑，按顺序做。**所有“缺什么”的判定以 `scripts/doctor.mjs` 为准**，它读 `reference/requirements.json`。

## 1. ComfyUI

- 版本：0.46.x（模板按这个版本的节点 schema 与动态显存行为验证）。
- Desktop 或 portable 都行；记住它的 `input` / `output` 目录实际路径。

## 2. Node

- ≥ 18（脚本用 ESM + fetch + FormData）。
- 验证：`node -v`。

## 3. 节点包

模板用到 47 个节点类（清单见 `reference/requirements.json` 的 `classes`）。装齐这些包：

| 包 | 提供的类（示例） |
|---|---|
| `comfyui-vrgamedevgirl` | `MiniMaxH3ReferenceToVideo`、`MMH3UltimateUpscale`、`MMH3TemporalSplitParams`、`MinimaxH3LatentUpscaler3D`、`BlockSparseAttention`、`ModelAttentionBackend`、`MiniMaxH3SigmaShift`、`LTXVSeparateAVLatent`、`LTXVConcatAVLatent`、`QwenImage21Cache` |
| `ComfyUI-VideoHelperSuite` | `VHS_VideoCombine` |
| `rgthree-comfy` | `Seed (rgthree)` |
| `comfyui-spectrum-moss` | `SpectrumMOSSImageAdaptive` |
| `ComfyUI_essentials` | `SimpleMath+` |
| MiniMax H3 支持包（你装的那个 H3 运行库） | `MiniMaxH3` 模型加载相关 |

核心类（`UNETLoader`、`CLIPLoader`、`VAELoader`、`KSamplerAdvanced`、`LatentUpscaleBy`、`ModelSamplingAuraFlow`、`SaveImage`、`EmptyFlux2LatentImage`…）随 ComfyUI 自带。

装完重启 ComfyUI，跑 `doctor` 看 `缺节点类` 是否为空。

## 4. 模型

按 loader 类型放到对应目录（`models/<type>/`），文件名必须**完全一致**：

| 目录 | 文件 |
|---|---|
| `diffusion_models` | `Moss\Moody-Moss-Mix-V6_00001__clean-fp8.safetensors`、`Qwen2.1\qwen-image-2.1-turbo-int8_convrot.safetensors`、`Minimax\minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors` |
| `text_encoders` | `qwen3.5_9b_ultra_uncensored_heretic_int8_convrot.safetensors`、`qwen3vl_8b_int8_convrot_uc.safetensors`、`qwen3vl_32b_minimax_h3_int8_convrot.safetensors` |
| `vae` | `flux2-vae.safetensors`、`qwen_image_2.1_vae_bf16.safetensors`、`minimax\minimax_h3_audio_vae_fp32.safetensors`、`minimax\minimax_h3_video_vae_fp16.safetensors` |
| `loras` | `Minimax\MysticXXX_MMH3-V5-ref2va.safetensors`、`Minimax\pika_h3_flex_ref2va_v1_bf16.safetensors`、`Qwen2.1 一致性无偏移_GH_V1.0.safetensors`（仅 `--qwen-template bfs` 旧版回退时另需 `Qwen21-bfs_head_v1.1_qwen_2.1.safetensors`、`Qwen21-bfs_body_swap_v1.0_qwen_2.1.safetensors`） |
| `latent_upscale_models` | `minimax_h3_latent_upscaler_3d_fp16.safetensors` |

## 5. ffmpeg

用 ComfyUI venv 里的 `imageio_ffmpeg` 自带二进制（系统 PATH 通常没有）：

```
<portable根>/python_embeded/Lib/site-packages/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v9.0.2.exe
```

没有就 `pip install imageio-ffmpeg`。

## 6. 环境变量

| 变量 | 示例 |
|---|---|
| `COMFY_BASE` | `http://127.0.0.1:8188` |
| `COMFY_INPUT` | `D:/ComfyUI_windows_portable/ComfyUI/input` |
| `COMFY_OUTPUT` | `D:/ComfyUI_windows_portable/ComfyUI/output` |
| `COMFY_FFMPEG` | 上面 ffmpeg 的完整路径 |

不设也能跑，但默认值是作者机器路径。

## 7. 验收

```bash
node scripts/doctor.mjs
```

全 OK 后，用模板自检：

```bash
node scripts/check_graph.mjs templates/h3_pass2.json   # 应失败：占位符未填
```


自检**只应报 1 条**，并直接列出要填的字段，例如：

```
ERROR 占位符未填: 9.prompt, 57.image, 206.image, 209.image
```

模板**不携带任何示例参考图**——`LoadImage.image` 同样是占位（`REPLACE_WITH_REF1.png`）。真正必需的是参考图**本身**（多图编辑必须接图，I2VA 必须有首帧），但具体文件名由你按本项目填。占位符未填时跳过文件存在性检查；填齐后才逐个校验，缺失会明确报错并要求先 `POST /upload/image` 或拷进 `COMFY_INPUT`。
失败说明脚本在工作；再拿一个真实小样跑通一次生成，即安装完成。

## 8. 分辨率：一采 VSR 直出与备选二采总装

- 默认一采（`h3_pass1.json`，`≤ 8s / 192 帧`）：`0.7MP`（`640×1152` / `1152×640`）经内置 `RTXVideoSuperResolution` 2× 直出 **`1280×2304`**（横屏 **`2304×1280`**），总装无需再放大；备选二采（`h3_pass2.json`，`> 8s` 长镜头）：`0.2MP` 一采 `352×608` → 二采 `704×1216`（横屏 `1216×704`）。
- 总装默认 `mode: "fit"`：等比放进 1080p 画布，两侧补黑边，**不裁切、不拉伸**。
- `mode: "crop"` 会填满 1080p 并裁掉约 3% 边缘；`mode: "native"` 保持源码尺寸不缩放。
- 备选二采的 704p 放大到 1080p **不会增加细节**，只是重采样；要真细节，优先拆片走默认一采 VSR 2×，或先跑 SeedVR2（另装模型）再总装、或直接 `native` 交付 `1216×704`。

## 9. 常见问题

| 现象 | 原因 |
|---|---|
| `doctor` 报缺节点类 | 节点包没装 / 没重启 |
| `doctor` 报缺模型 | 目录放错（unet 放进了 checkpoints）或文件名/子目录不一致 |
| `400 custom_validation_failed` | LoadImage 文件不在 input |
| `500 Server got itself in trouble` | 提交了画布 JSON，或中文未按 UTF-8 发送 |
| 二采 OOM | 帧数 > 192 没带 `34` 分块 |
