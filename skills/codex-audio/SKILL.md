---
name: codex-audio
description: 听取、转写、分析、比较音频，查询录音信息或管理关联时，先读取此技能。已关联片段随每次模型请求自动附带，追问可直接分析。需要操作时用 Pi 的 bash 直接执行虚拟 audio 命令，不要用 read 读取录音。
---

# 收听录音

`audio` 是 Pi 扩展接管的虚拟命令。**用原生 bash 工具直接调用**，每次只写一条以 `audio` 开头的独立命令。没有磁盘可执行文件，不要查找或安装，不加 `cd`、路径前缀、`bash -c`、管道或重定向，不通过脚本或嵌套工具调用。用单引号包住路径或 JSON。直接传入本地文件路径。用户用 `@` 选择文件时，去掉选择标记，保留原始路径。

```bash
audio info '会议 1.mp3' b.wav
audio attach '会议 1.mp3' --start 60 --end 120
audio attach a.wav b.wav --start -30
audio attach --json '[{"path":"a.wav","start":10,"end":20},{"path":"b.wav","start":-15}]'
audio list
audio edit a1 --start 120 --end 180
audio edit --json '[{"id":"a1","action":"update","end":160},{"id":"a2","action":"remove"}]'
audio detach a1 a2
audio clear
audio --help
```

- 默认输出简洁文本。需要完整 JSON 结果时加 `--format json`，例如 `audio list --format json`。`attach`、`edit` 的 `--json '数组'` 仅指定批量输入。
- 用户只问文件信息时用 `info`；只问已有关联时用 `list`。二者都不改变关联。听取新录音时用 `attach`，批量输入的每项都要有 `path`。时间单位秒，左闭右开；负起点从文件末尾算，新增时不写范围表示整段，编辑时省略某个边界表示保持原值。
- **当前会话的每次模型请求都会自动附带全部有效关联片段**，包括纯文字追问和工具调用后的请求。核实或比较已关联片段时直接听，不要重复关联。`edit` 更新后只附带新范围；`detach` 移除指定片段，`clear` 清空全部关联，均从下一次请求起生效，不删除文件。
- 切换会话、分支、模型、账户或重载后需重新关联。若提示引用过期，按原路径和范围重新关联。不要仅凭元数据或失败结果猜测声音。
- 单段最多 1200 秒，所有关联累计解码预算 64 MiB。长录音先 `info`，分段记录时间戳和笔记，再用 `edit` 移动同一编号的时间窗。超限时根据返回的缺口缩短范围，未经用户同意不要移除其它关联。错误时先检查原因；本机不支持音频时如实说明。
