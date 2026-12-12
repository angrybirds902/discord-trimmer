import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, symlinkSync, rmSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DISCORD_PRESETS, streamStillRotated } from '../encode-plan.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const WWW = '/tmp/trim-www';
const FIX = path.join(WWW, 'fixtures');
const OUT = '/tmp/trim-out';
const failures = [];

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit', ...opts });
    child.on('error', reject);
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(cmd + ' ' + args.join(' ') + ' -> ' + code))));
  });
}

async function fixtures() {
  mkdirSync(FIX, { recursive: true });
  mkdirSync(OUT, { recursive: true });
  const ff = (args, file) => run('ffmpeg', ['-y', ...args, file], { cwd: FIX, stdio: 'ignore' });
  await ff(['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=30:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest'], 'sample.mp4');
  await ff(['-f', 'lavfi', '-i', 'testsrc=size=321x241:rate=24:duration=2', '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv444p'], 'odd.mp4');
  await ff(['-display_rotation', '90', '-i', 'sample.mp4', '-c', 'copy'], 'rot.mp4');
  await ff(['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30000/1001:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest'], 'ntsc.mp4');
  await ff(['-f', 'lavfi', '-i', 'testsrc=size=320x240:rate=24:duration=2', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2', '-c:v', 'libvpx', '-c:a', 'libopus', '-shortest'], 'clip.webm');
  await ff(['-f', 'lavfi', '-i', 'color=c=red:s=120x80', '-frames:v', '1', '-c:v', 'mjpeg'], 'cover.jpg');
  await ff(['-i', 'sample.mp4', '-i', 'cover.jpg', '-map', '0', '-map', '1', '-c', 'copy', '-disposition:v:1', 'attached_pic'], 'pic.mp4');
  await ff(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1', '-c:a', 'aac'], 'audio.m4a');
  await ff(['-i', 'audio.m4a', '-i', 'cover.jpg', '-map', '0:a', '-map', '1', '-c', 'copy', '-disposition:v:0', 'attached_pic'], 'song.mp4');
  await ff(['-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=30:duration=3,noise=alls=40:allf=t', '-an', '-c:v', 'libx264', '-crf', '16', '-preset', 'ultrafast'], 'noisy.mp4');
  writeFileSync(path.join(FIX, 'bad.mp4'), Buffer.from('this is not a video'));
  const sample = readFileSync(path.join(FIX, 'sample.mp4'));
  writeFileSync(path.join(FIX, 'クリップ (1).mp4'), sample);
}

function startServer(port, coep) {
  const child = spawn('python3', coep ? ['serve.py'] : ['-m', 'http.server', String(port), '--bind', '127.0.0.1'], {
    cwd: coep ? ROOT : WWW,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // serve.py serves its cwd. For COEP, serve the workspace and symlink fixtures in.
  return child;
}

function httpGet(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    }).on('error', reject);
  });
}

class Page {
  constructor(ws) {
    this.ws = ws;
    this.id = 0;
    this.pending = new Map();
    this.logs = [];
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method === 'Runtime.consoleAPICalled') {
        const text = msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ');
        this.logs.push(text);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const d = msg.params.exceptionDetails;
        this.logs.push('EXC ' + ((d.exception && (d.exception.description || d.exception.value)) || d.text));
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  async open(url) {
    await this.send('Runtime.enable').catch(() => {});
    await this.send('Page.enable').catch(() => {});
    await this.send('Page.navigate', { url }).catch(() => {});
    const start = Date.now();
    let stable = 0;
    while (Date.now() - start < 20000) {
      try {
        const ready = await this.eval("document.readyState + ' ' + location.href + ' ' + !!document.getElementById('file')");
        const ok = typeof ready === 'string' && ready.startsWith('complete') && ready.includes('true') && ready.includes('trim.html');
        stable = ok ? stable + 1 : 0;
        if (stable >= 2) return;
      } catch { /* document is still swapping */ }
      await sleep(150);
    }
  }
  eval(expression, awaitPromise = false) {
    return this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true })
      .then((r) => {
        if (r.exceptionDetails) {
          const d = r.exceptionDetails;
          throw new Error((d.exception && (d.exception.description || d.exception.value)) || d.text);
        }
        return r.result.value;
      });
  }
  async waitFor(expression, pred, timeout = 180000) {
    const start = Date.now();
    let last = '';
    while (Date.now() - start < timeout) {
      try {
        last = await this.eval(expression);
        if (pred(last)) return last;
      } catch (err) {
        last = String(err && err.message ? err.message : err);
      }
      await sleep(300);
    }
    const href = await this.eval('location.href').catch(() => '');
    throw new Error('timed out. last=' + last + ' href=' + href + '\nlogs=' + this.logs.slice(-12).join('\n'));
  }
  async setFile(abs) {
    let last = 'no file input';
    for (let i = 0; i < 8; i++) {
      try {
        const doc = await this.send('DOM.getDocument', { depth: 0 });
        const node = await this.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#file' });
        if (!node.nodeId) throw new Error('no file input');
        await this.send('DOM.setFileInputFiles', { nodeId: node.nodeId, files: [abs] });
        await this.eval("document.getElementById('file').dispatchEvent(new Event('change', { bubbles: true }))");
        return;
      } catch (err) {
        last = String(err && err.message ? err.message : err);
        await sleep(250);
      }
    }
    throw new Error(last);
  }
  async shot(file) {
    const { data } = await this.send('Page.captureScreenshot', { format: 'png' });
    mkdirSync('/opt/cursor/artifacts', { recursive: true });
    writeFileSync(file, Buffer.from(data, 'base64'));
  }
}

