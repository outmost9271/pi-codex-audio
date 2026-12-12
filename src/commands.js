import { failure } from './storage.js';

// This is a literal command language, not a shell interpreter. In particular,
// never evaluate model output, source a file or shell out to parse arguments.
const usage = new Map([
  ['info', 'audio info FILE [FILE ...]  查看本地信息，不上传'],
  ['attach', 'audio attach FILE [FILE ...] [--start SEC] [--end SEC]\naudio attach --json \'[{"path":"会议.wav","start":0,"end":60},{"id":"a1"}]\''],
  ['list', 'audio list  查看本会话所有关联和剩余预算'],
  ['edit', 'audio edit ID [--start SEC] [--end SEC]\naudio edit --json \'[{"id":"a1","action":"update","end":15},{"id":"a2","action":"remove"}]\''],
  ['detach', 'audio detach ID [ID ...]  批量取消关联'],
  ['replay', 'audio replay ID [ID ...]  重听已关联片段'],
  ['clear', 'audio clear  清空关联，不删除文件'],
]);

export function isAudioCommand(text) {
  return typeof text === 'string' && /^\s*audio(?=$|[\s;|&<>()`])/.test(text);
}

function invalid(message, index) {
  throw failure('AUDIO_USAGE', `${message} 请用 audio --help 查看用法。`, index == null ? {} : { item_index: index });
}

function words(text) {
  if (text.length > 128 * 1024 || text.includes('\0')) invalid('命令过长或含有空字符。');
  const result = [];
  let quote = '', token = '', started = false;
  text = text.trim();
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote && c === quote) { quote = ''; continue; }
    if (!quote && (c === ' ' || c === '\t')) {
      if (started) result.push(token);
      token = ''; started = false; continue;
    }
    started = true;
    if (!quote && (c === '"' || c === "'")) { quote = c; continue; }
    if (quote !== "'" && c === '\\') {
      const next = text[++i];
      if (!next || /[\r\n]/.test(next)) invalid('转义不完整。');
      if (quote && !'"\\$`'.includes(next)) token += '\\';
      token += next;
      continue;
    }
    if ((!quote && /[\r\n;|&<>()*?\[\]{}#]/.test(c)) || (quote !== "'" && /[$`]/.test(c))) {
      invalid('仅支持一条独立命令，不支持管道、重定向、通配或变量展开。特殊路径或 JSON 请用单引号。');
    }
    token += c;
  }
  if (quote) invalid('引号不匹配。');
  if (started) result.push(token);
  return result;
}

function batch(items) {
  if (!Array.isArray(items) || items.length < 1 || items.length > 128) invalid('需要 1–128 项。');
  return items;
}
function path(value, index) {
  if (typeof value !== 'string' || !value.length || value.length > 4096 || /[\x00-\x1f]/.test(value)) invalid('无效文件名。', index);
  return value;
}
function id(value, index) {
  if (typeof value !== 'string' || !/^a[1-9]\d{0,11}$/.test(value)) invalid('需要 audio list 中的编号，例如 a1。', index);
  return value;
}
function item(row, index, edit) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) invalid('每一项都应是对象。', index);
  const range = {};
  for (const field of ['start', 'end']) {
    if (!Object.hasOwn(row, field)) continue;
    if (!Number.isFinite(row[field]) || (field === 'end' && row.end < 0)) invalid('时间应为有限秒数，结束时间非负。', index);
    range[field] = row[field];
  }
  const hasRange = Object.keys(range).length > 0;
  if (edit) {
    if (Object.keys(row).some(k => !['id', 'action', 'start', 'end'].includes(k))) invalid('编辑含有多余字段。', index);
    if (!(row.action === 'update' && hasRange) && !(row.action === 'remove' && !hasRange)) {
      invalid('update 至少需要一个时间参数；remove 只接受编号。', index);
    }
    return { id: id(row.id, index), action: row.action, ...range };
  }
  if (Object.hasOwn(row, 'id') && Object.keys(row).length === 1) return { id: id(row.id, index) };
  if (Object.keys(row).some(k => !['path', 'start', 'end'].includes(k))) invalid('使用 path 和可选时间，或仅使用 id 重听。', index);
  return { path: path(row.path, index), ...range };
}

