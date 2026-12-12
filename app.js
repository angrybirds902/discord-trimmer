import {
  DISCORD_PRESETS,
  planEncode,
  buildArgs,
  parseProbe,
  summarizeLog,
  describePlan,
  resultMessage,
  formatBytes,
  formatFps,
  formatClock,
  formatPlainTime,
  formatFrameNote,
  clampSelection,
  sanitizeFilename,
  extOf,
  looksLikeMp4,
  interpretProgress,
  encoderThreads,
  encodePace,
  orientedSize,
  mediaFactsForNewFile,
  canCopyIntoMemory,
  FFMPEG_SHA256,
  FFMPEG_VERSION,
  CORE_VERSION,
  sha256HexSync,
} from './encode-plan.js';

const STORE = 'discord-trim-settings-v1';
const FETCH_IDLE_MS = 20_000;

const $ = (id) => document.getElementById(id);
const drop = $('drop');
const fileInput = $('file');
const preview = $('preview');
const info = $('info');
const editor = $('editor');
const liveFmt = $('liveFmt');
const timeline = $('timeline');
const sel = $('sel');
const playhead = $('playhead');
const handleStart = $('handleStart');
const handleEnd = $('handleEnd');
const startIn = $('start');
const endIn = $('end');
const startFmt = $('startFmt');
const endFmt = $('endFmt');
const loop = $('loop');
const sizeSelect = $('size');
const customWrap = $('customWrap');
const customMb = $('customMb');
const maxHeight = $('maxHeight');
const sizeHint = $('sizeHint');
const planEl = $('plan');
const trimBtn = $('trimBtn');
const cancelBtn = $('cancelBtn');
const prog = $('prog');
const statusEl = $('status');
const result = $('result');
const outPreview = $('outPreview');
const download = $('download');
const resultNote = $('resultNote');
const logEl = $('log');
const engineEl = $('engine');

const state = {
  file: null,
  previewUrl: '',
  outputUrl: '',
  duration: 0,
  fps: 30,
  fpsKnown: false,
  width: 0,
  height: 0,
  rotation: 0,
  hasAudio: true,
  fileOk: false,
  busy: false,
  cancel: false,
  phase: 'idle',
  exportDuration: 0,
};

let ffmpeg = null;
let usingMt = false;
let loadPromise = null;
let inputState = null;
let netCtrl = new AbortController();
let execCtrl = null;
let logLines = [];
let logTimer = 0;
let loadToken = 0;
let stallTimer = 0;
let stallRetry = false;
let progressSample = { ratio: -1, changedAt: 0 };

function errText(err) {
  if (err == null) return 'unknown error';
  if (typeof err === 'string') return err;
  if (err.name === 'AbortError') return 'cancelled';
  return err.message || String(err);
}

function setStatus(text, kind) {
  statusEl.textContent = text || '';
  if (kind) statusEl.dataset.kind = kind;
  else delete statusEl.dataset.kind;
}

function trimNum(n) {
  if (!Number.isFinite(n) || n < 0) return '0';
  return String(Math.round(n * 1000) / 1000);
}

function urlsFor(pkgPath) {
  return [
    `https://unpkg.com/${pkgPath}`,
    `https://cdn.jsdelivr.net/npm/${pkgPath}`,
  ];
}

const fileCache = new Map();

function startIdleAttempt(parent, idleMs) {
  const ctrl = new AbortController();
  let timer = 0;
  const bump = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ctrl.abort(), idleMs);
  };
  const onParent = () => ctrl.abort();
  if (parent) {
    if (parent.aborted) ctrl.abort();
    else parent.addEventListener('abort', onParent);
  }
  bump();
  return {
    signal: ctrl.signal,
    bump,
    stop() {
      clearTimeout(timer);
      if (parent) parent.removeEventListener('abort', onParent);
    },
  };
}

