#!/usr/bin/env node
// 总装：plan 驱动的多片段拼接 → trimHead/trimTail → 统一画幅/帧率 → 底噪/淡入淡出 → 响度归一 → SRT 字幕封装 → EDL
// 用法: node assemble.mjs plan.json [--dir ROOT] [--srt FILE] [--burn-srt] [--dry] [--reuse]
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { probe } from './probe.mjs';

const FF = process.env.COMFY_FFMPEG
  || 'D:/ComfyUI_windows_portable/python_embeded/Lib/site-packages/imageio_ffmpeg/binaries/ffmpeg-win-x86_64-v9.0.2.exe';

const args = process.argv.slice(2);
const VALUE_FLAGS = new Set(['--dir', '--srt']);
let planFile = null;
for (let i = 0; i < args.length; i++) {
  if (VALUE_FLAGS.has(args[i])) { i++; continue; }
  if (!args[i].startsWith('--') && !planFile) { planFile = args[i]; break; }
}
const val = (flag) => {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : null;
};
const DRY = args.includes('--dry');
const REUSE = args.includes('--reuse');
const BURN_SRT = args.includes('--burn-srt');
const SRT_FLAG = val('--srt');
if (!planFile) {
  console.error('用法: node assemble.mjs assemble-plan.json [--dir ROOT] [--srt FILE] [--burn-srt] [--dry] [--reuse]');
  process.exit(1);
}

const plan = JSON.parse(fs.readFileSync(planFile, 'utf8'));
const fps = plan.output?.fps ?? 24;
const mode = plan.output?.mode ?? 'fit';          // fit | crop | native
const wantW = plan.output?.width ?? 1920;
const wantH = plan.output?.height ?? 1080;
const crf = String(plan.output?.crf ?? 16);
const abr = plan.output?.audioBitrate ?? '320k';
const lead = plan.lead ?? 0;
const fadeSec = plan.fades?.sec ?? 0.125;
const grain = plan.grade?.grain ?? 0;
const vignette = plan.grade?.vignette ?? false;
const lufs = plan.audio?.lufs ?? -14;
const tp = plan.audio?.truePeak ?? -1;
// clips[].file / output.file 都按 --dir（默认 plan 所在目录）逐字解析，不自己拼路径
const ROOT = path.resolve((() => { const i = args.indexOf('--dir'); return i >= 0 ? args[i + 1] : null; })() || path.dirname(path.resolve(planFile)));
for (const c of plan.clips) c.file = path.resolve(ROOT, c.file);
const outFile = plan.output?.file ? path.resolve(ROOT, plan.output.file) : null;
if (!outFile) { console.error('plan.output.file 必填'); process.exit(1); }

const build = path.join(path.dirname(outFile), '_build');
fs.mkdirSync(build, { recursive: true });

const run = (a, label) => {
  const r = spawnSync(FF, a, { encoding: 'utf8' });
  if (r.status !== 0) { console.error(`[FAIL] ${label}\n${(r.stderr || '').slice(-1500)}`); process.exit(1); }
};
const tc = f => [Math.floor(f / (fps * 3600)), Math.floor(f / (fps * 60)) % 60, Math.floor(f / fps) % 60, f % fps]
  .map(n => String(n).padStart(2, '0')).join(':');

const parseSrtMs = ts => {
  const m = String(ts ?? '').trim().match(/^(\d{2}):(\d{2}):(\d{2}),(\d{3})$/);
  return m ? Number(m[1]) * 3600000 + Number(m[2]) * 60000 + Number(m[3]) * 1000 + Number(m[4]) : null;
};

function validateSrtFile(filePath) {
  const raw = fs.readFileSync(filePath, 'utf8').trim();
  if (!raw) return { count: 0 };
  const blocks = raw.split(/\r?\n\s*\r?\n/).filter(b => b.trim());
  let prevStartMs = -1;
  for (let i = 0; i < blocks.length; i++) {
    const lines = blocks[i].split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (lines.length < 3) {
      console.error(`[FAIL] SRT 第 ${i + 1} 条格式不完整`);
      process.exit(1);
    }
    const m = lines[1].match(/^(\d{2}:\d{2}:\d{2},\d{3})\s*-->\s*(\d{2}:\d{2}:\d{2},\d{3})$/);
    if (!m) {
      console.error(`[FAIL] SRT 第 ${i + 1} 条时间戳非法: ${lines[1]}`);
      process.exit(1);
    }
    const st = parseSrtMs(m[1]);
    const ed = parseSrtMs(m[2]);
    if (st == null || ed == null || ed <= st) {
      console.error(`[FAIL] SRT 第 ${i + 1} 条时间倒置: ${lines[1]}`);
      process.exit(1);
    }
    if (st < prevStartMs) {
      console.error(`[FAIL] SRT 第 ${i + 1} 条起点倒退: ${lines[1]}`);
      process.exit(1);
    }
    prevStartMs = st;
  }
  return { count: blocks.length };
}

