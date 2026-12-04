#!/usr/bin/env node
// 批量执行：支持 plan.json 或直接吃 comfy-production 1.1.0 导出的投产包目录（--production-dir）
// 默认走 h3_pass1.json（0.7MP 一采单出，≤8s/192帧）；>8s 长镜头加 --pass2 切回 h3_pass2.json
// 用法:
//   node batch.mjs plan.json [--prefix agent] [--assets DIR] [--base URL] [--timeout 2400] [--pass2] [--force]
//   node batch.mjs --production-dir DIR [--assets DIR] [--only E01-03,E01-04] [--prefix EP01] [--pass2] [--dry] [--force]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { probe } from './probe.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BASE = (process.env.COMFY_BASE || 'http://127.0.0.1:8188').replace(/\/$/, '');
const INPUT = process.env.COMFY_INPUT || 'D:/ComfyUI_windows_portable/ComfyUI/input';
const OUTPUT = process.env.COMFY_OUTPUT || 'D:/ComfyUI_windows_portable/ComfyUI/output';
const FF = process.env.COMFY_FFMPEG
  || 'D:/ComfyUI_windows_portable/python_embeded/Lib/site-packages/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v9.0.2.exe';
const QWEN_SLOT = { 1: ['54', '318'], 2: ['127', '319'], 3: ['129', '320'], 4: ['141', '321'] };
const H3_SLOT = { 1: '57', 2: '206', 3: '209', 4: '212', 5: '213', 6: '214', 7: '215', 8: '216' };
const FORMULA = 'max(5, round(a * 24)) + (5 - (max(5, round(a * 24)) % 17)) % 17';

const args = process.argv.slice(2);
const val = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : dflt;
};
const has = name => args.includes(name);
const VALUE_FLAGS = new Set(['--prefix', '--assets', '--base', '--timeout', '--production-dir', '--only']);
let planFile = null;
for (let i = 0; i < args.length; i++) {
  if (VALUE_FLAGS.has(args[i])) { i++; continue; }
  if (!args[i].startsWith('--') && !planFile) { planFile = args[i]; break; }
}

const PROD_DIR = val('--production-dir', null);
const ONLY = val('--only', null) ? new Set(val('--only', '').split(',').map(s => s.trim()).filter(Boolean)) : null;
const DRY = has('--dry');
const PREFIX = val('--prefix', PROD_DIR ? path.basename(path.resolve(PROD_DIR)) : 'agent');
const ASSETS = val('--assets', process.cwd());
const TIMEOUT = Number(val('--timeout', '2400'));
const PASS2 = has('--pass2');
const VIDEO_KIND = PASS2 ? 'p2' : 'p1';
const VIDEO_SAVE_NODE = PASS2 ? '114' : '116';
const FORCE = has('--force');
const LEDGER = path.join(process.cwd(), 'batch_runs.jsonl');

const log = m => {
  const s = `[${new Date().toISOString().slice(11, 19)}] ${m}`;
  console.log(s);
  fs.appendFileSync(LEDGER, '');
  fs.appendFileSync(path.join(process.cwd(), 'batch.log'), s + '\n');
};