async function sha256Hex(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (globalThis.crypto && crypto.subtle) {
    try {
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch { /* fall back to the pure function */ }
  }
  return sha256HexSync(bytes);
}

function assertCanCopy(file) {
  if (!canCopyIntoMemory(file.size)) {
    throw new Error('This file is too large to copy into memory. The browser could not read it directly.');
  }
}

async function fetchBytes(pkgPath, onProgress) {
  if (fileCache.has(pkgPath)) {
    if (onProgress) onProgress(1);
    return fileCache.get(pkgPath);
  }
  const expected = FFMPEG_SHA256[pkgPath];
  if (!expected) throw new Error('No integrity hash for ' + pkgPath);
  let lastErr = null;
  for (const url of urlsFor(pkgPath)) {
    if (state.cancel) throw new Error('cancelled');
    const attempt = startIdleAttempt(netCtrl.signal, FETCH_IDLE_MS);
    let reader = null;
    try {
      const res = await fetch(url, { signal: attempt.signal });
      attempt.bump();
      if (!res.ok) throw new Error(res.status + ' ' + url);
      const len = Number(res.headers.get('Content-Length')) || 0;
      reader = res.body && res.body.getReader();
      let bytes;
      if (!reader) {
        bytes = new Uint8Array(await res.arrayBuffer());
        attempt.bump();
      } else {
        const chunks = [];
        let got = 0;
        while (true) {
          const { done, value } = await reader.read();
          attempt.bump();
          if (done) break;
          chunks.push(value);
          got += value.byteLength;
          if (onProgress && len) onProgress(got / len);
        }
        bytes = new Uint8Array(got);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      }
      const hash = await sha256Hex(bytes);
      if (hash !== expected) throw new Error('integrity check failed for ' + url);
      fileCache.set(pkgPath, bytes.buffer);
      return bytes.buffer;
    } catch (err) {
      try { reader && reader.cancel(); } catch { /* already closed */ }
      if (state.cancel || netCtrl.signal.aborted) throw err;
      lastErr = err;
    } finally {
      attempt.stop();
    }
  }
  throw new Error('Could not download ' + pkgPath + ' (' + errText(lastErr) + ')');
}

async function fetchText(pkgPath) {
  return new TextDecoder().decode(await fetchBytes(pkgPath));
}

function blobUrl(data, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  return URL.createObjectURL(blob);
}

async function ensureUmd() {
  if (globalThis.FFmpegWASM && globalThis.FFmpegWASM.FFmpeg) return;
  const code = await fetchText(`@ffmpeg/ffmpeg@${FFMPEG_VERSION}/dist/umd/ffmpeg.js`);
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.src = blobUrl(new TextEncoder().encode(code), 'text/javascript');
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('Could not start the ffmpeg library.'));
    document.head.appendChild(script);
  });
  if (!globalThis.FFmpegWASM) throw new Error('ffmpeg library did not start.');
}

const runtimes = { st: null, mt: null };

async function buildRuntime(mt, onProgress) {
  const key = mt ? 'mt' : 'st';
  if (runtimes[key]) return runtimes[key];
  const api = `@ffmpeg/ffmpeg@${FFMPEG_VERSION}/dist/esm`;
  const core = `${mt ? '@ffmpeg/core-mt' : '@ffmpeg/core'}@${CORE_VERSION}/dist/esm`;
  const constURL = blobUrl(await fetchBytes(`${api}/const.js`), 'text/javascript');
  const errorsURL = blobUrl(await fetchBytes(`${api}/errors.js`), 'text/javascript');
  let workerCode = await fetchText(`${api}/worker.js`);
  const rewritten = workerCode
    .replaceAll('from "./const.js"', `from ${JSON.stringify(constURL)}`)
    .replaceAll("from './const.js'", `from ${JSON.stringify(constURL)}`)
    .replaceAll('from "./errors.js"', `from ${JSON.stringify(errorsURL)}`)
    .replaceAll("from './errors.js'", `from ${JSON.stringify(errorsURL)}`);
  if (rewritten === workerCode || rewritten.includes('./const.js') || rewritten.includes('./errors.js')) {
    throw new Error('The ffmpeg worker from the CDN was not in the expected layout.');
  }
  const built = {
    mt,
    classWorkerURL: blobUrl(new TextEncoder().encode(rewritten), 'text/javascript'),
    coreURL: blobUrl(await fetchBytes(`${core}/ffmpeg-core.js`), 'text/javascript'),
    wasmURL: blobUrl(
      await fetchBytes(`${core}/ffmpeg-core.wasm`, onProgress),
      'application/wasm',
    ),
    workerURL: mt ? blobUrl(await fetchBytes(`${core}/ffmpeg-core.worker.js`), 'text/javascript') : '',
  };
  runtimes[key] = built;
  return built;
}

function withTimeout(promise, ms, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (err) => { clearTimeout(timer); reject(err); },
    );
  });
}