const rawSrtPath = SRT_FLAG ? path.resolve(SRT_FLAG) : (plan.srt ? path.resolve(ROOT, plan.srt) : null);
const burnSrt = BURN_SRT || Boolean(plan.burnSubtitles || plan.output?.burnSubtitles);
let activeSrtPath = null;
let srtCueCount = 0;
if (rawSrtPath) {
  if (fs.existsSync(rawSrtPath)) {
    const srtRes = validateSrtFile(rawSrtPath);
    if (srtRes.count > 0) {
      activeSrtPath = rawSrtPath;
      srtCueCount = srtRes.count;
    }
  } else if (SRT_FLAG) {
    console.error(`[FAIL] 找不到指定字幕文件: ${rawSrtPath}`);
    process.exit(1);
  }
}

// 目标画幅
let W = wantW, H = wantH;
if (mode === 'native') {
  const first = probe(FF, plan.clips[0].file);
  W = first.width; H = first.height;
}

const normFilter = (w, h) => {
  const scale = mode === 'native'
    ? `scale=${w}:${h}:flags=lanczos`
    : mode === 'crop'
      ? `scale=${w}:${h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${w}:${h}`
      : `scale=${w}:${h}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black`;
  return `${scale},setsar=1`;
};

const parts = [];
const framesById = new Map();
const timeline = [];
let total = 0;

console.log(`== 总装 ${plan.clips.length} 段 → ${W}x${H} @${fps} (${mode})`);
for (let idx = 0; idx < plan.clips.length; idx++) {
  const c = plan.clips[idx];
  if (!fs.existsSync(c.file)) { console.error('缺片段', c.file); process.exit(1); }
  const src = probe(FF, c.file);
  const framesIn = Math.round(src.duration * fps);
  const trimHead = Math.max(0, Math.round(Number(c.trimHead ?? 0) || 0));
  const trimTail = Math.max(0, Math.round(Number(c.trimTail ?? 0) || 0));
  const frames = framesIn - trimHead - trimTail;
  if (frames < 1) {
    console.error(`[FAIL] ${c.id}: framesIn(${framesIn}) - trimHead(${trimHead}) - trimTail(${trimTail}) <= 0`);
    process.exit(1);
  }
  const endFrame = framesIn - trimTail;
  // J-Cut：仅对第 2 段起生效；裁掉本段视频头部 trimHead + jFrames 帧，音频裁掉 [trimHead..endFrame] 并提前 jSec 秒叠入前一段尾画（零口型漂移、零总时长漂移）
  const prevVFrames = idx > 0 ? timeline[idx - 1].frames : 0;
  const rawJFrames = idx > 0 && Number(c.jCut) > 0 ? Math.round(Number(c.jCut) * fps) : 0;
  const jFrames = Math.max(0, Math.min(rawJFrames, Math.max(0, prevVFrames - 1), Math.max(0, frames - 1)));
  const jSec = jFrames / fps;
  const vStartFrame = trimHead + jFrames;
  const vFrames = frames - jFrames;
  const aStartSec = trimHead / fps;
  const aEndSec = endFrame / fps;
  const aDur = frames / fps;
  const dst = path.join(build, `${c.id}.mp4`);
  const fadeIn = c.noFadeIn ? '' : `,afade=t=in:st=0:d=${fadeSec}`;
  const fadeOut = c.noFadeOut ? '' : `,afade=t=out:st=${Math.max(0, aDur - fadeSec).toFixed(4)}:d=${fadeSec}`;
  const grade = c.noGrade ? '' : `${grain ? `,noise=alls=${grain}:allf=t+u` : ''}${vignette ? ',vignette=PI/5' : ''}`;
  const vDur = vFrames / fps;
  const blur = c.tailBlurFrames
    ? `,boxblur=12:1:enable='gte(t,${Math.max(0, vDur - c.tailBlurFrames / fps).toFixed(4)})'`
    : '';

  timeline.push({ id: c.id, frames: vFrames, aDur, jFrames, jSec, start: total });
  total += vFrames;

  if (!(REUSE && fs.existsSync(dst))) {
    if (DRY) {
      const trimTag = `${trimHead > 0 ? ` trimH=${trimHead}f` : ''}${trimTail > 0 ? ` trimT=${trimTail}f` : ''}`;
      const jTag = jFrames > 0 ? ` (J-Cut -${jSec.toFixed(2)}s / ${jFrames}f)` : '';
      console.log(`  [dry] ${c.id} ${framesIn}f → ${vFrames}f${trimTag}${jTag}`);
    } else {
      run(['-y', '-hide_banner', '-loglevel', 'error', '-i', c.file,
        '-vf', `trim=start_frame=${vStartFrame}:end_frame=${endFrame},setpts=PTS-STARTPTS,fps=${fps},${normFilter(W, H)}${grade}${blur}`,
        '-af', `atrim=start=${aStartSec.toFixed(4)}:end=${aEndSec.toFixed(4)},asetpts=PTS-STARTPTS${fadeIn}${fadeOut}`,
        '-r', String(fps), '-c:v', 'libx264', '-crf', crf, '-preset', 'medium', '-pix_fmt', 'yuv420p',
        '-c:a', 'aac', '-b:a', abr, '-ar', '48000', '-ac', '2', dst], `normalize ${c.id}`);
    }
  }
  framesById.set(c.id, vFrames);
  parts.push(dst);
}

