---
name: projects
description: 列出所有 Claude Code 工作区；删除已丢失的工作区（Windows 专用）
argument-hint: "[list | delete <名称|dead|empty> | browse <名称> | help]"
disable-model-invocation: true
allowed-tools:
  - 'Bash(node "${CLAUDE_PLUGIN_ROOT}/cli/main.cjs" projects *)'
  - 'Bash(node ${CLAUDE_PLUGIN_ROOT}/cli/main.cjs projects *)'
---

# 所有 Claude Code 工作区

运行：`node "${CLAUDE_PLUGIN_ROOT}/cli/main.cjs" projects "${CLAUDE_PROJECT_DIR}" <command>`

原样运行这一行，每次 Bash 调用一条命令。只有这段精确文本被预批准，任何改动都会向用户请求授权。把输出原样转发即可，它已经是 Markdown。

| 意图 | `<command>` |
|------|-------------|
| 列出每个工作区 | *(省略)* |
| 仅查看将删除 | `delete <名称>` |
| 确认删除 | `delete <名称> --confirm` |
| 直接删除所有「已丢失」工作区 | `delete dead` |
| 直接删除所有「无会话」工作区 | `delete empty` |
| 打开某工作区目录 | `browse <名称>` |
| 帮助 | `help` |

用户的措辞是意图，不是语法：把它们映射到上表。

- `<名称>` 是列表里显示的工作区，或其尾部路径分量（`kit-ctf`、`code/kit-ctf`），或编码目录名（如 `C--work-my-project`）。若有多个工作区符合，展示它们并询问。
- `<名称>` 也可以是状态词，选择该状态下的所有工作区：
  - **dead（已丢失）**：其目录已消失，Claude Code 为其保留的内容不会再被用到，通常是最该删的。
  - **empty（无会话）**：目录存在但无会话，其记忆下次启动仍会加载，只在用户点名或明确要删时用。

`delete dead` / `delete empty` 直接删除该状态下的所有工作区，无需 `--confirm`。`delete <名称>` 不带 `--confirm` 仅查看将删除的内容，列出它将移除的一切。转发它并结束本轮。只有用户批准后，才运行 `--confirm` 形式。
