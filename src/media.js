import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { resolve } from 'node:path';

const RATE = 24_000;
const MAX_SECONDS = 1_200;
const MAX_BYTES = 100 * 1024 * 1024;
const MAX_PCM = MAX_SECONDS * RATE * 2;
const TIMEOUT_MS = 120_000;

// 只允许独立媒体容器，不接受清单、拼接脚本或嵌套协议。fd: 保留普通文件的寻址能力。
const INPUT = [
  '-v', 'error', '-max_alloc', '67108864', '-threads', '1', '-max_streams', '32',
  '-protocol_whitelist', 'fd', '-format_whitelist', [
    'wav', 'w64', 'mp3', 'aac', 'ogg', 'flac', 'matroska', 'webm',
    'mov', 'mp4', 'm4a', '3gp', '3g2', 'mj2', 'aiff', 'au', 'caf', 'asf',
    'ape', 'wv', 'amr', 'ac3', 'eac3', 'dts', 'tta', 'tak', 'avi', 'mpc', 'mpc8',
  ].join(','), '-i', 'fd:',
];
// 透传必须同时匹配容器与编码。裸 AAC (ADTS) 只允许解码，不在上游白名单中。
const ORIGINAL = new Map([
  ['wav/pcm_s16le', 'audio/wav'], ['mp3/mp3', 'audio/mpeg'], ['m4a/aac', 'audio/mp4'],
  ['ogg/opus', 'audio/ogg'], ['webm/opus', 'audio/webm'],
]);

function error(code, message) {
  return Object.assign(new Error(message), { code });
}

const tooLong = () => error('DURATION_LIMIT', '单段音频不得超过 1200 秒，请缩短时间范围。');
const tooLarge = () => error('SIZE_LIMIT', '成品音频不得超过 100 MiB，请切片或强制转为 WAV。');
const invalid = () => error('INVALID_MEDIA', '音频格式不支持、内容损坏或解码失败。');
const badPath = () => error('INVALID_PATH', '请输入可读的本地普通文件路径，不接受网址、链接或特殊文件。');

function cancellation(signal) {
  if (signal.reason?.name === 'TimeoutError') return error('MEDIA_TIMEOUT', '音频处理超时。');
  return Object.assign(error('ABORT_ERR', '音频处理已取消。'), { name: 'AbortError' });
}

function check(signal) {
  if (signal.aborted) throw cancellation(signal);
}

async function sourceFor(path, signal) {
  const timeout = AbortSignal.timeout(TIMEOUT_MS);
  signal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  check(signal);
  if (typeof path !== 'string' || !path || path.includes('\0') || /^([a-z][\w+.-]*:|\/\/)/i.test(path)) {
    throw badPath();
  }
  path = resolve(path);
  const stat = await lstat(path, { bigint: true }).catch(() => { throw badPath(); });
  if (!stat.isFile()) throw badPath();
  const size = Number(stat.size);
  if (!size || !Number.isSafeInteger(size)) throw invalid();
  return { path, stat, size, signal };
}

// 每次独立打开，避免子进程共享偏移量。校验同一版本，防止探测、解码、哈希对应不同文件。
async function withFile(source, action) {
  const { path, stat, signal } = source;
  check(signal);
  const flags = constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW;
  const file = await open(path, flags).catch(() => { throw badPath(); });
  async function verify() {
    check(signal);
    const now = await file.stat({ bigint: true });
    if (!now.isFile() || ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(k => now[k] !== stat[k])) {
      throw error('SOURCE_CHANGED', '处理期间源文件已改变，请重试。');
    }
  }
  try {
    await verify();
    const result = await action(file);
    await verify();
    return result;
  } finally {
    await file.close();
  }
}

