#!/usr/bin/env node
// 批量执行：支持 plan.json，或直接吃投产包目录（--production-dir）
// 投产包目录优先读包内 batch-plan.json（comfy-production 2.1 作业级契约：分片作业、站位定格帧、
// 逐作业 renderMode / expectedFrames）；目录里没有 batch-plan.json 才回退解析段卡 index.md（1.x 旧包）。
// 直接把 batch-plan.json 当 plan 文件传入等价。默认走 h3_pass1.json（0.7MP 一采单出，≤8s/192帧）；
// 旧包 >8s 长镜头加 --pass2 切回 h3_pass2.json（新版包照作业 renderMode 执行，不看 --pass2）
// 用法:
//   node batch.mjs plan.json [--prefix agent] [--assets DIR] [--base URL] [--timeout 2400] [--pass2] [--plates-only] [--stop-after-plate] [--seed N] [--qwen-template default|bfs|PATH] [--crop-face] [--force]
//   node batch.mjs --production-dir DIR [--assets DIR] [--only E01-03,E01-04] [--prefix EP01] [--pass2] [--plates-only] [--stop-after-plate] [--seed N] [--dry] [--force]
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { probe } from './probe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const INPUT = process.env.COMFY_INPUT || 'D:/ComfyUI_windows_portable/ComfyUI/input';
const OUTPUT = process.env.COMFY_OUTPUT || 'D:/ComfyUI_windows_portable/ComfyUI/output';
const POLL_MS = Math.max(50, Number(process.env.COMFY_POLL_MS) || 5000);
const FF = process.env.COMFY_FFMPEG
  || 'D:/ComfyUI_windows_portable/python_embeded/Lib/site-packages/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v9.0.2.exe';
const QWEN_SLOT = { 1: ['54', '318'], 2: ['127', '319'], 3: ['129', '320'], 4: ['141', '321'], 5: ['142', '322'], 6: ['143', '323'], 7: ['144', '324'], 8: ['145', '325'] };
const H3_SLOT = { 1: '57', 2: '206', 3: '209', 4: '212', 5: '213', 6: '214', 7: '215', 8: '216' };
const FORMULA = 'max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17';

const args = process.argv.slice(2);
const val = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const has = name => args.includes(name);
const VALUE_FLAGS = new Set(['--prefix', '--assets', '--base', '--timeout', '--production-dir', '--only', '--out', '--qwen-template', '--seed']);
let planFile = null;
for (let i = 0; i < args.length; i++) {
  if (VALUE_FLAGS.has(args[i])) { i++; continue; }
  if (!args[i].startsWith('--') && !planFile) { planFile = args[i]; break; }
}

const BASE = val('--base', process.env.COMFY_BASE || 'http://127.0.0.1:8188').replace(/\/$/, '');