const leadFrames = Math.round(lead * fps);
const black = path.join(build, 'BLACK.mp4');
if (lead > 0) {
  if (!(REUSE && fs.existsSync(black)) && !DRY) {
    run(['-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=${fps}:d=${lead}`,
      '-f', 'lavfi', '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-t', String(lead), '-c:v', 'libx264', '-crf', crf, '-preset', 'medium', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', abr, '-ar', '48000', '-ac', '2', black], 'black lead');
  }
  parts.unshift(black);
}

const totalSec = (total + leadFrames) / fps;
console.log(`  预计 ${totalSec.toFixed(2)}s / ${total + leadFrames} 帧`);
if (activeSrtPath) {
  console.log(`  字幕: ${path.basename(activeSrtPath)}（${srtCueCount} 条，模式=${burnSrt ? 'burn-in 硬烧录' : 'mov_text 软字幕'}）`);
}
if (DRY) {
  for (const t of timeline) console.log(`  ${t.start + leadFrames}..${t.start + t.frames + leadFrames}  ${t.id}  ${t.frames}f`);
  process.exit(0);
}

// 视频拼接（重编码，保证帧数精确）
const concatV = path.join(build, 'concat_v.mp4');
const inputs = parts.flatMap(p => ['-i', p]);
const vfilter = parts.map((_, i) => `[${i}:v]setpts=PTS-STARTPTS,fps=${fps}[v${i}]`).join(';')
  + ';' + parts.map((_, i) => `[v${i}]`).join('') + `concat=n=${parts.length}:v=1:a=0[v]`;
if (!(REUSE && fs.existsSync(concatV))) {
  run(['-y', '-hide_banner', '-loglevel', 'error', ...inputs, '-filter_complex', vfilter, '-map', '[v]',
    '-r', String(fps), '-c:v', 'libx264', '-crf', crf, '-preset', 'medium', '-pix_fmt', 'yuv420p', concatV], 'concat video');
}

// 音频拼接（若有任意段启用 J-Cut，则用 adelay + amix 精确对齐时间轴，零音画漂移；否则走高速 concat）
const concatA = path.join(build, 'concat_a.wav');
const hasJCut = timeline.some(t => t.jFrames > 0);
let afilter;
if (hasJCut) {
  const audioEntries = [
    ...(lead > 0 ? [{ startSec: 0, jSec: 0 }] : []),
    ...timeline.map(t => ({ startSec: (t.start + leadFrames) / fps, jSec: t.jSec })),
  ];
  const chains = audioEntries.map((e, i) => {
    const delayMs = Math.max(0, Math.round((e.startSec - e.jSec) * 1000));
    const delay = delayMs > 0 ? `,adelay=${delayMs}|${delayMs}` : '';
    return `[${i}:a]asetpts=PTS-STARTPTS,aresample=48000${delay}[a${i}]`;
  });
  const mixInputs = audioEntries.map((_, i) => `[a${i}]`).join('');
  afilter = `${chains.join(';')};${mixInputs}amix=inputs=${audioEntries.length}:normalize=0:dropout_transition=0,atrim=start=0:end=${totalSec.toFixed(4)},asetpts=PTS-STARTPTS[a]`;
  console.log(`  音频模式：J-Cut 声画桥接（${timeline.filter(t => t.jFrames > 0).map(t => `${t.id}:-${t.jSec.toFixed(2)}s`).join(', ')}）`);
} else {
  afilter = parts.map((_, i) => `[${i}:a]asetpts=PTS-STARTPTS,aresample=48000[a${i}]`).join(';')
    + ';' + parts.map((_, i) => `[a${i}]`).join('') + `concat=n=${parts.length}:v=0:a=1[a]`;
}
if (!(REUSE && fs.existsSync(concatA))) {
  run(['-y', '-hide_banner', '-loglevel', 'error', ...inputs, '-filter_complex', afilter, '-map', '[a]',
    '-c:a', 'pcm_s16le', concatA], 'concat audio');
}

// 底噪
const mix = path.join(build, 'mix.wav');
if (plan.audio?.roomTone !== false) {
  const tone = path.join(build, 'room_tone.wav');
  run(['-y', '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', `anoisesrc=color=brown:sample_rate=48000:amplitude=1:duration=${totalSec.toFixed(3)}`,
    '-f', 'lavfi', '-i', `sine=frequency=50:sample_rate=48000:duration=${totalSec.toFixed(3)}`,
    '-f', 'lavfi', '-i', `sine=frequency=100:sample_rate=48000:duration=${totalSec.toFixed(3)}`,
    '-filter_complex', '[0:a]lowpass=f=350,volume=0.050[n];[1:a]volume=0.010[s1];[2:a]volume=0.004[s2];[n][s1][s2]amix=inputs=3:normalize=0[m]',
    '-map', '[m]', '-c:a', 'pcm_s16le', tone], 'room tone');
  run(['-y', '-hide_banner', '-loglevel', 'error', '-i', concatA, '-i', tone,
    '-filter_complex', '[0:a][1:a]amix=inputs=2:normalize=0:duration=first,aresample=48000,asetpts=N/SR/TB[a]',
    '-map', '[a]', '-c:a', 'pcm_s16le', mix], 'mix');
} else {
  fs.copyFileSync(concatA, mix);
}

// 响度：增益 → 快速限幅 → 回测；若修正反而更差则回滚
const measure = file => {
  const r = spawnSync(FF, ['-hide_banner', '-i', file, '-af', 'loudnorm=print_format=json', '-f', 'null', '-'], { encoding: 'utf8' });
  const t = `${r.stdout || ''}\n${r.stderr || ''}`;
  return JSON.parse(t.slice(t.lastIndexOf('{'), t.lastIndexOf('}') + 1));
};
const mixM = measure(mix);
// AAC 编码后真峰值会比限幅器高约 0.5 dB，先压低补偿
let limDb = tp - 0.7;
let gain = lufs - Number(mixM.input_i);
const mux = (g, ldB) => run(['-y', '-hide_banner', '-loglevel', 'error', '-i', concatV, '-i', mix,
  '-filter_complex', `[1:a]volume=${g.toFixed(2)}dB,alimiter=limit=${(10 ** (ldB / 20)).toFixed(4)}:level=false:attack=1:release=1,aresample=48000,apad[a]`,
  '-map', '0:v', '-map', '[a]', '-c:v', 'copy',
  '-c:a', 'aac', '-b:a', abr, '-movflags', '+faststart', '-shortest', outFile], 'final mux');
console.log(`  响度 mix I=${mixM.input_i} LUFS → 增益 ${gain.toFixed(2)} dB，限幅 ${limDb.toFixed(1)} dB`);
mux(gain, limDb);
let best = measure(outFile);
let bestGain = gain, bestLim = limDb;

const dI = lufs - Number(best.input_i);
const dTP = Number(best.input_tp) - tp;
if (Math.abs(dI) > 0.5) {
  const g2 = gain + dI;
  const l2 = dTP > 0.05 ? limDb - (dTP + 0.1) : limDb;
  console.log(`  回测 I=${best.input_i} TP=${best.input_tp} → 试修正 ${dI.toFixed(2)} dB / 限幅 ${l2.toFixed(1)} dB`);
  mux(g2, l2);
  const m2 = measure(outFile);
  if (Math.abs(lufs - Number(m2.input_i)) < Math.abs(lufs - Number(best.input_i))) {
    best = m2; bestGain = g2; bestLim = l2;
  } else {
    console.log('  修正后更差，回滚首轮参数（源动态范围大，目标可能不可达）');
    mux(bestGain, bestLim);
    best = measure(outFile);
  }
}
console.log(`  成品 I=${best.input_i} LUFS TP=${best.input_tp} dBTP`);
if (Math.abs(Number(best.input_i) - lufs) > 1) {
  console.log(`  注意：目标 ${lufs} LUFS 未达成。源素材过轻/动态范围过大时，限幅到 ${tp} dBTP 后就压不动了，需先做压缩或重出音频。`);
}

if (activeSrtPath) {
  const muxSrc = path.join(build, 'master_nosub.mp4');
  fs.copyFileSync(outFile, muxSrc);
  const buildSrt = path.join(build, 'sub_input.srt');
  fs.copyFileSync(activeSrtPath, buildSrt);
  if (burnSrt) {
    const r = spawnSync(FF, [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', 'master_nosub.mp4',
      '-vf', 'subtitles=sub_input.srt',
      '-c:v', 'libx264', '-crf', crf, '-preset', 'medium', '-pix_fmt', 'yuv420p',
      '-c:a', 'copy', '-movflags', '+faststart', outFile,
    ], { encoding: 'utf8', cwd: build });
    if (r.status !== 0) { console.error(`[FAIL] burn subtitles\n${(r.stderr || '').slice(-1500)}`); process.exit(1); }
    console.log(`  字幕已硬烧录进画面 (${srtCueCount} 条)`);
  } else {
    run([
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', muxSrc, '-sub_charenc', 'UTF-8', '-i', buildSrt,
      '-map', '0:v', '-map', '0:a', '-map', '1:s',
      '-c:v', 'copy', '-c:a', 'copy', '-c:s', 'mov_text',
      '-metadata:s:s:0', 'language=chi', '-metadata:s:s:0', 'handler_name=Chinese',
      '-disposition:s:0', 'default', '-movflags', '+faststart', outFile,
    ], 'mux mov_text srt');
    console.log(`  字幕已无损封装为 mov_text 软字幕轨 (${srtCueCount} 条)`);
  }
}

// EDL（plan.edl 与 clips[].file 一样是相对 plan 目录的路径，按 ROOT 解析，不按 cwd）
if (plan.edl) {
  const edlPath = path.resolve(ROOT, plan.edl);
  const edl = [`TITLE: ${plan.output?.title ?? path.basename(outFile)}`, 'FCM: NON-DROP FRAME', ''];
  let rec = 0, idx = 1;
  const push = (name, frames) => {
    edl.push(`${String(idx).padStart(3, '0')}  AX       V     C        ${tc(0)} ${tc(frames)} ${tc(rec)} ${tc(rec + frames)}`);
    edl.push(`* FROM CLIP NAME: ${name}`);
    rec += frames; idx++;
  };
  if (leadFrames) push('BLACK.mp4', leadFrames);
  for (const c of plan.clips) push(`${c.id}.mp4`, framesById.get(c.id));
  fs.mkdirSync(path.dirname(edlPath), { recursive: true });
  fs.writeFileSync(edlPath, edl.join('\n') + '\n', 'utf8');
  console.log('  EDL', edlPath);
}

const out = probe(FF, outFile);
console.log(`\n完成 ${path.basename(outFile)} | ${out.width}x${out.height} ${out.duration.toFixed(3)}s ${Math.round(out.duration * fps)}f ${out.hasAudio ? '有音频' : '无音频'}${out.hasSubtitle ? ' 有字幕' : ''}`);
