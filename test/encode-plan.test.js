import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  planEncode,
  buildArgs,
  rotationFilter,
  orientedSize,
  parseProbe,
  summarizeLog,
  describePlan,
  resultMessage,
  formatBytes,
  formatFps,
  formatClock,
  formatPlainTime,
  formatFrameNote,
  formatTimecode,
  clampSelection,
  sanitizeFilename,
  extOf,
  looksLikeMp4,
  interpretProgress,
  encoderThreads,
  encodePace,
  evenFloor,
  DISCORD_PRESETS,
  mediaFactsForNewFile,
  canCopyIntoMemory,
  MEM_COPY_LIMIT,
  streamStillRotated,
  sha256HexSync,
  FFMPEG_SHA256,
  FFMPEG_VERSION,
  CORE_VERSION,
} from '../encode-plan.js';

const PROBE = `
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'input.mp4':
  Duration: 00:01:02.50, start: 0.000000, bitrate: 4000 kb/s
  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p(progressive), 1920x1080 [SAR 1:1 DAR 16:9], 3800 kb/s, 29.97 fps, 29.97 tbr, 30k tbn (default)
  Stream #0:1[0x2](und): Video: mjpeg, yuvj420p, 600x600, 90k tbr, 90k tbn (attached pic)
  Stream #0:2[0x3](eng): Audio: aac (LC), 44100 Hz, 5.1, fltp, 320 kb/s (default)
  displaymatrix: rotation of -90.00 degrees
`;

test('parseProbe skips attached pictures and reads the real video', () => {
  const info = parseProbe(PROBE);
  assert.equal(info.duration, 62.5);
  assert.equal(info.hasVideo, true);
  assert.equal(info.hasAudio, true);
  assert.equal(info.video.codec.startsWith('h264'), true);
  assert.equal(info.video.width, 1920);
  assert.equal(info.video.height, 1080);
  assert.equal(info.video.fps, 29.97);
  assert.equal(info.video.attached, false);
  assert.equal(info.audio.sampleRate, 44100);
  assert.equal(info.audio.channels, '5.1');
  assert.equal(info.rotation, -90);
  assert.equal(info.streams.filter((s) => s.kind === 'Video' && !s.attached).length, 1);
});

test('parseProbe ignores a file whose only picture is cover art', () => {
  const info = parseProbe(`
Input #0, mov,mp4,m4a,3gp,3g2,mj2, from 'song.mp4':
  Duration: 00:00:01.00, start: 0.000000, bitrate: 80 kb/s
  Stream #0:0[0x1](und): Audio: aac (LC) (mp4a / 0x6134706D), 44100 Hz, mono, fltp, 64 kb/s (default)
  Stream #0:1[0x2](und): Video: mjpeg, yuvj420p, 120x80, 90k tbr, 90k tbn (attached pic)
`);
  assert.equal(info.hasVideo, false);
  assert.equal(info.hasAudio, true);
  assert.equal(info.video, null);
});

test('parseProbe on an audio-only log has no video', () => {
  const info = parseProbe('Duration: 00:00:01.00\nStream #0:0: Audio: aac, 48000 Hz, stereo, fltp\n');
  assert.equal(info.hasVideo, false);
  assert.equal(info.hasAudio, true);
  assert.equal(info.duration, 1);
});

test('parseProbe falls back to tbr when fps is missing', () => {
  const info = parseProbe('Stream #0:0: Video: vp9, yuv420p, 640x360, 24 tbr, 1k tbn\n');
  assert.equal(info.video.fps, 24);
  assert.equal(info.video.width, 640);
});

test('quality plan keeps even dimensions and does not invent a bitrate', () => {
  const plan = planEncode({ duration: 3, width: 321, height: 241, fps: 30, hasAudio: false, maxBytes: null });
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, 'crf');
  assert.equal(plan.crf, 20);
  assert.equal(plan.width % 2, 0);
  assert.equal(plan.height % 2, 0);
  assert.equal(plan.width, 320);
  assert.equal(plan.height, 240);
  assert.equal(plan.audioBitrate, 0);
  assert.equal(plan.fits, true);
  const args = buildArgs({ inputPath: 'in.mp4', start: 0, duration: 3, plan, threads: 1 });
  assert.equal(args.includes('-an'), true);
  assert.equal(args.includes('-c:a'), false);
  assert.ok(args.includes('yuv420p'));
  assert.ok(args.includes('+faststart'));
  assert.ok(args.includes('0:V:0'));
  assert.equal(args.at(-1), 'output.mp4');
});

