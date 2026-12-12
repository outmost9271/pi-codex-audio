import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AudioSession, MAX_DECODED, errorData } from '../src/session.js';
import { failure, MODEL } from '../src/storage.js';

// Count samples, not the size of this intentionally tiny compressed-media stub.
function fixture() {
  const uploads = [], state = { hash: 'initial', extra: 0 };
  const media = {
    probe: async () => ({ duration: 4000, sha256: state.hash }),
    render: async (file, { start, end }) => ({ bytes: Buffer.alloc(20), sourceHash: state.hash,
      sha256: `${file}:${start}/${end}`, samples: Math.round((end - start) * 24000) + state.extra }),
  };
  const s = new AudioSession(media);
  const cache = { get: async (clip, signal) => {
    uploads.push(clip.sha256);
    if (state.cancel) state.cancel.abort();
    if (state.failAt === uploads.length) throw failure('FILE_HTTP', '上游失败');
    return { id: 'file-remote' + uploads.length, reused: false };
  } };
  const run = (name, args, signal, callId = 'call1|fc1', command = 'audio attach a.wav --end 900') =>
    s.run({ name, args, signal, cwd: '.', callId, command, cache });
  return { s, uploads, state, run, add: (items, signal) => run('attach', { items }, signal),
    edit: changes => run('edit', { changes }), list: () => run('list', {}) };
}
const a = { path: 'a.wav', end: 900 };
const b = { path: 'b.mp3', end: 450 };
const update = (id, end) => ({ id, action: 'update', end });
const remove = id => ({ id, action: 'remove' });

test('直接传中文路径与可选 @ 引用可混用，支持相对路径和负起点', async () => {
  const { s, add } = fixture();
  s.select('听 @a.wav', '.');
  const result = await add([{ path: '子目录/音 乐.ogg', start: -0.5 }, { path: '@./a.wav', end: 30 }]);
  assert.deepEqual(result.attached.map(r => r.path), ['子目录/音 乐.ogg', 'a.wav']);
  assert.deepEqual(result.attached.map(r => [r.start, r.end]), [[3999.5, 4000], [0, 30]]);
  assert.ok(!JSON.stringify(result).includes('file-remote'));
});

test('无须预选，文件名中的点和 @ 按字面处理，编辑保留原路径', async () => {
  const { add, edit, list } = fixture();
  const paths = ['录音.wav.mp3', '@原始.wav', '原始.wav'];
  const result = await add(paths.map(path => ({ path, end: 1 })));
  assert.deepEqual(result.attached.map(row => row.path), paths);
  await assert.rejects(add([{ id: 'a1' }]), { code: 'AUDIO_ATTACH' });
  await edit([update('a2', 2)]);
  assert.deepEqual((await list()).attachments.map(row => row.path), paths);
});

test('同文件不同区间独立；重复关联相同范围不新增编号', async () => {
  const { add, list, uploads } = fixture();
  const r = await add([a, a, { ...a, start: 600 }]);
  assert.deepEqual(r.attached.map(x => x.id), ['a1', 'a2']);
  assert.equal(uploads.length, 2);
  assert.deepEqual((await add([{ ...a, start: 600 }, a])).attached.map(x => x.id), ['a2', 'a1']);
  assert.deepEqual((await list()).budget.total_duration, 1200);
});

test('用实际样本数检查 64 MiB 边界，超出一个采样也失败且不上传', async () => {
  const { add, uploads, list } = fixture();
  const exact = MAX_DECODED / 2 - 900 * 24000;
  await assert.rejects(add([a, { ...b, end: (exact + 1) / 24000 }]), e => {
    assert.equal(e.code, 'AUDIO_TOTAL_LIMIT_EXCEEDED');
    assert.equal(e.extra.decoded_bytes, MAX_DECODED + 2); return true;
  });
  assert.equal(uploads.length, 0);
  await add([a, { ...b, end: exact / 24000 }]);
  assert.equal((await list()).budget.decoded_bytes, MAX_DECODED);
});

test('15 + 10 分钟关联失败，明确报告至少缩短 102 秒，原关联不变', async () => {
  const { add, uploads, list } = fixture();
  await add([a]);
  await assert.rejects(add([{ ...b, end: 600 }]), e => {
    const result = errorData(e);
    assert.equal(result.minimum_reduction_seconds, 102);
    assert.equal(result.available_seconds_estimate, 498);
    assert.equal(result.decoded_bytes, 72000000);
    assert.equal(result.changes_applied, false); return true;
  });
  assert.equal(uploads.length, 1);
  assert.equal((await list()).attachments.length, 1);
});

test('批量编辑先扩后删按最终集合验证，更新超限整批回滚', async () => {
  const { add, edit, list, uploads } = fixture();
  await add([a, b]);
  const before = await list();
  await assert.rejects(edit([update('a1', 1000), update('a2', 500)]), { code: 'AUDIO_TOTAL_LIMIT_EXCEEDED' });
  assert.deepEqual(await list(), before);
  assert.equal(uploads.length, 2);
  const after = await edit([update('a1', 1200), remove('a2')]);
  assert.equal(after.budget.total_duration, 1200);
  assert.equal(after.updated[0].id, 'a1');
  assert.deepEqual(after.removed, ['a2']);
});

