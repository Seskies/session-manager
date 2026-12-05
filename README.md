# session-manager（CLAUDE会话管家）

一个 **Windows 专用**的 Claude Code 插件，按命令管理会话（sessions）与工作区（projects）。基于 `claudestrophobic` 重构。

- **纯 Windows**：回收站、资源管理器、中文路径/编码全部原生适配。
- **零上下文开销**：以 skills 形式提供，`disable-model-invocation: true`，你不调用它就不占任何 token。
- **安全第一**：先查看、再确认；活动会话永不误删；删除前优先移入回收站；只允许操作 `~/.claude` 之内的文件。
- **零运行时依赖（可选）**：核心是零依赖 Node 脚本；也可用 Deno/Bun 打包成单文件 exe。

## 安装

在 Claude Code 中依次运行：

```
/plugin marketplace add Seskies/session-manager
/plugin install session-manager@session-manager-marketplace
```

## 用法

### `/sessions` —— 会话管理（当前工作区内）

| 命令 | 作用 |
|------|------|
| `/sessions` | 列出当前工作区的所有会话 |
| `/sessions list` | 同上 |
| `/sessions all` | 列出所有工作区下的所有会话（跨工作区） |
| `/sessions delete <前缀>…` | 删除一个或多个会话（跨所有工作区），如 `delete 816f80e7 fb0efce1` |
| `/sessions delete <前缀>… --preview` | 仅查看将删除，不真删 |
| `/sessions browse` | 用资源管理器打开当前工作区目录 |
| `/sessions help` | 帮助 |

`/sessions` 与 `/sessions all` 列表中 ● 表示活跃会话（正在使用），不允许直接删除。

### `/projects` —— 工作区管理（跨所有工作区）

| 命令 | 作用 |
|------|------|
| `/projects` | 列出所有工作区（含会话数、活跃会话、状态：已丢失 / 无会话 / 使用中） |
| `/projects delete <名称>` | 仅查看将删除某工作区 |
| `/projects delete dead` | 直接删除所有「已丢失」工作区 |
| `/projects delete empty` | 直接删除所有「无会话」工作区 |
| `/projects delete <名称> --confirm` | 确认删除 |
| `/projects browse <名称>` | 用资源管理器打开该工作区目录 |
| `/projects help` | 帮助 |

## 原理

- **命名**：来自每个会话自己的记录，与 Claude Code 恢复选择器同源：`/rename` 标题 > 自动生成的标题 > 首条 prompt > uuid 前 8 位。
- **删除**：按名在 `~/.claude` 下查找会话文件，只删除 Claude Code 自己当作可清理的那些目录（会话记录、子代理数据、文件历史、会话环境、调试日志）以及 `history.jsonl` 里的行；其余一律保留并提示。
- **工作区**：以真实工作目录为键，从会话记录、`history.jsonl`、`~/.claude.json` 读取。
- **已丢失（dead）**：工作区目录已不存在。**无会话（empty）**：目录存在但无会话。
- **删除工作区**：删会话、记忆、历史行、目录，全部先进回收站；再运行 `claude project purge` 清 `~/.claude.json` 条目。
- **活动会话**：从锁文件读取，永不触碰。历史重写是原子的。
- **Windows 编码**：Node 读写默认 UTF-8，中文路径/标题不会乱码。

## 目录结构

```
session-manager/
├── .claude-plugin/
│   ├── plugin.json
│   └── marketplace.json
├── cli/
│   ├── main.cjs    # CLI 入口
│   ├── store.cjs   # 存储引擎
│   └── win.cjs     # Windows 专有：回收站 / 资源管理器 / 路径规范化
├── skills/
│   ├── sessions/SKILL.md
│   └── projects/SKILL.md
├── README.md
└── LICENSE
```

## 开发

```
node cli/main.cjs sessions "C:/你的/工作区"        # 列出当前工作区会话
node cli/main.cjs sessions "C:/你的/工作区" all    # 列出所有会话
node cli/main.cjs sessions "C:/你的/工作区" help
node cli/main.cjs projects "C:/你的/工作区"        # 列出所有工作区
node cli/main.cjs projects "C:/你的/工作区" help
```

无需安装依赖，`node cli/main.cjs` 即可直接运行。

## 许可

MIT
