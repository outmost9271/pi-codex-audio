import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { FileCache, FileService, identity, supports, MODEL, failure } from '../src/storage.js';

const base = 'https://chatgpt.com/backend-api';
const model = { id: MODEL, provider: 'openai-codex', api: 'openai-codex-responses', baseUrl: base };
const auth = { key: 'a'.repeat(64), account: 'test-workspace', token: 'fixture-token' };
const bytes = Buffer.from('synthetic-audio');
const clip = { ext: 'wav', bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });
const signed = 'https://unit.oaiusercontent.com/123?sig=temporary';
const expiry = Date.now() + 1200000;
const fileID = 'file-test123';
const ready = { id: fileID, state: 'ready', size: bytes.length, use_case: 'codex', expiration_time: new Date(expiry).toISOString() };

async function dir(t) {
  const root = await mkdtemp(join(tmpdir(), 'pi-audio-unit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('严格限制官方供应商、目标、模型及 OAuth 身份，账户分区不含明文', async () => {
  for (const overrides of [{ id: 'other' }, { provider: 'openai' }, { api: 'openai-responses' },
    { baseUrl: base + '.invalid' }, { baseUrl: base.replace('chatgpt.com', 'chatgpt.com.evil.test') },
    { baseUrl: 'http://127.0.0.1:7400' }, { baseUrl: 'http://chatgpt.com/backend-api' }]) {
    assert.equal(supports({ ...model, ...overrides }), false);
  }
  const make = (sub, account, source = 'OAuth', baseUrl = base) => {
    const claims = { sub, 'https://api.openai.com/auth': { chatgpt_account_id: account } };
    const apiKey = `e30.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.fixture`;
    return identity({ model, modelRegistry: { getProviderAuth: async () => ({ source, auth: { apiKey, baseUrl } }) } });
  };
  const first = await make('alice', 'one');
  assert.match(first.key, /^[0-9a-f]{64}$/);
  assert.notEqual((await make('bob', 'one')).key, first.key);
  assert.notEqual((await make('alice', 'two')).key, first.key);
  await assert.rejects(make('alice', 'one', 'apiKey'), { code: 'CODEX_LOGIN_REQUIRED' });
  await assert.rejects(make('alice', 'one', 'OAuth', 'https://example.org'), { code: 'CODEX_LOGIN_REQUIRED' });
});

test('上传仅 PUT 含音频字节、无凭证，所有步骤拒绝跳转，确认重试不重复上传', async t => {
  const root = await dir(t);
  const steps = [];
  let pending = true;
  const remote = new FileService(auth, async (url, init) => {
    steps.push(init.method);
    assert.equal(init.redirect, 'error');
    assert.equal(init.signal.aborted, false);
    if (url === signed) {
      assert.equal(init.method, 'PUT');
      assert.deepEqual(init.body, bytes);
      assert.equal(init.headers['x-ms-blob-type'], 'BlockBlob');
      assert.ok(!JSON.stringify(init.headers).includes('fixture-token'));
      assert.ok(!JSON.stringify(init.headers).includes('test-workspace'));
      return new Response(null, { status: 201 });
    }
    assert.equal(init.headers.authorization, 'Bearer fixture-token');
    assert.equal(init.headers['chatgpt-account-id'], 'test-workspace');
    if (url === base + '/files') {
      const body = JSON.parse(init.body);
      assert.equal(body.use_case, 'codex'); assert.equal(body.file_size, bytes.length);
      assert.match(body.file_name, /^clip-[a-f0-9-]{36}\.wav$/);
      return json({ file_id: fileID, upload_url: signed });
    }
    if (url.endsWith('/uploaded')) {
      if (pending) { pending = false; return json({ status: 'retry' }); }
      return json({ status: 'success', file_size_bytes: bytes.length });
    }
    assert.equal(url, base + '/files/' + fileID);
    return json(ready);
  });
  const cache = new FileCache(root, remote);
  assert.equal((await cache.get(clip)).reused, false);
  const hit = await new FileCache(root, remote).get(clip);
  assert.deepEqual(hit, { id: fileID, reused: true, expires: expiry });
  assert.deepEqual(steps, ['POST', 'PUT', 'POST', 'POST', 'GET', 'GET']);
  const file = join(cache.dir, clip.sha256 + '.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.equal((await stat(cache.dir)).mode & 0o777, 0o700);
  const stored = JSON.parse(await readFile(file, 'utf8'));
  assert.deepEqual(stored, { id: fileID, until: expiry - 60_000 });
});

test('存储地址、认证头注入、异常 ID 或不合格成品在发送音频前拦截', async () => {
  for (const bad of [{ upload_url: 'http://unit.oaiusercontent.com/blob' }, { upload_url: 'https://example.com/blob' },
    { upload_url: 'https://unit.oaiusercontent.com@evil.invalid/' }, { upload_url: signed.replace('unit.', 'x:y@unit.') },
    { upload_headers: { Authorization: 'bad' } }, { upload_headers: { 'x-ms-mock': 'x\ry' } }, { file_id: '../invalid' }]) {
    let count = 0;
    const provider = new FileService(auth, async () => {
      count++; return json({ file_id: fileID, upload_url: signed, ...bad });
    });
    await assert.rejects(provider.upload(clip), e => /^(STORAGE_|FILE_ID)/.test(e.code));
    await assert.rejects(provider.upload({ ...clip, ext: 'exe' }), { code: 'FILE_FORMAT' });
    assert.equal(count, 1);
  }
});

test('损坏响应、HTTP 错误、临时网络异常不会泄漏地址、账户和后端错误正文', async () => {
  const secret = 'signed-url-sensitive';
  for (const fail of [() => json({ message: secret }, 401), () => new Response(secret),
    () => new Response('x'.repeat(300000)), () => { throw Error(secret); }]) {
    const provider = new FileService(auth, fail);
    await assert.rejects(provider.metadata(fileID), e => {
      assert.match(e.code, /^FILE_/); assert.ok(!String(e).includes(secret)); return true;
    });
  }
});

test('远端过期、未知编号与暂时不可用分开处理', async () => {
  for (const value of [{ ...ready, state: 'expired' }, { ...ready, expiration_time: new Date(0).toISOString() }, null]) {
    const service = new FileService(auth, () => json(value, value ? 200 : 404));
    assert.equal(await service.metadata(fileID), null);
  }
  const service = new FileService(auth, () => json({ ...ready, state: 'processing' }));
  await assert.rejects(service.metadata(fileID), { code: 'FILE_NOT_READY' });
});

test('共享索引串行上传，临时查询错误不盲目重传，确实失效才重新上传', async t => {
  const root = await dir(t);
  let uploads = 0, checks = 0;
  const service = { auth, upload: async () => { uploads++; return fileID; }, metadata: async () => {
    checks++;
    if (checks === 1) throw failure('FILE_HTTP', '暂时异常');
    if (checks === 5) return null;
    return { expires: expiry };
  } };
  const cache = new FileCache(root, service);
  await assert.rejects(cache.get(clip), { code: 'FILE_HTTP' });
  await Promise.all([cache.get(clip), new FileCache(root, service).get(clip), cache.get(clip)]);
  assert.equal(uploads, 1);
  await cache.get(clip);
  assert.equal(uploads, 2);
  const filename = clip.sha256 + '.json';
  await writeFile(join(cache.dir, filename), JSON.stringify({ id: fileID, until: Date.now() - 10 }));
  await cache.prune(); assert.deepEqual(await readdir(cache.dir), []);
  await Promise.all([cache.get(clip), new FileCache(root, service).get(clip)]);
  assert.equal(uploads, 3);
});

test('并发等待可取消、失败不留锁、不同账户不复用同一编号', async t => {
  const root = await dir(t);
  let uploads = 0;
  const service = { auth, upload: async () => { uploads++; return fileID; }, metadata: async () => ({ expires: expiry }) };
  const cache = new FileCache(root, service);
  await assert.rejects(cache.get(clip, AbortSignal.abort()), { name: 'AbortError' });
  await cache.get(clip);
  await new FileCache(root, { ...service, auth: { key: 'b'.repeat(64) } }).get(clip);
  assert.equal(uploads, 2);
  assert.deepEqual(await readdir(cache.dir), [clip.sha256 + '.json']);
});
