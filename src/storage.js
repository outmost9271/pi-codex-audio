import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const BASE = 'https://chatgpt.com/backend-api';
const ID = /^file[-_][A-Za-z0-9_-]{4,150}$/;
const HASH = /^[a-f0-9]{64}$/;
const DAY = 86_400_000;
const MAX_BODY = 256 * 1024;
export const MODEL = 'gpt-6.3-astra';

export function failure(code, message, extra = {}) {
  return Object.assign(new Error(message), { code, extra });
}

// Never derive the upload API host from models.json. The loopback override exists
// only for an injected mock transport, not via an environment variable or config.
export function supports(model, mock) {
  if (model?.provider !== 'openai-codex' || model.api !== 'openai-codex-responses' || model.id !== MODEL) return false;
  const url = model.baseUrl?.replace(/\/+$/, '');
  return [BASE, BASE + '/codex', BASE + '/codex/responses'].includes(url) ||
    Boolean(mock?.fetch && /^http:\/\/127\.0\.0\.1:\d+$/.test(mock.testOrigin) && url === mock.testOrigin);
}

export async function identity(ctx, mock) {
  if (!supports(ctx.model, mock)) throw failure('UNSUPPORTED_MODEL', '请使用官方 openai-codex/gpt-6.3-astra。');
  try {
    const value = await ctx.modelRegistry.getProviderAuth('openai-codex');
    const token = value?.auth?.apiKey;
    if (value?.source !== 'OAuth' || typeof token !== 'string' || !/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw Error();
    if (value.auth.baseUrl && !supports({ ...ctx.model, baseUrl: value.auth.baseUrl }, mock)) throw Error();
    const claims = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
    const info = claims['https://api.openai.com/auth'];
    const account = Object.entries(value.auth.headers ?? {}).find(([k]) => k.toLowerCase() === 'chatgpt-account-id')?.[1]
      ?? info?.chatgpt_account_id;
    if (typeof account !== 'string' || !/^[\w-]{1,128}$/.test(account)) throw Error();
    const user = claims.sub ?? info?.chatgpt_user_id ?? info?.user_id ?? account;
    const key = createHash('sha256').update(JSON.stringify([account, user])).digest('hex');
    return { key, account, token };
  } catch {
    throw failure('CODEX_LOGIN_REQUIRED', '请使用 Pi 的 /login openai-codex 登录官方订阅。');
  }
}

async function responseJSON(res) {
  const reader = res.body?.getReader();
  if (!reader) throw failure('FILE_RESPONSE', '文件服务返回空响应。');
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if ((size += value.byteLength) > MAX_BODY) throw failure('FILE_RESPONSE', '文件服务响应过长。');
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString());
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function storageURL(value) {
  let url;
  try { url = new URL(value); } catch { /* invalid */ }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
    !/^[\w.-]+\.(?:oaiusercontent\.com|blob\.core\.windows\.net)$/.test(url.hostname)) {
    throw failure('STORAGE_ORIGIN', '文件服务返回的存储地址不受支持。');
  }
  return url.href;
}

export class FileService {
  constructor(auth, fetcher = globalThis.fetch, proxy) {
    this.auth = auth;
    this.fetcher = fetcher;
    this.proxy = proxy;
  }

  async request(step, url, { method, body, headers, signal, missing = false }) {
    const blob = method === 'PUT';
    const timeout = AbortSignal.timeout(blob ? 180_000 : 30_000);
    try {
      const res = await this.fetcher(url, {
        method, redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        ...(this.proxy ? { proxy: this.proxy } : {}),
        // Never forward login headers to the signed object storage URL.
        headers: blob ? headers : {
          authorization: `Bearer ${this.auth.token}`, 'chatgpt-account-id': this.auth.account,
          originator: 'pi', 'content-type': 'application/json', accept: 'application/json',
        },
        body: blob ? body : body && JSON.stringify(body),
      });
      if (!res.ok || blob) {
        await res.body?.cancel().catch(() => {});
        if (missing && res.status === 404) return null;
        if (!res.ok) throw failure('FILE_HTTP', `${step}失败，HTTP ${res.status}。`, { status: res.status, step });
        return;
      }
      return await responseJSON(res);
    } catch (err) {
      signal?.throwIfAborted();
      if (err?.extra) throw err;
      throw failure('FILE_NETWORK', `${step}${timeout.aborted ? '超时' : '网络或响应异常'}。`, { step });
    }
  }

  async metadata(id, signal) {
    if (!ID.test(id)) throw failure('FILE_ID', '无效的文件编号。');
    const meta = await this.request('查询音频', `${BASE}/files/${id}`, { method: 'GET', signal, missing: true });
    if (!meta) return null;
    if (meta.id !== id || (meta.use_case && meta.use_case !== 'codex')) throw failure('FILE_METADATA', '文件元数据不匹配。');
    const expires = Date.parse(meta.expiration_time);
    if (['expired', 'deleted'].includes(meta.state) || expires <= Date.now() + 60_000) return null;
    if (meta.state !== 'ready') throw failure('FILE_NOT_READY', '上游文件尚未就绪，请稍后重试。');
    return { id, expires: Number.isFinite(expires) ? expires : null, size: meta.size };
  }