function wireFFmpeg() {
  if (ffmpeg) return;
  ffmpeg = new globalThis.FFmpegWASM.FFmpeg();
  ffmpeg.on('log', ({ message }) => {
    if (!message || message === 'Aborted()') return;
    if (/At least one output file must be specified/i.test(message)) return;
    logLines.push(message);
    if (logLines.length > 250) logLines.shift();
    if (!logTimer) {
      logTimer = setTimeout(() => {
        logTimer = 0;
        logEl.textContent = logLines.join('\n');
        logEl.scrollTop = logEl.scrollHeight;
      }, 200);
    }
  });
  ffmpeg.on('progress', (event) => {
    if (state.phase !== 'encode') return;
    noteEncodeProgress(interpretProgress(event, state.exportDuration));
  });
}

function noteEncodeProgress(ratio) {
  prog.hidden = false;
  prog.value = ratio;
  if (ratio <= progressSample.ratio) return;
  progressSample = { ratio, changedAt: Date.now() };
  setStatus(`Trimming… ${Math.round(ratio * 100)}%`);
}

function stopProgressWatch() {
  if (stallTimer) clearInterval(stallTimer);
  stallTimer = 0;
}

function startProgressWatch() {
  stopProgressWatch();
  stallRetry = false;
  progressSample = { ratio: -1, changedAt: Date.now() };
  stallTimer = setInterval(() => {
    if (state.phase !== 'encode' || state.cancel || stallRetry) return;
    const verdict = encodePace(progressSample.changedAt, Date.now());
    if (verdict === 'retry' && usingMt) {
      stallRetry = true;
      setStatus('The faster encoder is stuck. Switching to the regular one.');
      try { execCtrl && execCtrl.abort(); } catch { /* already stopped */ }
      return;
    }
    if (verdict === 'warn') {
      const pct = Math.round(Math.max(0, progressSample.ratio) * 100);
      setStatus(`Still working at ${pct}%. Cancel if this stays stuck.`);
    }
  }, 1000);
}

function engineNote(ready) {
  return ready ? 'Ready to export.' : 'Export may take a little longer in this browser.';
}

async function boot(mt) {
  await ensureUmd();
  wireFFmpeg();
  const built = await buildRuntime(mt, (ratio) => {
    prog.hidden = false;
    prog.value = ratio;
    setStatus(`Downloading the encoder… ${Math.round(ratio * 100)}%`);
  });
  if (state.cancel) throw new Error('cancelled');
  prog.hidden = true;
  setStatus(mt ? 'Starting the faster encoder…' : 'Starting the encoder…');
  const opts = {
    classWorkerURL: built.classWorkerURL,
    coreURL: built.coreURL,
    wasmURL: built.wasmURL,
  };
  if (built.workerURL) opts.workerURL = built.workerURL;
  await withTimeout(ffmpeg.load(opts), 180000, 'The encoder took too long to start.');
  usingMt = !!built.mt;
  engineEl.textContent = engineNote(built.mt);
}

async function loadEncoder() {
  if (location.protocol === 'file:') {
    throw new Error('Open this page from a web address. A file opened from disk cannot export.');
  }
  if (ffmpeg && ffmpeg.loaded) return;
  if (loadPromise) return loadPromise;
  loadPromise = (async () => {
    if (ffmpeg && !ffmpeg.loaded) {
      try { ffmpeg.terminate(); } catch { /* not running */ }
    }
    const wantMt = typeof SharedArrayBuffer === 'function' && globalThis.crossOriginIsolated;
    try {
      await boot(wantMt);
    } catch (err) {
      if (state.cancel || !wantMt) throw err;
      setStatus('The faster encoder did not start. Using the regular one.');
      try { ffmpeg && ffmpeg.terminate(); } catch { /* already stopped */ }
      await boot(false);
    }
  })().finally(() => {
    loadPromise = null;
  });
  return loadPromise;
}

async function cleanupInput() {
  if (!inputState || !ffmpeg || !ffmpeg.loaded) {
    inputState = null;
    return;
  }
  const previous = inputState;
  inputState = null;
  try {
    if (previous.kind === 'mount') {
      await ffmpeg.unmount('/in');
      await ffmpeg.deleteDir('/in');
    } else {
      await ffmpeg.deleteFile(previous.path);
    }
  } catch { /* already gone */ }
}

async function openInput(file) {
  await cleanupInput();
  const inputName = 'source' + extOf(file.name);
  try {
    await ffmpeg.createDir('/in');
    const named = new File([file], inputName, { type: file.type || 'application/octet-stream' });
    const mounted = await ffmpeg.mount('WORKERFS', { files: [named] }, '/in');
    if (mounted) {
      inputState = { kind: 'mount', path: '/in/' + inputName };
      return inputState.path;
    }
  } catch (err) {
    logLines.push('Could not mount the file, copying it into memory. ' + errText(err));
  }
  try { await ffmpeg.unmount('/in'); } catch { /* not mounted */ }
  try { await ffmpeg.deleteDir('/in'); } catch { /* not created */ }
  assertCanCopy(file);
  const data = new Uint8Array(await file.arrayBuffer());
  await ffmpeg.writeFile(inputName, data);
  inputState = { kind: 'mem', path: inputName };
  return inputName;
}

