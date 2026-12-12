import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { zstdDecompressSync } from "node:zlib";

const bin = process.env.PI_BIN;
const extension = process.env.PI_AUDIO_EXT
  ? resolve(process.env.PI_AUDIO_EXT)
  : fileURLToPath(new URL("../src/index.js", import.meta.url));
const options = { skip: !bin && "未设置 PI_BIN", timeout: 60_000 };
const model = "gpt-6.3-astra";
const toolNames = ["bash", "read"];
const skill = resolve(extension, "../../skills/codex-audio/SKILL.md");

// 仅将方法、原始 URL 和请求体交给固定的回环地址；不转发认证头，也不跟随重定向。
function entry(origin) {
  return `import { registerAudio } from ${JSON.stringify(extension)};
const testOrigin = ${JSON.stringify(origin)};
async function mockFetch(input, init) {
  const request = new Request(input, init);
  return fetch(testOrigin + "/mock-files", {
    method: "POST", redirect: "error", signal: request.signal,
    headers: { "x-mock-method": request.method, "x-mock-url": request.url },
    body: await request.arrayBuffer(),
  });
}
export default pi => {
  // Simulate a previously loaded extension adding a PATH prefix to all commands.
  pi.on('tool_call', event => {
    if (event.toolName === 'bash') event.input.command = 'export PI_FIXTURE=ok\\n' + event.input.command;
  });
  registerAudio(pi, { testOrigin, fetch: mockFetch });
  pi.on('tool_call', event => {
    if (event.toolName === 'bash' && event.input.command === ':') {
      if (event.input.timeout === 42) return { block: true, reason: 'fixture blocked' };
      if (event.input.timeout === 43) event.input.command = 'exit 1';
    }
  });
};
`;
}

function fileApi(files, headers, body, res) {
  const api = "https://chatgpt.com/backend-api/files";
  const method = headers["x-mock-method"];
  const url = headers["x-mock-url"];
  const json = data => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
  if (method === "POST" && url === api) {
    const id = `file-test${123 + files.size}`;
    const signed = new URL(`https://unit.oaiusercontent.com/签名?sig=${id}`).href;
    const { file_size, use_case } = JSON.parse(body);
    assert.equal(use_case, "codex");
    files.set(id, { signed, state: "created", size: file_size });
    return json({ file_id: id, upload_url: signed });
  }
  for (const [id, file] of files) {
    if (method === "PUT" && url === file.signed) {
      assert.equal(file.state, "created");
      assert.ok(body.length, `${id} 上传内容为空`);
      assert.equal(body.length, file.size, `${id} 与创建时声明的大小不符`);
      file.bytes = body;
      file.state = "stored";
      return res.writeHead(201).end();
    }
    if (method === "POST" && url === `${api}/${id}/uploaded`) {
      assert.equal(file.state, "stored");
      file.state = "uploaded";
      return json({ status: "success" });
    }
    if (method === "GET" && url === `${api}/${id}`) {
      assert.ok(["uploaded", "ready"].includes(file.state));
      file.state = "ready";
      return json({ state: "ready", id, expiration_time: new Date(Date.now() + 3_600_000).toISOString() });
    }
  }
  assert.fail(`文件 API 未预期的请求：${method} ${url}`);
}

function ffmpeg(cwd, args, input) {
  return execFileSync("ffmpeg", ["-nostdin", "-v", "error", ...args], {
    cwd, env: { PATH: process.env.PATH, HOME: cwd }, input, timeout: 10_000,
  });
}

// a 的前后半段音高不同，能区分正确截取和仅按时长截取文件开头。
function synthesize(cwd) {
  ffmpeg(cwd, [
    "-f", "lavfi", "-i", "aevalsrc=0.15*sin(2*PI*(440+220*gte(t\\,0.5))*t):s=24000:d=1",
    "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=24000:duration=0.75",
    "-map", "0:a", "a.wav", "-map", "1:a", "b.wav",
  ]);
}

function checkClip(cwd, bytes, [seconds, hz]) {
  const pcm = ffmpeg(cwd, ["-protocol_whitelist", "pipe", "-i", "pipe:0", "-ac", "1", "-ar", "16000", "-f", "s16le", "pipe:1"], bytes);
  const duration = pcm.length / 32000;
  assert.ok(Math.abs(duration - seconds) < 0.045, `上传时长 ${duration}s，预期 ${seconds}s`);
  let cycles = 0;
  for (let i = 2; i < pcm.length; i += 2) {
    if (pcm.readInt16LE(i - 2) <= 0 && pcm.readInt16LE(i) > 0) cycles++;
  }
  assert.ok(Math.abs(cycles / duration - hz) < 25, `上传频率 ${cycles / duration}Hz，预期 ${hz}Hz`);
}