  async upload({ bytes, ext }, signal) {
    if (!['wav', 'mp3', 'm4a', 'ogg', 'webm'].includes(ext) || !bytes.length || bytes.length > 100 * 1024 ** 2) {
      throw failure('FILE_FORMAT', '请使用受支持的编码，单段文件不超过 100 MiB。');
    }
    const created = await this.request('创建音频', `${BASE}/files`, {
      method: 'POST', signal, body: { file_name: `clip-${randomUUID()}.${ext}`, file_size: bytes.length, use_case: 'codex' },
    });
    const id = created?.file_id;
    if (typeof id !== 'string' || !ID.test(id)) throw failure('FILE_ID', '创建音频后未得到有效文件编号。');
    const headers = { 'x-ms-blob-type': 'BlockBlob', 'x-ms-client-request-id': randomUUID() };
    for (const [name, value] of Object.entries(created.upload_headers ?? {})) {
      if (!/^(x-ms-[\w-]+|content-type)$/i.test(name) || typeof value !== 'string' || /[\r\n]/.test(value)) {
        throw failure('STORAGE_HEADER', '存储服务要求不支持的请求头。');
      }
      headers[name.toLowerCase()] = value;
    }
    await this.request('上传音频', storageURL(created.upload_url), { method: 'PUT', headers, body: bytes, signal });
    for (let n = 0; n < 8; n++) {
      const result = await this.request('确认音频', `${BASE}/files/${id}/uploaded`, { method: 'POST', body: {}, signal });
      if (result?.status === 'success') {
        if (result.file_size_bytes != null && result.file_size_bytes !== bytes.length) {
          throw failure('FILE_METADATA', '上传后文件大小不匹配。');
        }
        return id;
      }
      if (result?.status !== 'retry') break;
      await sleep(300 * (n + 1), undefined, { signal });
    }
    throw failure('UPLOAD_UNCONFIRMED', '文件未确认上传成功，请稍后重试。');
  }
}

// Private, account-scoped, content-addressed index. No file paths, download URLs,
// OAuth data or recordings are persisted. Active bindings live elsewhere.
export class FileCache {
  constructor(root, service) {
    if (!HASH.test(service.auth.key)) throw failure('CACHE_SCOPE', '缺少有效缓存分区。');
    this.dir = join(root, 'cache-v1', service.auth.key);
    this.service = service;
  }

  async prune() {
    const now = Date.now();
    const names = await readdir(this.dir).catch(() => []);
    for (const name of names) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const path = join(this.dir, name);
      try {
        const entry = JSON.parse(await readFile(path, 'utf8'));
        if (!(entry.until > now)) await rm(path, { force: true });
      } catch { /* a concurrent writer may be replacing this file */ }
    }
  }

  async get(clip, signal) {
    if (!HASH.test(clip.sha256)) throw failure('CLIP_DIGEST', '缺少片段校验值。');
    const path = join(this.dir, clip.sha256 + '.json');
    const lock = path + '.lock';
    await mkdir(this.dir, { mode: 0o700, recursive: true });
    for (let n = 0; ; n++) {
      signal?.throwIfAborted();
      try { await mkdir(lock, { mode: 0o700 }); break; }
      catch (e) {
        if (e.code !== 'EEXIST') throw failure('CACHE_LOCK', '无法创建上传锁。');
        const info = await stat(lock).catch(() => null);
        if (info && info.mtimeMs < Date.now() - 900_000) await rm(lock, { recursive: true, force: true });
        if (n >= 600) throw failure('CACHE_BUSY', '同一片段正在上传，请稍后重试。');
        await sleep(200, undefined, { signal });
      }
    }
    try {
      let hit;
      try { hit = JSON.parse(await readFile(path, 'utf8')); } catch { /* miss */ }
      if (hit?.until > Date.now() && typeof hit.id === 'string' && ID.test(hit.id)) {
        const meta = await this.service.metadata(hit.id, signal);
        if (meta && (meta.size == null || meta.size === clip.bytes.length)) return { id: hit.id, reused: true, expires: meta.expires };
      }
      const id = await this.service.upload(clip, signal);
      // Save before the lookup: a transient metadata failure must not cause a duplicate upload.
      const save = async until => {
        const tmp = path + '.' + randomUUID();
        try {
          await writeFile(tmp, JSON.stringify({ id, until }), { mode: 0o600, flag: 'wx' });
          await rename(tmp, path);
        } finally { await rm(tmp, { force: true }).catch(() => {}); }
      };
      await save(Date.now() + DAY);
      const meta = await this.service.metadata(id, signal);
      if (!meta || (meta.size != null && meta.size !== clip.bytes.length)) {
        throw failure('FILE_NOT_READY', '新文件尚不可用或大小不符。');
      }
      if (meta.expires) await save(meta.expires - 60_000);
      return { id, reused: false, expires: meta.expires };
    } finally { await rm(lock, { recursive: true, force: true }); }
  }
}
