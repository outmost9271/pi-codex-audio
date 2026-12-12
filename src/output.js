// Keep display choices out of session state and the provider's audio references.
function errorLine(data) {
  const item = data.item_index == null ? '' : `第 ${data.item_index + 1} 项：`;
  const id = data.id ? `${data.id}：` : '';
  const range = data.error === 'AUDIO_RANGE'
    ? `（起点 ${data.start} 秒，终点 ${data.end} 秒，时长 ${data.duration} 秒）` : '';
  return `[${data.error}] ${item}${id}${data.message}${range}`;
}

function fileLine(file) {
  if (file.error) return `${file.path}：${errorLine(file)}`;
  const parts = [`${file.duration} 秒`, `${file.format}/${file.codec}`, `${file.sample_rate} Hz`,
    `${file.channels} 声道`, `${file.size_bytes} B`];
  if (file.bitrate) parts.push(`${file.bitrate} bit/s`);
  if (file.requires_clipping) parts.push('需切片');
  if (file.requires_transcoding) parts.push('需转码');
  if (file.associated.length) parts.push(`已关联 ${file.associated.join('、')}`);
  return `${file.path}：${parts.join(' · ')}`;
}

function clipLine(clip) {
  const state = clip.status === 'expired' ? '已过期' : clip.reused ? '复用缓存' : '就绪';
  return `${clip.id}  ${clip.path}  ${clip.start}–${clip.end} 秒  ${state}`;
}

export function formatOutput(data, format = 'text') {
  if (typeof data === 'string') return data; // Help is always plain text.
  if (format === 'json') return JSON.stringify(data);
  if (data.files) return data.files.map(fileLine).join('\n');
  if (data.error) return errorLine(data);

  const lines = [];
  for (const clip of data.attachments ?? []) lines.push(clipLine(clip));
  for (const clip of data.attached ?? []) lines.push(`已附加 ${clipLine(clip)}`);
  for (const clip of data.updated ?? []) lines.push(`已更新 ${clipLine(clip)}`);
  if (data.removed?.length) lines.push(`已解除关联：${data.removed.join('、')}`);
  if (!lines.length) lines.push('当前没有关联的音频。');
  const b = data.budget;
  lines.push(`合计 ${Number(b.total_duration.toFixed(6))} 秒，约 ${b.estimated_tokens} 词元，剩余约 ${b.remaining_seconds_estimate} 秒。`);
  return lines.join('\n');
}