test('max height fits a 1080p frame into 720 without upscaling a small one', () => {
  const hd = planEncode({ duration: 2, width: 1920, height: 1080, fps: 30, hasAudio: true, maxBytes: null, maxHeight: 720 });
  assert.equal(hd.width, 1280);
  assert.equal(hd.height, 720);
  assert.equal(hd.audioBitrate, 160000);
  const tiny = planEncode({ duration: 2, width: 320, height: 240, fps: 30, hasAudio: true, maxBytes: null, maxHeight: 1080 });
  assert.equal(tiny.width, 320);
  assert.equal(tiny.height, 240);
});

test('portrait max height keeps the aspect roughly', () => {
  const plan = planEncode({ duration: 2, width: 1080, height: 1920, fps: 30, hasAudio: false, maxBytes: null, maxHeight: 1080 });
  assert.ok(plan.height <= 1080);
  assert.equal(plan.width % 2, 0);
  assert.equal(plan.height % 2, 0);
  const aspect = plan.width / plan.height;
  assert.ok(Math.abs(aspect - 1080 / 1920) < 0.02);
});

test('a long clip under 20 MB scales down and still aims under the cap', () => {
  const bytes = 20 * 1024 * 1024;
  const plan = planEncode({
    duration: 600,
    width: 1920,
    height: 1080,
    fps: 30,
    hasAudio: true,
    maxBytes: bytes,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.mode, 'bitrate');
  assert.ok(plan.width < 1920);
  assert.ok(plan.height < 1080);
  assert.equal(plan.width % 2, 0);
  assert.equal(plan.height % 2, 0);
  assert.ok(plan.projectedBytes <= bytes);
  assert.ok(plan.audioBitrate > 0);
  assert.ok(plan.audioBitrate <= 128000);
  const args = buildArgs({ inputPath: '/in/source.mp4', start: 1.25, duration: 600, plan, threads: 4 });
  assert.ok(args.includes('-b:v'));
  assert.ok(args.includes('-c:a'));
  assert.ok(args.includes('48000'));
  assert.ok(args.includes('-ac'));
  assert.equal(args[args.indexOf('-threads') + 1], '4');
  assert.equal(args[args.indexOf('-ss') + 1], '1.250');
});

test('a short clip does not request a ridiculous bitrate', () => {
  const plan = planEncode({
    duration: 1,
    width: 320,
    height: 240,
    fps: 30,
    hasAudio: true,
    maxBytes: 20 * 1024 * 1024,
  });
  assert.ok(plan.videoBitrate < 2_000_000);
  assert.equal(plan.generous, true);
  assert.equal(plan.fits, true);
  assert.match(describePlan(plan), /short/i);
});

test('an hour of video cannot honestly fit in 20 MB', () => {
  const plan = planEncode({
    duration: 3600,
    width: 1920,
    height: 1080,
    fps: 30,
    hasAudio: true,
    maxBytes: 20 * 1024 * 1024,
  });
  assert.equal(plan.fits, false);
  assert.equal(plan.atFloor, true);
  assert.match(describePlan(plan), /cannot fit/);
});

test('empty and tiny selections are rejected', () => {
  assert.equal(planEncode({ duration: 0, width: 100, height: 100 }).ok, false);
  assert.equal(planEncode({ duration: 0.01, width: 100, height: 100 }).ok, false);
  assert.equal(planEncode({ duration: 1, width: 0, height: 10 }).ok, false);
  assert.equal(planEncode({ duration: 1, width: 100, height: 100, maxBytes: 0 }).ok, false);
});

test('result message knows the free cap', () => {
  const over = resultMessage({ size: 21 * 1024 * 1024, limitBytes: null });
  assert.equal(over.over, true);
  assert.match(over.text, /20 MB/);
  const under = resultMessage({ size: 1000, limitBytes: 20 * 1024 * 1024 });
  assert.equal(under.over, false);
  assert.match(under.text, /under/);
  const busted = resultMessage({ size: 30 * 1024 * 1024, limitBytes: 20 * 1024 * 1024 });
  assert.equal(busted.over, true);
});

test('filenames stay unicode and under Discord’s 100 character name cap', () => {
  assert.equal(sanitizeFilename('clip.mp4'), 'clip-trimmed.mp4');
  assert.equal(sanitizeFilename('クリップ (1).mov'), 'クリップ (1)-trimmed.mp4');
  assert.equal(sanitizeFilename('a/b:c.mp4').includes('/'), false);
  assert.equal(sanitizeFilename('a/b:c.mp4').includes(':'), false);
  const long = sanitizeFilename(`${'n'.repeat(200)}.mp4`);
  assert.ok([...long].length <= 100);
  assert.equal(sanitizeFilename(''), 'video-trimmed.mp4');
  assert.equal(extOf('Movie.WEBM'), '.webm');
  assert.equal(extOf('noext'), '.mp4');
  assert.equal(extOf('evil.exe'), '.mp4');
});

test('timecode, clock, bytes, and fps formatting', () => {
  assert.equal(formatPlainTime(5), '0:05.0');
  assert.equal(formatPlainTime(0), '0:00.0');
  assert.equal(formatPlainTime(65.04), '1:05.0');
  assert.equal(formatPlainTime(3661.26), '1:01:01.3');
  assert.equal(formatFrameNote(1.5, 30), 'frame 45');
  assert.equal(formatTimecode(1.5, 30), '00:00:00:01:500  (frame 45)');
  assert.equal(formatTimecode(-5, 30).startsWith('00:00:00:00:000'), true);
  assert.equal(formatClock(65.25), '1:05.250');
  assert.equal(formatClock(3661), '1:01:01.000');
  assert.equal(formatBytes(1536), '1.5 KB');
  assert.equal(formatFps(30.004), '30');
  assert.equal(formatFps(29.97), '29.97');
  assert.equal(formatFps(Number.NaN), '?');
});

test('selection clamp and progress heuristic', () => {
  assert.deepEqual(clampSelection(-1, 50, 10), { start: 0, end: 10 });
  assert.deepEqual(clampSelection(Number.NaN, 2, 10), { start: 0, end: 2 });
  assert.equal(interpretProgress({ progress: 0.4, time: 0 }, 2), 0.4);
  assert.equal(interpretProgress({ progress: 0, time: 500_000 }, 1), 0.5);
  assert.equal(interpretProgress({ progress: 2 }, 1), 1);
  assert.equal(interpretProgress(null, 1), 0);
});

test('log summary prefers the error line', () => {
  const text = 'frame=1\n[libx264] something\nError while opening encoder\nConversion failed!';
  assert.match(summarizeLog(text), /Error while opening encoder/);
  assert.match(summarizeLog(''), /failed/i);
});

test('thread count stays single unless the page is cross-origin isolated', () => {
  assert.equal(encoderThreads(false, 16), 1);
  assert.equal(encoderThreads(true, 16), 4);
  assert.equal(encoderThreads(true, 2), 1);
  assert.equal(encoderThreads(true, 0), 1);
  const plan = planEncode({ duration: 1, width: 320, height: 240, fps: 30, hasAudio: false, maxBytes: null });
  const many = buildArgs({ inputPath: 'in.mp4', start: 0, duration: 1, plan, threads: 4 });
  const one = buildArgs({ inputPath: 'in.mp4', start: 0, duration: 1, plan, threads: 1 });
  assert.ok(many.includes('sliced-threads=0'));
  assert.equal(one.includes('sliced-threads=0'), false);
});

test('a stalled encode is warned, then retried', () => {
  assert.equal(encodePace(0, 5000), 'ok');
  assert.equal(encodePace(0, 12000), 'warn');
  assert.equal(encodePace(0, 21999), 'warn');
  assert.equal(encodePace(0, 22000), 'retry');
});

test('mp4 sniff and even rounding', () => {
  const bytes = new Uint8Array(12);
  bytes.set([0x66, 0x74, 0x79, 0x70], 4);
  assert.equal(looksLikeMp4(bytes), true);
  assert.equal(looksLikeMp4(new Uint8Array(4)), false);
  assert.equal(evenFloor(321), 320);
  assert.equal(evenFloor(1), 2);
  assert.equal(evenFloor(Number.NaN), 2);
});

test('sideways video is turned upright once, by ffmpeg autorotate', () => {
  assert.equal(rotationFilter(90), 'transpose=2');
  assert.equal(rotationFilter(-90), 'transpose=1');
  assert.equal(rotationFilter(270), 'transpose=1');
  assert.equal(rotationFilter(180), 'hflip,vflip');
  assert.equal(rotationFilter(0), '');
  assert.deepEqual(orientedSize(320, 240, 90), { width: 240, height: 320 });
  const plan = planEncode({ duration: 1, width: 240, height: 320, fps: 30, hasAudio: false, maxBytes: null, rotation: 90 });
  const args = buildArgs({ inputPath: 'in.mp4', start: 0, duration: 1, plan, threads: 1 });
  assert.equal(args.includes('-noautorotate'), false);
  const vf = args[args.indexOf('-vf') + 1];
  assert.equal(vf.includes('transpose'), false);
  assert.equal(vf.includes('hflip'), false);
  assert.match(vf, /min\(240,iw\)/);
  assert.match(vf, /min\(320,ih\)/);
});

test('a display matrix named rotation is still a leftover turn', () => {
  const stream = { side_data_list: [{ side_data_type: 'Display Matrix', rotation: 90 }] };
  const dumped = JSON.stringify(stream.side_data_list);
  assert.equal(/rotate/.test(dumped), false);
  assert.equal(streamStillRotated(stream), true);
  assert.equal(streamStillRotated({ side_data_list: [{ rotation: 0 }] }), false);
  assert.equal(streamStillRotated({ side_data_list: [{ rotation: -90 }] }), true);
  assert.equal(streamStillRotated({ tags: { rotate: '90' } }), true);
  assert.equal(streamStillRotated({ tags: { rotate: '0' } }), false);
  assert.equal(streamStillRotated({}), false);
  assert.equal(streamStillRotated(null), false);
});

test('a new file does not keep the previous rotation or audio flag', () => {
  assert.deepEqual(mediaFactsForNewFile(), { rotation: 0, hasAudio: true, fps: 30, fpsKnown: false });
});

test('copying a file into memory stops above 400 MB', () => {
  assert.equal(MEM_COPY_LIMIT, 400 * 1024 * 1024);
  assert.equal(canCopyIntoMemory(MEM_COPY_LIMIT), true);
  assert.equal(canCopyIntoMemory(MEM_COPY_LIMIT + 1), false);
  assert.equal(canCopyIntoMemory(0), true);
  assert.equal(canCopyIntoMemory(Number.NaN), false);
});

test('sha256 matches the standard digest, and every encoder file has one', () => {
  assert.equal(sha256HexSync(new Uint8Array()), 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  assert.equal(sha256HexSync(new TextEncoder().encode('abc')), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  for (const size of [1, 55, 56, 63, 64, 200, 1000]) {
    const buf = new Uint8Array(size);
    for (let i = 0; i < size; i += 1) buf[i] = (i * 17 + 3) & 255;
    assert.equal(sha256HexSync(buf), createHash('sha256').update(buf).digest('hex'));
  }
  const keys = Object.keys(FFMPEG_SHA256);
  assert.equal(keys.length, 9);
  for (const key of keys) {
    assert.match(key, new RegExp(`@(?:${FFMPEG_VERSION}|${CORE_VERSION})/`));
    assert.match(FFMPEG_SHA256[key], /^[a-f0-9]{64}$/);
  }
  assert.ok(keys.some((key) => key.includes(`@ffmpeg/ffmpeg@${FFMPEG_VERSION}/dist/umd/ffmpeg.js`)));
  assert.ok(keys.some((key) => key.includes(`@ffmpeg/core@${CORE_VERSION}/dist/esm/ffmpeg-core.wasm`)));
  assert.ok(keys.some((key) => key.includes(`@ffmpeg/core-mt@${CORE_VERSION}/dist/esm/ffmpeg-core.wasm`)));
});

test('preset bytes match the labels people pick', () => {
  const byId = Object.fromEntries(DISCORD_PRESETS.map((p) => [p.id, p.bytes]));
  assert.equal(byId.quality, null);
  assert.equal(byId['20'], 20 * 1024 * 1024);
  assert.equal(byId['1024'], 1024 * 1024 * 1024);
});
