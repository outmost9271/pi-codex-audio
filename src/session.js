import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { failure, MODEL } from './storage.js';

export const MAX_DECODED = 64 * 1024 ** 2;
const RATE = 24000;
const CLIP_SECONDS = 1200;
const MAX_SLOTS = 128; // plugin resource bound, not an API limit
const EXT = 'wav|wave|mp3|m4a|webm|ogg|oga|opus|flac|aac|mp4|aiff|aif|wma';
const MENTION = /(?<![A-Za-z0-9._%+-])@(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s"'<>|,;:!?，。；：！？、）)\]】]+))/gu;
const SUFFIX = new RegExp(`\\.(?:${EXT})$`, 'i');

function normal(path, cwd) {
  if (typeof path !== 'string' || path.length > 4096 || /[\x00-\x1f]/.test(path)) throw failure('AUDIO_PATH', '文件路径无效。');
  return resolve(cwd, path.startsWith('~/') ? homedir() + path.slice(1) : path);
}

function budget(entries) {
  let samples = 0;
  for (const entry of entries) samples += entry.samples;
  return {
    total_duration: samples / RATE, estimated_tokens: Math.ceil(samples / 2400),
    decoded_bytes: samples * 2, limit_bytes: MAX_DECODED,
    remaining_seconds_estimate: Math.floor(Math.max(0, MAX_DECODED - samples * 2) / (2 * RATE)),
  };
}

function checkBudget(next, current) {
  const result = budget(next.values());
  if (next.size > MAX_SLOTS) throw failure('AUDIO_SLOTS', `插件同时最多关联 ${MAX_SLOTS} 个片段。`);
  if (result.decoded_bytes > MAX_DECODED) {
    const before = budget(current.values());
    const reduction = Math.ceil((result.decoded_bytes - MAX_DECODED) / (2 * RATE));
    throw failure('AUDIO_TOTAL_LIMIT_EXCEEDED', `变更后解码总量 ${result.decoded_bytes} 字节，超过 64 MiB，至少缩短 ${reduction} 秒或移除旧关联。`, {
      ...result, current_seconds: before.total_duration, available_seconds_estimate: before.remaining_seconds_estimate,
      minimum_reduction_seconds: reduction,
    });
  }
  return result;
}

function interval(item, duration, prior) {
  let start = item.start === undefined ? (prior?.start ?? 0) : item.start;
  const end = item.end === undefined ? (prior?.end ?? duration) : item.end;
  if (Number.isFinite(start) && start < 0) start = duration + start;
  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= end || end > duration) {
    throw failure('AUDIO_RANGE', '时间范围须满足 0 ≤ 开始 < 结束 ≤ 文件时长，单位为秒。', { start, end, duration });
  }
  if (end - start > CLIP_SECONDS) throw failure('AUDIO_CLIP_LIMIT', '单段超过 20 分钟，请指定较短范围分批听取。', {
    start, end, duration, limit_seconds: CLIP_SECONDS, max_end: start + CLIP_SECONDS,
  });
  return { start, end, bounded: item.end !== undefined || Boolean(prior?.bounded) };
}

function describe({ id, path, start, end, samples, expires }) {
  return { id, path, start, end, duration: samples / RATE, status: expires && expires <= Date.now() ? 'expired' : 'ready' };
}

function lookup(map, id) {
  if (!map.has(id)) throw failure('AUDIO_UNKNOWN_ID', '关联编号不存在，请通过 audio list 检查当前会话。', { id });
  return map.get(id);
}

const same = (a, b) => a.file === b.file && a.start === b.start && a.end === b.end;
const callKey = value => String(value).split('|')[0];
const hasAudio = parts => Array.isArray(parts) && parts.some(part => part?.type === 'input_audio');

export class AudioSession {
  constructor(media, sequence = 0) {
    this.media = media;
    this.paths = new Map();
    this.slots = new Map();
    this.seq = sequence;
    this.queue = Promise.resolve();
    this.controller = new AbortController();
  }

  // Mentions are optional aliases for display and resolving a copied @ prefix.
  select(text, cwd) {
    for (const match of text.matchAll(MENTION)) {
      const path = match[1] ?? match[2] ?? match[3].replace(/\.$/, '');
      if (path.length <= 4096 && SUFFIX.test(path) && !/[\x00-\x1f]/.test(path)) this.paths.set(normal(path, cwd), path);
    }
  }

  close() {
    this.controller.abort();
    this.paths.clear(); this.slots.clear();
  }

  run(request) {
    const signal = request.signal ? AbortSignal.any([request.signal, this.controller.signal]) : this.controller.signal;
    const job = this.queue.then(() => this.execute({ ...request, signal }));
    this.queue = job.catch(() => {});
    return job;
  }

