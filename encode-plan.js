// Pure planning for a Discord-safe H.264 export. No DOM and no ffmpeg.

export const DISCORD_PRESETS = [
  { id: 'quality', label: 'Best quality', bytes: null, hint: 'No size cap. A long clip can end up over Discord’s upload limit.' },
  { id: '10', label: '10 MB — older free cap', bytes: 10 * 1024 * 1024, hint: 'Use this if a 20 MB file is still rejected.' },
  { id: '20', label: '20 MB — free', bytes: 20 * 1024 * 1024, hint: 'Free accounts. Discord raised this from 10 MB in August 2026.' },
  { id: '50', label: '50 MB — Nitro Basic / Boost 2', bytes: 50 * 1024 * 1024, hint: 'Nitro Basic, and everyone in a Boost Level 2 server.' },
  { id: '100', label: '100 MB — Boost 3', bytes: 100 * 1024 * 1024, hint: 'Everyone in a Boost Level 3 server.' },
  { id: '500', label: '500 MB — older Nitro', bytes: 500 * 1024 * 1024, hint: 'The Nitro cap before October 2026. Some help pages still list it.' },
  { id: '1024', label: '1 GB — Nitro', bytes: 1024 * 1024 * 1024, hint: 'Nitro, as of October 2026. A file this large may run out of browser memory.' },
];

const MIN_VIDEO_BPS = 80_000;
const MIN_SHORT_SIDE = 144;
const FLOOR_BPP = 0.035;
const CAP_BPP = 0.28;
const MAX_VIDEO_BPS = 20_000_000;
const BUDGET_RATIO = 0.9;

export function evenFloor(n) {
  n = Math.floor(Number(n));
  if (!Number.isFinite(n) || n < 2) return 2;
  if (n % 2) n -= 1;
  return n < 2 ? 2 : n;
}

function applyMaxHeight(width, height, maxHeight) {
  const cap = Number(maxHeight);
  if (!Number.isFinite(cap) || cap < 2 || height <= cap) {
    return { width: evenFloor(width), height: evenFloor(height), capped: false };
  }
  const scale = cap / height;
  return {
    width: evenFloor(width * scale),
    height: evenFloor(height * scale),
    capped: true,
  };
}

function chooseAudio(hasAudio, duration, totalBits) {
  if (!hasAudio) return { audioBps: 0, lowered: false };
  const ladder = [128_000, 96_000, 64_000, 48_000];
  for (const rate of ladder) {
    if (rate * duration <= totalBits * 0.4) return { audioBps: rate, lowered: rate < 128_000 };
  }
  return { audioBps: 48_000, lowered: true };
}

