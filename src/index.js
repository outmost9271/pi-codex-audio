import { join } from 'node:path';
import { Type } from 'typebox';
import { getAgentDir } from '@earendil-works/pi-coding-agent';
import * as media from './media.js';
import { AudioSession, errorData } from './session.js';
import { FileCache, FileService, identity, supports, failure } from './storage.js';

const object = fields => Type.Object(fields, { additionalProperties: false });
const many = item => Type.Array(item, { minItems: 1, maxItems: 128 });
const path = Type.String({ minLength: 1, maxLength: 4096, description: 'Exact local audio path explicitly mentioned by the user with @.' });
const id = Type.String({ pattern: '^a[1-9][0-9]*$', description: 'Session attachment ID from audio_list or audio_attach.' });
const range = {
  start: Type.Optional(Type.Number({ description: 'Start in seconds, inclusive. Negative means seconds from the end.' })),
  end: Type.Optional(Type.Number({ minimum: 0, description: 'Absolute end time in seconds, exclusive.' })),
};
const tools = [
  {
    name: 'audio_info', label: '音频信息',
    description: 'Inspect multiple user-selected local recordings: duration, codec, size and existing links. No upload. Times in seconds.',
    parameters: object({ files: many(path) }),
  }, {
    name: 'audio_attach', label: '关联或重听音频',
    description: 'Listen to actual audio now. In one call attach one or more @ files with optional start/end in seconds, or replay existing links by id alone. Omit bounds for full file. Audio is supplied only to the next inference. Up to 1200 s per clip, 64 MiB decoded across all links. Never use read for audio.',
    parameters: object({ items: many(object({ path: Type.Optional(path), id: Type.Optional(id), ...range })) }),
    promptSnippet: 'Listen to selected audio files or replay associated clips by ID.',
    promptGuidelines: [
      'Use audio_attach directly when asked to listen to @ recordings. Supply all clips needed for comparison in one batch. Use audio_info for unknown durations. Do not use shell, generic read, or codemode for listening.',
      'Only a fresh audio_attach or audio_edit update supplies actual sound. Use audio_list for IDs and audio_attach with id to listen again when necessary. For long recordings take timestamped notes and move the time window with audio_edit. Never invent unheard information.',
    ],
  }, {
    name: 'audio_edit', label: '编辑或取消音频关联',
    description: 'Atomically update time ranges and/or remove existing links. Use changes with action update (at least one bound; omitted bound stays unchanged) or remove, or clear=true alone. Only updated clips are heard. Removing a link does not delete source or remote files.',
    parameters: object({ changes: Type.Optional(many(object({ id, action: Type.String({ enum: ['update', 'remove'] }), ...range }))), clear: Type.Optional(Type.Boolean()) }),
  }, {
    name: 'audio_list', label: '当前音频关联',
    description: 'List all audio links, time ranges and remaining decoded budget for this session. No playback or upload.',
    parameters: object({}),
  },
];

export default function main(pi) { registerAudio(pi); }

export function registerAudio(pi, mock) {
  const root = join(getAgentDir(), 'cache', 'pi-codex-audio');
  let session = new AudioSession(media);
  let owner, pruned;
  function reset(event, ctx) {
    // Never let a stale ID in replayed text accidentally select a new recording.
    let sequence = session.seq;
    if (event?.type === 'session_start' || event?.type === 'session_tree') {
      for (const entry of ctx.sessionManager.getEntries()) {
        const m = entry.message;
        if (m?.role !== 'toolResult' || m.toolName !== 'audio_attach' || !Array.isArray(m.details?.attached)) continue;
        for (const row of m.details.attached) {
          if (/^a[1-9]\d{0,11}$/.test(row?.id)) sequence = Math.max(sequence, Number(row.id.slice(1)));
        }
      }
    }
    session.close(); session = new AudioSession(media, sequence); owner = undefined;
  }
  for (const event of ['session_start', 'session_tree', 'session_shutdown', 'model_select']) pi.on(event, reset);
  pi.on('input', (event, ctx) => {
    if ((event.source === 'interactive' || event.source === 'rpc') && supports(ctx.model, mock)) {
      session.select(event.text, ctx.cwd);
    }
    return { action: 'continue' };
  });
  pi.on('before_agent_start', () => { session.pending.clear(); });
  pi.on('message_end', ({ message }) => {
    if (message.role === 'assistant' && message.stopReason !== 'error') session.pending.clear();
  });
  pi.on('agent_end', () => { session.pending.clear(); });
  pi.on('tool_call', event => {
    if (event.parentToolCallId && ['audio_attach', 'audio_edit'].includes(event.toolName)) {
      return { block: true, reason: '请直接调用音频关联工具；嵌套工具没有独立的模型音频返回通道。' };
    }
  });
  pi.on('before_provider_request', async ({ payload }, ctx) => {
    const current = session;
    if (!current.pending.size) return;
    const auth = await identity(ctx, mock).catch(() => null);
    return current.project(payload, current === session && auth?.key === owner && Boolean(owner));
  });
  for (const tool of tools) {
    pi.registerTool({ ...tool, executionMode: 'sequential',
      async execute(callId, args, signal, _update, ctx) {
        try {
          const current = session;
          if (!supports(ctx.model, mock)) throw failure('UNSUPPORTED_MODEL', '音频工具仅支持官方 Codex 订阅的 GPT-6.3 Astra。');
          let cache;
          if (owner || ['audio_attach', 'audio_edit'].includes(tool.name)) {
            const auth = await identity(ctx, mock);
            if (current !== session) throw failure('AUDIO_SESSION', '会话已切换。');
            if (owner && owner !== auth.key) {
              reset();
              throw failure('AUDIO_ACCOUNT', '订阅账户已切换，旧关联已清空，请重新 @ 文件。');
            }
            owner = auth.key;
            cache = new FileCache(root, new FileService(auth, mock?.fetch, pi.getSettings().httpProxy));
            if (pruned !== owner) { await cache.prune(); pruned = owner; }
          }
          const result = await current.run({ name: tool.name, args, cwd: ctx.cwd, signal, callId, cache });
          return { content: [{ type: 'text', text: JSON.stringify(result) }], details: result, isError: !result.success };
        } catch (err) {
          const data = signal?.aborted ? errorData(failure('AUDIO_CANCELLED', '音频操作已取消。')) : errorData(err);
          return { content: [{ type: 'text', text: JSON.stringify(data) }], details: data, isError: true };
        }
      },
    });
  }
}