const PROD_DIR = val('--production-dir', null);
const ONLY = val('--only', null) ? new Set(val('--only', '').split(',').map(s => s.trim()).filter(Boolean)) : null;
const DRY = has('--dry');
const PREFIX = val('--prefix', PROD_DIR ? path.basename(path.resolve(PROD_DIR)) : 'agent');
const INPUT_PREFIX = PREFIX.replace(/[\\/:*?"<>|]/g, '_');
const inputName = base => (INPUT_PREFIX ? `${INPUT_PREFIX}__${base}` : base);
// 未给 --assets 时按项目布局找母稿目录（05-资产/母稿 → 05-资产 → cwd），省得每次手传
function defaultAssets() {
  const roots = [process.cwd(), PROD_DIR ? path.resolve(PROD_DIR, '..') : null];
  for (const root of roots) {
    if (!root) continue;
    for (const sub of ['05-资产/母稿', '05-资产']) {
      const p = path.join(root, sub);
      if (fs.existsSync(p)) return p;
    }
  }
  return process.cwd();
}
const ASSETS = val('--assets', defaultAssets());
const TIMEOUT = Number(val('--timeout', '2400'));
const PASS2 = has('--pass2');
const PLATES_ONLY = has('--plates-only');
const STOP_AFTER_PLATE = has('--stop-after-plate');
const CLI_SEED_RAW = val('--seed', null);
const CLI_SEED = (CLI_SEED_RAW !== null && CLI_SEED_RAW !== '' && Number.isFinite(Number(CLI_SEED_RAW))) ? Math.floor(Number(CLI_SEED_RAW)) : null;
if (CLI_SEED_RAW !== null && CLI_SEED === null) console.error(`⚠️ --seed ${CLI_SEED_RAW} 不是整数，已忽略`);
const QWEN_TPL = val('--qwen-template', 'default');
const CROP_FACE = has('--crop-face');
const CROP_FACE_REPLACE = args.includes('--crop-face=replace');
const VIDEO_KIND = PASS2 ? 'p2' : 'p1';
const VIDEO_SAVE_NODE = PASS2 ? '114' : '116';
// 新版投产包（comfy-production 2.1+）：包头声明契约，作业自带 renderMode / expectedFrames
let V21 = false;
let OUT_ROOT = path.join(OUTPUT, PREFIX);
// P5 产出集中（2026-12-10）：中间产物按产出根分区存放——日志与账本进 _logs、图谱 JSON 进 _graphs、
// 裁脸与尾帧等中间文件进 _tmp。main() 定下 OUT_ROOT 后由 initLayout() 重算并建立目录；
// 在此之前（参数解析期）先指向当前目录兜底，log() 写失败不中断主流程
let LOGS_DIR = process.cwd();
let GRAPHS_DIR = process.cwd();
let TMP_DIR = process.cwd();
function initLayout() {
  LOGS_DIR = path.join(OUT_ROOT, '_logs');
  GRAPHS_DIR = path.join(OUT_ROOT, '_graphs');
  TMP_DIR = path.join(OUT_ROOT, '_tmp');
  for (const d of [OUT_ROOT, LOGS_DIR, GRAPHS_DIR, TMP_DIR]) fs.mkdirSync(d, { recursive: true });
}
const FORCE = has('--force');

const log = m => {
  const s = `[${new Date().toISOString().slice(11, 19)}] ${m}`;
  console.log(s);
  try {
    fs.appendFileSync(path.join(LOGS_DIR, 'batch_runs.jsonl'), '');
    fs.appendFileSync(path.join(LOGS_DIR, 'batch.log'), s + '\n');
  } catch {}
};

const qwenTplPath = QWEN_TPL === 'bfs'
  ? path.join(HERE, '../templates/qwen_edit_bfs.json')
  : (QWEN_TPL && QWEN_TPL !== 'default' && QWEN_TPL !== 'nobfs'
    ? path.resolve(QWEN_TPL)
    : path.join(HERE, '../templates/qwen_edit.json'));

const tpl = {
  qwen: JSON.parse(fs.readFileSync(qwenTplPath, 'utf8')).prompt,
  p1: JSON.parse(fs.readFileSync(path.join(HERE, '../templates/h3_pass1.json'), 'utf8')).prompt,
  p2: JSON.parse(fs.readFileSync(path.join(HERE, '../templates/h3_pass2.json'), 'utf8')).prompt,
  moss: JSON.parse(fs.readFileSync(path.join(HERE, '../templates/moss_t2i.json'), 'utf8')).prompt,
};

function pyRound(x) {
  const f = Math.floor(x);
  const d = x - f;
  if (Math.abs(d - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1;
  return Math.round(x);
}

function t2iDims(t2i) {
  const scale = 1.5;
  const baseW = t2i.baseWidth ?? Math.max(256, Math.round(((t2i.width ?? 1920) / scale) / 16) * 16);
  const baseH = t2i.baseHeight ?? Math.max(256, Math.round(((t2i.height ?? 1088) / scale) / 16) * 16);
  const outW = pyRound((baseW / 16) * scale) * 16;
  const outH = pyRound((baseH / 16) * scale) * 16;
  return { baseW, baseH, outW, outH };
}

function buildT2i(job) {
  const g = structuredClone(tpl.moss);
  const { baseW, baseH } = t2iDims(job.t2i);
  g['627'].inputs.text = job.t2i.prompt;
  g['649'].inputs.seed = job.t2i.seed ?? job.seed ?? 1;
  g['698'].inputs.width = baseW;
  g['698'].inputs.height = baseH;
  g['732'].inputs.filename_prefix = `${PREFIX}/${job.id}`;
  return g;
}

let inputList = new Set();
async function loadInputs() {
  const r = await fetch(`${BASE}/object_info/LoadImage`).then(x => x.json());
  const v = (r.LoadImage || r).input.required.image;
  inputList = new Set(Array.isArray(v[0]) ? v[0] : v[1]?.options || []);
}
async function upload(filePath, name) {
  const fd = new FormData();
  fd.append('image', new Blob([fs.readFileSync(filePath)]), name);
  fd.append('type', 'input');
  fd.append('overwrite', 'true');
  const res = await fetch(`${BASE}/upload/image`, { method: 'POST', body: fd });
  if (!res.ok) throw new Error(`上传 ${name} 失败 HTTP ${res.status}`);
  inputList.add(name);
  log(`  上传 ${name}`);
}
// 本次批跑前序作业已产出的文件（同计划链式资产优先于旧 ASSETS，且新产出强制重传到 ComfyUI input）
const producedInRun = new Map();
function isInputAlreadySynced(srcPath, dstName) {
  const dstPath = path.join(INPUT, dstName);
  if (samePath(srcPath, dstPath)) return true;
  if (!fs.existsSync(dstPath) || !fs.existsSync(srcPath)) return false;
  const srcStat = fs.statSync(srcPath);
  const dstStat = fs.statSync(dstPath);
  if (srcStat.size !== dstStat.size) return false;
  return fs.readFileSync(srcPath).equals(fs.readFileSync(dstPath));
}
function samePath(a, b) {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return process.platform === 'win32' ? pa.toLowerCase() === pb.toLowerCase() : pa === pb;
}
function recordProduced(filePath, relArchive, fresh) {
  const rec = { path: filePath, fresh: Boolean(fresh) };
  producedInRun.set(path.basename(filePath), rec);
  if (relArchive) {
    producedInRun.set(relArchive, rec);
    producedInRun.set(path.basename(relArchive), rec);
  }
  return rec;
}
function resolveRef(ref) {
  const hit = producedInRun.get(ref) || producedInRun.get(path.basename(ref));
  if (hit && fs.existsSync(hit.path)) return hit.path;
  if (path.isAbsolute(ref) && fs.existsSync(ref)) return ref;
  for (const dir of [ASSETS, OUT_ROOT, INPUT]) {
    if (!dir) continue;
    const p = path.join(dir, ref);
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`参考图找不到: ${ref}`);
}
async function ensure(ref) {
  const hit = producedInRun.get(ref) || producedInRun.get(path.basename(ref));
  const p = resolveRef(ref);
  const name = inputName(path.basename(p));
  const dst = path.join(INPUT, name);
  let stale = false;
  if (fs.existsSync(dst)) {
    const srcStat = fs.statSync(p);
    const dstStat = fs.statSync(dst);
    stale = srcStat.size !== dstStat.size || srcStat.mtimeMs > dstStat.mtimeMs + 1000;
  }
  const mustUpload = Boolean(hit && hit.path === p && hit.fresh);
  if (mustUpload || stale || !(inputList.has(name) && fs.existsSync(dst))) {
    await upload(p, name);
    if (hit && hit.path === p) hit.fresh = false;
  }
  return name;
}

async function submit(graph) {
  const body = Buffer.from(JSON.stringify({ prompt: graph, client_id: 'pi-batch' }), 'utf8');
  const res = await fetch(`${BASE}/prompt`, { method: 'POST', headers: { 'Content-Type': 'application/json; charset=utf-8' }, body });
  const data = await res.json();
  if (res.status !== 200) throw new Error(`提交失败 ${res.status}: ${JSON.stringify(data).slice(0, 1200)}`);
  return data.prompt_id;
}

async function wait(id, timeoutSec) {
  const started = Date.now();
  const deadline = started + timeoutSec * 1000;
  while (Date.now() < deadline) {
    await new Promise(r => setTimeout(r, POLL_MS));
    const h = await fetch(`${BASE}/history/${id}`).then(r => r.json());
    const e = h[id];
    if (!e) continue;
    const fail = (e.status?.messages || []).find(m => m[0] === 'execution_error');
    if (fail) throw new Error(`执行失败 ${id}: ${JSON.stringify(fail[1]).slice(0, 1000)}`);
    const files = [];
    for (const [node, out] of Object.entries(e.outputs || {})) {
      for (const list of Object.values(out)) {
        if (!Array.isArray(list)) continue;
        for (const f of list) {
          if (!f || typeof f !== 'object' || !f.filename) continue;
          const sub = f.subfolder ? `${f.subfolder}/` : '';
          files.push({ node, name: f.filename, abs: f.fullpath || `${OUTPUT}/${sub}${f.filename}` });
        }
      }
    }
    return { files, secs: Number(((Date.now() - started) / 1000).toFixed(1)) };
  }
  throw new Error(`超时 ${id}`);
}

function framesFor(seconds) {
  const n = Math.max(5, Math.round(seconds * 24));
  return n + ((22 - (n % 17)) % 17);
}

function buildImage(job, resolvedRefs = null, promptOverride = null) {
  const g = structuredClone(tpl.qwen);
  const refs = resolvedRefs ?? job.image.refs;
  if (refs.length < 1 || refs.length > 8) throw new Error(`${job.id}: 锚图/站位定格帧参考图需 1~8 张`);
  refs.forEach((name, i) => {
    const [load, resize] = QWEN_SLOT[i + 1];
    g[load].inputs.image = name;
    g[resize].inputs['图像'] = [load, 0];
  });
  for (let n = refs.length + 1; n <= 8; n++) {
    const [load, resize] = QWEN_SLOT[n];
    delete g[load];
    delete g[resize];
    delete g['125'].inputs[`image_0${n}`];
  }
  g['83'].inputs.value = promptOverride ?? job.image.prompt;
  g['67'].inputs.noise_seed = job.image.seed ?? job.seed ?? 1;
  // Qwen 图统一 16:9 横屏出图，不随项目画幅切竖屏（竖屏成片时参考图由 H3 链缩放）
  g['125'].inputs.latent_width = job.image.width ?? 1920;
  g['125'].inputs.latent_height = job.image.height ?? 1088;
  g['64'].inputs.filename_prefix = `${PREFIX}/${job.id}${job.kind === 'image' ? '_PLATE' : '_KF'}`;
  return g;
}

function normalizeAspectRatio(value) {
  const v = String(value ?? '').trim();
  if (v === '9:16') return '9:16 (Portrait Widescreen)';
  if (v === '16:9') return '16:9 (Widescreen)';
  return v;
}

// 抽成片末尾 5 帧：-sseof 回溯 + passthrough 保持原生帧序（ffmpeg v9 已移除 -vsync，统一走 -fps_mode）；失败回退单帧法
function extractTailFrames(src, outBase) {
  const frames = [];
  const r = spawnSync(FF, ['-y', '-hide_banner', '-loglevel', 'error', '-sseof', '-0.3', '-i', src, '-fps_mode', 'passthrough', '-frames:v', '5', `${outBase}_%d.png`]);
  if (r.status === 0) {
    for (let i = 1; i <= 5; i++) {
      const p = `${outBase}_${i}.png`;
      if (fs.existsSync(p)) frames.push(p);
    }
  }
  if (!frames.length) {
    const single = `${outBase}_1.png`;
    const r2 = spawnSync(FF, ['-y', '-hide_banner', '-loglevel', 'error', '-sseof', '-0.2', '-i', src, '-frames:v', '1', single]);
    if (r2.status === 0 && fs.existsSync(single)) frames.push(single);
  }
  if (!frames.length) return { frames: [], lastFrame: null, strip: null };
  let strip = null;
  if (frames.length >= 2) {
    const args = ['-y', '-hide_banner', '-loglevel', 'error'];
    for (const f of frames) args.push('-i', f);
    args.push('-filter_complex', `hstack=inputs=${frames.length}`, `${outBase}_strip.png`);
    const rs = spawnSync(FF, args);
    if (rs.status === 0 && fs.existsSync(`${outBase}_strip.png`)) strip = `${outBase}_strip.png`;
  }
  return { frames, lastFrame: frames[frames.length - 1], strip };
}

function buildVideo(job, refs, pass2 = PASS2) {
  const kind = pass2 ? 'p2' : 'p1';
  const g = structuredClone(pass2 ? tpl.p2 : tpl.p1);
  // 新版包按 expectedFrames 逐字用；旧包仍按秒数吸附 17k+5
  const wantFrames = job.video.expectedFrames ?? framesFor(job.video.seconds);
  if (!pass2 && wantFrames > 192) {
    throw new Error(`${job.id}: 一采 0.7MP 上限 192 帧（8s），当前 ${wantFrames} 帧，该作业需要 h3_pass2`);
  }
  if (refs.length < 1 || refs.length > 8) throw new Error(`${job.id}: 视频参考图需 1~8 张`);
  refs.forEach((name, i) => {
    const node = H3_SLOT[i + 1];
    if (!g[node]) g[node] = { class_type: 'LoadImage', inputs: { image: name } };
    else g[node].inputs.image = name;
    g['9'].inputs[`ref_images.ref_image_${i}`] = [node, 0];
  });
  for (let i = refs.length; i < 8; i++) {
    delete g[H3_SLOT[i + 1]];
    delete g['9'].inputs[`ref_images.ref_image_${i}`];
  }
  g['9'].inputs.prompt = job.video.prompt;
  // expectedFrames 已是 17k+5 网格上的值：按 frames/24 反推秒数，套用原公式即得同一帧数，公式不被改动
  g['67'].inputs.value = job.video.expectedFrames ? wantFrames / 24 : job.video.seconds;
  if (job.video.aspectRatio) g['12'].inputs.aspect_ratio = normalizeAspectRatio(job.video.aspectRatio);
  if (job.video.megapixels) g['12'].inputs.megapixels = job.video.megapixels;
  g['15'].inputs.seed = job.video.seed ?? job.seed ?? 1;
  g['66'].inputs.expression = FORMULA;
  g[pass2 ? '114' : '116'].inputs.filename_prefix = `${PREFIX}/${job.id}/${job.id}_${kind}`;
  return g;
}

// 投产包目录的入口：2.1 包自带 batch-plan.json（作业级），优先直接读它；
// 若传入的是外层目录（如 07-投产包/），自动探测单集子目录（如 production-E01/batch-plan.json）；
// 按段卡 index.md 解析只作 1.x 旧包的回退——新包的段卡是给人看的执行说明（段级时长/帧数），
// 拿它当作业会把已切好的分片重新合并成超限长段（dry 里表现为全段 EXCEEDS_P1_192F）。
function filterPlanByOnly(plan) {
  if (ONLY && Array.isArray(plan?.jobs)) {
    plan.jobs = plan.jobs.filter(j =>
      ONLY.has(j.parentSegmentId) || ONLY.has(j.id)
      || [...ONLY].some(s => j.id.startsWith(`${s}_`)));
  }
  return plan;
}
let RESOLVED_PROD_DIR = null;
function loadProductionPlan(dir) {
  const absDir = path.resolve(dir);
  if (!fs.existsSync(absDir)) throw new Error(`投产包目录不存在: ${absDir}`);
  const bpPath = path.join(absDir, 'batch-plan.json');
  if (fs.existsSync(bpPath)) {
    const plan = JSON.parse(fs.readFileSync(bpPath, 'utf8'));
    if (Array.isArray(plan.jobs) && plan.jobs.length) {
      RESOLVED_PROD_DIR = absDir;
      return filterPlanByOnly(plan);
    }
  }
  // 自动探测一级子目录中的 batch-plan.json（例如 07-投产包/production-E01/batch-plan.json）
  const entries = fs.readdirSync(absDir, { withFileTypes: true });
  const subPlans = entries
    .filter(d => d.isDirectory())
    .map(d => ({ name: d.name, dir: path.join(absDir, d.name), bp: path.join(absDir, d.name, 'batch-plan.json') }))
    .filter(x => fs.existsSync(x.bp));
  if (subPlans.length === 1) {
    const plan = JSON.parse(fs.readFileSync(subPlans[0].bp, 'utf8'));
    if (Array.isArray(plan.jobs) && plan.jobs.length) {
      RESOLVED_PROD_DIR = subPlans[0].dir;
      return filterPlanByOnly(plan);
    }
  }
  if (subPlans.length > 1) {
    throw new Error(`目录 ${absDir} 下发现多个投产包子目录（${subPlans.map(x => x.name).join('、')}），请使用 --production-dir 指定具体子目录`);
  }
  // 1.x 旧包回退：检查 E##-## 段卡目录；若不存在，给出清晰的排错提示（zip 未解压 / 未运行 export）
  const segDirs = entries.filter(d => d.isDirectory() && /^E\d+-\d+$/i.test(d.name));
  if (!segDirs.length) {
    const zips = entries.filter(d => d.isFile() && /\.zip$/i.test(d.name)).map(d => d.name);
    if (zips.length) {
      throw new Error(`目录 ${absDir} 下找不到 batch-plan.json 或 E##-## 段卡目录，但发现压缩包（${zips.join('、')}）。请先解压压缩包，或将 --production-dir 指向解压后的投产包目录`);
    }
    if (fs.existsSync(path.join(absDir, 'production.json'))) {
      throw new Error(`目录 ${absDir} 下只有上游 production.json，没有导出的 batch-plan.json。请先在 ai-drama-skills 运行 comfy-production export 导出投产包目录，再传入 --production-dir`);
    }
    throw new Error(`目录下找不到 batch-plan.json 或 E##-## 段卡子目录: ${absDir}`);
  }
  RESOLVED_PROD_DIR = absDir;
  return parseProductionDir(absDir);
}

function parseProductionDir(dir) {
  const absDir = path.resolve(dir);
  if (!fs.existsSync(absDir)) throw new Error(`投产包目录不存在: ${absDir}`);
  const subdirs = fs.readdirSync(absDir, { withFileTypes: true })
    .filter(d => d.isDirectory() && /^E\d+-\d+$/i.test(d.name))
    .map(d => d.name)
    .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  if (!subdirs.length) throw new Error(`目录下找不到 E##-## 段卡子目录: ${absDir}`);

  const jobs = [];
  for (const segId of subdirs) {
    if (ONLY && !ONLY.has(segId)) continue;
    const mdPath = path.join(absDir, segId, 'index.md');
    if (!fs.existsSync(mdPath)) throw new Error(`缺少段卡: ${mdPath}`);
    const md = fs.readFileSync(mdPath, 'utf8').replace(/\r\n/g, '\n');

    // 解析标题行: # E01-01｜Ref2VA｜12.25s / 294 frames @ 24fps｜9:16
    const hMatch = md.match(/^#\s+([^\s｜|]+)[^\n]*?([\d.]+)s\s*\/\s*(\d+)\s*frames[^\n]*?(9:16|16:9)?/m);
    if (!hMatch) throw new Error(`${segId}/index.md 标题行缺少时长/帧数信息`);
    const seconds = Number(hMatch[2]);
    const frames = Number(hMatch[3]);
    const arRaw = hMatch[4] || '9:16';
    const aspectRatio = arRaw === '16:9' ? '16:9 (Widescreen)' : '9:16 (Portrait Widescreen)';

    // 解析喂图清单表格: | Picture 1 | S04.png | ... |
    const refs = [];
    for (const m of md.matchAll(/^\|\s*Picture\s+(\d+)\s*\|\s*([^|\s]+)\s*\|/gm)) {
      refs[Number(m[1]) - 1] = m[2].trim();
    }
    if (!refs.length || refs.some(r => !r)) throw new Error(`${segId}/index.md 喂图清单解析失败或编号不连续`);

    // 解析 Singularity 提示词代码块
    const pMatch = md.match(/```text\n([\s\S]*?)\n```/);
    if (!pMatch) throw new Error(`${segId}/index.md 缺少 \`\`\`text 提示词代码块`);

    // 解析尾帧来源（comfy-production 1.2.0 导出）: - 首帧来源：抽 `E01-01` 末帧（... soft|hard ...）
    const tailMatch = md.match(/首帧来源：抽\s*`(E\d+-\d+)`\s*末帧(?:（[^）]*\b(soft|hard)\b[^）]*）)?/i);
    const tailFrom = tailMatch ? tailMatch[1] : null;
    const tailMode = tailMatch ? (tailMatch[2]?.toLowerCase() || 'hard') : null;
    if (tailFrom) {
      refs[0] = '@tail';
    }

    jobs.push({
      id: segId,
      archiveDir: path.join(absDir, segId),
      ...(tailFrom ? { tail: tailFrom, tailMode } : {}),
      video: {
        prompt: pMatch[1].trim(),
        seconds,
        expectedFrames: frames,
        aspectRatio,
        refs,
      },
    });
  }
  return { jobs };
}

function pngSize(file) {
  const b = fs.readFileSync(file);
  const i = b.indexOf(Buffer.from('IHDR'));
  return i < 0 ? null : { width: b.readUInt32BE(i + 4), height: b.readUInt32BE(i + 8) };
}

// seeds.jsonl：<id, seed> 行式记录，现行位置在产出根 _logs/；旧位置（产出根根部 / 当前目录 / 资产目录）兼容存量继续认
let SEEDS = null;
// 与 ai-drama-skills 编译层 resolveDefaultSeed 逐字同算法：剧名先切生成后缀再哈希，保证双仓对同一剧名算出同一主种子
function seedFromSourceText(sourceText) {
  const core = String(sourceText ?? '').split(/[·|｜]/)[0].trim();
  const hex = createHash('sha256').update(core || String(sourceText ?? ''), 'utf8').digest('hex').slice(0, 8);
  return (parseInt(hex, 16) % 900000000) + 100000000;
}

function recallSeed(id) {
  if (SEEDS === null) {
    SEEDS = new Map();
    for (const dir of [LOGS_DIR, OUT_ROOT, process.cwd(), ASSETS]) {
      const f = path.join(dir, 'seeds.jsonl');
      if (!fs.existsSync(f)) continue;
      for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
        const t = line.trim();
        if (!t) continue;
        try { const r = JSON.parse(t); if (r.id && r.seed != null) SEEDS.set(r.id, r.seed); } catch {}
      }
    }
  }
  return SEEDS.get(id);
}
function findExisting(id, kind) {
  // 这里读的是 ComfyUI 输出目录（成片在归档前先落在那里），是读取源，不是产出根——产出落盘一律走 OUT_ROOT
  const dir = path.join(OUTPUT, PREFIX);
  if (!fs.existsSync(dir)) return null;
  const isVideo = kind === 'p1' || kind === 'p2';
  const escId = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const t2iRe = kind === '' ? new RegExp(`^${escId}_\\d+.*\\.png$`, 'i') : null;
  const hit = fs.readdirSync(dir).find(f => (t2iRe ? t2iRe.test(f) : f.startsWith(`${id}_${kind}`)) && (isVideo ? /\.(mp4|mov)$/i.test(f) : true));
  return hit ? path.join(dir, hit) : null;
}

async function main() {
  if (!planFile && !PROD_DIR) {
    console.error('用法:\n  node batch.mjs plan.json [--prefix agent] [--assets DIR] [--base URL] [--timeout 2400] [--pass2] [--force]\n  node batch.mjs --production-dir DIR [--assets DIR] [--only E01-03,E01-04] [--prefix EP01] [--pass2] [--dry] [--force]');
    return 1;
  }
  const plan = PROD_DIR ? loadProductionPlan(PROD_DIR) : filterPlanByOnly(JSON.parse(fs.readFileSync(planFile, 'utf8')));
  if (!Array.isArray(plan.jobs) || !plan.jobs.length) throw new Error('plan 缺 jobs[]');
  // 契约识别：新版包（comfy-production 2.1+）逐作业自带 renderMode / expectedFrames；旧包走 legacy_pass2
  V21 = Number(plan.schemaVersion) >= 2.1 && plan.executorContract === 'ai-video-pipeline-batch-plan';
  // P5 产出集中：缺省产出根 = 计划所在目录下的 <PREFIX> 子目录（保持 PREFIX 语义）；
  // COMFY_OUTPUT 只作 ComfyUI 读写源图的根，不再作产出缺省根；硬编码路径兜底只保留给 ComfyUI 本身的定位
  const PLAN_DIR = PROD_DIR ? (RESOLVED_PROD_DIR || path.resolve(PROD_DIR)) : path.dirname(path.resolve(planFile));
  OUT_ROOT = path.resolve(val('--out', path.join(PLAN_DIR, PREFIX)));
  initLayout();
  const HASH_FALLBACK_SEED = plan.source ? seedFromSourceText(plan.source) : null;
  const PLAN_SEED_PREVIEW = CLI_SEED ?? plan.defaultSeed ?? HASH_FALLBACK_SEED ?? 202612091;
  let warnedConstSeed = false;

  if (DRY) {
    const modeTag = V21 ? `batch-plan ${plan.schemaVersion} / renderProfile=${plan.renderProfile ?? plan.planType ?? '-'}` : `legacy_pass2=${PASS2 ? 'on' : 'off'}`;
    log(`Dry-run: 共 ${plan.jobs.length} 个作业（${modeTag}, prefix=${PREFIX}, out=${OUT_ROOT}, assets=${ASSETS}${PLATES_ONLY ? ', --plates-only' : ''}${QWEN_TPL !== 'default' ? `, qwen=${QWEN_TPL}` : ''}${CROP_FACE ? ', --crop-face' : ''}, planSeed=${PLAN_SEED_PREVIEW}${CLI_SEED === null && plan.defaultSeed == null && HASH_FALLBACK_SEED === null ? '（无剧名信息，常量兜底）' : ''}）`);
    if (PROD_DIR && RESOLVED_PROD_DIR && path.resolve(PROD_DIR) !== RESOLVED_PROD_DIR) {
      console.log(`  自动探测到子目录投产包：${RESOLVED_PROD_DIR}`);
    }
    let vids = 0, pass2Jobs = 0, blocked = 0, imgs = 0, t2is = 0;
    const producedFiles = new Set();
    for (const job of plan.jobs) {
      const relArchive = job.archiveFile || job.expectedArchiveFile || null;
      if (job.t2i) {
        t2is++;
        const { outW, outH } = t2iDims(job.t2i);
        const archivePath = relArchive ? path.resolve(OUT_ROOT, relArchive) : null;
        const hit = archivePath ? (fs.existsSync(archivePath) ? relArchive : null) : findExisting(job.id, '');
        const status = hit && !FORCE ? `SKIP(${path.basename(hit)})` : 'RUN';
        if (relArchive) producedFiles.add(path.basename(relArchive));
        console.log(`  ${job.id} | t2i ${outW}x${outH} | prompt=${String(job.t2i.prompt ?? '').length}c${relArchive ? ` | archive=${relArchive}` : ''} | ${status}`);
        continue;
      }
      if (job.kind === 'image') {
        imgs++;
        const m = job.image ?? {};
        const archivePath = relArchive ? path.resolve(OUT_ROOT, relArchive) : null;
        const hit = archivePath ? (fs.existsSync(archivePath) ? relArchive : null) : findExisting(job.id, 'PLATE');
        const status = hit && !FORCE ? `SKIP(${path.basename(hit)})` : 'RUN';
        const missing = (m.refs ?? []).filter(r => {
          if (r === '@tail' && (job.tailFrom ?? job.after)) return false;
          if (producedFiles.has(r) || producedFiles.has(path.basename(r))) return false;
          try { resolveRef(r); return false; } catch { return true; }
        });
        if (relArchive) producedFiles.add(path.basename(relArchive));
        console.log(`  ${job.id} | image ${m.width ?? '?'}x${m.height ?? '?'} | refs=${(m.refs ?? []).join(',')} | prompt=${String(m.prompt ?? '').length}c | useFor=${job.useFor ?? job.assetId ?? '-'}${relArchive ? ` | archive=${relArchive}` : ''} | ${status}${missing.length ? ` | MISSING:${missing.join(',')}` : ''}`);
        continue;
      }
      const v = job.video;
      if (!v) continue;
      vids++;
      if (PLATES_ONLY) {
        console.log(`  ${job.id} | SKIP_VIDEO(--plates-only) | ${v.seconds}s (${v.expectedFrames ?? framesFor(v.seconds)}f)`);
        continue;
      }
      const jobPass2 = V21 ? job.renderMode === 'h3_pass2' : PASS2;
      if (jobPass2) pass2Jobs++;
      const calcF = v.expectedFrames ?? framesFor(v.seconds);
      const kind = jobPass2 ? 'p2' : 'p1';
      const ext = jobPass2 ? '.mov' : '.mp4';
      const useProductPath = V21 || Boolean(relArchive);
      const productPath = relArchive
        ? path.resolve(OUT_ROOT, relArchive)
        : path.join(OUT_ROOT, job.id, `${job.id}_${kind}${ext}`);
      const archiveHit = useProductPath
        ? (fs.existsSync(productPath) ? (relArchive || path.basename(productPath)) : null)
        : (job.archiveDir ? fs.readdirSync(job.archiveDir).find(f => /\.(mov|mp4)$/i.test(f)) : null);
      const outHit = useProductPath ? null : findExisting(job.id, kind);
      const status = (archiveHit || outHit) && !FORCE ? `SKIP(${archiveHit || path.basename(outHit)})` : 'RUN';
      const missingRefs = v.refs.filter(r => {
        if (r === '@tail' || r === '@kf' || r === '@plate') return false;
        if (producedFiles.has(r) || producedFiles.has(path.basename(r))) return false;
        try { resolveRef(r); return false; } catch { return true; }
      });
      const ff = job.firstFrame ?? (job.tail ? { mode: 'tail', from: job.tail } : null);
      const tailTag = ff && ff.mode !== 'none'
        ? ` | firstFrame=${ff.mode}:${ff.from ?? '?'}(${ff.tailMode || job.tailMode || 'hard'})${ff.dedupeFrames ? ` dedupe=${ff.dedupeFrames}f` : ''}`
        : '';
      const needsUpgrade = !jobPass2 && calcF > 192;
      const overLimit = needsUpgrade ? ' | EXCEEDS_P1_192F(need h3_pass2)' : '';
      if (needsUpgrade) blocked++;
      console.log(`  ${job.id} | ${v.seconds}s (${calcF}f) | ${v.renderMode ?? (jobPass2 ? 'h3_pass2' : 'h3_pass1')} | ${v.aspectRatio || 'default'} | refs=${v.refs.join(',')}${tailTag}${relArchive ? ` | archive=${relArchive}` : ''} | prompt=${v.prompt.length}c | ${status}${overLimit}${missingRefs.length ? ' | MISSING:' + missingRefs.join(',') : ''}`);
    }
    if (PLATES_ONLY) {
      console.log(`--plates-only 预览：就绪 ${t2is + imgs} 个前置出图（t2i=${t2is}, 站位定格帧/变体=${imgs}），跳过 ${vids} 个视频作业`);
    } else {
      console.log(V21
        ? `就绪：${vids} 个视频作业 / ${pass2Jobs} 个 h3_pass2 / ${blocked} 个需要临时改档${t2is || imgs ? `（另含 ${t2is} 个 t2i / ${imgs} 个 image）` : ''}`
        : `就绪：${vids} 个视频作业 / ${pass2Jobs} 个 pass2（legacy）`);
    }
    return 0;
  }

  await loadInputs();
  const done = {};
  const report = [];
  const plateReviewItems = [];
  let skippedVideoByPlatesOnly = 0;
  let sawFreshVideo = false;
  let stoppedAfterPlate = false;
  const resolveTailVideo = (tailId) => {
    const cached = done[tailId]?.video || done[tailId]?.p1 || done[tailId]?.p2;
    if (cached && fs.existsSync(cached)) return cached;
    const priorJob = plan.jobs.find(j => j.id === tailId);
    const priorArchive = priorJob?.archiveFile || priorJob?.expectedArchiveFile || null;
    if (priorArchive) {
      const p = path.resolve(OUT_ROOT, priorArchive);
      if (fs.existsSync(p)) return p;
    }
    const outDir = path.join(OUT_ROOT, tailId);
    if (V21 && fs.existsSync(outDir)) {
      const hit = fs.readdirSync(outDir).find(f => /\.(mov|mp4)$/i.test(f));
      if (hit) return path.join(outDir, hit);
    }
    const baseProdDir = RESOLVED_PROD_DIR || (PROD_DIR ? path.resolve(PROD_DIR) : null);
    if (baseProdDir) {
      const segDir = path.join(baseProdDir, tailId);
      if (fs.existsSync(segDir)) {
        const files = fs.readdirSync(segDir).filter(f => /\.(mov|mp4)$/i.test(f));
        const hit = files.find(f => f.startsWith(`${tailId}_${VIDEO_KIND}`))
          || files.find(f => f.startsWith(`${tailId}_p1`) || f.startsWith(`${tailId}_p2`))
          || files[0];
        if (hit) return path.join(segDir, hit);
      }
    }
    return findExisting(tailId, VIDEO_KIND) || findExisting(tailId, PASS2 ? 'p1' : 'p2');
  };

  const prepareQwenInputs = async (job, baseRefs, baseNames) => {
    const outNames = [...baseNames];
    let promptText = String(job.image?.prompt ?? '');
    if (!(CROP_FACE || CROP_FACE_REPLACE)) return { refs: outNames, prompt: promptText };
    const cropDir = path.join(TMP_DIR, '_cropped_faces');
    for (let idx = 0; idx < baseRefs.length; idx++) {
      const refStr = baseRefs[idx];
      let srcPath = null;
      try { srcPath = resolveRef(refStr); } catch { continue; }
      const base = path.basename(srcPath);
      if (!/^C\d+(?:@[^.]*)?\.(png|jpe?g|webp)$/i.test(base)) continue;
      const sz = pngSize(srcPath);
      if (!sz || sz.width < sz.height * 1.4) continue;
      const cropW = Math.max(64, Math.floor((sz.width * 0.46) / 2) * 2);
      const stem = base.replace(/\.(png|jpe?g|webp)$/i, '');
      fs.mkdirSync(cropDir, { recursive: true });
      const cropLocal = path.join(cropDir, `${job.id}_${stem}_face.png`);
      const cr = spawnSync(FF, ['-y', '-hide_banner', '-loglevel', 'error', '-i', srcPath, '-vf', `crop=${cropW}:${sz.height}:0:0`, cropLocal], { encoding: 'utf8' });
      if (cr.status !== 0 || !fs.existsSync(cropLocal)) continue;
      const faceName = inputName(`${stem}_face.png`);
      await upload(cropLocal, faceName);
      if (CROP_FACE_REPLACE || outNames.length >= 8) {
        outNames[idx] = faceName;
      } else {
        outNames.push(faceName);
        const newSlot = outNames.length;
        promptText = `${promptText} Facial identity close-up reference: <image${newSlot}> (left-panel portrait cropped from <image${idx + 1}>; preserve outfit and shoes from <image${idx + 1}>).`;
      }
    }
    return { refs: outNames, prompt: promptText };
  };

  try {
    for (const job of plan.jobs) {
    if (!job.id) throw new Error('job 缺 id');
    log(`== ${job.id}`);
    // seed 确定性优先级：CLI --seed → 作业 seed → 计划级 defaultSeed（整剧主种子）→ seeds.jsonl 召回 → 剧名哈希兜底 → 常量（日志明示，不再随机）
    const seed = CLI_SEED ?? job.seed ?? plan.defaultSeed ?? recallSeed(job.id) ?? HASH_FALLBACK_SEED ?? 202612091;
    if (seed === 202612091 && CLI_SEED === null && job.seed == null && plan.defaultSeed == null && HASH_FALLBACK_SEED === null && !warnedConstSeed) {
      console.error(`⚠️ ${job.id}: 计划缺少剧名信息（source 为空），种子回退统一常量 202612091——同常量将用于本批所有无种子作业，请回上游 ai-drama-skills 重新导出计划`);
      warnedConstSeed = true;
    }
    if (recallSeed(job.id) === undefined) {
      try { fs.appendFileSync(path.join(LOGS_DIR, 'seeds.jsonl'), `${JSON.stringify({ id: job.id, seed })}\n`); } catch {}
      if (SEEDS) SEEDS.set(job.id, seed);
    }

    // 资产（MOSS 文生图）
    if (job.t2i) {
      const relArchive = job.archiveFile || job.expectedArchiveFile || null;
      const archivePath = relArchive ? path.resolve(OUT_ROOT, relArchive) : null;
      const reused = archivePath ? (fs.existsSync(archivePath) ? archivePath : null) : findExisting(job.id, '');
      if (reused && !FORCE) {
        log(`  复用 ${path.basename(reused)}`);
        // 复用的产物不在 ComfyUI input 对应目标路径时，按需强制上传一次，避免下游误取 input 中残留的同名旧图
        const t2iInputName = inputName(path.basename(reused));
        const needsUpload = !isInputAlreadySynced(reused, t2iInputName);
        if (!needsUpload) inputList.add(t2iInputName);
        recordProduced(reused, relArchive, needsUpload);
        done[job.id] = { png: reused };
        report.push({ id: job.id, stage: 't2i', file: reused, skipped: true });
        plateReviewItems.push({ id: job.id, stage: 't2i', useFor: job.assetId ?? job.id, file: reused, refs: [], prompt: job.t2i.prompt, skipped: true });
        continue;
      }
      const g = buildT2i({ ...job, seed });
      const gp = path.join(GRAPHS_DIR, `${job.id}_t2i.json`);
      fs.writeFileSync(gp, JSON.stringify({ prompt: g }, null, 1), 'utf8');
      const chk = spawnSync(process.execPath, [path.join(HERE, 'check_graph.mjs'), gp, '--seed', String(job.t2i?.seed ?? seed), '--base', BASE], { encoding: 'utf8' });
      if (chk.status !== 0) throw new Error(`资产校验失败\n${chk.stdout}${chk.stderr}`);
      const id = await submit(g);
      const r = await wait(id, 600);
      const file = r.files.find(f => /\.png$/i.test(f.name));
      if (!file) throw new Error(`${job.id}: 无 PNG 产物`);
      const size = pngSize(file.abs);
      const { outW: wantW, outH: wantH } = t2iDims(job.t2i);
      if (size && (size.width !== wantW || size.height !== wantH)) {
        throw new Error(`${job.id}: 尺寸 ${size.width}x${size.height} ≠ ${wantW}x${wantH}`);
      }
      let finalPng = file.abs;
      if (archivePath) {
        fs.mkdirSync(path.dirname(archivePath), { recursive: true });
        fs.copyFileSync(file.abs, archivePath);
        finalPng = archivePath;
      }
      const t2iInputName = inputName(path.basename(finalPng));
      const needsUpload = !isInputAlreadySynced(finalPng, t2iInputName);
      if (!needsUpload) inputList.add(t2iInputName);
      recordProduced(finalPng, relArchive, needsUpload);
      done[job.id] = { png: finalPng };
      log(`  资产 ${path.basename(finalPng)} ${size ? size.width + 'x' + size.height : ''} ${r.secs}s`);
      report.push({ id: job.id, stage: 't2i', file: finalPng, secs: r.secs });
      plateReviewItems.push({ id: job.id, stage: 't2i', useFor: job.assetId ?? job.id, file: finalPng, refs: [], prompt: job.t2i.prompt, skipped: false });
      continue;
    }

    // 站位定格帧 / 资产变体作业（kind: image）：只出图，不出视频
    if (job.kind === 'image' && job.image) {
      const relArchive = job.archiveFile || job.expectedArchiveFile || null;
      const archivePath = relArchive ? path.resolve(OUT_ROOT, relArchive) : null;
      const uploadName = inputName(relArchive ? path.basename(relArchive) : `${job.id}_PLATE.png`);
      const reused = archivePath ? (fs.existsSync(archivePath) ? archivePath : null) : findExisting(job.id, 'PLATE');
      if (reused && !FORCE) {
        // 复用的出图产物不在 ComfyUI input 目标路径时，按需延迟上传（供下游 @plate 或文件名引用使用）
        const needsUpload = !isInputAlreadySynced(reused, uploadName);
        if (!needsUpload) inputList.add(uploadName);
        const rec = recordProduced(reused, relArchive, needsUpload);
        done[job.id] = { png: reused, input: uploadName, rec };
        log(`  复用出图 ${path.basename(reused)}`);
        report.push({ id: job.id, stage: 'plate', file: reused, skipped: true });
        plateReviewItems.push({ id: job.id, stage: 'plate', useFor: job.useFor ?? job.assetId ?? '-', file: reused, refs: job.image.refs ?? [], prompt: job.image.prompt, skipped: true });
        continue;
      }
      const imgRefs = [];
      const tailIdForImage = job.tailFrom ?? job.after ?? null;
      for (const r of job.image.refs) {
        if (r === '@tail') {
          if (!tailIdForImage) throw new Error(`${job.id}: 定格帧引用了 @tail 但作业没有 tailFrom/after 来源`);
          const srcVideo = resolveTailVideo(tailIdForImage);
          if (!srcVideo) throw new Error(`${job.id}: 找不到尾帧来源成片 ${tailIdForImage}，请把它排在前面或先产出`);
          const extractedImgTail = extractTailFrames(srcVideo, path.join(TMP_DIR, `${job.id}_tailf`));
          if (!extractedImgTail.lastFrame) throw new Error(`${job.id}: 抽尾帧失败（来源 ${path.basename(srcVideo)}）`);
          const imgTailLocal = path.join(TMP_DIR, `${job.id}_tail.png`);
          fs.copyFileSync(extractedImgTail.lastFrame, imgTailLocal);
          const tailName = inputName(`${job.id}_tail.png`);
          await upload(imgTailLocal, tailName);
          imgRefs.push(tailName);
          log(`  定格帧借尾帧：${tailIdForImage} 末尾 ${extractedImgTail.frames.length} 帧${extractedImgTail.strip ? `（接触条 ${path.basename(extractedImgTail.strip)}）` : ''}`);
        } else {
          imgRefs.push(await ensure(r));
        }
      }
      const prepared = await prepareQwenInputs(job, job.image.refs, imgRefs);
      const g = buildImage({ ...job, seed }, prepared.refs, prepared.prompt);
      const gp = path.join(GRAPHS_DIR, `${job.id}_plate.json`);
      fs.writeFileSync(gp, JSON.stringify({ prompt: g }, null, 1), 'utf8');
      const chk = spawnSync(process.execPath, [path.join(HERE, 'check_graph.mjs'), gp, '--images', String(prepared.refs.length), '--seed', String(job.image?.seed ?? seed), '--width', String(g['125'].inputs.latent_width), '--height', String(g['125'].inputs.latent_height), '--base', BASE], { encoding: 'utf8' });
      if (chk.status !== 0) throw new Error(`站位定格帧/变体校验失败\n${chk.stdout}${chk.stderr}`);
      const id = await submit(g);
      const r = await wait(id, 900);
      const file = r.files.find(f => /\.png$/i.test(f.name));
      if (!file) throw new Error(`${job.id}: 出图无 PNG 产物`);
      let finalPng = file.abs;
      if (archivePath) {
        fs.mkdirSync(path.dirname(archivePath), { recursive: true });
        fs.copyFileSync(file.abs, archivePath);
        finalPng = archivePath;
      }
      const needsUpload = !isInputAlreadySynced(finalPng, uploadName);
      if (!needsUpload) inputList.add(uploadName);
      const rec = recordProduced(finalPng, relArchive, needsUpload);
      done[job.id] = { png: finalPng, input: uploadName, rec };
      log(`  出图 ${path.basename(finalPng)} ${r.secs}s（供 ${job.useFor ?? job.assetId ?? '?'} 使用）`);
      report.push({ id: job.id, stage: 'plate', file: finalPng, secs: r.secs });
      plateReviewItems.push({ id: job.id, stage: 'plate', useFor: job.useFor ?? job.assetId ?? '-', file: finalPng, refs: job.image.refs ?? [], prompt: prepared.prompt, skipped: false });
      if (STOP_AFTER_PLATE && sawFreshVideo) {
        stoppedAfterPlate = true;
        log(`⏸ --stop-after-plate：下一段站位定格帧 ${job.id} 已生成，停机核验后再续跑`);
        break;
      }
      continue;
    }

    // 母图
    let kf = null;
    if (job.image) {
      const reused = findExisting(job.id, 'KF');
      if (reused && !FORCE) {
        const name = inputName(`${job.id}_KF.png`);
        if (!(inputList.has(name) && fs.existsSync(path.join(INPUT, name)))) await upload(reused, name);
        kf = name;
        log(`  复用母图 ${path.basename(reused)}`);
        plateReviewItems.push({ id: job.id, stage: 'image', useFor: job.id, file: reused, refs: job.image.refs ?? [], prompt: job.image.prompt, skipped: true });
      } else {
        const kfRefs = [];
        for (const r of job.image.refs) kfRefs.push(await ensure(r));
        const prepared = await prepareQwenInputs(job, job.image.refs, kfRefs);
        const g = buildImage({ ...job, seed }, prepared.refs, prepared.prompt);
        const gp = path.join(GRAPHS_DIR, `${job.id}_image.json`);
        fs.writeFileSync(gp, JSON.stringify({ prompt: g }, null, 1), 'utf8');
        const chk = spawnSync(process.execPath, [path.join(HERE, 'check_graph.mjs'), gp, '--images', String(prepared.refs.length), '--seed', String(job.image?.seed ?? seed), '--width', String(g['125'].inputs.latent_width), '--height', String(g['125'].inputs.latent_height), '--base', BASE], { encoding: 'utf8' });
        if (chk.status !== 0) throw new Error(`母图校验失败\n${chk.stdout}${chk.stderr}`);
        const id = await submit(g);
        const r = await wait(id, 900);
        const file = r.files.find(f => /\.png$/i.test(f.name));
        if (!file) throw new Error(`${job.id}: 母图无 PNG 产物`);
        const size = pngSize(file.abs);
        if (job.image.width && size && size.width !== job.image.width) throw new Error(`${job.id}: 母图宽 ${size.width} ≠ ${job.image.width}`);
        if (job.image.height && size && size.height !== job.image.height) throw new Error(`${job.id}: 母图高 ${size.height} ≠ ${job.image.height}`);
        const kfName = inputName(`${job.id}_KF.png`);
        await upload(file.abs, kfName);
        kf = kfName;
        log(`  母图 ${path.basename(file.abs)} ${size ? size.width + 'x' + size.height : ''} ${r.secs}s`);
        report.push({ id: job.id, stage: 'image', file: file.abs, secs: r.secs });
        plateReviewItems.push({ id: job.id, stage: 'image', useFor: job.id, file: file.abs, refs: job.image.refs ?? [], prompt: prepared.prompt, skipped: false });
      }
    }

    if (PLATES_ONLY && job.video) {
      skippedVideoByPlatesOnly++;
      log(`  [--plates-only] 已跳过视频作业 ${job.id}（请先核验全部站位定格帧后再去掉 --plates-only 续跑）`);
      report.push({ id: job.id, stage: 'video', skippedByPlatesOnly: true });
      continue;
    }

    // 查找尾帧来源成片（内存 done → 同计划 archiveFile → 新版产物目录 → 投产包归档目录 → ComfyUI output）
    const findTailSource = (tailId) => {
      const cached = done[tailId]?.video || done[tailId]?.[VIDEO_KIND] || done[tailId]?.p2 || done[tailId]?.p1;
      if (cached && fs.existsSync(cached)) return cached;
      const priorJob = plan.jobs.find(j => j.id === tailId);
      const priorArchive = priorJob?.archiveFile || priorJob?.expectedArchiveFile || null;
      if (priorArchive) {
        const p = path.resolve(OUT_ROOT, priorArchive);
        if (fs.existsSync(p)) return p;
      }
      const outDir = path.join(OUT_ROOT, tailId);
      if (V21 && fs.existsSync(outDir)) {
        const hit = fs.readdirSync(outDir).find(f => /\.(mov|mp4)$/i.test(f));
        if (hit) return path.join(outDir, hit);
      }
      const baseProdDir = RESOLVED_PROD_DIR || (PROD_DIR ? path.resolve(PROD_DIR) : null);
      if (baseProdDir) {
        const segDir = path.join(baseProdDir, tailId);
        if (fs.existsSync(segDir)) {
          const files = fs.readdirSync(segDir).filter(f => /\.(mov|mp4)$/i.test(f));
          const hit = files.find(f => f.startsWith(`${tailId}_${VIDEO_KIND}`))
            || files.find(f => f.startsWith(`${tailId}_p1`) || f.startsWith(`${tailId}_p2`))
            || files[0];
          if (hit) return path.join(segDir, hit);
        }
      }
      return findExisting(tailId, VIDEO_KIND) || findExisting(tailId, PASS2 ? 'p1' : 'p2');
    };

    // 视频
    if (job.video) {
      // 档位逐作业取：新版包照 renderMode，旧包看 --pass2
      const jobPass2 = V21 ? job.renderMode === 'h3_pass2' : PASS2;
      const kind = jobPass2 ? 'p2' : 'p1';
      const saveNode = jobPass2 ? '114' : '116';
      const wantFrames = job.video.expectedFrames ?? framesFor(job.video.seconds);
      const ext = jobPass2 ? '.mov' : '.mp4';
      const relArchive = job.archiveFile || job.expectedArchiveFile || null;
      const useProductPath = V21 || Boolean(relArchive);
      const productPath = relArchive
        ? path.resolve(OUT_ROOT, relArchive)
        : path.join(OUT_ROOT, job.id, `${job.id}_${kind}${ext}`);

      const archiveExisting = job.archiveDir
        ? fs.readdirSync(job.archiveDir).find(f => /\.(mov|mp4)$/i.test(f))
        : null;
      const existing = useProductPath
        ? (fs.existsSync(productPath) ? productPath : null)
        : (archiveExisting ? path.join(job.archiveDir, archiveExisting) : findExisting(job.id, kind));
      if (existing && !FORCE) {
        log(`  已完成，跳过（${path.basename(existing)}）`);
        done[job.id] = { video: existing, [kind]: existing };
        report.push({ id: job.id, stage: 'video', mode: kind, file: existing, skipped: true });
        continue;
      }

      // 首帧来源：优先读 firstFrame（comfy-production 2.3+），兼容旧的 job.tail
      const firstFrame = job.firstFrame
        ?? (job.tail ? { mode: 'tail', from: job.tail, tailMode: job.tailMode || 'hard' } : null);
      const tailSourceId = firstFrame?.mode === 'tail' ? (firstFrame.from ?? job.tail ?? null) : null;
      let tail = null;
      if (tailSourceId) {
        const src = findTailSource(tailSourceId);
        if (!src) throw new Error(`${job.id}: 找不到 ${tailSourceId} 的成片，请把它排在前面或先产出 ${tailSourceId}`);
        const out = path.join(TMP_DIR, `${job.id}_tail.png`);
        const extractedTail = extractTailFrames(src, path.join(TMP_DIR, `${job.id}_tailf`));
        if (!extractedTail.lastFrame) throw new Error(`${job.id}: 抽尾帧失败`);
        fs.copyFileSync(extractedTail.lastFrame, out);
        log(`  尾帧接触条：末尾 ${extractedTail.frames.length} 帧${extractedTail.strip ? ` → ${path.basename(extractedTail.strip)}` : ''}`);
        const tailName = inputName(`${job.id}_tail.png`);
        await upload(out, tailName);
        tail = tailName;
        log(`  首帧续接来自 ${tailSourceId}（${firstFrame.tailMode || job.tailMode || 'hard'}，源：${path.basename(src)}）`);
      }
      const refs = [];
      for (const ref of job.video.refs) {
        if (ref === '@kf') {
          if (!kf) throw new Error(`${job.id}: 用了 @kf 但没有生成母图`);
          refs.push(path.basename(kf));
        } else if (ref === '@plate') {
          // 站位定格帧作业产物按需上传到 input（覆盖可能残留的同名旧图），直接使用该文件名
          const plate = done[`${job.id}_plate`];
          if (!plate?.png) throw new Error(`${job.id}: 使用了 @plate 但站位定格帧作业没有产出`);
          const plateName = plate.input || path.basename(plate.png);
          const mustUpload = Boolean(plate.rec?.fresh);
          if (mustUpload || !(inputList.has(plateName) && fs.existsSync(path.join(INPUT, plateName)))) {
            await upload(plate.png, plateName);
            if (plate.rec) plate.rec.fresh = false;
          }
          refs.push(plateName);
        } else if (ref === '@tail') {
          if (!tail) throw new Error(`${job.id}: 用了 ${ref} 但 firstFrame 没给 from`);
          refs.push(tail);
        } else {
          refs.push(await ensure(ref));
        }
      }
      const g = buildVideo({ ...job, seed }, refs, jobPass2);
      const gp = path.join(GRAPHS_DIR, `${job.id}_video.json`);
      fs.writeFileSync(gp, JSON.stringify({ prompt: g }, null, 1), 'utf8');
      const chk = spawnSync(process.execPath, [
        path.join(HERE, 'check_graph.mjs'), gp,
        '--pictures', String(refs.length),
        '--frames', String(wantFrames),
        '--seed', String(job.video?.seed ?? seed),
        '--base', BASE,
      ], { encoding: 'utf8' });
      if (chk.status !== 0) throw new Error(`视频校验失败\n${chk.stdout}${chk.stderr}`);
      const id = await submit(g);
      const r = await wait(id, TIMEOUT);
      const out = r.files.find(f => f.node === saveNode);
      const p1Debug = jobPass2 ? r.files.find(f => f.node === '96' || f.node === '126') : out;
      if (!out) throw new Error(`${job.id}: 缺视频产物（节点 ${saveNode}）`);
      const meta = probe(FF, out.abs);
      if (!meta.hasAudio) throw new Error(`${job.id}: 成片无音轨`);
      if (Math.abs(meta.duration - wantFrames / 24) > 0.05) {
        throw new Error(`${job.id}: 时长 ${meta.duration}s ≠ ${(wantFrames / 24).toFixed(3)}s`);
      }
      let finalPath = out.abs;
      if (useProductPath) {
        // 归档单一事实源：优先按 job.archiveFile（正常/分片/返修统一落盘），缺省才退回 <out>/<作业id>/<作业id>_p1.mp4
        fs.mkdirSync(path.dirname(productPath), { recursive: true });
        fs.copyFileSync(out.abs, productPath);
        finalPath = productPath;
      } else if (job.archiveDir) {
        const dst = path.join(job.archiveDir, `${job.id}_${kind}${path.extname(out.abs) || ext}`);
        fs.copyFileSync(out.abs, dst);
        finalPath = dst;
        log(`  已归档 → ${dst}`);
      }
      done[job.id] = { video: finalPath, [kind]: finalPath, ...(p1Debug ? { p1: p1Debug.abs } : {}) };
      sawFreshVideo = true;
      log(`  成片 ${path.basename(finalPath)} ${meta.width}x${meta.height} ${meta.duration}s ${r.secs}s`);
      report.push({ id: job.id, stage: 'video', mode: kind, file: finalPath, p1: jobPass2 ? p1Debug?.abs : finalPath, p2: jobPass2 ? finalPath : undefined, frames: wantFrames, secs: r.secs, meta });
      try {
        await fetch(`${BASE}/free`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ unload_models: true, free_memory: true }),
        });
      } catch {}
    }
    }
  } finally {
    try {
      await fetch(`${BASE}/free`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
      });
      log('已卸载模型释放显存/内存 (/free)');
    } catch {}
  }

  if (PLATES_ONLY || stoppedAfterPlate) {
    fs.mkdirSync(OUT_ROOT, { recursive: true });
    const reviewJsonPath = path.join(OUT_ROOT, 'plates-review.json');
    const reviewMdPath = path.join(OUT_ROOT, 'plates-review.md');
    fs.writeFileSync(reviewJsonPath, JSON.stringify({
      mode: stoppedAfterPlate ? 'stop-after-plate' : 'plates-only',
      generatedAt: new Date().toISOString(),
      qwenTemplate: QWEN_TPL,
      cropFace: Boolean(CROP_FACE || CROP_FACE_REPLACE),
      skippedVideoCount: skippedVideoByPlatesOnly,
      items: plateReviewItems,
    }, null, 2), 'utf8');
    const mdLines = [
      `# 站位定格帧与前置出图停机核验单（${stoppedAfterPlate ? '--stop-after-plate' : '--plates-only'}）`,
      '',
      `- 产出数量：${plateReviewItems.length} 项（已跳过 ${skippedVideoByPlatesOnly} 个视频作业）`,
      `- Qwen 模板：\`${QWEN_TPL}\`｜面部裁剪：\`${CROP_FACE || CROP_FACE_REPLACE ? '启用' : '关闭'}\``,
      '',
      '## 停机核验要点（逐张看图核对通过后再续跑；同一失败连败 2 次立即停改提示词转取证，每次只改 1 个主变量）',
      '',
      '0. 同桌/同地标实边对齐：逐人对照本镜投影出的固定实边与空边，杜绝换座或挤向桌角；',
      '1. 目标切在场人数准确（无缺人、无延后入场角色混入）；',
      '2. 左右站位、人物距离及视线/朝向轴线与分镜/账本一致；',
      '3. 冻结时刻为目标切 t=0.0s 起手静态瞬间（无运动残影、非高潮后态）；',
      '4. 坐/站/半起身姿态与手持/桌面道具准确无穿插；',
      '5. 景别及机位空景几何与本镜一致，无多余文字/乱码（汉字 ≤4 字或景深虚化）；',
      '6. 五官清晰还原角色设定板左栏（版面约 34%，--crop-face 按左栏 46% 裁取）正面半身像，未误抓右栏光滑简笔轮廓或换脸崩坏。',
      '7. 人数逐一清点：成图人数与板面计数句 N 一致（主角逐个对名、群演逐个计数）；',
      '8. 群演不得克隆：群演无人与主角同脸、群演之间长相衣着互不相同、无清晰面部特写。',
      '',
      '| 作业 | 类型 | 用途/目标 | 输出文件 | 参考图 | 状态 |',
      '| --- | --- | --- | --- | --- | --- |',
      ...plateReviewItems.map(it => `| ${it.id} | ${it.stage} | ${it.useFor} | ${it.file} | ${(it.refs || []).join(', ') || '-'} | ${it.skipped ? '复用' : '新出'} |`),
    ];
    fs.writeFileSync(reviewMdPath, mdLines.join('\n') + '\n', 'utf8');
    log(`⏸ 停机验收：已完成 ${plateReviewItems.length} 项前置出图并跳过 ${skippedVideoByPlatesOnly} 个视频作业。请检查 ${reviewMdPath} 合格后，直接续跑（已出图自动跳过复用）。`);
  }

  fs.writeFileSync(path.join(LOGS_DIR, 'batch_report.json'), JSON.stringify({ report, done, platesOnly: PLATES_ONLY, stoppedAfterPlate, plateReviewItems }, null, 1), 'utf8');
  log(stoppedAfterPlate ? '已停机（--stop-after-plate 等待核验）' : PLATES_ONLY ? '前置出图完成（--plates-only 停机等待验收）' : '全部完成');
  return 0;
}

main().then(code => { process.exitCode = code; }).catch(e => {
  if (DRY) console.error(`中止: ${e.message}`);
  else log(`中止: ${e.message}`);
  process.exitCode = 1;
});