async function probeFile(file) {
  await loadEncoder();
  if (state.cancel) throw new Error('cancelled');
  let path = await openInput(file);
  logLines = [];
  await ffmpeg.exec(['-hide_banner', '-nostdin', '-loglevel', 'info', '-i', path]);
  let parsed = parseProbe(logLines.join('\n'));
  if (!parsed.hasVideo && inputState && inputState.kind === 'mount') {
    path = await copyInput(file);
    logLines = [];
    await ffmpeg.exec(['-hide_banner', '-nostdin', '-loglevel', 'info', '-i', path]);
    parsed = parseProbe(logLines.join('\n'));
  }
  return parsed;
}

async function copyInput(file) {
  await cleanupInput();
  assertCanCopy(file);
  const inputName = 'source' + extOf(file.name);
  const data = new Uint8Array(await file.arrayBuffer());
  await ffmpeg.writeFile(inputName, data);
  inputState = { kind: 'mem', path: inputName };
  return inputName;
}

function currentRange() {
  return clampSelection(
    parseFloat(startIn.value),
    parseFloat(endIn.value),
    state.duration || Infinity,
  );
}

function currentLimit() {
  if (sizeSelect.value === 'custom') {
    const mb = parseFloat(customMb.value);
    if (!Number.isFinite(mb) || mb <= 0) return { error: 'Enter a size cap in MB.' };
    return { bytes: Math.round(mb * 1024 * 1024) };
  }
  const preset = DISCORD_PRESETS.find((item) => item.id === sizeSelect.value);
  return { bytes: preset ? preset.bytes : null };
}

function updatePlan() {
  const limit = currentLimit();
  const preset = DISCORD_PRESETS.find((item) => item.id === sizeSelect.value);
  sizeHint.textContent = sizeSelect.value === 'custom'
    ? 'Custom cap. Discord checks the file size before it compresses anything on mobile.'
    : (preset && preset.hint) || '';
  customWrap.hidden = sizeSelect.value !== 'custom';
  if (limit.error) {
    planEl.textContent = limit.error;
    return null;
  }
  if (!state.file) {
    planEl.textContent = '';
    return null;
  }
  const range = currentRange();
  const plan = planEncode({
    duration: range.end - range.start,
    width: state.width,
    height: state.height,
    fps: state.fps,
    hasAudio: state.hasAudio,
    maxBytes: limit.bytes,
    maxHeight: Number(maxHeight.value) || null,
    rotation: state.rotation,
  });
  planEl.textContent = describePlan(plan);
  return plan.ok ? plan : null;
}

function drawTimeline() {
  const dur = state.duration;
  if (!dur) return;
  const range = currentRange();
  const startPct = (range.start / dur) * 100;
  const endPct = (range.end / dur) * 100;
  const left = Math.min(startPct, endPct);
  sel.style.left = left + '%';
  sel.style.width = Math.max(0, Math.abs(endPct - startPct)) + '%';
  handleStart.style.left = startPct + '%';
  handleEnd.style.left = endPct + '%';
  const play = Math.min(dur, Math.max(0, preview.currentTime || 0));
  playhead.style.left = (play / dur) * 100 + '%';
}

function writeReadout(el, seconds) {
  const time = document.createElement('span');
  time.className = 'time';
  time.textContent = formatPlainTime(seconds);
  const frame = document.createElement('span');
  frame.className = 'frame';
  frame.textContent = formatFrameNote(seconds, state.fps);
  el.replaceChildren(time, document.createTextNode(' '), frame);
}

function refresh() {
  const range = currentRange();
  if (state.file) {
    writeReadout(startFmt, range.start);
    writeReadout(endFmt, range.end);
    writeReadout(liveFmt, preview.currentTime || 0);
  } else {
    startFmt.textContent = '';
    endFmt.textContent = '';
    liveFmt.textContent = '--';
  }
  drawTimeline();
  const plan = updatePlan();
  if (!state.busy) {
    trimBtn.disabled = !(state.file && state.fileOk && plan && range.end > range.start);
  }
}

function beginWork() {
  state.busy = true;
  state.cancel = false;
  cancelBtn.hidden = false;
  trimBtn.disabled = true;
  fileInput.disabled = true;
}

