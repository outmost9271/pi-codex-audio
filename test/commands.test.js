import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCommand, isAudioCommand } from '../src/commands.js';

const args = cmd => parseCommand(cmd).args;
const invalid = cmd => assert.throws(() => parseCommand(cmd), { code: 'AUDIO_USAGE' }, cmd);

test('仅识别单独位于命令开头的 audio，不抢占其它程序、输出和路径', () => {
  for (const cmd of ['audio', '  audio list ', 'audio --help', 'audio; echo hi', 'audio\nls', 'audio|cat', 'audio>file']) {
    assert.ok(isAudioCommand(cmd), cmd);
  }
  for (const cmd of ['echo audio', 'audioctl', 'audio-tool', 'audio.sh', '/usr/bin/audio', './audio list',
    'pi-audio list', 'printf "audio list"', 'cd /tmp && audio info a.wav', 'command -v audio', null]) {
    assert.ok(!isAudioCommand(cmd), cmd);
  }
});

test('帮助覆盖全部子命令；列表、清空不接收额外参数', () => {
  assert.doesNotMatch(parseCommand('audio --help').help, /replay/);
  assert.match(parseCommand('audio attach --help').help, /每次模型请求/);
  for (const action of ['info', 'attach', 'list', 'edit', 'detach', 'clear']) {
    const match = new RegExp('audio ' + action);
    assert.match(parseCommand('audio --help').help, match);
    assert.match(parseCommand(`audio ${action} --help`).help, match);
  }
  assert.deepEqual(parseCommand('audio list'), { name: 'list', args: {}, format: 'text' });
  assert.deepEqual(parseCommand('audio clear'), { name: 'edit', args: { clear: true }, format: 'text' });
  ['audio clear a1', 'audio list --all', 'audio upload x', 'audio --help x', 'audio replay a1', 'audio replay --help'].forEach(invalid);
});

test('文本为默认输出，格式选项独立于批量输入并尊重文件名分隔符', () => {
  for (const command of ['info a.wav', 'list', 'clear', 'attach a.wav', 'edit a1 --end 1', 'detach a1',
    `attach --json '[{"path":"a --format json.wav"}]'`, `edit --json '[{"id":"a1","action":"remove"}]'`]) {
    const parsed = parseCommand(`audio ${command}`);
    assert.equal(parsed.format, 'text');
    for (const flag of ['--format json', '--format=json', '--json']) {
      assert.deepEqual(parseCommand(`audio ${command} ${flag}`), { ...parsed, format: 'json' });
    }
  }
  assert.match(parseCommand('audio info --help').help, /--format json/);
  assert.equal(parseCommand('audio list --format text').format, 'text');
  assert.deepEqual(parseCommand('audio info --format json -- --json --format=json'), {
    name: 'info', args: { files: ['--json', '--format=json'] }, format: 'json',
  });
  assert.deepEqual(args('audio attach -- --json'), { items: [{ path: '--json' }] });
  for (const command of ['list --format', 'clear --format xml', 'list --format=json --json',
    'attach a.wav --format text --format json']) invalid('audio ' + command);
});

test('路径按字面解析：中文、空格、转义、单引号、带减号的路径和批量时间范围', () => {
  assert.deepEqual(args(`audio info '甲 乙.mp3' "hello world.wav" c\\ d.wav 'it'\\''s.wav'`),
    { files: ['甲 乙.mp3', 'hello world.wav', 'c d.wav', "it's.wav"] });
  assert.deepEqual(args(`audio info -- -录音.wav`), { files: ['-录音.wav'] });
  assert.deepEqual(args(`audio attach --start=-3.25 -- '-a.wav' 'b&file.wav'`),
    { items: [{ path: '-a.wav', start: -3.25 }, { path: 'b&file.wav', start: -3.25 }] });
  assert.deepEqual(args('audio attach a.wav b.wav --start .5 --end 8'),
    { items: [{ path: 'a.wav', start: 0.5, end: 8 }, { path: 'b.wav', start: 0.5, end: 8 }] });
  assert.deepEqual(args('audio attach a.wav --start -60'), { items: [{ path: 'a.wav', start: -60 }] });
});

test('批量关联、编辑和移除不损失参数', () => {
  assert.deepEqual(args('audio detach a2 a1'), { changes: [{ id: 'a2', action: 'remove' }, { id: 'a1', action: 'remove' }] });
  assert.deepEqual(args('audio edit a1 --start 0'), { changes: [{ id: 'a1', action: 'update', start: 0 }] });
  const items = [{ path: '会议 录音.mp3', start: 10, end: 20 }, { path: 'b.wav', start: -15 }];
  assert.deepEqual(args(`audio attach --json '${JSON.stringify(items, null, 2)}'`), { items });
  const changes = [{ id: 'a1', action: 'update', end: 0.8 }, { id: 'a2', action: 'remove' }];
  assert.deepEqual(args(`audio edit --json '${JSON.stringify(changes)}'`), { changes });
});

test('不解析复合语句、命令替换、展开、通配、重定向和无效转义', () => {
  for (const syntax of ['list | cat', 'list && ls', 'list; ls', 'list&', 'list > out', 'list\nls', 'attach <in',
    'attach $(whoami)', 'info "${X}"', 'attach `id`', 'info *.wav', 'info a?.mp3', 'attach "x.wav', 'info x\\',
    'info a # note', 'attach $HOME/a.wav', 'attach \\n\ninvalid', 'attach b.wav\0']) invalid('audio ' + syntax);
  assert.equal(args("audio info 'literal $x;<>.mp3'").files[0], 'literal $x;<>.mp3');
});

test('虚拟命令补全原生工具撤除后的参数校验，错误携带项目索引', () => {
  for (const syntax of ['info', 'info --', 'info --json x', 'attach', 'attach --end', 'attach a --end NaN',
    'attach a --end=-1', 'attach a --start 2 --start 1', 'attach a --bad', 'attach --json x', 'attach --json \'{}\'',
    'attach --json \'[]\'', 'edit a1', 'edit a0 --end 1', 'replay', 'detach a', 'detach a01', 'edit a1 a2 --end 1',
    'info ' + 'a.wav '.repeat(129), 'attach --json \'[{"id":"a1"}]\' extra']) invalid('audio ' + syntax);
  for (const entry of [null, 1, 'x', [], {}, { path: 3 }, { path: 'x', start: null }, { path: 'x', end: '4' },
    { id: 'a1' }, { id: 'a1', start: 0 }, { id: 'a1', path: 'x' }, { path: 'x', pipe: 'y' }, { path: '' }]) {
    assert.throws(() => parseCommand(`audio attach --json '${JSON.stringify([{ path: 'a.wav' }, entry])}'`),
      err => err.code === 'AUDIO_USAGE' && err.extra.item_index === 1);
  }
  for (const entry of [{ id: 'a1' }, { id: 'a1', action: 'remove', start: 1 }, { id: 'a1', action: 'update' },
    { id: 'a1', action: 'update', path: 'b.wav', end: 2 }]) invalid(`audio edit --json '${JSON.stringify([entry])}'`);
});
