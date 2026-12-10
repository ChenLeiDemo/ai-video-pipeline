# Changelog

## MOSS 切去审查 TE + 移除 Singularity v2 LoRA — 2026-12-10

- **MOSS 切换去审查 TE**：`templates/moss_t2i.json`、`reference/requirements.json`、`INSTALL.md`、`reference/constants.md`、`reference/nodes.md` 的 `qwen3.5_9b_int8_convrot.safetensors` 全部切换为 `qwen3.5_9b_ultra_uncensored_heretic_int8_convrot.safetensors`（同种子 `2026121201` 实测 A/B 通过）。
- **移除 H3 `singularity_v2` LoRA**：`templates/h3_pass1.json`（现 28 节点）与 `templates/h3_pass2.json`（现 33 节点）移除节点 `78`（`minimax_h3_singularity_v2_lora_avg_rank_351_bf16.safetensors`），由 `65 MysticXXX (0.5)` 直连 `79 pika_h3_flex (1.0)`；同步更新 `requirements.json`、`SKILL.md`、`constants.md`、`nodes.md` 与 `README.md`。

## P5 产出路径集中（本地施工，未推送） — 2026-12-10

- **产出根改到计划旁边**：`batch.mjs` 未传 `--out` 时，产出根从 `COMFY_OUTPUT/<PREFIX>` 改为计划文件（或 `--production-dir` 探测到的投产包目录）所在目录下的 `<PREFIX>` 子目录；`COMFY_OUTPUT` 只作 ComfyUI 读写源图的根，硬编码路径兜底只保留给 ComfyUI 本身的定位，不再作产出根。
- **中间产物分区**：`batch.log`、`batch_runs.jsonl`、`seeds.jsonl`、`batch_report.json` 写产出根 `_logs/`；各作业图谱 JSON（`*_plate.json`、`*_video.json`、`*_t2i.json`、`*_image.json`）写 `_graphs/`；裁脸目录与尾帧中间文件写 `_tmp/`；三个分区在启动时自动建立。`seeds.jsonl` 召回先读 `_logs/`，旧位置（产出根根部 / 当前目录 / 资产目录）兼容存量。
- **归档进 assets/ 分区**：上游编译层 `archiveFile` 统一加 `assets/` 前缀（段成片、站位定格帧、资产作业、环视作业），`batch.mjs` 按 `OUT_ROOT/archiveFile` 落盘、总装按 `assemble-plan.json` 的 `file` 逐字读取，两边同源自动对齐；返修计划的 `rework/` 版本化路径不变。
- **存量归拢不在本次范围**：既有散落产物（ComfyUI 输出目录、项目 outputs 等）未做搬移，归拢时须先复制验证再清旧位。

## 一采模板正式启用 spark-attn — 2026-12-10

- **pass1 加节点 `8`**：`templates/h3_pass1.json` 在 SigmaShift(7) 与 LoRA 链(65) 之间插入 `BlockSparseAttention (spark-attn, keep_percent=20, start/end=0.2/0.9, dense_blocks=0-2,-1, sink=exact_kv_and_rows)`；依据 ComfyUI 0.48.1 升级后 E02-15（175f）A/B 实测：569.52s vs 0.47.1 基线 594.39s，4 个时间点抽帧无网格纹理（收益含 0.48.1 MLP 分块，Spark 单独归因待隔离实测）。第三方 `ComfyUI-Spark-H3` 包已卸载（官方原生节点覆盖）。pass2 模板未动。
- **文档同步**：SKILL.md §5/§11 与文件地图、`reference/constants.md`、`reference/nodes.md`、`README.md` 中"一采已移除节点 8"的旧禁令全部改写为已启用状态。

## 远程补缺修复（种子哈希兜底与校验对账） — 2026-12-10

- **种子兜底改剧名哈希**：种子优先级改为 `--seed` > 作业种子 > 计划 `defaultSeed` > 历史召回 > 剧名哈希（与编译层逐字同算法：剧名先切生成后缀再哈希）> 常量末位；常量仅在计划缺剧名信息时触发且日志明示警告，干跑头部输出计划种子预览。
- **校验脚本对账**：`check_graph.mjs` 新增可选 `--seed/--width/--height` 校验——Qwen 图 latent 必须属于现行规格集（仅横屏 1920×1088），旧规格报错写明重新导出；主种子节点值必须与计划种子一致；`batch.mjs` 四处校验调用同步传参。旧规格包被拦属预期行为。
- **文档同步**：停机核验改双节奏 7 项（第 0 项实边对齐置顶）与重试纪律，节点与常量参考同步新规格口径（H3 视频链内容不动）。

## 全链路信息承接与空间站位修复配套 — 2026-12-10

- **种子确定性**：`batch.mjs` 种子优先级改为 `--seed` > 作业 `seed` > 计划级 `defaultSeed` > `seeds.jsonl` 召回 > 常量 `202612091`，废除随机抽种；实际使用种子回写 `seeds.jsonl` 供重跑召回。
- **画幅与分辨率**：视频作业画幅自动规范化（`9:16` → `9:16 (Portrait Widescreen)`）；Qwen 图缺省尺寸按画幅分支并与 MOSS 母稿对齐为横屏 `1920×1088` / 竖屏 `1088×1920`，双模板（默认与 bfs）节点 125 默认同步。
- **尾帧与链式供料**：尾帧抽取统一为末尾 5 帧并生成接触条（`-fps_mode passthrough`，失败回退单帧）；定格帧作业（`kind: image`）支持 `@tail` 引用借尾帧，干跑预览同步识别。
- **双节奏停机**：新增 `--stop-after-plate` 逐段停机（新出一段视频后下一段定格帧生成即停并写核验单），与全量 `--plates-only` 并存；核验单置顶同桌/同地标实边对齐项，同一失败连败 2 次的重试纪律写入核验单头部。
- **Qwen 统一 16:9 与显存复测**：Qwen 图不再按项目画幅切竖屏，一律横屏 `1920×1088` 出图（校验规格集同步收窄为仅此一项）；RTX 5060 Laptop 8GB 五参考图实测生成 255.6s、显存峰值 7376MiB（总 8151MiB）无 OOM、输出尺寸精确，原生直出成立，README 与常量参考的历史数字已标注。