function endWork() {
  state.busy = false;
  state.phase = 'idle';
  cancelBtn.hidden = true;
  fileInput.disabled = false;
  prog.hidden = true;
  refresh();
}

function stopWork() {
  state.cancel = true;
  state.phase = 'idle';
  setStatus('Cancelling…');
  const previous = netCtrl;
  netCtrl = new AbortController();
  previous.abort();
  try { execCtrl && execCtrl.abort(); } catch { /* already settled */ }
  try { ffmpeg && ffmpeg.terminate(); } catch { /* not running */ }
}

function videoMeta(video) {
  if (video.readyState >= 1) {
    return Promise.resolve({
      duration: Number.isFinite(video.duration) ? video.duration : 0,
      width: video.videoWidth || 0,
      height: video.videoHeight || 0,
    });
  }
  return new Promise((resolve) => {
    const done = () => resolve({
      duration: Number.isFinite(video.duration) ? video.duration : 0,
      width: video.videoWidth || 0,
      height: video.videoHeight || 0,
    });
    video.addEventListener('loadedmetadata', done, { once: true });
    video.addEventListener('error', done, { once: true });
  });
}

function clearResult() {
  result.hidden = true;
  outPreview.hidden = true;
  outPreview.removeAttribute('src');
  outPreview.load();
  if (state.outputUrl) URL.revokeObjectURL(state.outputUrl);
  state.outputUrl = '';
  download.href = '';
  download.hidden = true;
  download.textContent = 'Download';
  resultNote.textContent = '';
  delete resultNote.dataset.over;
}

async function useFile(file) {
  if (!file) return;
  if (state.busy) {
    setStatus('Wait for the current step to finish, or cancel it.');
    return;
  }
  const token = ++loadToken;
  beginWork();
  if (state.previewUrl) URL.revokeObjectURL(state.previewUrl);
  state.file = file;
  state.fileOk = false;
  editor.hidden = false;
  const fresh = mediaFactsForNewFile();
  state.rotation = fresh.rotation;
  state.hasAudio = fresh.hasAudio;
  state.fps = fresh.fps;
  state.fpsKnown = fresh.fpsKnown;
  state.previewUrl = URL.createObjectURL(file);
  preview.hidden = false;
  preview.src = state.previewUrl;
  drop.classList.add('has-file');
  timeline.hidden = false;
  clearResult();
  info.textContent = `${file.name} · ${formatBytes(file.size)} · reading…`;
  setStatus(file.size > 400 * 1024 * 1024
    ? 'This file is over 400 MB. The browser encoder may run out of memory.'
    : '');
  try {
    const meta = await videoMeta(preview);
    if (token !== loadToken || state.cancel) return;
    state.duration = meta.duration || 0;
    state.width = meta.width || 0;
    state.height = meta.height || 0;
    startIn.value = '0';
    endIn.value = state.duration ? trimNum(state.duration) : '0';
    refresh();
    setStatus('Checking the file…');
    const probed = await probeFile(file);
    if (token !== loadToken || state.cancel) return;
    state.hasAudio = probed.hasAudio;
    state.rotation = probed.rotation || 0;
    state.fpsKnown = !!(probed.video && probed.video.fps);
    if (state.fpsKnown) state.fps = probed.video.fps;
    if (probed.video && probed.video.width && probed.video.height) {
      const oriented = orientedSize(probed.video.width, probed.video.height, state.rotation);
      state.width = oriented.width;
      state.height = oriented.height;
    }
    if (!state.duration && probed.duration) {
      state.duration = probed.duration;
      endIn.value = trimNum(state.duration);
    }
    const playable = probed.hasVideo && state.width > 0 && state.height > 0;
    state.fileOk = playable;
    const bits = [
      file.name,
      formatBytes(file.size),
      state.width && state.height ? `${state.width}×${state.height}` : null,
      state.fpsKnown ? `${formatFps(state.fps)} fps` : (playable ? 'frame rate unknown, stepping at 30 fps' : null),
      state.duration ? formatClock(state.duration) : null,
      probed.hasAudio ? (probed.audio && probed.audio.channels ? probed.audio.channels : 'audio') : 'no audio',
      state.rotation % 180 !== 0 ? 'export turns it upright' : null,
    ].filter(Boolean);
    info.textContent = bits.join(' · ');
    if (!playable) {
      setStatus('No video stream in this file.', 'bad');
    } else {
      setStatus('');
    }
  } catch (err) {
    if (token !== loadToken) return;
    if (state.cancel || errText(err) === 'cancelled') {
      setStatus('Cancelled.');
      return;
    }
    state.fileOk = state.width > 0;
    const message = state.fileOk
      ? 'Could not read every detail. Export will still try. ' + errText(err)
      : 'Could not read this file. ' + errText(err);
    setStatus(message, state.fileOk ? '' : 'bad');
  } finally {
    if (token === loadToken) endWork();
  }
}