test('非法组合、重复变更、冲突及过长范围均不修改状态', async () => {
  const { add, edit, list, run, state } = fixture();
  for (const item of [{}, { ...a, id: 'a1' }, { path: 'a.wav' }, { ...a, end: 4001 }, { ...a, end: NaN }, { ...a, start: -5000 }]) {
    await assert.rejects(add([item]));
  }
  state.extra = 1;
  await assert.rejects(add([{ ...a, end: 1200 }]), { code: 'AUDIO_CLIP_LIMIT' });
  state.extra = 0;
  await add([a, { ...a, end: 30 }]);
  const before = await list();
  for (const changes of [[], [update('a1', 100), remove('a1')], [remove('missing')], [update('a1', 30)], [{ ...remove('a1'), start: 0 }]]) {
    await assert.rejects(edit(changes));
  }
  await assert.rejects(run('edit', { clear: true, changes: [remove('a1')] }));
  assert.deepEqual(await list(), before);
});

test('上传中断、取消和文件变化不产生半成功状态', async () => {
  const { add, state, list, s } = fixture();
  state.failAt = 2;
  await assert.rejects(add([a, b]), { code: 'FILE_HTTP' });
  assert.equal(s.project({ model: MODEL, input: [] }, true), undefined);
  assert.equal((await list()).attachments.length, 0);
  state.cancel = new AbortController();
  await assert.rejects(add([b], state.cancel.signal), { name: 'AbortError' });
  assert.equal(s.slots.size, 0);
  state.cancel = null;
  assert.equal((await add([a])).attached[0].id, 'a1');
  state.hash = 'new';
  await assert.rejects(add([a]), { code: 'AUDIO_CHANGED' });
  s.close();
  assert.equal(s.paths.size + s.slots.size, 0);
  assert.equal(s.project({ model: MODEL, input: [] }, true), undefined);
});

test('并发调用串行提交，避免各自通过最终超限', async () => {
  const { add, list } = fixture();
  const results = await Promise.allSettled([add([a]), add([{ ...b, end: 600 }])]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected']);
  assert.equal((await list()).budget.total_duration, 900);
});

const pair = () => [{ type: 'function_call', name: 'bash', call_id: 'call1', arguments: JSON.stringify({ command: 'audio attach a.wav --end 900' }) },
  { type: 'function_call_output', call_id: 'call1', output: 'text' }];
const refs = body => (body?.input ?? []).flatMap(item => [item.content, item.output].flatMap(parts =>
  Array.isArray(parts) ? parts.filter(part => part.type === 'input_audio').map(part => part.file_id) : []));

test('每次请求从当前关联生成引用，重试、同编号历史和纯文字追问均不重复注入或上传', async () => {
  const { add, s, uploads } = fixture();
  await add([a, b]);
  const body = { model: MODEL, input: [...pair(), ...pair(), { role: 'user', content: '再核实一下' }] };
  const copy = structuredClone(body);
  const changed = s.project(body, true);
  assert.deepEqual(refs(changed), ['file-remote1', 'file-remote2']);
  assert.equal(changed.input[1].output, 'text');
  assert.equal(changed.input[3].output.at(-1).file_id, 'file-remote2');
  assert.deepEqual(s.project(body, true), changed);
  assert.deepEqual(body, copy);
  assert.equal(uploads.length, 2);
});

test('历史缺失或命令被替换时仍提供关联音频，不篡改无关工具输出', async () => {
  const { add, s } = fixture();
  await add([a]);
  for (const wrong of [{ name: 'other' }, { arguments: '{}' }, { arguments: '{' }, { arguments: '{"command":"echo hi"}' }]) {
    const input = pair(); Object.assign(input[0], wrong);
    const projected = s.project({ model: MODEL, input }, true);
    assert.deepEqual(projected.input.slice(0, 2), input);
    assert.deepEqual(refs(projected), ['file-remote1']);
  }
  for (const input of [[], [pair()[1]], [{ role: 'user', content: '摘要' }]]) {
    assert.deepEqual(refs(s.project({ model: MODEL, input }, true)), ['file-remote1']);
  }
});

test('部分历史压缩、编辑、单段移除和清空后只附带当前版本', async () => {
  const { add, s, run, edit, uploads } = fixture();
  const body = { model: MODEL, input: pair() };
  await add([a]);
  await run('attach', { items: [b] }, undefined, 'call2', 'audio attach b.mp3 --end 450');
  const mixed = s.project(body, true);
  assert.equal(mixed.input[1].output.at(-1).file_id, 'file-remote1');
  assert.deepEqual(refs(mixed), ['file-remote1', 'file-remote2']);
  await run('edit', { changes: [update('a1', 600)] }, undefined, 'call3', 'audio edit a1 --end 600');
  assert.deepEqual(refs(s.project(body, true)), ['file-remote3', 'file-remote2']);
  await edit([remove('a1')]);
  assert.deepEqual(refs(s.project(body, true)), ['file-remote2']);
  await run('edit', { clear: true });
  assert.equal(s.project(body, true), undefined);
  assert.equal(uploads.length, 3);
});

test('身份、模型、外部音频冲突不泄漏引用；已过期片段不阻断其它片段', async () => {
  const { add, s } = fixture();
  await add([a, b]);
  for (const input of [pair(), []]) {
    assert.deepEqual(refs(s.project({ model: MODEL, input }, false)), []);
    assert.deepEqual(refs(s.project({ model: 'other', input }, true)), []);
    const foreign = { role: 'user', content: [{ type: 'input_audio', file_id: 'other' }] };
    assert.deepEqual(refs(s.project({ model: MODEL, input: [foreign, ...input] }, true)), ['other']);
  }
  s.slots.get('a1').expires = Date.now() - 1;
  const projected = s.project({ model: MODEL, input: pair() }, true);
  assert.deepEqual(refs(projected), ['file-remote2']);
  assert.match(JSON.stringify(projected), /a1 音频引用已过期/);
});
