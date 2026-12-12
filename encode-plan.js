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
// Export leaves autorotate on, so this filter is not added to the command.
// ffmpeg applies the turn once and clears the display matrix. Adding the
// same turn here would spin the picture a second time.
export function rotationFilter(degrees) {
  const d = normalizeRotation(degrees);
  if (d === 90) return 'transpose=2';
  if (d === 270) return 'transpose=1';
  if (d === 180) return 'hflip,vflip';
  return '';
}

export function videoFilter(plan) {
  // Width and height are the upright display size. Autorotate runs before
  // this filter, so the frames are already upright when scale sees them.
  return `scale='min(${plan.width},iw)':'min(${plan.height},ih)':force_original_aspect_ratio=decrease:flags=lanczos,scale=trunc(iw/2)*2:trunc(ih/2)*2,format=yuv420p,setsar=1`;
}

function sec(n) {
  return (Math.round(Number(n) * 1000) / 1000).toFixed(3);
}

export function encoderThreads(multiThread, cores) {
  if (!multiThread) return 1;
  const n = Number(cores) || 1;
  // Leave the wasm control thread free. Asking libx264 for every core can
  // stall the multi-thread build, so the page caps the encoder at 4.
  const room = Math.max(1, Math.floor(n) - 1);
  return Math.max(1, Math.min(4, room));
}

export function encodePace(changedAt, now, { warnAfter = 12000, retryAfter = 22000 } = {}) {
  const waited = Number(now) - Number(changedAt);
  if (!Number.isFinite(waited) || waited < warnAfter) return 'ok';
  if (waited >= retryAfter) return 'retry';
  return 'warn';
}

export function buildArgs({ inputPath, start, duration, plan, threads, outputPath = 'output.mp4' }) {
  // Autorotate stays on. It bakes a phone's display matrix into the pixels
  // and writes a zero rotation, so a player does not turn the picture again.
  const args = [
    '-y',
    '-nostdin',
    '-hide_banner',
    '-loglevel', 'error',
    '-ss', sec(start),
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
  if ((threads || 1) > 1) args.push('-x264-params', 'sliced-threads=0');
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

export function formatPlainTime(seconds) {
  let s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) s = 0;
  const tenthsTotal = Math.round(s * 10);
  const tenth = tenthsTotal % 10;
  let whole = Math.floor(tenthsTotal / 10);
  const sec = whole % 60;
  whole = Math.floor(whole / 60);
  const min = whole % 60;
  const hr = Math.floor(whole / 60);
  const pad = (n) => String(n).padStart(2, '0');
  const tail = `${pad(sec)}.${tenth}`;
  if (hr > 0) return `${hr}:${pad(min)}:${tail}`;
  return `${min}:${tail}`;
}

export function formatFrameNote(seconds, fps) {
  let s = Number(seconds);
  if (!Number.isFinite(s) || s < 0) s = 0;
  const rate = Number.isFinite(fps) && fps > 0 ? fps : 30;
  return `frame ${Math.round(s * rate)}`;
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

// Facts for a file that was just chosen, before its own probe finishes.
// A failed probe must not keep the previous file's rotation or audio flag.
export function mediaFactsForNewFile() {
  return { rotation: 0, hasAudio: true, fps: 30, fpsKnown: false };
}

// Copying a file into the encoder doubles it in memory. Above this size the
// page refuses that fallback. Reading through a direct mount is unchanged.
export const MEM_COPY_LIMIT = 400 * 1024 * 1024;

export function canCopyIntoMemory(bytes, limit = MEM_COPY_LIMIT) {
  return Number.isFinite(bytes) && bytes >= 0 && bytes <= limit;
}

function angleTurns(degrees) {
  if (typeof degrees === 'string' && degrees.trim() === '') return false;
  const n = Number(degrees);
  if (!Number.isFinite(n)) return false;
  const d = ((n % 360) + 360) % 360;
  return d > 0.5 && d < 359.5;
}

// True when a player would turn the picture again. ffprobe names the field
// "rotation", which does not contain the word "rotate".
export function streamStillRotated(stream) {
  if (!stream) return false;
  const angles = [];
  for (const side of stream.side_data_list || []) {
    if (side && side.rotation != null) angles.push(side.rotation);
  }
  const tags = stream.tags || {};
  if (tags.rotate != null) angles.push(tags.rotate);
  if (tags.rotation != null) angles.push(tags.rotation);
  return angles.some(angleTurns);
}

export const FFMPEG_VERSION = '0.12.10';
export const CORE_VERSION = '0.12.6';

// SHA-256 of the files in the npm tarballs for the versions above.
// unpkg and jsDelivr both serve those bytes. A different file is rejected.
export const FFMPEG_SHA256 = {
  '@ffmpeg/ffmpeg@0.12.10/dist/umd/ffmpeg.js': 'a4c09a1997ac582a735fc21e20f9913df4af6dde4ebb373f1d714a4b6e7616f1',
  '@ffmpeg/ffmpeg@0.12.10/dist/esm/const.js': 'e16b2532be2545bc9537dfbd3db834447462ad90aa201e4c5ca238fdc7a9df95',
  '@ffmpeg/ffmpeg@0.12.10/dist/esm/errors.js': '619310d7ef5fe5fefa0a31927db862b7c291713cfef4d71753fa8aafd18f4db6',
  '@ffmpeg/ffmpeg@0.12.10/dist/esm/worker.js': 'b35bf79766eb53547655c5142ab90b50134f0b6de56ab5cdb2ae73d1e8aeaca5',
  '@ffmpeg/core@0.12.6/dist/esm/ffmpeg-core.js': 'c972f5abeafcd5f3949e54edfbdc74a9badb27025809feb1945d468ffbcfb7f1',
  '@ffmpeg/core@0.12.6/dist/esm/ffmpeg-core.wasm': '2390efa7fb66e7e42dbae15427571a5ffc96b829480904c30f471f0a78967f61',
  '@ffmpeg/core-mt@0.12.6/dist/esm/ffmpeg-core.js': '57b96c0f87548fbe6b43d50618cd18206ccd98dfa97c0caa3eaf8af53ab68af0',
  '@ffmpeg/core-mt@0.12.6/dist/esm/ffmpeg-core.wasm': '6a6863fa9f08ee79c47363547421e12a90624b9bbbd8c10ebf7d5967cab14649',
  '@ffmpeg/core-mt@0.12.6/dist/esm/ffmpeg-core.worker.js': 'dcf69439966525662b52d638253615af23d09677ad135e674d1a9989169ded89',
};

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x, n) {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

export function sha256HexSync(input) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const bitLen = bytes.length * 8;
  const total = Math.ceil((bitLen + 1 + 64) / 512) * 64;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, Math.floor(bitLen / 0x100000000));
  view.setUint32(total - 4, bitLen >>> 0);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let i = 0; i < total; i += 64) {
    for (let t = 0; t < 16; t += 1) w[t] = view.getUint32(i + t * 4);
    for (let t = 16; t < 64; t += 1) {
      const s0 = rotr(w[t - 15], 7) ^ rotr(w[t - 15], 18) ^ (w[t - 15] >>> 3);
      const s1 = rotr(w[t - 2], 17) ^ rotr(w[t - 2], 19) ^ (w[t - 2] >>> 10);
      w[t] = (w[t - 16] + s0 + w[t - 7] + s1) >>> 0;
    }
    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;
    for (let t = 0; t < 64; t += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[t] + w[t]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((n) => n.toString(16).padStart(8, '0')).join('');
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