  resolveFile(path, cwd) {
    const file = normal(path, cwd);
    if (path.startsWith('@') && !this.paths.has(file)) {
      const alias = normal(path.slice(1).replace(/^"(.*)"$/, '$1'), cwd);
      if (this.paths.has(alias)) return alias;
    }
    return file;
  }

  async execute({ name, args, cwd, signal, callId, command, cache }) {
    signal.throwIfAborted();
    if (name === 'info') {
      const files = [];
      for (const path of args.files) {
        try {
          const file = this.resolveFile(path, cwd);
          const { sha256, ...info } = await this.media.probe(file, signal);
          files.push({ path, ...info, estimated_tokens: Math.ceil(info.duration * 10),
            associated: [...this.slots.values()].filter(s => s.file === file && s.sourceHash === sha256).map(s => s.id) });
        } catch (err) {
          signal.throwIfAborted();
          files.push({ path, ...errorData(err) });
        }
      }
      return { success: files.every(f => !f.error), files };
    }
    if (name === 'list') return { success: true, attachments: [...this.slots.values()].map(describe), budget: budget(this.slots.values()) };
    const editing = name === 'edit';
    if (!editing && name !== 'attach') throw failure('AUDIO_TOOL', '未知音频操作。');
    if (editing && args.clear === true) {
      if (args.changes !== undefined) throw failure('AUDIO_EDIT', 'clear 和 changes 只能指定一个。');
      const removed = [...this.slots.keys()];
      this.slots.clear();
      return { success: true, removed, budget: budget([]) };
    }
    const items = editing ? args.changes : args.items;
    if (!Array.isArray(items) || items.length < 1 || items.length > MAX_SLOTS) throw failure('AUDIO_BATCH', `一次调用需指定 1–${MAX_SLOTS} 项。`);

    // Validate a private snapshot of the complete batch before any uploads.
    const next = new Map(this.slots), clips = new Map(), metadata = new Map();
    const edited = new Set(), removed = [];
    let seq = this.seq;
    for (const [index, item] of items.entries()) {
      signal.throwIfAborted();
      try {
        let prior;
        if (editing) {
          if (!['update', 'remove'].includes(item.action) || edited.has(item.id)) throw failure('AUDIO_EDIT', '变更动作无效或重复编辑同一编号。');
          edited.add(item.id);
          prior = lookup(next, item.id);
          if (item.action === 'remove') {
            if (item.start !== undefined || item.end !== undefined) throw failure('AUDIO_EDIT', '取消关联时不应指定时间。');
            next.delete(item.id); removed.push(item.id); continue;
          }
          if (item.start === undefined && item.end === undefined) throw failure('AUDIO_EDIT', '更新时请指定开始或结束时间。');
        } else if (item.id !== undefined || item.path === undefined) {
          throw failure('AUDIO_ATTACH', '请使用 path 和可选范围。修改范围请用 audio edit。');
        }
        const file = prior?.file ?? this.resolveFile(item.path, cwd);
        if (!metadata.has(file)) metadata.set(file, await this.media.probe(file, signal));
        const info = metadata.get(file);
        if (prior && prior.sourceHash !== info.sha256) throw failure('AUDIO_CHANGED', '源文件已变化，请移除旧关联并重新选择。');
        const range = interval(item, info.duration, prior);
        const candidate = { file, ...range };
        const existing = prior ?? [...next.values()].find(s => same(s, candidate));
        const id = existing?.id ?? `a${++seq}`;
        if (clips.has(id)) continue;
        if (existing && existing.sourceHash !== info.sha256) throw failure('AUDIO_CHANGED', '同名文件已变化，请先移除旧关联。');
        const clip = await this.media.render(file, range, signal, false, info);
        if (clip.sourceHash !== info.sha256) throw failure('AUDIO_CHANGED', '文件在读取期间发生了变化。');
        if (!Number.isSafeInteger(clip.samples) || clip.samples <= 0 || clip.samples > CLIP_SECONDS * RATE) {
          throw failure('AUDIO_CLIP_LIMIT', '实际解码时长不在 (0, 1200] 秒范围内。', { samples: clip.samples });
        }
        if (clip.bytes.length > 100 * 1024 ** 2) throw failure('AUDIO_FILE_LIMIT', '成品文件超过 100 MiB。');
        clips.set(id, clip);
        const path = prior?.path ?? this.paths.get(file) ?? item.path;
        next.set(id, { ...candidate, id, path, samples: clip.samples, sourceHash: clip.sourceHash,
          call: callKey(callId), command });
        // Bound in-flight buffers independently of the requested batch size.
        // Unedited links may still be removed later in this batch. Only count
        // the newly rendered set here; validate the final union below.
        if (budget(clips.values()).decoded_bytes > MAX_DECODED) checkBudget(clips, this.slots);
        if ([...clips.values()].reduce((n, c) => n + c.bytes.length, 0) > 256 * 1024 ** 2) {
          throw failure('AUDIO_MEMORY_LIMIT', '本批成品超过插件 256 MiB 暂存上限，请分批处理。');
        }
      } catch (err) {
        if (!signal.aborted && err instanceof Error) err.extra = { ...err.extra, item_index: index };
        throw err;
      }
    }
    const totals = checkBudget(next, this.slots);
    const rows = [...next.values()];
    for (const [i, row] of rows.entries()) {
      if (rows.some((other, j) => j < i && same(row, other))) throw failure('AUDIO_DUPLICATE', '编辑后时间范围重复，请保留一个关联。');
    }
    const refs = new Map();
    for (const [id, clip] of clips) {
      signal.throwIfAborted();
      if (!refs.has(clip.sha256)) refs.set(clip.sha256, await cache.get(clip, signal));
      const ref = refs.get(clip.sha256);
      Object.assign(next.get(id), { remote: ref.id, expires: ref.expires, reused: ref.reused });
    }
    signal.throwIfAborted();
    this.slots = next; this.seq = seq;
    const entries = [...clips.keys()].map(id => ({ ...describe(next.get(id)), reused: next.get(id).reused }));
    return { success: true, [editing ? 'updated' : 'attached']: entries, removed, budget: totals };
  }