// 不经过 shell，不把路径交给解复用器。即使只计数也限制实际输出，终止后等到管道关闭。
function run(file, signal, tool, args, { pcm = false, keep = true } = {}) {
  check(signal);
  return new Promise((resolve, reject) => {
    const child = spawn(tool, args, {
      stdio: [file.fd, 'pipe', 'ignore'], env: { PATH: process.env.PATH, LC_ALL: 'C' },
    });
    const chunks = [];
    const limit = pcm ? MAX_PCM : 64 * 1024;
    let length = 0;
    let failure;
    function stop(reason) {
      if (failure) return;
      failure = reason;
      child.kill('SIGKILL');
    }
    const abort = () => stop(cancellation(signal));
    signal.addEventListener('abort', abort, { once: true });
    child.on('error', () => stop(error('MEDIA_TOOL', `启动或运行 ${tool} 失败。`)));
    child.stdout.on('error', () => stop(invalid()));
    child.stdout.on('data', chunk => {
      if (failure) return;
      length += chunk.length;
      if (length > limit) return stop(pcm ? tooLong() : invalid());
      if (keep) chunks.push(chunk);
    });
    child.once('close', code => {
      signal.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else if (code !== 0 || !length || (pcm && length % 2)) reject(invalid());
      else resolve({ chunks, length });
    });
  });
}

const AUDIO_FORMAT = `aformat=sample_fmts=s16:sample_rates=${RATE}:channel_layouts=mono`;

function decode(source, seek, output, options) {
  return withFile(source, file => run(file, source.signal, 'ffmpeg', [
    '-nostdin', '-max_error_rate', '0', '-filter_threads', '1',
    ...(seek ? ['-ss', String(seek)] : []), ...INPUT,
    '-map', '0:a:0', '-vn', '-sn', '-dn', '-c:a', 'pcm_s16le', ...output,
  ], options));
}

// 流式写出的 WebM / FLAC 有时没有时长。仅此时计时，丢弃解码数据而不是缓存在内存中。
async function measure(source) {
  const { chunks } = await decode(source, 0, [
    '-af', `${AUDIO_FORMAT},asetpts=N/SR/TB`, '-nostats', '-progress', 'pipe:1', '-f', 'null', '-',
  ]);
  const times = Buffer.concat(chunks).toString().matchAll(/^out_time_us=(\d+)$/gm);
  return Number(Array.from(times).at(-1)?.[1]) / 1e6;
}

async function inspect(source) {
  const { format, streams, header } = await withFile(source, async file => {
    const header = Buffer.alloc(256);
    await file.read(header, 0, header.length, 0);
    const { chunks } = await run(file, source.signal, 'ffprobe', [
      '-of', 'json', '-show_entries',
      'format=format_name,duration,bit_rate:format_tags=major_brand:stream=codec_type,codec_name,sample_rate,channels,duration,bit_rate',
      ...INPUT,
    ]);
    try {
      return { ...JSON.parse(Buffer.concat(chunks)), header };
    } catch {
      throw invalid();
    }
  });
  const audio = streams?.find(s => s.codec_type === 'audio');
  if (!audio) throw error('NO_AUDIO', '文件中没有音轨。');
  const rate = Number(audio.sample_rate);
  const channels = Number(audio.channels);
  if (!format?.format_name || !audio.codec_name || !(rate > 0) || !(channels > 0)) throw invalid();

  // ffprobe 对这两组容器分别返回同一个名称列表，不能按路径后缀决定能否透传。
  let name = format.format_name.split(',')[0];
  if (name === 'mov' && /^(M4A |M4B |isom|iso\d|mp4[12])$/.test(format.tags?.major_brand)) {
    name = streams.some(s => s.codec_type === 'video') ? 'mp4' : 'm4a';
  }
  if (name === 'matroska') {
    const docType = header.indexOf(Buffer.from([0x42, 0x82]));
    if (docType >= 0 && header[docType + 2] === 0x84 && header.toString('latin1', docType + 3, docType + 7) === 'webm') {
      name = 'webm';
    }
  }
  let duration = Number(audio.duration) || Number(format.duration);
  if (!(duration > 0)) duration = await measure(source);
  if (!Number.isFinite(duration) || duration <= 0) throw invalid();
  const canCopy = streams.length === 1 && ORIGINAL.has(`${name}/${audio.codec_name}`);
  return {
    duration, size_bytes: source.size, format: name, codec: audio.codec_name,
    sample_rate: rate, channels,
    bitrate: Number(audio.bit_rate) || Number(format.bit_rate) || Math.round(source.size * 8 / duration),
    requires_clipping: duration > MAX_SECONDS || (canCopy && source.size > MAX_BYTES),
    requires_transcoding: !canCopy,
  };
}

