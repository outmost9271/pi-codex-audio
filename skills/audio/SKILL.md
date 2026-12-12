---
name: audio
description: 用户要求听取、转写、分析、比较音频文件，检查录音信息或管理已关联片段时，先读取此技能，再用 Pi 的 bash 直接执行虚拟 audio 命令。不要用 read 读取录音。
---

# 收听录音

`audio` 是 Pi 扩展接管的虚拟命令。**用原生 bash 工具直接调用**，每次只写一条以 `audio` 开头的独立命令。没有磁盘可执行文件，不要查找或安装，不加 `cd`、路径前缀、`bash -c`、管道或重定向，不通过脚本或嵌套工具调用。用单引号包住路径或 JSON。直接传入本地文件路径。用户用 `@` 选择文件时，去掉选择标记，保留原始路径。

```bash
audio info '会议 1.mp3' b.wav
audio attach '会议 1.mp3' --start 60 --end 120
audio attach a.wav b.wav --start -30
audio attach --json '[{"path":"a.wav","start":10,"end":20},{"id":"a2"}]'
audio list
audio replay a1 a2
audio edit a1 --start 120 --end 180
audio edit --json '[{"id":"a1","action":"update","end":160},{"id":"a2","action":"remove"}]'
audio detach a1 a2
audio clear
audio --help
```

- 默认输出简洁文本。需要完整 JSON 结果时加 `--format json`，例如 `audio list --format json`。`attach`、`edit` 的 `--json '数组'` 仅指定批量输入。
- 用户只问文件信息时用 `info`；只问已有关联时用 `list`。二者不播放。明确要求听时直接 `attach`，比较时把所需片段放进同一条命令。时间单位秒，左闭右开；负起点从文件末尾算，新增时不写范围表示整段，编辑时省略某个边界表示保持原值。
- `attach`、`replay` 和 `edit` 的更新操作让你在**紧接着的这次推理**听到相应录音。后续只保留文字记录，需要再听时按编号 `replay`。`detach` 和 `clear` 仅解除关联，不删除文件。不要仅凭元数据或失败结果猜测声音。
- 单段最多 1200 秒，所有关联累计解码预算 64 MiB。长录音先 `info`，分段记录时间戳和笔记，再用 `edit` 移动同一编号的时间窗。超限时根据返回的缺口缩短范围，未经用户同意不要移除其它关联。错误时先检查原因；本机不支持音频时如实说明。