  // Slots, not transcript entries, determine membership. Prefer the original
  // tool result as a stable cache prefix, even on later turns and retries.
  project(body, authorized) {
    if (!this.slots.size || !Array.isArray(body?.input)) return;
    const calls = new Map();
    for (const { call } of this.slots.values()) calls.set(call, {});
    let foreignAudio = false;
    for (const [index, item] of body.input.entries()) {
      foreignAudio ||= hasAudio(item?.content) || hasAudio(item?.output);
      const anchor = calls.get(item?.call_id);
      if (!anchor) continue;
      if (item.type === 'function_call') {
        anchor.index = undefined;
        anchor.command = undefined;
        if (item.name !== 'bash') continue;
        try { anchor.command = JSON.parse(item.arguments).command; }
        catch { /* never attach to an unrelated tool result */ }
      } else if (item.type === 'function_call_output' && typeof anchor.command === 'string') {
        anchor.index ??= index;
      }
    }
    const input = [...body.input], fallback = [];
    const now = Date.now();
    for (const row of this.slots.values()) {
      const call = calls.get(row.call);
      const anchor = call.command === row.command ? call : undefined;
      if (anchor?.index !== undefined && !anchor.parts) {
        const item = input[anchor.index];
        anchor.parts = Array.isArray(item.output) ? [...item.output] : [{ type: 'input_text', text: item.output }];
        input[anchor.index] = { ...item, output: anchor.parts };
      }
      const parts = anchor?.parts ?? fallback;
      if (!authorized || body.model !== MODEL || foreignAudio) {
        parts.push({ type: 'input_text', text: '本次未附加关联音频：身份、目标或音频上下文冲突。请勿声称已听到。' });
        break;
      }
      if (row.expires && row.expires <= now) {
        parts.push({ type: 'input_text', text: `[${row.id} 音频引用已过期，本次未附加。请用原路径和范围重新关联。]` });
      } else {
        parts.push({ type: 'input_text', text: `[${row.id} ${row.start}–${row.end}s]` }, { type: 'input_audio', file_id: row.remote });
      }
    }
    // Compaction can remove some or all anchors. Supply those clips exactly
    // once as request-only input, without inventing calls or changing history.
    if (fallback.length) input.push({ role: 'user', content: fallback });
    return { ...body, input };
  }
}

export function errorData(err) {
  // Never expose raw filesystem, subprocess, authentication or HTTP diagnostics.
  const known = typeof err?.code === 'string' && /^(AUDIO_|FILE_|CACHE_|UPLOAD_|CLIP_|STORAGE_|CODEX_|UNSUPPORTED_|MEDIA_|NO_AUDIO$|INVALID_(PATH|MEDIA|RANGE)$|SOURCE_CHANGED$|DURATION_LIMIT$|SIZE_LIMIT$|ABORT_ERR$)/.test(err.code);
  return { success: false, error: known ? err.code : 'AUDIO_PROCESSING',
    message: known ? err.message : '音频操作失败，请检查输入文件、权限及 FFmpeg 安装。',
    ...err?.extra, changes_applied: false };
}