export function planEncode(spec) {
  const duration = Number(spec.duration);
  const srcW = Number(spec.width);
  const srcH = Number(spec.height);
  const fps = Number.isFinite(spec.fps) && spec.fps >= 1 && spec.fps <= 480 ? spec.fps : 30;
  const hasAudio = !!spec.hasAudio;
  const maxBytes = spec.maxBytes == null ? null : Number(spec.maxBytes);

  if (!Number.isFinite(duration) || duration <= 0) {
    return { ok: false, error: 'The selection is empty.' };
  }
  if (duration < 0.03) {
    return { ok: false, error: 'The selection is shorter than one frame.' };
  }
  if (!(srcW >= 2) || !(srcH >= 2)) {
    return { ok: false, error: 'This file has no video dimensions yet.' };
  }
  if (maxBytes != null && (!Number.isFinite(maxBytes) || maxBytes <= 0)) {
    return { ok: false, error: 'Enter a size cap in MB.' };
  }

  const fitted = applyMaxHeight(srcW, srcH, spec.maxHeight);
  let width = fitted.width;
  let height = fitted.height;
  const notes = [];
  if (fitted.capped) notes.push(`Height limited to ${height}px.`);

  if (maxBytes == null) {
    const audioBitrate = hasAudio ? 160_000 : 0;
    return {
      ok: true,
      mode: 'crf',
      crf: 20,
      preset: 'veryfast',
      width,
      height,
      videoBitrate: null,
      maxrate: null,
      bufsize: null,
      audioBitrate,
      projectedBytes: null,
      fits: true,
      atFloor: false,
      generous: false,
      rotation: normalizeRotation(spec.rotation),
      notes,
    };
  }

  const totalBits = maxBytes * 8 * BUDGET_RATIO;
  const audio = chooseAudio(hasAudio, duration, totalBits);
  let videoBps = totalBits / duration - audio.audioBps;
  let atFloor = false;
  if (videoBps < MIN_VIDEO_BPS) {
    videoBps = MIN_VIDEO_BPS;
    atFloor = true;
  }

  let bitrateScaled = false;
  let guard = 0;
  while (videoBps / (width * height * fps) < FLOOR_BPP && Math.min(width, height) > MIN_SHORT_SIDE && guard < 12) {
    const nextW = evenFloor(width * 0.8);
    const nextH = evenFloor(height * 0.8);
    if (nextW === width && nextH === height) break;
    width = nextW;
    height = nextH;
    bitrateScaled = true;
    guard += 1;
  }
  if (videoBps / (width * height * fps) < FLOOR_BPP) atFloor = true;

  const pixelCap = CAP_BPP * width * height * fps;
  let generous = false;
  if (videoBps > Math.min(MAX_VIDEO_BPS, pixelCap)) {
    videoBps = Math.min(MAX_VIDEO_BPS, pixelCap);
    generous = true;
  }

  videoBps = Math.round(videoBps);
  const projectedBytes = Math.round((videoBps + audio.audioBps) * duration / 8 + 16 * 1024);
  const fits = projectedBytes <= maxBytes;

  if (bitrateScaled) notes.push(`Scaled to ${width}×${height} so the size cap stays watchable.`);
  if (audio.lowered) notes.push(`Audio lowered to ${Math.round(audio.audioBps / 1000)} kbps to leave room for the picture.`);
  if (generous) notes.push('The clip is short, so the size cap does not reduce quality.');
  if (!fits) notes.push('This selection cannot fit in the size cap. Shorten it or choose a larger cap.');

  return {
    ok: true,
    mode: 'bitrate',
    crf: null,
    preset: 'veryfast',
    width,
    height,
    videoBitrate: videoBps,
    maxrate: Math.round(videoBps * 1.35),
    bufsize: Math.round(videoBps * 2),
    audioBitrate: audio.audioBps,
    projectedBytes,
    fits,
    atFloor: atFloor || !fits,
    generous,
    rotation: normalizeRotation(spec.rotation),
    notes,
  };
}

export function normalizeRotation(degrees) {
  if (!Number.isFinite(degrees)) return 0;
  let d = Math.round(degrees) % 360;
  if (d < 0) d += 360;
  if (d === 360) d = 0;
  return d;
}

export function orientedSize(width, height, rotation) {
  const d = normalizeRotation(rotation);
  if (d === 90 || d === 270) return { width: height, height: width };
  return { width, height };
}

// Matches ffmpeg's autorotate for a displaymatrix angle. transpose=1 is clockwise.
export function rotationFilter(degrees) {
  const d = normalizeRotation(degrees);
  if (d === 90) return 'transpose=2';
  if (d === 270) return 'transpose=1';
  if (d === 180) return 'hflip,vflip';
  return '';
}

export function videoFilter(plan) {
  const spin = rotationFilter(plan.rotation);
  const scale = `scale='min(${plan.width},iw)':'min(${plan.height},ih)':force_original_aspect_ratio=decrease:flags=lanczos,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p,setsar=1`;
  return spin ? `${spin},${scale}` : scale;
}

function sec(n) {
  return (Math.round(Number(n) * 1000) / 1000).toFixed(3);
}

export function encoderThreads(multiThread, cores) {
  if (!multiThread) return 1;
  const n = Number(cores) || 1;
  return Math.max(1, Math.min(8, Math.floor(n)));
}