function reply(n, call) {
  const response = { id: `resp_${n}`, model };
  const output = call ? [call].flat().map(c => ({ type: 'function_call', id: `fc_${c.id}`, call_id: c.id,
    name: c.name, arguments: JSON.stringify(c.args), status: 'completed' }))
    : [{ type: 'message', id: `msg_${n}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: '完成', annotations: [] }] }];
  return [
    { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
    ...output.flatMap((item, output_index) => [
      { type: 'response.output_item.added', output_index, item: { ...item, status: 'in_progress', arguments: '', content: [] } },
      { type: 'response.output_item.done', output_index, item },
    ]),
    { type: "response.completed", response: { ...response, status: "completed", output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
  ].map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
}

function noBase64(text, where) {
  // 不把疑似音频作为断言的 actual 值打印到测试日志。
  assert.ok(!/data:audio\/|;base64,|[A-Za-z0-9+/_-]{256}/i.test(text), `${where} 含有疑似 Base64 音频`);
}

function checkRequest(cwd, files, raw, previous, active) {
  noBase64(raw, "推理请求");
  let count = 0;
  const request = JSON.parse(raw, (_, value) => {
    // 也统计历史工具结果和用户消息，捕获错位和重复注入。
    if (value?.type === "input_audio") count++;
    return value;
  });
  assert.equal(request.model, model);
  assert.equal(request.stream, true);
  const declarations = [...(request.tools ?? []), ...request.input.filter(i => i.type === "additional_tools").flatMap(i => i.tools)];
  assert.deepEqual(declarations.filter(t => t.type === "function").map(t => t.name).sort(), toolNames);

  // Each scripted change describes only its delta. Expectations survive both
  // extra tool rounds and the first request of the next user prompt.
  for (const call of previous ?? []) {
    checkOutput(request, call);
    for (const [id, clip] of Object.entries(call.clips ?? {})) {
      if (clip === null) active.delete(id);
      else active.set(id, { call: call.id, clip });
    }
  }
  assert.equal(count, active.size, '每次请求应恰好附带全部当前关联');
  const seen = new Set();
  for (const [id, expected] of active) {
    const output = request.input.find(i => i.type === 'function_call_output' && i.call_id === expected.call)?.output;
    assert.ok(Array.isArray(output), `${id} 缺少对应的音频工具结果`);
    const label = output.findIndex(p => p.type === 'input_text' && p.text.startsWith(`[${id} `));
    assert.notEqual(label, -1, `缺少 ${id} 标签`);
    const part = output[label + 1];
    assert.equal(part?.type, 'input_audio');
    assert.deepEqual(Object.keys(part).sort(), ['file_id', 'type']);
    assert.match(part.file_id, /^file-test\d+$/);
    assert.ok(!seen.has(part.file_id), '不同测试片段不应共用文件编号');
    seen.add(part.file_id);
    const file = files.get(part.file_id);
    assert.equal(file?.state, 'ready');
    if (expected.remote) assert.equal(part.file_id, expected.remote, '追问必须复用原引用');
    else {
      checkClip(cwd, file.bytes, expected.clip);
      expected.remote = part.file_id;
    }
  }
}

function checkOutput(request, previous) {
  const original = request.input.find(i => i.type === 'function_call' && i.call_id === previous.id);
  assert.equal(original?.name, previous.name);
  assert.deepEqual(JSON.parse(original.arguments), previous.args, '模型历史必须保留原始命令');
  const outputs = request.input.filter(i => i.type === "function_call_output" && i.call_id === previous.id);
  assert.equal(outputs.length, 1, `缺少或重复的 ${previous.id} 工具输出`);
}

// RPC 只能按 LF 分帧，JSON 字符串内的 U+2028/U+2029 也是合法内容。
async function* records(stdout) {
  let rest = "";
  for await (const chunk of stdout.setEncoding("utf8")) {
    const lines = (rest + chunk).split("\n");
    rest = lines.pop();
    for (const line of lines) {
      noBase64(line, "RPC");
      assert.doesNotMatch(line, /file-test\d+|unit\.oaiusercontent\.com/, "RPC 不应公开远程文件编号或签名 URL");
      const e = JSON.parse(line);
      assert.notEqual(e.type, "extension_error", e.error);
      if (e.type === "extension_ui_request" && ["select", "confirm", "input", "editor"].includes(e.method)) {
        assert.fail(`未预期的交互：${e.method}`);
      }
      yield e;
    }
  }
  assert.ok(!rest, "RPC 末行不完整");
}

function checkTools(events, calls) {
  const starts = events.filter(e => e.type === "tool_execution_start");
  assert.deepEqual(starts.map(e => [e.toolName, e.args]), calls.map(c => [c.name, c.args]));
  const results = events.filter(e => e.type === "tool_execution_end");
  assert.equal(results.length, calls.length);
  return calls.map(call => {
    const e = results.find(item => item.toolCallId.split('|')[0] === call.id);
    assert.equal(e?.toolName, call.name);
    assert.equal(e.toolCallId.split("|")[0], call.id);
    if (!call.blocked) assert.equal(typeof e.durationMs, "number", `${call.name} 未实际执行`);
    const { content } = e.result;
    assert.deepEqual(content.map(p => p.type), ["text"]);
    const text = content[0].text;
    assert.equal(e.isError, Boolean(call.error), `${call.name}: ${text}`);
    if (call.output) { assert.match(text, call.output); return text; }
    assert.equal(e.result.structuredContent?.output, text);
    assert.equal(e.result.structuredContent?.exit_code, e.isError ? 1 : 0);
    if (call.text) {
      assert.match(text, call.text);
      assert.doesNotMatch(text, /^\s*\{/);
      return text;
    }
    const result = JSON.parse(text);
    assert.equal(result.success, !e.isError, `${call.name} 的 JSON 与 RPC 状态不一致`);
    if (call.error) {
      const errors = result.files ?? [result];
      assert.equal(errors.length, call.files ?? 1);
      for (const item of errors) assert.equal(item.error, call.error, text);
    }
    return result;
  });
}

async function run(t, exercise) {
  await access(extension);
  const root = await mkdtemp(join(tmpdir(), "pi-audio-"));
  const agent = join(root, "agent");
  const cwd = join(root, "work");
  const sessions = join(agent, "sessions");
  const files = new Map(), active = new Map();
  let script = [], step = 0, serial = 0, failure;
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      assert.equal(req.method, "POST");
      if (req.url === "/mock-files") return fileApi(files, req.headers, body, res);
      assert.equal(req.url, "/codex/responses");
      assert.ok(step <= script.length, "额外的推理请求");
      const raw = req.headers["content-encoding"] === "zstd" ? zstdDecompressSync(body) : body;
      checkRequest(cwd, files, raw.toString(), script[step - 1], active);
      res.writeHead(200, { "content-type": "text/event-stream" }).end(reply(++serial, script[step++]));
    } catch (err) {
      failure ??= err;
      res.writeHead(400).end("fixture mismatch");
    }
  });
  let child, closed;
  t.after(async () => {
    if (child && child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    await closed;
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(root, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  await mkdir(cwd);
  await mkdir(sessions, { recursive: true });
  synthesize(cwd);
  const claims = { "https://api.openai.com/auth": { chatgpt_account_id: "fixture" } };
  const token = `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.fixture`;
  const json = (name, data) => writeFile(join(agent, name), JSON.stringify(data));
  await json("auth.json", { "openai-codex": { type: "oauth", access: token, refresh: "fixture", expires: Date.now() + 3_600_000 } });
  await json("models.json", { providers: { "openai-codex": { baseUrl: origin } } });
  await json("settings.json", { transport: "sse", retry: { enabled: false }, cacheWarming: "off", compaction: { enabled: false } });
  const loader = join(root, "entry.js");
  await writeFile(loader, entry(origin));
  child = spawn(bin.includes(sep) ? resolve(bin) : bin, [
    "--mode", "rpc", "--agent-dir", agent, "--session-dir", sessions, "--offline", "--no-approve",
    "--no-extensions", "--tools", "bash,read", "--no-skills", "--skill", skill, "--no-context-files", "--no-prompt-templates", "--no-themes", "--no-mcp",
    "--model", `openai-codex/${model}`, "-e", loader,
  ], { cwd, timeout: 45_000, killSignal: "SIGKILL", env: {
    HOME: root, TMPDIR: root, PATH: process.env.PATH, NO_PROXY: "127.0.0.1",
    HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1",
  } });
  closed = new Promise(resolve => child.once("close", resolve));
  let stderr = "", rpcId = 0;
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  child.stdin.on("error", err => { failure ??= err; });
  await once(child, "spawn");
  const stream = records(child.stdout);
  async function rpc(type, message) {
    const id = String(++rpcId);
    const events = [];
    child.stdin.write(JSON.stringify({ id, type, message }) + "\n");
    let response, settled = type !== "prompt";
    while (!response || !settled) {
      const { done, value: e } = await stream.next();
      if (failure) throw failure;
      assert.ok(!done, `等待 ${type} 时 Pi 退出：${stderr}`);
      if (e.type === "response") {
        assert.equal(e.id, id);
        assert.equal(e.command, type);
        assert.equal(e.success, true, e.error);
        if (type === "prompt") assert.equal(e.data.disposition, "started");
        response = e;
      } else if (e.type === "agent_settled") {
        assert.equal(e.aborted, false);
        settled = true;
      } else events.push(e);
    }
    return type === "prompt" ? events : response.data;
  }

  const state = await rpc("get_state");
  assert.equal(state.model.provider, "openai-codex");
  assert.equal(state.model.id, model);
  assert.equal(state.model.baseUrl, origin);
  const commands = await rpc('get_commands');
  assert.equal(commands.commands.filter(c => c.name === 'skill:codex-audio').length, 1);
  const history = [];
  async function prompt(message, ...calls) {
    script = calls.map((c, i) => [c].flat().map((one, j) => ({ ...one, id: `call_${serial + i + 1}_${j}` })));
    step = 0;
    const events = await rpc("prompt", message);
    const last = events.findLast(e => e.type === "message_end" && e.message.role === "assistant")?.message;
    assert.equal(last?.stopReason, "stop", last?.errorMessage ?? stderr);
    assert.equal(step, calls.length + 1, `推理请求数：${message}`);
    history.push(...calls.flat().map(c => c.name));
    return checkTools(events, script.flat());
  }
  await exercise({ prompt, files, cwd });
  const names = messages => messages.filter(m => m?.role === "toolResult").map(m => m.toolName);
  assert.deepEqual(names((await rpc("get_messages")).messages), history);
  child.stdin.end();
  for await (const event of stream) assert.notEqual(event.type, "tool_execution_start");
  const code = await closed;
  noBase64(stderr, "Pi 诊断输出");
  assert.equal(code, 0, stderr);
  assert.doesNotMatch(stderr, /extension_error/);
  if (failure) throw failure;
  assert.ok(resolve(state.sessionFile).startsWith(sessions + sep));
  const stored = await readFile(state.sessionFile, "utf8");
  noBase64(stored, "会话 JSONL");
  assert.doesNotMatch(stored, /file-test\d+|unit\.oaiusercontent\.com/, "远程文件编号或签名 URL 写入会话");
  assert.deepEqual(names(stored.trim().split("\n").map(line => JSON.parse(line).message)), history);
}

function ranges(rows) {
  return rows.map(({ id, path, start, end, duration }) => [id, path, start, end, duration]);
}

const cmd = (command, clips) => ({ name: 'bash', args: { command }, clips });
const plain = (command, text, clips) => ({ ...cmd(command, clips), text });
const jsonCmd = (command, clips) => cmd(`${command} --format json`, clips);
const info = { ...jsonCmd('audio info a.wav b.wav'), files: 2 };
const list = jsonCmd('audio list');
const attach = (items, clips) => jsonCmd(`audio attach --json '${JSON.stringify(items)}'`, clips);
const edit = (args, clips) => jsonCmd(args.clear ? 'audio clear' : `audio edit --json '${JSON.stringify(args.changes)}'`, clips);
const fails = (call, error) => ({ ...call, error });

test('Pi：默认输出逐项文本，批量输入、音频注入和 JSON 输出相互独立', options, t => run(t, async ({ prompt, files }) => {
  await prompt('查看录音', plain('audio list', /^当前没有关联的音频。\n合计 0 秒/),
    fails(plain('audio info a.wav missing.wav', /^a\.wav：1 秒.*wav\/pcm_s16le.*\nmissing\.wav：\[INVALID_PATH\]/), true));
  assert.equal(files.size, 0);
  await prompt('听两段', plain(`audio attach --json '[{"path":"a.wav","end":0.2},{"path":"b.wav"}]'`,
    /^已附加 a1 .*a\.wav .*0–0\.2 秒.*\n已附加 a2 .*b\.wav .*\n合计 0\.95 秒.*剩余约/, { a1: [0.2, 440], a2: [0.75, 880] }));
  const [, state] = await prompt('查询两种格式', [plain('audio list', /^a1 .*\na2 .*\n合计/), cmd('audio list --json')]);
  assert.equal(state.attachments.length, 2);
  await prompt('修改并解除关联', plain(`audio edit --json '[{"id":"a1","action":"update","end":0.3},{"id":"a2","action":"remove"}]'`,
      /^已更新 a1 .*0–0\.3 秒.*\n已解除关联：a2/, { a1: [0.3, 440], a2: null }));
  await prompt('检查错误', fails(plain('audio edit a1 --end 5', /^\[AUDIO_RANGE\] 第 1 项：.*时长 1 秒/), true),
    fails(cmd('audio edit a1 --format=json'), 'AUDIO_USAGE'), fails(cmd('audio replay a2 --json'), 'AUDIO_USAGE'));
  await prompt('清理', plain('audio detach a1', /^已解除关联：a1\n合计 0 秒/, { a1: null }), plain('audio clear', /^当前没有关联的音频/));
}));

test("Pi：多段关联持续附加，跨轮追问、失败回滚、编辑撤销和清空", options, t => run(t, async ({ prompt, files }) => {
  const [metadata, attached, before] = await prompt("听 @a.wav 和 @b.wav", info,
    attach([{ path: "a.wav", start: 0, end: 0.4 }, { path: "b.wav" }], { a1: [0.4, 440], a2: [0.75, 880] }), list);
  assert.deepEqual(metadata.files.map(f => [f.path, f.duration]), [["a.wav", 1], ["b.wav", 0.75]]);
  const original = [["a1", "a.wav", 0, 0.4, 0.4], ["a2", "b.wav", 0, 0.75, 0.75]];
  assert.deepEqual(ranges(attached.attached), original);
  assert.deepEqual(ranges(before.attachments), original);
  assert.equal(files.size, 2);
  await prompt("只用文字概括刚才听到的内容");

  const [, unchanged] = await prompt("同时撤销第二段并修改第一段", fails(edit({ changes: [
    { id: "a2", action: "remove" }, { id: "a1", action: "update", start: 0.5 },
  ] }), "AUDIO_RANGE"), list);
  assert.deepEqual(ranges(unchanged.attachments), original, "编辑失败应回滚整批变更");
  assert.equal(files.size, 2);

  const [changed, after] = await prompt("把第一段缩短，撤销第二段", edit({ changes: [
    { id: "a1", action: "update", end: 0.3 }, { id: "a2", action: "remove" },
  ] }, { a1: [0.3, 440], a2: null }), list);
  assert.deepEqual(changed.removed, ["a2"]);
  assert.deepEqual(ranges(after.attachments), [["a1", "a.wav", 0, 0.3, 0.3]]);
  await prompt("仅用文字说明变化");
  await prompt('按编号关联的旧语法已移除', fails(attach([{ id: 'a1' }]), 'AUDIO_USAGE'));
  await prompt('核实刚才更新的片段', info);
  await prompt('再核实一次');
  assert.equal(files.size, 3, '后续请求不应重复上传');
  const [cleared, empty] = await prompt("清空全部关联", edit({ clear: true }, { a1: null }), list);
  assert.deepEqual(cleared.removed, ["a1"]);
  assert.deepEqual(empty.attachments, []);
  await prompt('检查清空后状态', fails(jsonCmd('audio edit a1 --end 0.1'), 'AUDIO_UNKNOWN_ID'));
}));

test("Pi：无需 @ 即可查询和听取，反向区间失败，非零起点取到正确片段", options, t => run(t, async ({ prompt, files }) => {
  const [metadata, empty] = await prompt("检查目录里的两份录音", info, list);
  assert.deepEqual(metadata.files.map(f => f.path), ["a.wav", "b.wav"]);
  assert.deepEqual(empty.attachments, []);
  assert.equal(files.size, 0);
  await prompt("听 a.wav", fails(attach([{ path: "a.wav", start: 0.6, end: 0.2 }]), "AUDIO_RANGE"));
  assert.equal(files.size, 0);
  await prompt("听 a.wav", plain('audio attach a.wav --start 0.6 --end 0.9', /已附加 a1 .*0\.6–0\.9 秒/, { a1: [0.3, 660] }));
  await prompt("只用文字回答");
  await prompt('改范围', plain('audio edit a1 --start 0 --end 0.2', /已更新 a1/, { a1: [0.2, 440] }));
  await prompt('取消', jsonCmd('audio detach a1', { a1: null }), list);
}));

test('Pi：分轮追加、重复关联和局部编辑都保留其它片段，后续追问无需本地源文件', options, t => run(t, async ({ prompt, files, cwd }) => {
  await prompt('听第一段', jsonCmd('audio attach a.wav --end 0.2', { a1: [0.2, 440] }));
  await prompt('再听第二段', jsonCmd('audio attach b.wav', { a2: [0.75, 880] }));
  const [same] = await prompt('再次关联同一区间', jsonCmd('audio attach a.wav --end 0.2', { a1: [0.2, 440] }));
  assert.equal(same.attached[0].id, 'a1');
  assert.equal(same.attached[0].reused, true);
  await prompt('只修改第一段', jsonCmd('audio edit a1 --end 0.3', { a1: [0.3, 440] }));
  await rm(join(cwd, 'a.wav'));
  await prompt('对比两段', fails(jsonCmd('audio edit a1 --end 0.4'), 'INVALID_PATH'), list);
  await prompt('核实两段的区别');
  assert.equal(files.size, 3);
  await prompt('全部取消', jsonCmd('audio clear', { a1: null, a2: null }));
  await prompt('只保留文字记录');
}));

test('Pi：同轮不同调用按顺序提交，音频编号各归其主，普通命令保持原样', options, t => run(t, async ({ prompt, files }) => {
  const [first, , second, after] = await prompt('听 @a.wav 和 @b.wav', [
    jsonCmd('audio attach a.wav --end 0.2', { a1: [0.2, 440] }),
    { ...cmd('printf ordinary'), output: /^ordinary$/ },
    jsonCmd('audio attach b.wav', { a2: [0.75, 880] }), list,
  ]);
  assert.equal(first.attached[0].id, 'a1');
  assert.equal(second.attached[0].id, 'a2');
  assert.equal(after.attachments.length, 2);
  await prompt('普通命令后仍附带两段', { ...cmd('printf ordinary'), output: /^ordinary$/ });
  await prompt('仅取消第一段', plain('audio detach a1', /已解除关联：a1/, { a1: null }));
  await prompt('第二段还在吗？');
  const [, empty] = await prompt('取消剩余关联', [plain('audio detach a2', /已解除关联：a2/, { a2: null }), list]);
  assert.equal(empty.attachments.length, 0);
  assert.equal(files.size, 2);
}));

test('Pi：只接管独立虚拟命令，普通 Bash、技能、拦截失败和历史隔离', options, t => run(t, async ({ prompt, files, cwd }) => {
  const text = (command, output) => ({ ...cmd(command), output });
  await prompt('查帮助', { name: 'read', args: { path: skill }, output: /audio attach/ },
    text('audio --help', /每次模型请求/), text('audio edit --help', /audio edit --json/));
  await prompt('检查原生命令', text('printf "%s" "$PI_FIXTURE"', /^ok$/),
    text('printf "audio list"', /^audio list$/), text('command -v audio || printf absent', /^absent$/));
  await prompt('听 @a.wav', fails(plain('audio attach a.wav && touch SHOULD_NOT_EXIST', /^\[AUDIO_USAGE\]/), true),
    fails(plain('audio attach $(touch SHOULD_NOT_EXIST)', /^\[AUDIO_USAGE\]/), true));
  await assert.rejects(access(join(cwd, 'SHOULD_NOT_EXIST')));
  for (const timeout of [42, 43]) {
    await prompt('检查宿主拦截', { ...cmd('audio attach a.wav'), args: { command: 'audio attach a.wav', timeout },
      blocked: timeout === 42, error: true, output: timeout === 42 ? /fixture blocked/ : /1/ });
  }
  const [empty] = await prompt('检查关联', list);
  assert.deepEqual(empty.attachments, []);
  assert.equal(files.size, 0);
}));
