import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, open, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { probe, render } from '../src/media.js';

const dir = await mkdtemp(join(tmpdir(), '媒体 测试-'));
after(() => rm(dir, { recursive: true, force: true }));
const path = name => join(dir, name);
const source = path('-合成 立体声 ; $x.wav');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const full = info => ({ start: 0, end: info.duration });

function ffmpeg(...args) {
  return execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-y', ...args], { timeout: 30_000 });
}

// 独立解码作参照，不使用时长乘采样率推测有损编码的样本数。
function reference(file) {
  return ffmpeg('-i', file, '-map', '0:a:0', '-ac', '1', '-ar', '24000', '-f', 's16le', 'pipe:1');
}

before(() => {
  ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=937:sample_rate=44100:duration=2.413',
    '-ac', '2', '-metadata', 'title=不应出现在切片中', '-c:a', 'pcm_s16le', source);
});

function checkWav(result, pcm) {
  const { bytes, mime, ext, samples, sha256 } = result;
  assert.ok(Buffer.isBuffer(bytes));
  assert.equal(mime, 'audio/wav');
  assert.equal(ext, 'wav');
  assert.equal(samples, pcm.length / 2);
  assert.equal(sha256, hash(bytes));
  assert.equal(bytes.length, 44 + pcm.length);
  assert.equal(bytes.toString('ascii', 0, 4), 'RIFF');
  assert.equal(bytes.readUInt32LE(4), bytes.length - 8);
  assert.equal(bytes.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(bytes.readUInt32LE(16), 16);
  assert.equal(bytes.readUInt16LE(20), 1);
  assert.equal(bytes.readUInt16LE(22), 1);
  assert.equal(bytes.readUInt32LE(24), 24_000);
  assert.equal(bytes.readUInt32LE(28), 48_000);
  assert.equal(bytes.readUInt16LE(32), 2);
  assert.equal(bytes.readUInt16LE(34), 16);
  assert.equal(bytes.toString('ascii', 36, 40), 'data');
  assert.equal(bytes.readUInt32LE(40), pcm.length);
  assert.ok(bytes.subarray(44).equals(pcm), 'PCM 内容与独立解码不符');
}

function rejects(promise, code) {
  return assert.rejects(promise, e => {
    assert.equal(e.code, code, e.message);
    assert.match(e.message, /[\u4e00-\u9fff]/);
    return true;
  });
}

test('探测立体声 WAV，忽略伪装扩展名，完整透传并支持严格 WAV', async () => {
  const file = path('伪装.mp3');
  const bytes = await readFile(source);
  await writeFile(file, bytes);
  const info = await probe(file);
  assert.deepEqual(info, {
    duration: 2.412993, size_bytes: bytes.length, format: 'wav', codec: 'pcm_s16le',
    sample_rate: 44_100, channels: 2, bitrate: 1_411_200,
    requires_clipping: false, requires_transcoding: false, sha256: hash(bytes),
  });
  const pcm = reference(source);
  assert.deepEqual(await render(file, full(info)), {
    bytes, mime: 'audio/wav', ext: 'wav', samples: pcm.length / 2,
    sha256: info.sha256, sourceHash: info.sha256,
  });
  const strict = await render(source, full(info), undefined, true);
  assert.equal(strict.sourceHash, info.sha256);
  checkWav(strict, pcm);
});

test('非整秒切片按绝对样本边界取整；相邻窗口无重叠，支持单样本', async () => {
  const pcm = reference(source);
  const info = await probe(source);
  const start = 0.100023;
  const end = 0.61234;
  const left = await render(source, { start: 0, end: start });
  const right = await render(source, { start, end });
  const boundary = Math.round(start * 24_000) * 2;
  checkWav(left, pcm.subarray(0, boundary));
  checkWav(right, pcm.subarray(boundary, Math.round(end * 24_000) * 2));
  assert.equal(right.sourceHash, info.sha256);
  checkWav(await render(source, { start: 0.5, end: 0.5 + 1 / 24_000 }), pcm.subarray(24_000, 24_002));
});

for (const [suffix, encoder, format, codec, mime] of [
  ['mp3', 'libmp3lame', 'mp3', 'mp3', 'audio/mpeg'],
  ['m4a', 'aac', 'm4a', 'aac', 'audio/mp4'],
  ['aac', 'aac', 'aac', 'aac'],
  ['ogg', 'libopus', 'ogg', 'opus', 'audio/ogg'],
  ['webm', 'libopus', 'webm', 'opus', 'audio/webm'],
  ['flac', 'flac', 'flac', 'flac'],
  ['wav', 'pcm_s24le', 'wav', 'pcm_s24le'],
  ['ogg', 'libvorbis', 'ogg', 'vorbis'],
  ['mka', 'libopus', 'matroska', 'opus'],
  ['m4a', 'alac', 'm4a', 'alac'],
  ['aiff', 'pcm_s16be', 'aiff', 'pcm_s16be'],
]) {
  test(`${format}/${codec}：完整${mime ? '透传' : '转码'}，样本数以实际解码为准`, async () => {
    const file = path(`${encoder}.${suffix}`);
    ffmpeg('-i', source, '-c:a', encoder, file);
    const bytes = await readFile(file);
    const info = await probe(file);
    assert.equal(info.format, format);
    assert.equal(info.codec, codec);
    assert.ok(info.duration > 2 && info.duration < 3);
    assert.ok(info.bitrate > 0);
    assert.equal(info.requires_clipping, false);
    assert.equal(info.requires_transcoding, !mime);
    assert.equal(info.size_bytes, bytes.length);
    assert.equal(info.sha256, hash(bytes));
    const pcm = reference(file);
    const result = await render(file, full(info));
    assert.equal(result.sourceHash, info.sha256);
    assert.equal(result.samples, pcm.length / 2);
    if (mime) {
      assert.equal(result.mime, mime);
      assert.equal(result.ext, format);
      assert.equal(result.sha256, info.sha256);
      assert.ok(bytes.equals(result.bytes));
      checkWav(await render(file, full(info), undefined, true), pcm);
    } else {
      checkWav(result, pcm);
    }
    if (codec === 'aac' && format === 'm4a') {
      assert.ok(result.samples > Math.round(info.duration * 24_000), '测试文件应包含超出标称时长的尾帧');
      checkWav(await render(file, { start: 0.5, end: info.duration }), pcm.subarray(24_000));
    }
  });
}

test('互换后缀：伪装成 M4A 的裸 AAC 必须转码，伪装成裸 AAC 的 M4A 仍按容器透传', async () => {
  const raw = path('裸流.m4a');
  const boxed = path('有容器.aac');
  ffmpeg('-i', source, '-c:a', 'aac', '-f', 'adts', raw);
  ffmpeg('-i', source, '-c:a', 'aac', '-f', 'ipod', boxed);
  const rawInfo = await probe(raw);
  assert.equal(rawInfo.format, 'aac');
  assert.equal(rawInfo.codec, 'aac');
  assert.equal(rawInfo.requires_transcoding, true);
  checkWav(await render(raw, full(rawInfo)), reference(raw));
  const boxedInfo = await probe(boxed);
  assert.equal(boxedInfo.format, 'm4a');
  assert.equal(boxedInfo.codec, 'aac');
  assert.equal(boxedInfo.requires_transcoding, false);
  const result = await render(boxed, full(boxedInfo));
  assert.equal(result.ext, 'm4a');
  assert.equal(result.mime, 'audio/mp4');
  assert.ok(result.bytes.equals(await readFile(boxed)));
});

test('显式结束时间严格裁剪、复用探测快照，并能识别快照过期', async () => {
  const file = path('少报时长的短录音.flac');
  ffmpeg('-i', source, '-c:a', 'flac', file);
  const bytes = await readFile(file);
  bytes.writeUInt32BE(44100, 22);
  await writeFile(file, bytes);
  const info = await probe(file);
  assert.equal(info.duration, 1);
  const limited = await render(file, { ...full(info), bounded: true }, undefined, false, info);
  assert.equal(limited.samples, 24000);
  assert.equal(limited.sourceHash, info.sha256);
  assert.ok((await render(file, full(info), undefined, false, info)).samples > 24000);
  await writeFile(file, bytes.subarray(0, 120));
  await rejects(render(file, full(info), undefined, false, info), 'SOURCE_CHANGED');
});

test('无时长的流式 WebM 仍可探测并完整读取', async () => {
  const file = path('流式文件');
  const bytes = ffmpeg('-i', source, '-c:a', 'libopus', '-f', 'webm', 'pipe:1');
  await writeFile(file, bytes);
  const info = await probe(file);
  const pcm = reference(file);
  assert.equal(Math.round(info.duration * 24_000), pcm.length / 2);
  assert.ok((await render(file, full(info))).bytes.equals(bytes));
});

test('只取首条音轨，不透传含视频的容器；纯视频报错', async () => {
  const video = path('静音.mp4');
  const mux = path('有声.mp4');
  ffmpeg('-f', 'lavfi', '-i', 'color=s=32x32:d=0.2', '-c:v', 'mpeg4', video);
  await rejects(probe(video), 'NO_AUDIO');
  ffmpeg('-i', video, '-i', source, '-c:v', 'copy', '-c:a', 'aac', mux);
  const info = await probe(mux);
  assert.equal(info.format, 'mp4');
  assert.equal(info.requires_transcoding, true);
  checkWav(await render(mux, full(info)), reference(mux));
});

// 稀疏文件只写 WAV 头和末尾标记，避免把长样本整体装入测试进程。
async function sparseWav(name, rate, channels, seconds, tail = Buffer.alloc(0)) {
  const file = path(name);
  const byteRate = rate * channels * 2;
  const length = byteRate * seconds;
  const header = Buffer.from('524946460000000057415645666d742010000000010000000000000000000000000010006461746100000000', 'hex');
  header.writeUInt32LE(36 + length, 4);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt32LE(length, 40);
  const handle = await open(file, 'wx');
  try {
    await handle.write(header);
    await handle.truncate(44 + length);
    if (tail.length) await handle.write(tail, 0, tail.length, 44 + length - tail.length);
  } finally {
    await handle.close();
  }
  return file;
}

test('长音频可定位到 1200 秒之后，超限整段不静默截断', async () => {
  const tail = Buffer.alloc(48_000);
  for (let i = 0; i < 24_000; i++) tail.writeInt16LE(i, i * 2);
  const file = await sparseWav('长音频.wav', 24_000, 1, 1201, tail);
  const info = await probe(file);
  assert.equal(info.duration, 1201);
  assert.equal(info.requires_clipping, true);
  await rejects(render(file, full(info)), 'DURATION_LIMIT');
  await rejects(render(file, { start: 0, end: 1200.0001 }, undefined, true), 'DURATION_LIMIT');
  const window = await render(file, { start: 1200.25, end: 1200.75 });
  checkWav(window, tail.subarray(12_000, 36_000));
  assert.equal(window.sourceHash, info.sha256);
  checkWav(await render(file, { start: 1200.75, end: info.duration }), tail.subarray(36_000));
});

test('正好 1200 秒可透传，实际解码超过上限时即使头部少报也报错', async () => {
  const exact = await sparseWav('刚好.wav', 8_000, 1, 1200);
  const info = await probe(exact);
  assert.equal(info.requires_clipping, false);
  assert.equal((await render(exact, full(info))).samples, 1200 * 24_000);

  const file = path('少报时长.flac');
  ffmpeg('-f', 'lavfi', '-i', 'anullsrc=r=24000:cl=mono:d=1200.1', '-c:a', 'flac', file);
  const bytes = await readFile(file);
  bytes.writeUInt32BE(24_000, 22); // STREAMINFO 中的总样本数改为一秒
  await writeFile(file, bytes);
  const short = await probe(file);
  assert.equal(short.duration, 1);
  await rejects(render(file, full(short)), 'DURATION_LIMIT');
});

test('100 MiB 限制针对成品；超大源仍可按需切片', async () => {
  const file = await sparseWav('超大.wav', 192_000, 2, 140);
  const info = await probe(file);
  assert.ok(info.size_bytes > 100 * 1024 * 1024);
  assert.equal(info.requires_clipping, true);
  await rejects(render(file, full(info)), 'SIZE_LIMIT');
  checkWav(await render(file, { start: 100, end: 100.125 }), Buffer.alloc(6_000));
  const strict = await render(file, full(info), undefined, true);
  assert.equal(strict.sourceHash, info.sha256);
  checkWav(strict, Buffer.alloc(140 * 48_000));
});

test('拒绝网址、特殊路径、链接、空文件、伪装媒体及本地播放列表', async () => {
  const link = path('链接.wav');
  await symlink(source, link);
  for (const name of ['https://example.invalid/x.wav', `file://${source}`, 'pipe:0', 'fd:', '', '\0', dir, link, path('不存在')]) {
    await rejects(probe(name), 'INVALID_PATH');
  }
  const fake = path('不是音频.wav');
  for (const content of ['', 'RIFFabc', `#EXTM3U\n#EXTINF:2,\n${source}\n`, `ffconcat version 1.0\nfile '${source}'\n`]) {
    await writeFile(fake, content);
    await rejects(probe(fake), 'INVALID_MEDIA');
    await rejects(render(fake, { start: 0, end: 1 }), 'INVALID_MEDIA');
  }
});

test('非法窗口、事先取消、处理中取消及超时均给出确定错误', async t => {
  for (const [start, end] of [[-1, 1], [2, 2], [2, 1], [NaN, 1], [0, Infinity]]) {
    await rejects(render(source, { start, end }), 'INVALID_RANGE');
  }
  const aborted = AbortSignal.abort();
  await assert.rejects(probe(source, aborted), { code: 'ABORT_ERR', name: 'AbortError' });
  await rejects(render(source, { start: 0, end: 1 }, aborted), 'ABORT_ERR');
  const controller = new AbortController();
  const pending = render(source, { start: 0, end: 1 }, controller.signal);
  const timer = setTimeout(() => controller.abort(), 5);
  try {
    await rejects(pending, 'ABORT_ERR');
  } finally {
    clearTimeout(timer);
  }
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', () => timeout(5));
  await rejects(probe(source), 'MEDIA_TIMEOUT');
});