function showResult(bytes, limitBytes, file) {
  if (state.outputUrl) URL.revokeObjectURL(state.outputUrl);
  const blob = new Blob([bytes], { type: 'video/mp4' });
  state.outputUrl = URL.createObjectURL(blob);
  outPreview.hidden = false;
  outPreview.src = state.outputUrl;
  result.hidden = false;
  result.scrollIntoView({ block: 'nearest' });
  download.hidden = false;
  download.href = state.outputUrl;
  download.download = sanitizeFilename(file.name);
  download.textContent = 'Download ' + download.download;
  const message = resultMessage({ size: blob.size, limitBytes });
  resultNote.textContent = message.text;
  resultNote.dataset.over = message.over ? 'true' : 'false';
  prog.hidden = false;
  prog.value = 1;
  setStatus('Done.');
}

async function exportClip() {
  if (state.busy || !state.file || !state.fileOk) return;
  const file = state.file;
  const range = currentRange();
  if (!(range.end > range.start)) {
    setStatus('End has to be after the start.', 'bad');
    return;
  }
  const limit = currentLimit();
  if (limit.error) {
    setStatus(limit.error, 'bad');
    return;
  }
  const spec = {
    duration: range.end - range.start,
    width: state.width,
    height: state.height,
    fps: state.fps,
    hasAudio: state.hasAudio,
    maxBytes: limit.bytes,
    maxHeight: Number(maxHeight.value) || null,
    rotation: state.rotation,
  };
  let plan = planEncode(spec);
  if (!plan.ok) {
    setStatus(plan.error, 'bad');
    return;
  }
  beginWork();
  clearResult();
  state.exportDuration = spec.duration;
  logLines = [];
  logEl.textContent = '';
  try {
    setStatus('Loading the encoder…');
    await loadEncoder();
    if (state.cancel) {
      setStatus('Cancelled.');
      return;
    }
    setStatus('Reading the file…');
    let inputPath = await openInput(file);
    let bytes = null;
    let mtFallbackUsed = false;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      if (state.cancel) {
        setStatus('Cancelled.');
        return;
      }
      state.phase = 'encode';
      prog.hidden = false;
      prog.value = 0;
      setStatus(attempt === 1 ? 'Trimming…' : 'Still over the cap, encoding a smaller pass…');
      startProgressWatch();
      try { await ffmpeg.deleteFile('output.mp4'); } catch { /* first run */ }
      const args = buildArgs({
        inputPath,
        start: range.start,
        duration: spec.duration,
        plan,
        threads: encoderThreads(usingMt, navigator.hardwareConcurrency),
      });
      execCtrl = new AbortController();
      let code;
      try {
        code = await ffmpeg.exec(args, -1, { signal: execCtrl.signal });
      } catch (err) {
        if (state.cancel) {
          setStatus('Cancelled.');
          return;
        }
        const stalled = stallRetry;
        stallRetry = false;
        if (usingMt && !mtFallbackUsed) {
          mtFallbackUsed = true;
          stopProgressWatch();
          setStatus(stalled
            ? 'The faster encoder is stuck. Trying the regular one.'
            : 'The faster encoder stopped. Trying the regular one.');
          try { ffmpeg.terminate(); } catch { /* already stopped */ }
          await boot(false);
          inputPath = await openInput(file);
          attempt -= 1;
          continue;
        }
        if (errText(err) === 'cancelled') {
          setStatus('Cancelled.');
          return;
        }
        throw err;
      }
      state.phase = 'idle';
      if (state.cancel) {
        setStatus('Cancelled.');
        return;
      }
      if (code !== 0) throw new Error(summarizeLog(logLines.join('\n')));
      const data = await ffmpeg.readFile('output.mp4');
      const copy = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
      try { await ffmpeg.deleteFile('output.mp4'); } catch { /* already removed */ }
      if (!looksLikeMp4(copy)) throw new Error('The encoder did not produce an mp4.');
      bytes = copy;
      const over = limit.bytes && copy.byteLength > limit.bytes;
      if (over && attempt === 1 && plan.fits && !plan.atFloor) {
        const tighter = Math.max(64 * 1024, Math.floor(limit.bytes * (limit.bytes / copy.byteLength) * 0.88));
        const next = planEncode({ ...spec, maxBytes: tighter });
        const notSmaller = next.videoBitrate >= plan.videoBitrate * 0.92 && next.width >= plan.width;
        if (!next.ok || notSmaller) break;
        plan = next;
        continue;
      }
      break;
    }
    showResult(bytes, limit.bytes, file);
    if (limit.bytes && bytes.byteLength > limit.bytes) {
      setStatus('Done, but the file is still over the cap.', 'bad');
    }
  } catch (err) {
    state.phase = 'idle';
    prog.hidden = true;
    if (state.cancel || errText(err) === 'cancelled') setStatus('Cancelled.');
    else setStatus('Export failed. ' + errText(err), 'bad');
  } finally {
    stopProgressWatch();
    try { await cleanupInput(); } catch { /* worker may already be stopped */ }
    endWork();
  }
}