const tpl = {
  qwen: JSON.parse(fs.readFileSync(path.join(HERE, '../templates/qwen_edit.json'), 'utf8')).prompt,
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
  const res = await fetch(`${BASE}/upload/image`, { method: 'POST', body: fd });
  if (!res.ok) throw new Error(`上传 ${name} 失败 HTTP ${res.status}`);
  inputList.add(name);
  log(`  上传 ${name}`);
}
function resolveRef(ref) {
  if (path.isAbsolute(ref) && fs.existsSync(ref)) return ref;
  for (const dir of [ASSETS, INPUT]) {
    const p = path.join(dir, ref);
    if (fs.existsSync(p)) return p;
  }
  throw new Error(`参考图找不到: ${ref}`);
}
async function ensure(ref) {
  const p = resolveRef(ref);
  const name = path.basename(p);
  if (!(inputList.has(name) && fs.existsSync(path.join(INPUT, name)))) await upload(p, name);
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
    await new Promise(r => setTimeout(r, 5000));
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

function buildImage(job) {
  const g = structuredClone(tpl.qwen);
  const refs = job.image.refs;
  if (refs.length < 1 || refs.length > 4) throw new Error(`${job.id}: 母图参考图需 1~4 张`);
  refs.forEach((name, i) => {
    const [load, resize] = QWEN_SLOT[i + 1];
    g[load].inputs.image = name;
    g[resize].inputs['图像'] = [load, 0];
  });
  for (let n = refs.length + 1; n <= 4; n++) {
    const [load, resize] = QWEN_SLOT[n];
    delete g[load];
    delete g[resize];
    delete g['125'].inputs[`image_0${n}`];
  }
  g['83'].inputs.value = job.image.prompt;
  g['67'].inputs.noise_seed = job.image.seed ?? job.seed ?? 1;
  g['125'].inputs.latent_width = job.image.width ?? 1376;
  g['125'].inputs.latent_height = job.image.height ?? 768;
  g['64'].inputs.filename_prefix = `${PREFIX}/${job.id}_KF`;
  return g;
}

function buildVideo(job, refs) {
  const g = structuredClone(PASS2 ? tpl.p2 : tpl.p1);
  const wantFrames = framesFor(job.video.seconds);
  if (!PASS2 && wantFrames > 192) {
    throw new Error(`${job.id}: 一采 0.7MP 上限 192 帧（8s），当前 ${job.video.seconds}s → ${wantFrames} 帧，请加 --pass2 走二采`);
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
  g['67'].inputs.value = job.video.seconds;
  if (job.video.aspectRatio) g['12'].inputs.aspect_ratio = job.video.aspectRatio;
  if (job.video.megapixels) g['12'].inputs.megapixels = job.video.megapixels;
  g['15'].inputs.seed = job.video.seed ?? job.seed ?? 1;
  g['66'].inputs.expression = FORMULA;
  g[VIDEO_SAVE_NODE].inputs.filename_prefix = `${PREFIX}/${job.id}_${VIDEO_KIND}`;
  return g;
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

function findExisting(id, kind) {
  const dir = path.join(OUTPUT, PREFIX);
  if (!fs.existsSync(dir)) return null;
  const isVideo = kind === 'p1' || kind === 'p2';
  const hit = fs.readdirSync(dir).find(f => f.startsWith(`${id}_${kind}`) && (isVideo ? /\.(mp4|mov)$/i.test(f) : true));
  return hit ? path.join(dir, hit) : null;
}

async function main() {
  if (!planFile && !PROD_DIR) {
    console.error('用法:\n  node batch.mjs plan.json [--prefix agent] [--assets DIR] [--base URL] [--timeout 2400] [--pass2] [--force]\n  node batch.mjs --production-dir DIR [--assets DIR] [--only E01-03,E01-04] [--prefix EP01] [--pass2] [--dry] [--force]');
    return 1;
  }
  const plan = PROD_DIR ? parseProductionDir(PROD_DIR) : JSON.parse(fs.readFileSync(planFile, 'utf8'));
  if (!Array.isArray(plan.jobs) || !plan.jobs.length) throw new Error('plan 缺 jobs[]');

  if (DRY) {
    console.log(`Dry-run: 共 ${plan.jobs.length} 段（mode=${PASS2 ? 'pass2' : 'pass1'}, prefix=${PREFIX}, assets=${ASSETS}）`);
    for (const job of plan.jobs) {
      if (job.kind === 'image') {
        const m = job.image ?? {};
        const missing = (m.refs ?? []).filter(r => { try { resolveRef(r); return false; } catch { return true; } });
        console.log(`  ${job.id} | image ${m.width ?? "?"}x${m.height ?? "?"} | refs=${(m.refs ?? []).join(",")} | prompt=${String(m.prompt ?? "").length}c | useFor=${job.useFor ?? "-"} | RUN${missing.length ? ` | MISSING:${missing.join(",")}` : ""}`);
        continue;
      }
      const v = job.video;
      const calcF = v ? framesFor(v.seconds) : 0;
      const archiveHit = job.archiveDir ? fs.readdirSync(job.archiveDir).find(f => /\.(mov|mp4)$/i.test(f)) : null;
      const outHit = findExisting(job.id, VIDEO_KIND);
      const status = (archiveHit || outHit) && !FORCE ? `SKIP(${archiveHit || path.basename(outHit)})` : 'RUN';
      const missingRefs = v ? v.refs.filter(r => {
        if (r === '@tail' || r === '@kf' || r === '@plate') return false;
        try { resolveRef(r); return false; } catch { return true; }
      }) : [];
      const ff = job.firstFrame ?? (job.tail ? { mode: 'tail', from: job.tail } : null);
      const tailTag = ff && ff.mode !== 'none' ? ` | firstFrame=${ff.mode}:${ff.from ?? '?'}(${ff.tailMode || job.tailMode || 'hard'})` : '';
      const overLimit = !PASS2 && calcF > 192 ? ' | EXCEEDS_P1_192F(need --pass2)' : '';
      console.log(`  ${job.id} | ${v?.seconds}s (${calcF}f) | ${v?.aspectRatio || 'default'} | refs=${v?.refs.join(',')}${tailTag} | prompt=${v?.prompt.length}c | ${status}${overLimit}${missingRefs.length ? ' | MISSING:' + missingRefs.join(',') : ''}`);
    }
    return 0;
  }

  await loadInputs();
  const done = {};
  const report = [];

  try {
    for (const job of plan.jobs) {
    if (!job.id) throw new Error('job 缺 id');
    log(`== ${job.id}`);
    const seed = job.seed ?? Number(String(Date.now()).slice(-9));

    // 资产（MOSS 文生图）
    if (job.t2i) {
      const reused = findExisting(job.id, '');
      if (reused && !FORCE) {
        log(`  复用 ${path.basename(reused)}`);
        done[job.id] = { png: reused };
        report.push({ id: job.id, stage: 't2i', file: reused, skipped: true });
        continue;
      }
      const g = buildT2i({ ...job, seed });
      const gp = path.join(process.cwd(), `${job.id}_t2i.json`);
      fs.writeFileSync(gp, JSON.stringify({ prompt: g }, null, 1), 'utf8');
      const chk = spawnSync(process.execPath, [path.join(HERE, 'check_graph.mjs'), gp], { encoding: 'utf8' });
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
      done[job.id] = { png: file.abs };
      log(`  资产 ${path.basename(file.abs)} ${size ? size.width + 'x' + size.height : ''} ${r.secs}s`);
      report.push({ id: job.id, stage: 't2i', file: file.abs, secs: r.secs });
      continue;
    }

    // 站位图作业（kind: image）：只出图，不出视频
    if (job.kind === 'image' && job.image) {
      const reused = findExisting(job.id, 'PLATE');
      if (reused && !FORCE) {
        done[job.id] = { png: reused };
        log(`  复用站位图 ${path.basename(reused)}`);
        report.push({ id: job.id, stage: 'plate', file: reused, skipped: true });
        continue;
      }
      for (const r of job.image.refs) await ensure(r);
      const g = buildImage({ ...job, seed });
      const gp = path.join(process.cwd(), `${job.id}_plate.json`);
      fs.writeFileSync(gp, JSON.stringify({ prompt: g }, null, 1), 'utf8');
      const chk = spawnSync(process.execPath, [path.join(HERE, 'check_graph.mjs'), gp, '--images', String(job.image.refs.length)], { encoding: 'utf8' });
      if (chk.status !== 0) throw new Error(`站位图校验失败
${chk.stdout}${chk.stderr}`);
      const id = await submit(g);
      const r = await wait(id, 900);
      const file = r.files.find(f => /.png$/i.test(f.name));
      if (!file) throw new Error(`${job.id}: 站位图无 PNG 产物`);
      done[job.id] = { png: file.abs };
      log(`  站位图 ${path.basename(file.abs)} ${r.secs}s（给 ${job.useFor ?? '?'} 用）`);
      report.push({ id: job.id, stage: 'plate', file: file.abs, secs: r.secs });
      continue;
    }

    // 母图
    let kf = null;
    if (job.image) {
      const reused = findExisting(job.id, 'KF');
      if (reused && !FORCE) {
        const name = `${job.id}_KF.png`;
        if (!(inputList.has(name) && fs.existsSync(path.join(INPUT, name)))) await upload(reused, name);
        kf = name;
        log(`  复用母图 ${path.basename(reused)}`);
      } else {
        for (const r of job.image.refs) await ensure(r);
        const g = buildImage({ ...job, seed });
        const gp = path.join(process.cwd(), `${job.id}_image.json`);
        fs.writeFileSync(gp, JSON.stringify({ prompt: g }, null, 1), 'utf8');
        const chk = spawnSync(process.execPath, [path.join(HERE, 'check_graph.mjs'), gp, '--images', String(job.image.refs.length)], { encoding: 'utf8' });
        if (chk.status !== 0) throw new Error(`母图校验失败\n${chk.stdout}${chk.stderr}`);
        const id = await submit(g);
        const r = await wait(id, 900);
        const file = r.files.find(f => /\.png$/i.test(f.name));
        if (!file) throw new Error(`${job.id}: 母图无 PNG 产物`);
        const size = pngSize(file.abs);
        if (job.image.width && size && size.width !== job.image.width) throw new Error(`${job.id}: 母图宽 ${size.width} ≠ ${job.image.width}`);
        if (job.image.height && size && size.height !== job.image.height) throw new Error(`${job.id}: 母图高 ${size.height} ≠ ${job.image.height}`);
        await upload(file.abs, `${job.id}_KF.png`);
        kf = `${job.id}_KF.png`;
        log(`  母图 ${path.basename(file.abs)} ${size ? size.width + 'x' + size.height : ''} ${r.secs}s`);
        report.push({ id: job.id, stage: 'image', file: file.abs, secs: r.secs });
      }
    }

    // 查找尾帧来源成片（内存 done → 投产包归档目录 → ComfyUI output）
    const findTailSource = (tailId) => {
      const cached = done[tailId]?.video || done[tailId]?.[VIDEO_KIND] || done[tailId]?.p2 || done[tailId]?.p1;
      if (cached && fs.existsSync(cached)) return cached;
      if (PROD_DIR) {
        const segDir = path.join(path.resolve(PROD_DIR), tailId);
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
      const archiveExisting = job.archiveDir
        ? fs.readdirSync(job.archiveDir).find(f => /\.(mov|mp4)$/i.test(f))
        : null;
      const existing = archiveExisting ? path.join(job.archiveDir, archiveExisting) : findExisting(job.id, VIDEO_KIND);
      if (existing && !FORCE) {
        log(`  已完成，跳过（${path.basename(existing)}）`);
        done[job.id] = { video: existing, [VIDEO_KIND]: existing };
        report.push({ id: job.id, stage: 'video', file: existing, skipped: true });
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
        const out = path.join(process.cwd(), `${job.id}_tail.png`);
        const r = spawnSync(FF, ['-y', '-hide_banner', '-loglevel', 'error', '-sseof', '-0.2', '-i', src, '-frames:v', '1', out]);
        if (r.status !== 0) throw new Error(`${job.id}: 抽尾帧失败`);
        await upload(out, `${job.id}_tail.png`);
        tail = `${job.id}_tail.png`;
        log(`  首帧续接来自 ${tailSourceId}（${firstFrame.tailMode || job.tailMode || 'hard'}，源：${path.basename(src)}）`);
      }
      const refs = [];
      for (const ref of job.video.refs) {
        if (ref === '@kf') {
          if (!kf) throw new Error(`${job.id}: 用了 @kf 但没有生成母图`);
          refs.push(path.basename(kf));
        } else if (ref === '@plate') {
          const platePng = done[`${job.id}_plate`]?.png;
          if (!platePng) throw new Error(`${job.id}: 用了 @plate 但站位图作业没有产出`);
          refs.push(path.basename(platePng));
        } else if (ref === '@tail') {
          if (!tail) throw new Error(`${job.id}: 用了 ${ref} 但 firstFrame 没给 from`);
          refs.push(tail);
        } else {
          refs.push(await ensure(ref));
        }
      }
      const g = buildVideo({ ...job, seed }, refs);
      const gp = path.join(process.cwd(), `${job.id}_video.json`);
      fs.writeFileSync(gp, JSON.stringify({ prompt: g }, null, 1), 'utf8');
      const chk = spawnSync(process.execPath, [
        path.join(HERE, 'check_graph.mjs'), gp,
        '--pictures', String(refs.length),
        '--frames', String(framesFor(job.video.seconds)),
      ], { encoding: 'utf8' });
      if (chk.status !== 0) throw new Error(`视频校验失败\n${chk.stdout}${chk.stderr}`);
      const id = await submit(g);
      const r = await wait(id, TIMEOUT);
      const out = r.files.find(f => f.node === VIDEO_SAVE_NODE);
      const p1Debug = PASS2 ? r.files.find(f => f.node === '96' || f.node === '126') : out;
      if (!out) throw new Error(`${job.id}: 缺视频产物（节点 ${VIDEO_SAVE_NODE}）`);
      const meta = probe(FF, out.abs);
      const wantFrames = framesFor(job.video.seconds);
      if (!meta.hasAudio) throw new Error(`${job.id}: 成片无音轨`);
      if (Math.abs(meta.duration - wantFrames / 24) > 0.05) {
        throw new Error(`${job.id}: 时长 ${meta.duration}s ≠ ${(wantFrames / 24).toFixed(3)}s`);
      }
      let finalPath = out.abs;
      if (job.archiveDir) {
        const ext = path.extname(out.abs) || (PASS2 ? '.mov' : '.mp4');
        const dst = path.join(job.archiveDir, `${job.id}_${VIDEO_KIND}${ext}`);
        fs.copyFileSync(out.abs, dst);
        finalPath = dst;
        log(`  已归档 → ${dst}`);
      }
      done[job.id] = { video: finalPath, [VIDEO_KIND]: finalPath, ...(p1Debug ? { p1: p1Debug.abs } : {}) };
      log(`  成片 ${path.basename(finalPath)} ${meta.width}x${meta.height} ${meta.duration}s ${r.secs}s`);
      report.push({ id: job.id, stage: 'video', mode: PASS2 ? 'pass2' : 'pass1', file: finalPath, p1: PASS2 ? p1Debug?.abs : finalPath, p2: PASS2 ? finalPath : undefined, secs: r.secs, meta });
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

  fs.writeFileSync(path.join(process.cwd(), 'batch_report.json'), JSON.stringify({ report, done }, null, 1), 'utf8');
  log('全部完成');
  return 0;
}

main().then(code => { process.exitCode = code; }).catch(e => {
  log(`中止: ${e.message}`);
  process.exitCode = 1;
});