function rows(argv, edit) {
  if (argv[0] === '--json') {
    if (argv.length !== 2) invalid('--json 只接受一个数组参数。');
    let parsed;
    try { parsed = JSON.parse(argv[1]); } catch { invalid('JSON 格式错误。'); }
    return batch(parsed).map((row, index) => item(row, index, edit));
  }
  const args = [], range = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') { args.push(...argv.slice(i + 1)); break; }
    if (!arg.startsWith('-')) { args.push(arg); continue; }
    const match = /^--(start|end)(?:=(.*))?$/.exec(arg);
    if (!match || Object.hasOwn(range, match[1])) invalid('未知或重复的时间选项。');
    const value = match[2] ?? argv[++i];
    if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)) invalid('时间参数必须以秒表示。');
    range[match[1]] = Number(value);
  }
  if (edit && args.length !== 1) invalid('单次编辑请指定一个编号，批量编辑请使用 --json。');
  return batch(args).map((arg, index) => item(edit ? { id: arg, action: 'update', ...range } : { path: arg, ...range }, index, edit));
}

const outputHelp = '默认输出文本。用 --format json 或在末尾加 --json 输出 JSON；--json 后接数组仍表示批量输入。';

function takeFormat(argv) {
  let format;
  for (let i = 0; i < argv.length && argv[i] !== '--';) {
    const arg = argv[i];
    // A bare trailing --json is distinct from --json '<batch>' in attach/edit.
    const shorthand = arg === '--json' && i === argv.length - 1;
    if (!shorthand && arg !== '--format' && !arg.startsWith('--format=')) { i++; continue; }
    if (format) invalid('输出格式只能指定一次。');
    format = shorthand ? 'json' : arg === '--format' ? argv[i + 1] : arg.slice('--format='.length);
    if (format !== 'text' && format !== 'json') invalid('输出格式应为 text 或 json。');
    argv.splice(i, arg === '--format' ? 2 : 1);
  }
  return format ?? 'text';
}

export function parseCommand(command) {
  const [program, action, ...argv] = words(command);
  if (program !== 'audio') invalid('不是 audio 命令。');
  const format = takeFormat(argv);
  try {
    return { ...parseAction(action, argv), format };
  } catch (err) {
    // A valid output option also applies to argument errors.
    err.format = format;
    throw err;
  }
}

function parseAction(action, argv) {
  if (!action || (['--help', '-h', 'help'].includes(action) && !argv.length)) {
    return { help: [...usage.values()].join('\n') + '\n时间单位为秒。负起点从文件末尾计算。\n' + outputHelp };
  }
  if (!usage.has(action)) invalid('未知子命令。');
  if (argv.length === 1 && ['--help', '-h'].includes(argv[0])) return { help: usage.get(action) + '\n' + outputHelp };
  if (['list', 'clear'].includes(action) && argv.length) invalid('该子命令不接受参数。');
  switch (action) {
    case 'list': return { name: 'list', args: {} };
    case 'clear': return { name: 'edit', args: { clear: true } };
    case 'info': {
      const args = argv[0] === '--' ? argv.slice(1) : argv;
      if (args === argv && args.some(a => a.startsWith('-'))) invalid('文件名以减号开头时请在文件列表前使用 --。');
      return { name: 'info', args: { files: batch(args).map(path) } };
    }
    case 'attach': return { name: 'attach', args: { items: rows(argv, false) } };
    case 'edit': return { name: 'edit', args: { changes: rows(argv, true) } };
    case 'replay': return { name: 'attach', args: { items: batch(argv).map((arg, i) => ({ id: id(arg, i) })) } };
    case 'detach': return { name: 'edit', args: { changes: batch(argv).map((arg, i) => ({ id: id(arg, i), action: 'remove' })) } };
  }
}
