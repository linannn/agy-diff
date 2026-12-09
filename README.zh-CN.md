<div align="center">

<img src="./assets/logo.svg" width="72" height="72" alt="Agy Diff Logo" />

# Agy Diff

**面向 Google Antigravity 的三视图彩色 Diff 审阅、轮次时光机回滚、Tree-sitter AST 内联函数头与外部 IDE 一键跳转插件**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey.svg)](#支持的编辑器与跨平台兼容)
[![Antigravity Plugin](https://img.shields.io/badge/Antigravity-Sidecar%20Plugin-6366f1.svg)](https://antigravity.google/docs/plugins)

[English](./README.md) | 简体中文

</div>

---

## 核心特性

- **三层变更视图**：一键切换 **本轮改动**（按对话轮次精准回放 Agent 刚改的代码）、**本次对话**（当前会话改过的所有文件：未提交时展示工作区 Diff，已提交文件自动回退展示会话编辑记录）与 **Git 变更**（工作区与暂存区完整 Diff）。
- **Shiki 双主题语法高亮（VS Code TextMate 引擎）**：内置 `github-light-default` / `github-dark-default` 双主题与 **19 种语言**，自动随 Antigravity 明暗主题切换；新旧变更行分通道高亮，防止未闭合注释/模板字符串跨行串色。
- **Tree-sitter WASM 内联函数头与分段折叠**：
  - 覆盖 TS/TSX/JS（含 React `memo`/`forwardRef`、类箭头属性、生成器函数）、Python（含 `@decorator`）、Java / Kotlin、Go（含泛型 receiver）、Rust；函数名直接内联在 Diff Hunk 顶部与跨函数分割条中。
  - 点击任意函数头或 `@@` 分段头即可折叠/展开该代码块（折叠后显示变更行数统计），点击右侧 `L## →` 按钮精准跳到外部 IDE 对应行。
- **时光机回滚（Rewind + 一键撤销安全网）与自动容量保护**：
  - 通过 `PreToolUse` Hook 在 Agent 每次落盘前无感保存内容寻址快照（旧轮次支持安全反向补丁，Git 视图支持单文件恢复 `HEAD`）。
  - 支持 **整轮回滚（回滚本轮）** 与 **单文件撤回（↺）**；每次回滚前自动备份当前现场，支持底栏 **一键撤销回滚** 与 **告知 Agy** 换方案重试。
  - **行车记录仪式滚动存储上限**：按容量上限（默认 64 MB，支持 32 / 64 / 128 MB）与最多 2,000 条检查点记录滚动循环覆盖最老快照——未超上限不误删历史快照，超限自动淘汰最老记录，并在偏好设置提供实时占用展示与 **一键立即清理**。
- **Git Worktree 与跨工程单选切换 + 会话自动跟随（`.worktree/*`）**：
  - 自动探测主仓下的所有工作树（`.worktree/<branch>`、`.worktrees/`、`git worktree list`）以及当前会话跨目录修改过的其他独立工程；默认自动跟随当前 Session 最近修改的 Worktree/工程，支持顶栏下拉单选秒切，并将外部 IDE 跳转与原生对比精准路由到对应的独立 Worktree 窗口。
- **单行清晰文件头、中英双语 & 窄侧栏优化（~380px）**：
  - 自动按系统语言切换 **简体中文 / English** 界面（偏好设置中支持 `自动` / `中文` / `English` 实时预览与切换）；
  - 展开与折叠态统一单行文件头，右侧常驻 `[Diff]`、`[打开]` 与 `[···]` 更多菜单（收纳 Agy 侧栏预览与单文件撤回），无需悬停猜操作；
  - 100% 不透明吸顶文件头与左侧行号槽、摘要栏内联杂项文件切换、完整中文拼音 IME 搜索、拖拽框选不误跳 IDE、零抖动底部浮层提示。
- **多编辑器精准跳转 + 技术栈匹配保护 + 原生左右 Diff**：
  - 自动探测本机已安装与运行中的编辑器（只展示你真正安装的编辑器），按仓库技术栈智能推荐并记住每仓偏好；所选 IDE 与项目技术栈不匹配时（例如用 IDEA 打开 TS/Web 项目）顶栏温和提示并首次点击拦截确认，一键切回更合适的编辑器；
  - 支持原生左右对比（`code --diff` / `cursor --diff` / `idea diff` / `zed --diff` 等，含新增、重命名、已删除文件；Zed 打开跨工程 Diff 时保留当前活跃工程窗口不被切换）、Agy 内置预览和行首 `+` 批注直接挂回下一条 Agy 消息。

---

## 界面预览

<p align="center">
  <img src="./assets/screenshots/diff-dark.png" width="265" alt="单行文件头、Shiki 语法高亮与内联 Tree-sitter 函数分割条" />
  &nbsp;
  <img src="./assets/screenshots/settings-dark.png" width="265" alt="紧凑渐进式偏好设置面板与 12 款内置编辑器探测" />
</p>

---

## 安装方式

### 方式一：通过 GitHub 一键安装（推荐）

仓库根目录已内置完整插件清单与预构建的 `sidecars/diff_panel` 产物，终端用户**无需任何构建步骤**：

```bash
agy plugin install https://github.com/linannn/agy-diff
```

安装完成后，在 Antigravity 右侧边栏 **Plugins → Agy Diff** 打开即可。

### 方式二：本地安装 / 源码开发

```bash
git clone https://github.com/linannn/agy-diff.git
cd agy-diff
agy plugin install .
```

如需从源码重新构建并安装到 `~/.gemini/config/plugins/agy-diff`：

```bash
pnpm install
pnpm run install-plugin
```

---

## 支持的编辑器与跨平台兼容

| 编辑器 | 行列精准跳转 | 原生左右 Diff | macOS | Linux | Windows |
| --- | :---: | :---: | :---: | :---: | :---: |
| **VS Code** (`code`) | `--goto` / `vscode://` | `code --diff` | ✅ | ✅ | ✅ |
| **Cursor** (`cursor`) | `--goto` / `cursor://` | `cursor --diff` | ✅ | ✅ | ✅ |
| **Windsurf** (`windsurf`) | `--goto` / `windsurf://` | `windsurf --diff` | ✅ | ✅ | ✅ |
| **Zed** (`zed`) | `path:line:col` / `zed://` | `zed --diff` | ✅ | ✅ | ✅ |
| **IntelliJ IDEA** (`idea`) | `--line --column` / `idea://` | `idea diff` | ✅ | ✅ | ✅ |
| **WebStorm / PyCharm / GoLand / CLion / RustRover / Rider** | `--line --column` / 协议 | `<ide> diff` | ✅ | ✅ | ✅ |
| **Sublime Text** (`subl`) | `path:line:col` | — | ✅ | ✅ | ✅ |
| **自定义 IDE 模板**（Neovide、Emacs 等） | `{{filename}} {{line}} {{column}}` | `{{oldFile}} {{newFile}}` | ✅ | ✅ | ✅ |

---

## 安全与隐私

- **100% 本地运行**：无任何远端上报或外部网络请求，Git Diff、AST 解析与 Shiki 高亮均在本地 Sidecar 完成。
- **严格路径边界校验**：所有读文件、跳转与对比接口均通过 `realpathSync.native` 校验仓库边界，阻断 `../` 路径穿越与外部软链逃逸。
- **防命令/参数注入**：内置编辑器无 shell 直启；自定义模板先按引号/空格拆词再逐 token 替换变量，文件名含空格或引号也不会注入额外参数。
- **严格 CSP 与原子状态写入**：前端启用 `default-src 'self'; script-src 'self'; object-src 'none'`，`prefs.json` 与 Hook 状态使用 `0600` 临时文件原子替换。

---

## 开发与验证

```bash
pnpm install
pnpm run typecheck  # 严格 TypeScript 类型检查（Node 与浏览器双 tsconfig）
pnpm run build      # 构建 sidecars/diff_panel/ 与 hooks/track-agent-edits.mjs 并同步版本号
pnpm test           # 全隔离自动化回归测试（不依赖本机已装 IDE 或脏工作区）
pnpm run validate   # 执行 `agy plugin validate --strict .`
pnpm run install-plugin
```

## 开源协议

[MIT](./LICENSE)