async function connect(port, url) {
  const list = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method: 'PUT',
      path: '/json/new?' + encodeURIComponent(url),
    }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => {
        try { resolve(JSON.parse(d)); }
        catch (e) { reject(new Error(d.slice(0, 300))); }
      });
    });
    req.on('error', reject);
    req.end();
  });
  const ws = new WebSocket(list.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', reject);
  });
  return new Page(ws);
}

function check(name, cond, detail) {
  if (cond) {
    console.log('PASS', name);
  } else {
    console.log('FAIL', name, detail || '');
    failures.push(name + (detail ? ': ' + detail : ''));
  }
}

function probe(file) {
  return new Promise((resolve, reject) => {
    const child = spawn('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', file], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => (out += c));
    child.stderr.on('data', (c) => (err += c));
    child.on('exit', (code) => {
      if (code !== 0) reject(new Error(err || 'ffprobe ' + code));
      else resolve(JSON.parse(out));
    });
  });
}

function moovFirst(file) {
  const data = readFileSync(file);
  const moov = data.indexOf('moov');
  const mdat = data.indexOf('mdat');
  return moov >= 0 && mdat >= 0 && moov < mdat;
}

async function saveDownload(page, dest) {
  const b64 = await page.eval(`(async () => {
    const href = document.getElementById('download').href;
    if (!href) return '';
    const buf = await (await fetch(href)).arrayBuffer();
    const bytes = new Uint8Array(buf);
    let s = '';
    const step = 0x8000;
    for (let i = 0; i < bytes.length; i += step) s += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
    return btoa(s);
  })()`, true);
  if (!b64) throw new Error('no download');
  writeFileSync(dest, Buffer.from(b64, 'base64'));
  return dest;
}

async function exportRange(page, { start, end, size, custom, height }) {
  await page.eval(`(() => {
    const sizeEl = document.getElementById('size');
    sizeEl.value = ${JSON.stringify(size)};
    sizeEl.dispatchEvent(new Event('change'));
    if (${JSON.stringify(custom)} != null) {
      document.getElementById('customMb').value = ${JSON.stringify(custom == null ? '' : String(custom))};
      document.getElementById('customMb').dispatchEvent(new Event('input'));
    }
    document.getElementById('maxHeight').value = ${JSON.stringify(height || '0')};
    document.getElementById('maxHeight').dispatchEvent(new Event('change'));
    document.getElementById('start').value = ${JSON.stringify(String(start))};
    document.getElementById('end').value = ${JSON.stringify(String(end))};
    document.getElementById('start').dispatchEvent(new Event('input'));
    document.getElementById('trimBtn').click();
  })()`);
  const status = await page.waitFor(
    "document.getElementById('status').textContent",
    (text) => /^(Done|Cancelled|Export failed|Could not|No video)/.test(text) || /over the cap/.test(text),
    180000,
  );
  return status;
}