export function buildArgs({ inputPath, start, duration, plan, threads, outputPath = 'output.mp4' }) {
  const args = [
    '-y',
    '-nostdin',
    '-hide_banner',
    '-loglevel', 'error',
    '-ss', sec(start),
    '-noautorotate',
    '-i', inputPath,
    '-t', sec(duration),
    '-map', '0:V:0',
    '-vf', videoFilter(plan),
    '-c:v', 'libx264',
    '-preset', plan.preset || 'veryfast',
    '-profile:v', 'high',
    '-pix_fmt', 'yuv420p',
    '-threads', String(threads || 1),
  ];
  if (plan.mode === 'crf') {
    args.push('-crf', String(plan.crf));
  } else {
    args.push(
      '-b:v', String(plan.videoBitrate),
      '-maxrate', String(plan.maxrate),
      '-bufsize', String(plan.bufsize),
    );
  }
  if (plan.audioBitrate) {
    args.push('-map', '0:a:0?', '-c:a', 'aac', '-b:a', String(plan.audioBitrate), '-ar', '48000', '-ac', '2');
  } else {
    args.push('-an');
  }
  args.push('-movflags', '+faststart', '-avoid_negative_ts', 'make_zero', outputPath);
  return args;
}

export function parseProbe(text) {
  const src = String(text || '');
  const durationMatch = src.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const duration = durationMatch
    ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
    : null;

  const streams = [];
  const re = /Stream #\d+:\d+(?:\[[^\]]+\])?(?:\(([^)]*)\))?:\s*(Video|Audio|Data|Subtitle):\s*([^\n]+)/g;
  let match;
  while ((match = re.exec(src))) {
    const rest = match[3];
    const attached = /attached pic/i.test(rest);
    const rate = rest.match(/(\d+(?:\.\d+)?)\s*fps/) || rest.match(/(\d+(?:\.\d+)?)\s*tbr/);
    const size = rest.match(/(\d{2,5})x(\d{2,5})/);
    const audio = rest.match(/(\d+)\s*Hz,\s*([^,\n]+)/);
    streams.push({
      kind: match[2],
      lang: match[1] || '',
      codec: rest.split(',')[0].trim(),
      attached,
      fps: rate ? Number(rate[1]) : null,
      width: size ? Number(size[1]) : null,
      height: size ? Number(size[2]) : null,
      sampleRate: audio ? Number(audio[1]) : null,
      channels: audio ? audio[2].trim() : null,
    });
  }

  const video = streams.find((s) => s.kind === 'Video' && !s.attached) || null;
  const audio = streams.find((s) => s.kind === 'Audio') || null;
  const rotate = src.match(/rotation of\s*(-?\d+(?:\.\d+)?)\s*degrees/i)
    || src.match(/rotate\s*:\s*(-?\d+)/i);
  return {
    duration: Number.isFinite(duration) ? duration : null,
    video,
    audio,
    hasAudio: !!audio,
    hasVideo: !!video,
    rotation: rotate ? Number(rotate[1]) : 0,
    streams,
  };
}

export function summarizeLog(text) {
  const lines = String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
  const hot = lines.filter((line) => /error|invalid|fail|match|nothing was written|could not|no such|unable|conversion failed|out of memory/i.test(line));
  const pick = (hot.length ? hot : lines).slice(-8);
  return pick.join(' ') || 'The encoder failed.';
}

export function describePlan(plan) {
  if (!plan || !plan.ok) return plan && plan.error ? plan.error : '';
  const picture = `${plan.width}×${plan.height}`;
  const audio = plan.audioBitrate ? `, AAC ${Math.round(plan.audioBitrate / 1000)} kbps` : ', no audio';
  const lead = plan.mode === 'crf'
    ? `${picture}, H.264 high quality${audio}.`
    : `${picture}, aiming for about ${formatBytes(plan.projectedBytes)}${audio}.`;
  return [lead, ...plan.notes].join(' ');
}

export function resultMessage({ size, limitBytes, qualityWarnBytes = 20 * 1024 * 1024 }) {
  const sizeText = formatBytes(size);
  if (limitBytes && size > limitBytes) {
    return {
      over: true,
      text: `${sizeText} is over the ${formatBytes(limitBytes)} cap. Shorten the clip or raise the cap.`,
    };
  }
  if (limitBytes) {
    return { over: false, text: `${sizeText}, under the ${formatBytes(limitBytes)} cap.` };
  }
  if (size > qualityWarnBytes) {
    return { over: true, text: `${sizeText}. Free Discord accounts cap a file at 20 MB.` };
  }
  return { over: false, text: sizeText };
}