function nudge(which, frames) {
  const step = frames / (state.fps || 30);
  let start = parseFloat(startIn.value) || 0;
  let end = parseFloat(endIn.value) || 0;
  if (which === 'start') start += step;
  else end += step;
  const gap = 1 / (state.fps || 30);
  if (end < start + gap) {
    if (which === 'start') start = end - gap;
    else end = start + gap;
  }
  const range = clampSelection(start, end, state.duration);
  startIn.value = trimNum(range.start);
  endIn.value = trimNum(range.end);
  refresh();
}

function setEdge(which) {
  const t = preview.currentTime || 0;
  let start = parseFloat(startIn.value) || 0;
  let end = parseFloat(endIn.value) || 0;
  const gap = 1 / (state.fps || 30);
  if (which === 'start') {
    start = t;
    if (end < start + gap) end = Math.min(state.duration || start + 1, start + Math.max(gap, 1));
  } else {
    end = t;
    if (end < start + gap) start = Math.max(0, end - gap);
  }
  const range = clampSelection(start, end, state.duration);
  startIn.value = trimNum(range.start);
  endIn.value = trimNum(range.end);
  refresh();
}

function stepPlayhead(frames) {
  const step = frames / (state.fps || 30);
  let t = (preview.currentTime || 0) + step;
  if (t < 0) t = 0;
  if (state.duration && t > state.duration) t = state.duration;
  preview.currentTime = t;
}

function bindTimeline() {
  let mode = null;
  let origin = null;
  const timeAt = (event) => {
    const rect = timeline.getBoundingClientRect();
    const x = Math.min(Math.max(0, event.clientX - rect.left), rect.width || 1);
    return state.duration ? (x / rect.width) * state.duration : 0;
  };
  timeline.addEventListener('pointerdown', (event) => {
    if (!state.duration || state.busy) return;
    timeline.setPointerCapture(event.pointerId);
    const t = timeAt(event);
    origin = {
      pointer: event.pointerId,
      start: parseFloat(startIn.value) || 0,
      end: parseFloat(endIn.value) || 0,
    };
    if (event.target === handleStart) mode = 'start';
    else if (event.target === handleEnd) mode = 'end';
    else mode = 'seek';
    applyTimeline(t);
    event.preventDefault();
  });
  timeline.addEventListener('pointermove', (event) => {
    if (!mode || !origin || event.pointerId !== origin.pointer) return;
    applyTimeline(timeAt(event));
  });
  const finish = () => { mode = null; origin = null; };
  timeline.addEventListener('pointerup', finish);
  timeline.addEventListener('pointercancel', finish);
  handleStart.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') { nudge('start', -1); event.preventDefault(); }
    if (event.key === 'ArrowRight') { nudge('start', 1); event.preventDefault(); }
  });
  handleEnd.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') { nudge('end', -1); event.preventDefault(); }
    if (event.key === 'ArrowRight') { nudge('end', 1); event.preventDefault(); }
  });

  function applyTimeline(t) {
    const gap = 1 / (state.fps || 30);
    if (mode === 'seek') {
      preview.currentTime = Math.min(state.duration, Math.max(0, t));
      return;
    }
    if (mode === 'start') {
      const end = origin.end;
      const start = Math.min(t, end - gap);
      const range = clampSelection(start, end, state.duration);
      startIn.value = trimNum(range.start);
      endIn.value = trimNum(range.end);
    } else if (mode === 'end') {
      const start = origin.start;
      const end = Math.max(t, start + gap);
      const range = clampSelection(start, end, state.duration);
      startIn.value = trimNum(range.start);
      endIn.value = trimNum(range.end);
    }
    refresh();
  }
}

