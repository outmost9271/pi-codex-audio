import { join } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { isAudioCommand, parseCommand } from './commands.js';
import { formatOutput } from './output.js';
import * as media from './media.js';
import { AudioSession, errorData } from './session.js';
import { FileCache, FileService, identity, supports, failure } from './storage.js';

export default function main(pi) { registerAudio(pi); }

function result(value, started, format) {
  const text = formatOutput(value, format);
  const isError = value.success === false;
  return {
    content: [{ type: 'text', text }], isError,
    structuredContent: {
      output: text, truncated: false, exit_code: isError ? 1 : 0,
      wall_time_seconds: Math.round((performance.now() - started) / 100) / 10,
    },
  };
}

function savedSequence(entries, initial) {
  let sequence = initial;
  for (const entry of entries) {
    const msg = entry.message;
    if (msg?.role !== 'toolResult') continue;
    // Read only the sequence counter. Never restore aliases or links
    // from history, including sessions created with the pre-0.2 tools.
    const value = msg.toolName === 'bash' ? msg.details?.audioSequence : undefined;
    if (Number.isSafeInteger(value) && value <= 999_999_999_999) sequence = Math.max(sequence, value);
    if (msg.toolName === 'audio_attach' && Array.isArray(msg.details?.attached)) {
      for (const row of msg.details.attached) {
        if (/^a[1-9]\d{0,11}$/.test(row?.id)) sequence = Math.max(sequence, Number(row.id.slice(1)));
      }
    }
  }
  return sequence;
}

export function registerAudio(pi, mock) {
  const root = join(getAgentDir(), 'cache', 'pi-codex-audio');
  const calls = new Map();
  let session = new AudioSession(media);
  let owner, pruned;
  let tail = Promise.resolve();

  function finish(id) {
    calls.get(id)?.release?.();
    calls.delete(id);
  }
  function clearBatch() {
    for (const id of calls.keys()) finish(id);
    tail = Promise.resolve();
    session.pending.clear();
  }
  function reset(event, ctx) {
    const sequence = event?.type === 'session_start' || event?.type === 'session_tree'
      ? savedSequence(ctx.sessionManager.getEntries(), session.seq) : session.seq;
    session.close();
    clearBatch();
    session = new AudioSession(media, sequence);
    owner = undefined;
  }
  for (const event of ['session_start', 'session_tree', 'session_shutdown', 'model_select']) pi.on(event, reset);
  pi.on('input', (event, ctx) => {
    if ((event.source === 'interactive' || event.source === 'rpc') && supports(ctx.model, mock)) {
      session.select(event.text, ctx.cwd);
    }
    return { action: 'continue' };
  });
  pi.on('before_agent_start', clearBatch);
  pi.on('message_end', ({ message }) => {
    if (message.role === 'assistant' && message.stopReason !== 'error') session.pending.clear();
  });
  pi.on('agent_end', clearBatch);

  // This event precedes tool_call hooks that add e.g. PATH exports. Keep the
  // original model command for both parsing and provider-call correlation.
  pi.on('tool_execution_start', event => {
    if (event.toolName !== 'bash' || !isAudioCommand(event.args?.command)) return;
    calls.set(event.toolCallId, { command: event.args.command, session, started: performance.now() });
  });
  pi.on('tool_call', event => {
    if (event.toolName !== 'bash') return;
    const call = calls.get(event.toolCallId);
    if (!call && !isAudioCommand(event.input.command)) return;
    if (!call || event.parentToolCallId || call.session !== session || call.release) {
      return { block: true, reason: '请在顶层 bash 中单独执行一条 audio 命令。' };
    }
    // No custom Bash tool, installed executable, PATH entry or shell expansion.
    // Let the host finish its normal preflight. Never upload if it blocks us.
    event.input.command = ':';
    const seconds = event.input.timeout;
    if (Number.isFinite(seconds) && seconds > 0 && seconds <= 2147483) {
      call.timeout = AbortSignal.timeout(Math.ceil(seconds * 1000));
    }
    // Parallel Bash calls may finish out of order. Serialize only our commands
    // in preflight order, skipping calls that never reach tool_result.
    call.previous = tail;
    const done = new Promise(resolve => { call.release = resolve; });
    tail = Promise.all([tail, done]).then(() => undefined);
  });

  pi.on('tool_result', async (event, ctx) => {
    if (event.toolName !== 'bash') return;
    const call = calls.get(event.toolCallId);
    if (!call?.release || event.isError) return;
    const signals = [ctx.signal, call.timeout, call.session.controller.signal].filter(Boolean);
    const signal = AbortSignal.any(signals);
    let format;
    try {
      await call.previous;
      const parsed = parseCommand(call.command);
      format = parsed.format;
      signal.throwIfAborted();
      const { name, args, help } = parsed;
      if (help) return result(help, call.started);
      if (!supports(ctx.model, mock)) throw failure('UNSUPPORTED_MODEL', '音频仅支持官方 Codex 订阅的 GPT-6.3 Astra。');
      let cache;
      if (owner || name === 'attach' || name === 'edit') {
        const auth = await identity(ctx, mock);
        signal.throwIfAborted();
        if (owner && owner !== auth.key) {
          reset();
          throw failure('AUDIO_ACCOUNT', '订阅账户已切换，旧关联已清空，请重新关联文件。');
        }
        owner = auth.key;
        cache = new FileCache(root, new FileService(auth, mock?.fetch, pi.getSettings().httpProxy));
        if (pruned !== owner) { await cache.prune(); pruned = owner; }
      }
      const data = await call.session.run({ name, args, cwd: ctx.cwd, signal,
        callId: event.toolCallId, command: call.command, cache });
      const response = result(data, call.started, format);
      if (data.attached) response.details = { audioSequence: call.session.seq };
      return response;
    } catch (err) {
      if (call.timeout?.aborted) err = failure('AUDIO_TIMEOUT', '音频操作超时。');
      else if (signal.aborted && err?.code !== 'AUDIO_ACCOUNT') err = failure('AUDIO_CANCELLED', '音频操作已取消。');
      return result(errorData(err), call.started, format ?? err.format);
    } finally { call.release(); }
  });
  pi.on('tool_execution_end', event => {
    if (event.toolName !== 'bash') return;
    if (event.isError && calls.has(event.toolCallId)) {
      for (const [id, pending] of session.pending) {
        if (pending.call === event.toolCallId.split('|')[0]) session.pending.delete(id);
      }
    }
    finish(event.toolCallId);
  });
  pi.on('before_provider_request', async ({ payload }, ctx) => {
    const current = session;
    if (!current.pending.size) return;
    const auth = await identity(ctx, mock).catch(() => null);
    return current.project(payload, current === session && auth?.key === owner && Boolean(owner));
  });
}
