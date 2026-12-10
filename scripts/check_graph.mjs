#!/usr/bin/env node
// 提交前校验：占位符、节点类、必填、连线、参考图数量、帧数、分块、输出前缀
// 用法: node check_graph.mjs <graph.json> [--frames N] [--images N] [--pictures N] [--seed N] [--width N --height N]
//        [--base http://127.0.0.1:8188] [--allow-default-prefix]
import fs from 'node:fs';

const args = process.argv.slice(2);
const file = args.find(a => !a.startsWith('--'));
const val = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const has = name => args.includes(name);

async function main() {
  if (!file) {
    console.error('用法: node check_graph.mjs <graph.json> [--frames N] [--images N] [--pictures N] [--base URL]');
    return 1;
  }

  const base = val('--base', process.env.COMFY_BASE || 'http://127.0.0.1:8188').replace(/\/$/, '');
  const errors = [];
  const warnings = [];
  const err = m => errors.push(m);
  const warn = m => warnings.push(m);

  const raw = fs.readFileSync(file, 'utf8');
  const hasPlaceholder = raw.includes('REPLACE_WITH');
  let parsed;
  try { parsed = JSON.parse(raw); } catch (e) { console.error('JSON 解析失败:', e.message); return 1; }
  const g = parsed.prompt && typeof parsed.prompt === 'object' ? parsed.prompt : parsed;
  if (hasPlaceholder) {
    const ph = [];
    for (const [id, n] of Object.entries(g)) {
      for (const [k, v] of Object.entries(n.inputs || {})) {
        if (typeof v === 'string' && v.includes('REPLACE_WITH')) ph.push(`${id}.${k}`);
      }
    }
    err(ph.length ? `占位符未填: ${ph.join(', ')}` : '还有 REPLACE_WITH_* 占位符');
  }

  const res = await fetch(`${base}/object_info`);
  if (!res.ok) { console.error('无法读取 /object_info，ComfyUI 没开或地址不对:', res.status); return 2; }
  const oi = await res.json();

  // 1. 节点类 / 必填 / 连线
  for (const [id, n] of Object.entries(g)) {
    const def = oi[n.class_type];
    if (!def) { err(`${id}: 未知节点类 ${n.class_type}`); continue; }
    const req = Object.keys((def.input || {}).required || {});
    const have = new Set(Object.keys(n.inputs || {}));
    for (const k of req) {
      if (!have.has(k) && ![...have].some(h => h.startsWith(`${k}.`))) err(`${id}.${k} 必填缺失`);
    }
    for (const [k, v] of Object.entries(n.inputs || {})) {
      if (Array.isArray(v) && typeof v[0] === 'string' && !g[v[0]]) err(`${id}.${k} 指向不存在的节点 ${v[0]}`);
    }
  }

  // 2. 输入文件
  const listFor = cls => {
    const inp = oi[cls]?.input?.required || {};
    for (const v of Object.values(inp)) {
      if (Array.isArray(v[0])) return v[0];
      if (v[0] === 'COMBO' && v[1]?.options) return v[1].options;
    }
    return [];
  };
  const imageList = new Set(listFor('LoadImage'));
  // 占位符未填时跳过文件存在性检查：图本来就不会跑，报缺失只是噪音
  for (const [id, n] of Object.entries(g)) {
    if (!hasPlaceholder && n.class_type === 'LoadImage' && !imageList.has(n.inputs?.image)) {
      err(`${id}: input 目录没有 ${n.inputs?.image}（先 POST /upload/image 或复制到 COMFY_INPUT 指向的目录）`);
    }
  }

  // 3. 参考图数量 vs 提示词里的 <imageN> / <Picture N>
  const resolveStr = v => (typeof v === 'string' ? v : Array.isArray(v) ? String(g[v[0]]?.inputs?.value ?? '') : '');
  const h3Node = g['9']?.class_type === 'MiniMaxH3ReferenceToVideo'
    ? g['9']
    : g['6']?.class_type === 'MiniMaxH3ReferenceToVideo'
      ? g['6']
      : null;
  const h3Id = h3Node === g['9'] ? '9' : '6';
  const prompt = h3Node
    ? resolveStr(h3Node.inputs?.prompt)
    : (g['83']?.inputs?.value ?? g['627']?.inputs?.text ?? g['1']?.inputs?.text ?? '');
  const maxTag = re => {
    const m = [...String(prompt).matchAll(re)].map(x => Number(x[1]));
    return m.length ? Math.max(...m) : 0;
  };

  if (g['125']?.class_type === 'TextEncodeQwenImage21GH') {
    const wired = Object.keys(g['125'].inputs || {}).filter(k => /^image_\d\d$/.test(k)).length;
    const tagged = maxTag(/<image(\d+)>/g);
    if (wired === 0) warn('125 没有接任何参考图，会退化成文生图');
    // 上游 blockingPlate 已由编译器将 <Picture N> 机械转写为 <imageN>；旧包或单图编辑无标注时仅作提示
    if (wired !== tagged && !raw.includes('REPLACE_WITH')) {
      if (tagged === 0) warn(`提示词没有 <imageN> 标注，按接线顺序喂 ${wired} 张参考图`);
      else err(`生图参考图数量不一致：已接 ${wired} 张，提示词里最大 <image${tagged}>`);
    }
    const expect = val('--images', null);
    if (expect && Number(expect) !== wired) err(`预期参考图 ${expect} 张，实际接 ${wired} 张`);
  }

  if (h3Node) {
    const wired = Object.keys(h3Node.inputs || {}).filter(k => k.startsWith('ref_images.ref_image_')).length;
    const tagged = maxTag(/<Picture\s*(\d+)>/g);
    if (wired !== tagged && !raw.includes('REPLACE_WITH')) err(`视频参考图数量不一致：已接 ${wired} 张，提示词里最大 <Picture ${tagged}>`);
    const expect = val('--pictures', null);
    if (expect && Number(expect) !== wired) err(`预期 Picture ${expect} 张，实际接 ${wired} 张`);
    if (h3Node.inputs?.ref_image_size === 'max') warn(`${h3Id}.ref_image_size=max 会慢数倍，除非有明确理由`);
  }

  // 3b. Qwen latent 规格与种子对账（可选参数，未传则跳过；batch 调用时必传）
  {
    const expectW = val('--width', null); const expectH = val('--height', null);
    if (g['125']?.class_type === 'TextEncodeQwenImage21GH' && (expectW || expectH)) {
      const lw = g['125'].inputs?.latent_width; const lh = g['125'].inputs?.latent_height;
      const specOk = (Number(lw) === 1920 && Number(lh) === 1088) || (Number(lw) === 1088 && Number(lh) === 1920);
      if (!specOk) err(`125.latent ${lw}x${lh} 不在现行规格集 {1920x1088, 1088x1920}，旧包规格已过期，请从 ai-drama-skills 重新导出 batch-plan`);
      else if (expectW && expectH && (Number(expectW) !== Number(lw) || Number(expectH) !== Number(lh))) err(`声明尺寸 ${expectW}x${expectH} 与 125.latent ${lw}x${lh} 不一致`);
    }
    const expectSeed = val('--seed', null);
    if (expectSeed !== null && expectSeed !== '') {
      const seedNodes = [['67', 'noise_seed'], ['649', 'seed'], ['15', 'seed']].filter(([id, k]) => g[id]?.inputs && k in g[id].inputs);
      for (const [id, k] of seedNodes) {
        if (Number(g[id].inputs[k]) !== Number(expectSeed)) err(`${id}.${k}=${g[id].inputs[k]} 与计划种子 ${expectSeed} 不一致`);
      }
      if (!seedNodes.length) warn('未找到主种子节点（67/649/15），种子未对账');
    }
  }

  // 4. 帧数与分块
  const formula = 'max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17';
  const [secId, exprId] = g['67']?.class_type === 'PrimitiveFloat' && g['66']?.class_type === 'ComfyMathExpression'
    ? ['67', '66']
    : g['17']?.class_type === 'PrimitiveFloat' && g['40']?.class_type === 'ComfyMathExpression'
      ? ['17', '40']
      : [null, null];
  if (secId && exprId) {
    const sec = Number(g[secId].inputs?.value);
    const exprStr = String(g[exprId].inputs?.expression ?? '').trim();
    const isLiteralFrames = /^\d+$/.test(exprStr);
    const n = Math.max(5, Math.round(sec * 24));
    const formulaFrames = n + ((22 - (n % 17)) % 17);
    const frames = isLiteralFrames ? Number(exprStr) : formulaFrames;
    if (isLiteralFrames) {
      if (frames < 5 || (frames - 5) % 17 !== 0) {
        err(`${exprId}.expression=${frames} 不是合法的 17k+5 帧数（合法值为 5, 22, 39, …, 192, …）`);
      }
    } else if (exprStr !== formula) {
      warn(`${exprId} 的公式被改过，帧数不再受 17k+5 保护`);
    }
    const expect = val('--frames', null);
    if (expect && Number(expect) !== frames) {
      err(`预期 ${expect} 帧，按 ${isLiteralFrames ? `${exprId}.expression=${exprStr}` : `${secId}.value=${sec}`} 实得 ${frames} 帧`);
    }
    const isSplitCls = c => c === 'MMH3TemporalSplitParams' || c === 'MMH3TemporalSplitParamsV10';
    const splitId = isSplitCls(g['34']?.class_type) ? '34' : isSplitCls(g['98']?.class_type) ? '98' : null;
    const splitNode = splitId ? g[splitId] : null;
    const isPass2 = Boolean(
      g['31']?.class_type === 'MMH3UltimateUpscale'
      || g['31']?.class_type === 'MMH3SplitUpscale'
      || g['113']?.class_type === 'MMH3UltimateUpscale'
      || g['113']?.class_type === 'CreateVideo'
      || g['118']
    );
    if (isPass2 && frames > 192 && !splitNode) err(`${frames} 帧但缺时间分块节点（34/98），二采大概率 OOM`);
    if (!isPass2 && frames > 192 && Number(g['12']?.inputs?.megapixels ?? 0) >= 0.5) {
      warn(`${frames} 帧超过 0.7MP 一采实测上限（192 帧 / 8s），8GB 显存大概率 OOM，建议改用 h3_pass2.json（--pass2）`);
    }
    const chunkLen = Number(splitNode?.inputs?.chunk_frames ?? splitNode?.inputs?.chunk_length);
    if (isPass2 && frames > 192 && splitNode && chunkLen > 153) {
      warn(`chunk_frames/chunk_length=${chunkLen}，8GB 建议保持 153 或更低`);
    }
  }

  // 5. 输出前缀
  const defaults = new Set(['agent_test/KF', 'agent_test/P1', 'agent_test/P2', 'MOSS/asset', 'video/放大后']);
  for (const [id, n] of Object.entries(g)) {
    if (!['SaveImage', 'VHS_VideoCombine', 'SaveVideo'].includes(n.class_type)) continue;
    const p = n.inputs?.filename_prefix;
    if (!p) err(`${id} 没有 filename_prefix`);
    else if (defaults.has(p) && !has('--allow-default-prefix')) warn(`${id} 还是模板默认前缀 ${p}`);
  }

  for (const w of warnings) console.log('WARN', w);
  for (const e of errors) console.log('ERROR', e);
  console.log(errors.length ? `\n未通过（${errors.length} 个错误）` : `\n通过（${warnings.length} 个警告）`);
  return errors.length ? 1 : 0;
}

process.exitCode = await main();