function typingTarget(el) {
  if (!el || !el.tagName) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

function bindKeys() {
  window.addEventListener('keydown', (event) => {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (typingTarget(event.target)) return;
    if (event.target.closest && event.target.closest('button, a, input, select, textarea, summary')) return;
    const key = event.key;
    if (key === ' ') {
      if (preview.paused) preview.play().catch(() => {});
      else preview.pause();
      event.preventDefault();
    } else if (key === 'i' || key === 'I') {
      setEdge('start');
      event.preventDefault();
    } else if (key === 'o' || key === 'O') {
      setEdge('end');
      event.preventDefault();
    } else if (key === 'ArrowLeft' || key === 'ArrowRight') {
      const dir = key === 'ArrowLeft' ? -1 : 1;
      const frames = event.shiftKey ? (state.fps || 30) : 1;
      stepPlayhead(dir * frames);
      event.preventDefault();
    } else if (key === '[') {
      nudge('start', -1);
    } else if (key === ']') {
      nudge('start', 1);
    } else if (key === ',') {
      nudge('end', -1);
    } else if (key === '.') {
      nudge('end', 1);
    }
  });
}

function saveSettings() {
  try {
    localStorage.setItem(STORE, JSON.stringify({
      size: sizeSelect.value,
      customMb: customMb.value,
      maxHeight: maxHeight.value,
      loop: loop.checked,
    }));
  } catch { /* private mode */ }
}

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORE) || '{}');
    if (saved.size && [...sizeSelect.options].some((option) => option.value === saved.size)) {
      sizeSelect.value = saved.size;
    }
    if (saved.customMb) customMb.value = saved.customMb;
    if (saved.maxHeight && [...maxHeight.options].some((option) => option.value === String(saved.maxHeight))) {
      maxHeight.value = String(saved.maxHeight);
    }
    if (saved.loop) loop.checked = true;
  } catch { /* ignore broken storage */ }
}

function bindUI() {
  if (!sizeSelect.options.length) {
    for (const preset of DISCORD_PRESETS) {
      const option = document.createElement('option');
      option.value = preset.id;
      option.textContent = preset.label;
      sizeSelect.append(option);
    }
    const custom = document.createElement('option');
    custom.value = 'custom';
    custom.textContent = 'Custom';
    sizeSelect.append(custom);
    sizeSelect.value = '20';
  }
  loadSettings();

  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    if (file) useFile(file);
    fileInput.value = '';
  });
  for (const name of ['dragenter', 'dragover']) {
    drop.addEventListener(name, (event) => {
      event.preventDefault();
      drop.classList.add('drag');
    });
  }
  drop.addEventListener('dragleave', () => drop.classList.remove('drag'));
  drop.addEventListener('drop', (event) => {
    event.preventDefault();
    drop.classList.remove('drag');
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) useFile(file);
  });
  document.addEventListener('dragover', (event) => event.preventDefault());
  document.addEventListener('drop', (event) => {
    if (!drop.contains(event.target)) event.preventDefault();
  });

  preview.addEventListener('timeupdate', () => {
    if (state.file) writeReadout(liveFmt, preview.currentTime || 0);
    if (!preview.paused && loop.checked && state.duration) {
      const end = parseFloat(endIn.value) || 0;
      const start = parseFloat(startIn.value) || 0;
      if (end > start && preview.currentTime >= end - 0.05) preview.currentTime = start;
    }
    drawTimeline();
  });
  startIn.addEventListener('input', refresh);
  endIn.addEventListener('input', refresh);
  $('startBack').addEventListener('click', () => nudge('start', -1));
  $('startFwd').addEventListener('click', () => nudge('start', 1));
  $('endBack').addEventListener('click', () => nudge('end', -1));
  $('endFwd').addEventListener('click', () => nudge('end', 1));
  $('setStart').addEventListener('click', () => setEdge('start'));
  $('setEnd').addEventListener('click', () => setEdge('end'));
  loop.addEventListener('change', saveSettings);
  sizeSelect.addEventListener('change', () => { saveSettings(); refresh(); });
  customMb.addEventListener('input', () => { saveSettings(); refresh(); });
  maxHeight.addEventListener('change', () => { saveSettings(); refresh(); });
  trimBtn.addEventListener('click', () => { exportClip(); });
  cancelBtn.addEventListener('click', stopWork);
  bindTimeline();
  bindKeys();
  refresh();
}

function main() {
  bindUI();
  if (location.protocol === 'file:') return;
  engineEl.textContent = engineNote(globalThis.crossOriginIsolated);
}

main();