async function loadFile(page, file) {
  await page.setFile(file);
  return page.waitFor(
    `JSON.stringify({ info: document.getElementById('info').textContent, status: document.getElementById('status').textContent, engine: document.getElementById('engine').textContent })`,
    (raw) => {
      const v = JSON.parse(raw);
      return /fps|no audio|No video|Could not|not a video|Invalid|failed/i.test(v.info + ' ' + v.status);
    },
    180000,
  );
}

async function main() {
  console.log('fixtures');
  await fixtures();
  mkdirSync(WWW, { recursive: true });
  for (const name of ['trim.html', 'app.js', 'encode-plan.js', 'serve.py']) {
    const dest = path.join(WWW, name);
    try { symlinkSync(path.join(ROOT, name), dest); } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
  // COEP server must serve the workspace copy the user edits. Point it at WWW via symlink of sources.
  const plain = spawn('python3', ['-m', 'http.server', '8891', '--bind', '127.0.0.1'], { cwd: WWW, stdio: 'ignore' });
  const coep = spawn('python3', ['serve.py'], {
    cwd: WWW,
    env: { ...process.env, PORT: '8892', HOST: '127.0.0.1' },
    stdio: 'ignore',
  });
  rmSync('/tmp/chrome-trim2', { recursive: true, force: true });
  const chrome = spawn('google-chrome', [
    '--headless=new',
    '--remote-debugging-port=9333',
    '--user-data-dir=/tmp/chrome-trim2',
    '--no-sandbox',
    '--disable-gpu',
    '--no-first-run',
    '--disable-extensions',
    'about:blank',
  ], { stdio: 'ignore' });
  try {
    for (let i = 0; i < 40; i++) {
      try {
        await httpGet('http://127.0.0.1:9333/json/version');
        break;
      } catch {
        if (i === 39) throw new Error('chrome did not start');
        await sleep(250);
      }
    }
    for (let i = 0; i < 40; i++) {
      try {
        const ready = await httpGet('http://127.0.0.1:8891/trim.html');
        if (ready.status === 200) break;
      } catch { /* not up yet */ }
      if (i === 39) throw new Error('plain server did not start');
      await sleep(100);
    }
    const headers = await httpGet('http://127.0.0.1:8892/trim.html');
    check('coep header', headers.headers['cross-origin-embedder-policy'] === 'require-corp', JSON.stringify(headers.headers));
    check('coop header', headers.headers['cross-origin-opener-policy'] === 'same-origin');

    const filePage = await connect(9333, 'file://' + path.join(ROOT, 'trim.html'));
    await sleep(300);
    const banner = await filePage.eval("document.getElementById('fileBanner').hidden ? '' : document.getElementById('fileBanner').textContent");
    check('file page explains itself', /web address/.test(banner), banner);
    const sizeLabels = JSON.parse(await filePage.eval("JSON.stringify([...document.getElementById('size').options].map((option) => option.textContent))"));
    const expectedLabels = [...DISCORD_PRESETS.map((preset) => preset.label), 'Custom'];
    check('size menu is filled from disk', sizeLabels.join('|') === expectedLabels.join('|'), sizeLabels.join('|'));
    filePage.ws.close();

    const page = await connect(9333, 'http://127.0.0.1:8891/trim.html');
    await page.waitFor("document.getElementById('engine').textContent", (t) => /longer/.test(t), 10000);

    const desktop = { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false, screenWidth: 1280, screenHeight: 800 };
    const phone = { width: 390, height: 844, deviceScaleFactor: 2, mobile: true, screenWidth: 390, screenHeight: 844 };
    await page.send('Emulation.setDeviceMetricsOverride', desktop);
    const emptyDesktop = JSON.parse(await page.eval(`(() => {
      const shown = (id) => getComputedStyle(document.getElementById(id)).display !== 'none';
      return JSON.stringify({
        editor: shown('editor'),
        drop: shown('drop'),
        choose: document.querySelector('#drop .empty .pick').textContent,
        keys: getComputedStyle(document.querySelector('.keys')).display,
      });
    })()`));
    check('empty state hides the editor', emptyDesktop.editor === false, JSON.stringify(emptyDesktop));
    check('empty state shows choose', emptyDesktop.drop === true && /Choose a video/.test(emptyDesktop.choose), emptyDesktop.choose);
    check('shortcuts stay visible on desktop', emptyDesktop.keys !== 'none', emptyDesktop.keys);
    await page.shot('/opt/cursor/artifacts/ui-empty-desktop.png');
    await page.send('Emulation.setDeviceMetricsOverride', phone);
    const emptyPhoneKeys = await page.eval("JSON.stringify({ display: getComputedStyle(document.querySelector('.keys')).display, width: window.innerWidth })");
    const emptyPhone = JSON.parse(emptyPhoneKeys);
    check('shortcuts stay tucked away on phone', emptyPhone.display === 'none', emptyPhoneKeys);
    await page.shot('/opt/cursor/artifacts/ui-empty-phone.png');
    await page.send('Emulation.clearDeviceMetricsOverride');

    let loaded = await loadFile(page, path.join(FIX, 'sample.mp4'));
    let meta = JSON.parse(loaded);
    check('sample fps', /30 fps/.test(meta.info), meta.info);
    check('sample audio label', /mono|stereo|audio/.test(meta.info), meta.info);
    const playhead = await page.eval("document.getElementById('liveFmt').textContent");
    check('playhead shows a plain time and the frame', /0:00\.0/.test(playhead) && /frame/.test(playhead), playhead);
    const customDisplay = await page.eval("getComputedStyle(document.getElementById('customWrap')).display");
    check('custom size field stays hidden', customDisplay === 'none', customDisplay);
    check('plain words for the slower encoder', /longer/.test(meta.engine) && !/thread/i.test(meta.engine), meta.engine);
    const labels = await page.eval(`JSON.stringify({
      start: document.getElementById('handleStart').textContent,
      end: document.getElementById('handleEnd').textContent,
      editor: document.getElementById('editor').hidden,
    })`);
    const handleLabels = JSON.parse(labels);
    check('editor opens after a video', handleLabels.editor === false);
    check('handles are labeled', handleLabels.start === 'Start' && handleLabels.end === 'End', labels);
    await page.send('Emulation.setDeviceMetricsOverride', desktop);
    await page.shot('/opt/cursor/artifacts/ui-loaded-desktop.png');
    await page.send('Emulation.setDeviceMetricsOverride', phone);
    const phoneLayout = JSON.parse(await page.eval(`(() => {
      const rowTop = (id, buttonId) => {
        const row = document.getElementById(id);
        const label = row.querySelector('label').getBoundingClientRect().top;
        const button = document.getElementById(buttonId).getBoundingClientRect().top;
        return Math.abs(label - button);
      };
      const info = document.getElementById('info');
      const trim = document.getElementById('trimBtn').getBoundingClientRect();
      const actions = document.querySelector('.actions').getBoundingClientRect();
      const choose = getComputedStyle(document.querySelector('.change .pick')).backgroundColor;
      const trimBg = getComputedStyle(document.getElementById('trimBtn')).backgroundColor;
      return JSON.stringify({
        start: rowTop('startRow', 'setStart'),
        end: rowTop('endRow', 'setEnd'),
        infoOneLine: info.scrollHeight <= info.clientHeight + 2,
        fullWidth: trim.width >= actions.width - 2,
        different: choose !== trimBg,
        keys: getComputedStyle(document.querySelector('.keys')).display,
        overflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
        width: window.innerWidth,
        handle: document.getElementById('handleStart').getBoundingClientRect().height,
        dock: getComputedStyle(document.querySelector('.dock')).position,
        trimReach: window.innerHeight - document.getElementById('trimBtn').getBoundingClientRect().bottom,
      });
    })()`));
    check('mobile does not overflow', phoneLayout.overflow === true, 'scrollWidth vs client');
    check('start stays on one row', phoneLayout.start < 8, String(phoneLayout.start));
    check('end stays on one row', phoneLayout.end < 8, String(phoneLayout.end));
    check('file details stay on one line', phoneLayout.infoOneLine === true);
    check('export is full width on phone', phoneLayout.fullWidth === true);
    check('export is stronger than choose another video', phoneLayout.different === true, JSON.stringify(phoneLayout));
    check('shortcuts stay tucked away on a loaded phone', phoneLayout.keys === 'none', phoneLayout.keys);
    check('handles are finger sized', phoneLayout.handle >= 44, String(phoneLayout.handle));
    check('export stays on screen', phoneLayout.dock === 'fixed' && phoneLayout.trimReach >= -2 && phoneLayout.trimReach < 80, JSON.stringify(phoneLayout));
    await page.eval("document.querySelector('.shortcuts').open = true");
    const openedKeys = await page.eval("getComputedStyle(document.querySelector('.keys')).display");
    check('shortcuts toggle reveals the keys', openedKeys !== 'none', openedKeys);
    await page.eval("document.querySelector('.shortcuts').open = false");
    await page.shot('/opt/cursor/artifacts/ui-loaded-phone.png');
    const landscape = { width: 844, height: 390, deviceScaleFactor: 2, mobile: true, screenWidth: 844, screenHeight: 390 };
    await page.send('Emulation.setDeviceMetricsOverride', landscape);
    const land = JSON.parse(await page.eval(`(() => JSON.stringify({
      overflow: document.documentElement.scrollWidth <= document.documentElement.clientWidth + 1,
      handle: document.getElementById('handleStart').getBoundingClientRect().height,
      dock: getComputedStyle(document.querySelector('.dock')).position,
      keys: getComputedStyle(document.querySelector('.keys')).display,
      width: window.innerWidth,
      height: window.innerHeight,
    }))()`));
    check('landscape does not overflow', land.overflow === true, JSON.stringify(land));
    check('landscape handles are finger sized', land.handle >= 44, String(land.handle));
    check('landscape export stays on screen', land.dock === 'fixed', land.dock);
    check('landscape shortcuts stay tucked away', land.keys === 'none', land.keys);
    await page.shot('/opt/cursor/artifacts/ui-phone-landscape.png');
    await page.send('Emulation.clearDeviceMetricsOverride');

    const disabled = await page.eval(`(() => {
      document.getElementById('start').value = '2';
      document.getElementById('end').value = '1';
      document.getElementById('start').dispatchEvent(new Event('input'));
      return document.getElementById('trimBtn').disabled;
    })()`);
    check('end before start disables export', disabled === true);

    await page.send('Emulation.setDeviceMetricsOverride', desktop);
    let status = await exportRange(page, { start: 0.25, end: 1.25, size: 'quality' });
    check('sample export finishes', status.startsWith('Done'), status + '\n' + page.logs.slice(-8).join('\n'));
    if (status.startsWith('Done')) {
      const dest = path.join(OUT, 'sample.mp4');
      await saveDownload(page, dest);
      const info = await probe(dest);
      const video = info.streams.find((s) => s.codec_type === 'video');
      const audio = info.streams.find((s) => s.codec_type === 'audio');
      check('h264', video && video.codec_name === 'h264', JSON.stringify(video && video.codec_name));
      check('yuv420p', video && video.pix_fmt === 'yuv420p', video && video.pix_fmt);
      check('even size', video && video.width % 2 === 0 && video.height % 2 === 0, video && (video.width + 'x' + video.height));
      check('aac stereo 48k', audio && audio.codec_name === 'aac' && audio.sample_rate === '48000' && Number(audio.channels) === 2, JSON.stringify(audio && { c: audio.codec_name, r: audio.sample_rate, ch: audio.channels }));
      const dur = Number(info.format.duration);
      check('duration about 1s', dur > 0.8 && dur < 1.3, String(dur));
      check('faststart moov', moovFirst(dest));
      const played = await page.eval(`new Promise((resolve) => {
        const v = document.getElementById('outPreview');
        if (v.videoWidth) return resolve(v.videoWidth + 'x' + v.videoHeight);
        v.onloadedmetadata = () => resolve(v.videoWidth + 'x' + v.videoHeight);
        v.onerror = () => resolve('error');
      })`, true);
      check('result plays', /^\d+x\d+$/.test(played) && !played.startsWith('0'), played);
      const downloadLook = JSON.parse(await page.eval(`(() => {
        const link = document.getElementById('download');
        const style = getComputedStyle(link);
        return JSON.stringify({ tag: link.tagName, bg: style.backgroundColor, deco: style.textDecorationLine, text: link.textContent });
      })()`));
      check('download is a button', downloadLook.tag === 'A' && downloadLook.bg === 'rgb(88, 101, 242)' && downloadLook.deco === 'none' && /Download/.test(downloadLook.text), JSON.stringify(downloadLook));
      await page.send('Emulation.setDeviceMetricsOverride', desktop);
      await page.shot('/opt/cursor/artifacts/ui-export-desktop.png');
      await page.send('Emulation.setDeviceMetricsOverride', phone);
      await page.shot('/opt/cursor/artifacts/ui-export-phone.png');
      await page.send('Emulation.clearDeviceMetricsOverride');
    }

    await page.send('Emulation.setDeviceMetricsOverride', phone);
    loaded = await loadFile(page, path.join(FIX, 'odd.mp4'));
    meta = JSON.parse(loaded);
    check('odd fps 24', /24 fps/.test(meta.info), meta.info);
    check('odd says no audio', /no audio/.test(meta.info), meta.info);
    status = await exportRange(page, { start: 0.2, end: 1.2, size: 'quality' });
    check('odd export', status.startsWith('Done'), status);
    if (status.startsWith('Done')) {
      const dest = path.join(OUT, 'odd.mp4');
      await saveDownload(page, dest);
      const info = await probe(dest);
      const video = info.streams.find((s) => s.codec_type === 'video');
      const audio = info.streams.find((s) => s.codec_type === 'audio');
      check('odd becomes 320x240 yuv420p', video && video.width === 320 && video.height === 240 && video.pix_fmt === 'yuv420p', JSON.stringify(video && { w: video.width, h: video.height, p: video.pix_fmt }));
      check('odd has no audio', !audio);
      await page.shot('/opt/cursor/artifacts/ui-trim-phone.png');
    }
    await page.send('Emulation.clearDeviceMetricsOverride');

    const srcInfo = await probe(path.join(FIX, 'rot.mp4'));
    const srcVideo = srcInfo.streams.find((s) => s.codec_type === 'video');
    check('rotated fixture has a display matrix', streamStillRotated(srcVideo), JSON.stringify(srcVideo && srcVideo.side_data_list));

    loaded = await loadFile(page, path.join(FIX, 'rot.mp4'));
    meta = JSON.parse(loaded);
    check('rotated preview is portrait', /240×320|240x320/.test(meta.info), meta.info);
    await page.shot('/opt/cursor/artifacts/ui-rotated-source.png');
    status = await exportRange(page, { start: 0, end: 1, size: 'quality' });
    check('rotated export', status.startsWith('Done'), status);
    if (status.startsWith('Done')) {
      const dest = path.join(OUT, 'rot.mp4');
      await saveDownload(page, dest);
      const info = await probe(dest);
      const video = info.streams.find((s) => s.codec_type === 'video');
      const tags = JSON.stringify(video.tags || {}) + JSON.stringify(video.side_data_list || []);
      console.log('rotated export', video.width + 'x' + video.height, tags);
      check('rotation baked in', video.width === 240 && video.height === 320, video.width + 'x' + video.height + ' ' + tags);
      check('display matrix cleared', !streamStillRotated(video), tags);
      mkdirSync('/opt/cursor/artifacts', { recursive: true });
      writeFileSync('/opt/cursor/artifacts/rotated-ffprobe.json', JSON.stringify({
        width: video.width,
        height: video.height,
        tags: video.tags || {},
        side_data_list: video.side_data_list || [],
      }, null, 2));
      const played = await page.eval(`new Promise((resolve) => {
        const v = document.getElementById('outPreview');
        const done = () => resolve(v.videoWidth + 'x' + v.videoHeight);
        if (v.readyState >= 1 && v.videoWidth) return done();
        v.onloadedmetadata = done;
        v.onerror = () => resolve('error');
      })`, true);
      check('rotated playback stays portrait', played === '240x320', played);
      await page.shot('/opt/cursor/artifacts/ui-rotated-export.png');
    }

    loaded = await loadFile(page, path.join(FIX, 'ntsc.mp4'));
    meta = JSON.parse(loaded);
    check('ntsc fps', /29\.97 fps/.test(meta.info), meta.info);

    loaded = await loadFile(page, path.join(FIX, 'clip.webm'));
    meta = JSON.parse(loaded);
    check('webm reads', /fps/.test(meta.info), meta.info + ' ' + meta.status);
    status = await exportRange(page, { start: 0.2, end: 1, size: 'quality' });
    check('webm export', status.startsWith('Done'), status + ' ' + meta.status);
    if (status.startsWith('Done')) {
      const dest = path.join(OUT, 'webm.mp4');
      await saveDownload(page, dest);
      const info = await probe(dest);
      const video = info.streams.find((s) => s.codec_type === 'video');
      const audio = info.streams.find((s) => s.codec_type === 'audio');
      check('webm became h264 aac', video && video.codec_name === 'h264' && video.pix_fmt === 'yuv420p' && audio && audio.codec_name === 'aac');
    }

    loaded = await loadFile(page, path.join(FIX, 'pic.mp4'));
    status = await exportRange(page, { start: 0, end: 0.5, size: 'quality' });
    check('attached pic export', status.startsWith('Done'), status);
    if (status.startsWith('Done')) {
      const dest = path.join(OUT, 'pic.mp4');
      await saveDownload(page, dest);
      const info = await probe(dest);
      const videos = info.streams.filter((s) => s.codec_type === 'video');
      check('one real video stream', videos.length === 1 && videos[0].codec_name === 'h264', JSON.stringify(videos.map((v) => v.codec_name)));
    }

    loaded = await loadFile(page, path.join(FIX, 'audio.m4a'));
    meta = JSON.parse(loaded);
    check('audio only is rejected', /No video|Could not|Invalid|failed/i.test(meta.status), meta.status + ' | ' + meta.info);
    const hidden = await page.eval("document.getElementById('result').hidden");
    check('audio only has no download', hidden === true);

    loaded = await loadFile(page, path.join(FIX, 'song.mp4'));
    meta = JSON.parse(loaded);
    check('cover art is not a video', /No video/.test(meta.status), meta.status + ' | ' + meta.info);
    const songExport = await page.eval("document.getElementById('trimBtn').disabled");
    check('cover art cannot be exported', songExport === true);

    loaded = await loadFile(page, path.join(FIX, 'bad.mp4'));
    meta = JSON.parse(loaded);
    check('corrupt file is rejected', /No video|Could not|Invalid|failed/i.test(meta.status), meta.status);

    loaded = await loadFile(page, path.join(FIX, 'クリップ (1).mp4'));
    meta = JSON.parse(loaded);
    check('unicode name shows', meta.info.startsWith('クリップ (1).mp4'), meta.info);
    status = await exportRange(page, { start: 0, end: 0.4, size: 'quality' });
    check('unicode export', status.startsWith('Done'), status);
    if (status.startsWith('Done')) {
      const name = await page.eval("document.getElementById('download').download");
      check('unicode download name', name === 'クリップ (1)-trimmed.mp4', name);
    }

    await page.eval(`new Promise((resolve) => {
      const v = document.getElementById('preview');
      const done = () => resolve(v.currentTime);
      v.addEventListener('seeked', done, { once: true });
      v.currentTime = 0.5;
    })`, true);
    const keys = await page.eval(`(() => {
      document.body.focus();
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'i', bubbles: true }));
      document.getElementById('startFwd').click();
      return JSON.stringify({ start: document.getElementById('start').value, time: document.getElementById('preview').currentTime });
    })()`);
    const keyInfo = JSON.parse(keys);
    check('I sets the start near the playhead', Math.abs(parseFloat(keyInfo.start) - 0.5) < 0.2, keys);

    const again = await exportRange(page, { start: 0, end: 0.4, size: 'quality' });
    check('second export still works', again.startsWith('Done'), again);

    loaded = await loadFile(page, path.join(FIX, 'noisy.mp4'));
    let sawProgress = false;
    const progressWatch = (async () => {
      for (let i = 0; i < 400; i++) {
        const value = await page.eval("Number(document.getElementById('prog').value)");
        const st = await page.eval("document.getElementById('status').textContent");
        if (value > 0.01 && value < 1) { sawProgress = true; return; }
        if (/Done|failed|Cancelled/.test(st) && i > 3) return;
        await sleep(250);
      }
    })();
    status = await exportRange(page, { start: 0, end: 3, size: 'custom', custom: '0.25' });
    await progressWatch;
    check('size cap export', /Done/.test(status), status);
    check('progress moved', sawProgress === true);
    if (/Done/.test(status)) {
      const dest = path.join(OUT, 'noisy.mp4');
      await saveDownload(page, dest);
      const size = readFileSync(dest).length;
      const limit = 0.25 * 1024 * 1024;
      check('under 0.25 MB', size <= limit, size + ' bytes');
      const note = await page.eval("document.getElementById('resultNote').textContent");
      check('note mentions the cap', /cap/.test(note), note);
    }

    loaded = await loadFile(page, path.join(FIX, 'noisy.mp4'));
    await page.eval(`(() => {
      document.getElementById('size').value = 'quality';
      document.getElementById('size').dispatchEvent(new Event('change'));
      document.getElementById('start').value = '0';
      document.getElementById('end').value = '3';
      document.getElementById('start').dispatchEvent(new Event('input'));
      document.getElementById('trimBtn').click();
    })()`);
    await page.waitFor("document.getElementById('status').textContent", (t) => /Trimming|Done|Export failed/.test(t), 60000);
    await page.eval("document.getElementById('cancelBtn').click()");
    const cancelled = await page.waitFor(
      "document.getElementById('status').textContent",
      (t) => /Cancelled|Done|Export failed/.test(t),
      30000,
    );
    check('cancel stops or finishes cleanly', /Cancelled|Done/.test(cancelled), cancelled);
    status = await exportRange(page, { start: 0, end: 0.4, size: 'quality' });
    check('export works after cancel', status.startsWith('Done'), status + ' after ' + cancelled);

    const remembered = await page.eval(`(() => {
      document.getElementById('size').value = '50';
      document.getElementById('size').dispatchEvent(new Event('change'));
      return localStorage.getItem('discord-trim-settings-v1');
    })()`);
    check('settings saved', /"size":"50"/.test(remembered), remembered);

    page.ws.close();

    const mt = await connect(9333, 'http://127.0.0.1:8892/trim.html');
    const isolated = await mt.waitFor('String(crossOriginIsolated)', (value) => value === 'true' || value === 'false', 20000);
    check('serve.py is isolated', isolated === 'true', isolated);
    loaded = await loadFile(mt, path.join(FIX, 'sample.mp4'));
    meta = JSON.parse(loaded);
    check('multi-thread encoder', /Ready to export/.test(meta.engine) && !/thread/i.test(meta.engine), meta.engine);
    status = await exportRange(mt, { start: 0, end: 0.5, size: 'quality' });
    check('multi-thread export', status.startsWith('Done'), status + '\n' + mt.logs.slice(-10).join('\n'));
    mt.ws.close();
  } finally {
    plain.kill('SIGTERM');
    coep.kill('SIGTERM');
    chrome.kill('SIGTERM');
  }

  console.log(failures.length ? '\n' + failures.length + ' failed' : '\nall passed');
  if (failures.length) {
    for (const f of failures) console.log(' -', f);
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
