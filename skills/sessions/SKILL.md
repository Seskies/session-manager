---
name: sessions
description: 管理会话（Windows 专用）：列出当前工作区的会话，删除任意工作区的会话
argument-hint: "[list | delete <前缀>… | browse | all | help]"
disable-model-invocation: true
allowed-tools:
  - 'Bash(node "${CLAUDE_PLUGIN_ROOT}/cli/main.cjs" sessions *)'
  - 'Bash(node ${CLAUDE_PLUGIN_ROOT}/cli/main.cjs sessions *)'
---

# 当前工作区的会话

运行：`node "${CLAUDE_PLUGIN_ROOT}/cli/main.cjs" sessions "${CLAUDE_PROJECT_DIR}" <command>`

原样运行这一行，每次 Bash 调用一条命令。只有这段精确文本被预批准，任何改动都会向用户请求授权。把输出原样转发即可，它已经是 Markdown。

| 意图 | `<command>` |
|------|-------------|
| 列出会话 | *(省略)* |
| 列出所有工作区下的会话 | `all` |
| 删除一个或多个会话（跨所有工作区） | `delete <前缀>…`（如 `delete 816f80e7 fb0efce1`） |
| 仅查看将删除 | `delete <前缀>… --preview` |
| 打开工作区目录 | `browse` |
| 帮助 | `help` |

用户的措辞是意图，不是语法：把它们映射到上表。

- `<前缀>` 是会话 UUID 的前缀（列表里显示的 `xxxxxxxx`）。`delete` 可接多个前缀，空格分隔，一次删除多个；会在所有工作区中查找 UUID 前缀，不限于当前工作区。
- 要按描述删除（"关于 auth 那个"）：先列出，把描述精确匹配到唯一会话，再将其 UUID 前缀传给 `delete`。若有多个会话符合，展示它们并询问。
- 若要管理**其他**工作区，或整体移除某个工作区，用 `/projects`。