export function formatBytes(n) {
  if (!Number.isFinite(n)) return '?';
  const sign = n < 0 ? '-' : '';
  const v = Math.abs(n);
  if (v < 1024) return sign + Math.round(v) + ' B';
  if (v < 1024 * 1024) return sign + (v / 1024).toFixed(1) + ' KB';
  if (v < 1024 * 1024 * 1024) return sign + (v / (1024 * 1024)).toFixed(2) + ' MB';
  return sign + (v / (1024 * 1024 * 1024)).toFixed(2) + ' GB';
}

export function formatFps(fps) {
  if (!Number.isFinite(fps)) return '?';
  const rounded = Math.round(fps);
  if (Math.abs(fps - rounded) < 0.015) return String(rounded);
  return fps.toFixed(2);
}

export function formatClock(seconds) {
  let s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) s = 0;
  const ms = Math.round((s % 1) * 1000);
  let whole = Math.floor(s);
  if (ms === 1000) {
    whole += 1;
  }
  const showMs = ms === 1000 ? 0 : ms;
  const sec = whole % 60;
  const min = Math.floor(whole / 60) % 60;
  const hr = Math.floor(whole / 3600);
  const pad = (n) => String(n).padStart(2, '0');
  const tail = `${pad(sec)}.${String(showMs).padStart(3, '0')}`;
  if (hr > 0) return `${hr}:${pad(min)}:${tail}`;
  return `${min}:${tail}`;
}

export function formatTimecode(seconds, fps) {
  let s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) s = 0;
  const rate = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const totalMs = Math.round(s * 1000);
  const ms = totalMs % 1000;
  let left = Math.floor(totalMs / 1000);
  const sec = left % 60;
  left = Math.floor(left / 60);
  const min = left % 60;
  left = Math.floor(left / 60);
  const hr = left % 24;
  const day = Math.floor(left / 24);
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const frame = Math.round(s * rate);
  return `${pad(day)}:${pad(hr)}:${pad(min)}:${pad(sec)}:${pad(ms, 3)}  (frame ${frame})`;
}

export function clampSelection(start, end, duration) {
  const hasDur = Number.isFinite(duration) && duration > 0;
  let s = Number.isFinite(start) ? start : 0;
  let e = Number.isFinite(end) ? end : 0;
  if (s < 0) s = 0;
  if (e < 0) e = 0;
  if (hasDur) {
    if (s > duration) s = duration;
    if (e > duration) e = duration;
  }
  return { start: s, end: e };
}

export function sanitizeFilename(name) {
  const raw = String(name || '').replace(/\.[^.]+$/, '');
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const base = cleaned || 'video';
  const clipped = [...base].slice(0, 80).join('').trim() || 'video';
  return `${clipped}-trimmed.mp4`;
}

export function extOf(name) {
  const match = String(name || '').toLowerCase().match(/\.([a-z0-9]{1,8})$/);
  const ext = match ? match[1] : '';
  if (/^(mp4|m4v|mov|webm|mkv|avi|mpeg|mpg|wmv|flv|ts|mts|m2ts|3gp|ogv|ogg)$/.test(ext)) {
    return `.${ext}`;
  }
  return '.mp4';
}

export function looksLikeMp4(bytes) {
  if (!bytes || bytes.length < 12) return false;
  return bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70;
}

export function interpretProgress(progress, duration) {
  // ffmpeg.wasm reports progress as a 0–1 fraction and time in microseconds.
  if (!progress || typeof progress !== 'object') return 0;
  let ratio = 0;
  if (typeof progress.progress === 'number' && Number.isFinite(progress.progress)) {
    ratio = progress.progress < 0 ? 0 : progress.progress;
  }
  const dur = Number(duration);
  if (typeof progress.time === 'number' && Number.isFinite(dur) && dur > 0 && progress.time > 0) {
    ratio = Math.max(ratio, (progress.time / 1e6) / dur);
  }
  if (!Number.isFinite(ratio) || ratio < 0) return 0;
  return Math.min(1, ratio);
}