async function readSource(source, keep) {
  if (keep && source.size > MAX_BYTES) throw tooLarge();
  return withFile(source, async file => {
    const hash = createHash('sha256');
    const block = 1024 * 1024;
    const buffer = Buffer.allocUnsafe(keep ? source.size : Math.min(block, source.size));
    for (let pos = 0; pos < source.size;) {
      check(source.signal);
      const offset = keep ? pos : 0;
      const { bytesRead } = await file.read(buffer, offset, Math.min(block, source.size - pos), pos);
      if (!bytesRead) throw error('SOURCE_CHANGED', '读取源文件时提前到达文件末尾。');
      hash.update(buffer.subarray(offset, offset + bytesRead));
      pos += bytesRead;
    }
    return { sha256: hash.digest('hex'), bytes: keep ? buffer : undefined };
  });
}

function wav({ chunks, length }) {
  if (length + 44 > MAX_BYTES) throw tooLarge();
  const h = Buffer.alloc(44);
  h.write('RIFF');
  h.writeUInt32LE(36 + length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(RATE, 24);
  h.writeUInt32LE(RATE * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(length, 40);
  return Buffer.concat([h, ...chunks], length + 44);
}

// 仅复用本进程、本批次已检查的快照。文件版本信息不进入工具返回值。
const snapshots = new WeakMap();
export async function probe(path, signal) {
  const source = await sourceFor(path, signal);
  const info = await inspect(source);
  const { sha256 } = await readSource(source, false);
  const result = Object.freeze({ ...info, sha256 });
  snapshots.set(result, source.stat);
  return result;
}

/** [start, end) 以秒计。显式结束时间即使等于容器时长，也必须裁剪。 */
export async function render(path, { start, end, bounded = false }, signal, forceWav = false, snapshot) {
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
    throw error('INVALID_RANGE', '音频时间范围无效。');
  }
  if (end > start + MAX_SECONDS) throw tooLong();
  const source = await sourceFor(path, signal);
  const version = snapshots.get(snapshot);
  if (version && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].some(k => version[k] !== source.stat[k])) {
    throw error('SOURCE_CHANGED', '探测后源文件已改变，请重试。');
  }
  const info = version ? snapshot : await inspect(source);
  const toEnd = !bounded && end >= info.duration;
  const copy = !forceWav && start === 0 && toEnd && !info.requires_transcoding;
  if (copy && source.size > MAX_BYTES) throw tooLarge();

  // 先快进到窗口前的整秒，再按重采样后的样本位置裁剪，给解码器和重采样器留出预热时间。
  const seek = Math.max(0, Math.floor(start) - 2);
  const position = seconds => Math.round(seconds * RATE) - seek * RATE;
  const trim = `atrim=start_sample=${position(start)}` + (toEnd ? '' : `:end_sample=${position(end)}`);
  const pcm = await decode(source, seek, [
    '-af', `${AUDIO_FORMAT},${trim}`, '-f', 's16le', 'pipe:1',
  ], { pcm: true, keep: !copy });
  const samples = pcm.length / 2;
  const { sha256: sourceHash, bytes: original } = version && !copy ? snapshot : await readSource(source, copy);
  if (copy) {
    const mime = ORIGINAL.get(`${info.format}/${info.codec}`);
    return { bytes: original, mime, ext: info.format, samples, sha256: sourceHash, sourceHash };
  }
  const bytes = wav(pcm);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { bytes, mime: 'audio/wav', ext: 'wav', samples, sha256, sourceHash };
}
