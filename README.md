<div align="center">

<img src="./assets/logo.svg" width="72" height="72" alt="Agy Diff Logo" />

# Agy Diff

**3-Scope Shiki Diff Viewer, Turn Rewind Time-Machine, Inline Tree-sitter AST Method Headers & One-Click External IDE Jumper for Google Antigravity**

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey.svg)](#supported-editors--cross-platform-support)
[![Antigravity Plugin](https://img.shields.io/badge/Antigravity-Sidecar%20Plugin-6366f1.svg)](https://antigravity.google/docs/plugins)

English | [简体中文](./README.zh-CN.md)

</div>

---

## Why Agy Diff?

When working with AI coding agents in **Antigravity**, reviewing what just changed and jumping straight to the exact function or line in your preferred editor (VS Code, Cursor, Windsurf, Zed, IntelliJ IDEA, PyCharm, WebStorm, GoLand, RustRover, etc.) should take **one click**—without losing context in a narrow side pane.

**Agy Diff** embeds a lightweight, high-contrast diff & symbol panel right inside Antigravity's Auxiliary Pane:

- **3 Change Scopes**: Instantly switch between **Current Turn (`本轮改动`)** (exact edits from the agent's latest or any past turn), **This Session (`本次对话`)** (all files edited in this conversation: live working-tree diff while uncommitted, falling back to session edit records after commit), and **Git Changes (`Git 变更`)** (full working-tree & staged diff).
- **VS Code-Grade Dual-Theme Syntax Highlighting**: Powered by **Shiki** (TextMate engine, `github-light-default` & `github-dark-default`) across **19 languages**, auto-synced with Antigravity's light/dark theme. Old (`-`) and new (`+`) sides are highlighted independently so unclosed multi-line comments or template strings never bleed across diff lines.
- **Inline Tree-sitter AST Method Headers & Section Folding**:
  - Extracts changed functions, methods, constructors, decorators, React `memo`/`forwardRef` components, class arrow fields, and Go generic receivers across **8 WASM grammars** and places them inline on each diff hunk header—plus automatic **inline method dividers** when a single hunk spans adjacent functions.
  - Click any method or `@@` hunk header to fold/unfold that code section, or click the right-side `L## →` button to jump directly to that line in your external editor.
- **Turn Rewind Time-Machine & Automatic Disk Quota Guard**:
  - A `PreToolUse` hook captures deduplicated, content-addressed pre-edit snapshots right before Agent mutations (with safe exact reverse-patch fallback for older turns and Git `HEAD` restore for working-tree files).
  - Rewind an **entire Agent turn** or any **single file** with inline confirmation, automatic pre-rewind Undo backups (`撤销回滚`), and one-click `告知 Agy` attachment to ask the agent to try a different approach.
  - **Rolling Storage Cap & 1-Click Cleanup**: Dashcam-style rolling byte cap (default 64 MB) and 2,000-checkpoint ceiling (FIFO eviction only when exceeded—snapshots stay as long as they fit under both limits) prevent disk bloat, paired with live usage stats and a **Clear Now** button in Settings.
- **Worktree & Multi-Project Session Switcher (`.worktree/*`)**:
  - Automatically discovers linked and nested Git worktrees (`.worktree/<branch>`, `.worktrees/*`, `worktrees/*`) plus any external repositories edited in the current conversation, auto-follows the worktree/repo your current session is actively editing, and routes IDE jumps and native diffs directly to your standalone worktree IDE window.
- **One-Click Jump, Native IDE Diff, Stack-Fit Guard & Agy Integration**:
  - Click any line number or the `L## →` button on an inline `ƒ method()` header to jump directly to `file:line:col` in your editor.
  - Launch native side-by-side diffs (`code --diff`, `cursor --diff`, `idea diff`, `zed --diff`, etc.) including new, renamed, and deleted files—with Zed active-window preservation so opening a diff in another repo keeps your current Zed project intact.
  - Automatic IDE stack-mismatch banner and first-click confirmation guard (e.g., warning before opening a TypeScript/Web workspace in IntelliJ IDEA, with one-click switch to a better-fit installed editor).
  - Open Antigravity's built-in file preview or rewind a single file from the file header's `···` menu, or attach inline line/method review comments (`+`) straight to your next Agy message.
- **Built for Narrow Side Panes (~380px)**: Unified single-row file headers (`[Diff] [Open] [···]`) in both expanded and collapsed states, 100% opaque sticky headers and gutters, inline noise-file toggle, full CJK/Pinyin IME search support, and zero-layout-shift floating notifications.

---

## Screenshots

<p align="center">
  <img src="./assets/screenshots/diff-dark.png" width="265" alt="Single-line file headers, Shiki diff & inline Tree-sitter method dividers" />
  &nbsp;
  <img src="./assets/screenshots/settings-dark.png" width="265" alt="Compact progressive-disclosure settings panel & 12 built-in editors" />
</p>

---

## Installation

### Option 1: Install Directly from GitHub (Recommended)

Because the repository ships a pre-built, self-contained `sidecars/diff_panel` bundle alongside `plugin.json` and `hooks.json`, end users need **zero build steps**:

```bash
agy plugin install https://github.com/linannn/agy-diff
```

Then open **Agy Diff** from Antigravity's right-hand Side Panel (`Plugins → Agy Diff`).

### Option 2: Install from a Local Clone

```bash
git clone https://github.com/linannn/agy-diff.git
cd agy-diff
agy plugin install .
```

Or build from source and install into `~/.gemini/config/plugins/agy-diff`:

```bash
pnpm install
pnpm run install-plugin
```

---

## Supported Editors & Cross-Platform Support

Agy Diff automatically detects installed and currently running editors on your machine, recommends the best match per repository ecosystem (and remembers your per-workspace choice), and shows **only editors you actually have installed**.

| Editor | Jump (`file:line:col`) | Native Side-by-Side Diff | macOS | Linux | Windows |
| --- | :---: | :---: | :---: | :---: | :---: |
| **VS Code** (`code`) | `--goto` / `vscode://` | `code --diff` | ✅ | ✅ | ✅ |
| **Cursor** (`cursor`) | `--goto` / `cursor://` | `cursor --diff` | ✅ | ✅ | ✅ |
| **Windsurf** (`windsurf`) | `--goto` / `windsurf://` | `windsurf --diff` | ✅ | ✅ | ✅ |
| **Zed** (`zed`) | `path:line:col` / `zed://` | `zed --diff` | ✅ | ✅ | ✅ |
| **IntelliJ IDEA** (`idea`) | `--line --column` / `idea://` | `idea diff` | ✅ | ✅ | ✅ |
| **WebStorm / PyCharm / GoLand / CLion / RustRover / Rider** | `--line --column` / URL | `<ide> diff` | ✅ | ✅ | ✅ |
| **Sublime Text** (`subl`) | `path:line:col` | — | ✅ | ✅ | ✅ |
| **Custom IDE Template** (Neovide, Emacs, etc.) | `{{filename}} {{line}} {{column}}` | `{{oldFile}} {{newFile}}` | ✅ | ✅ | ✅ |

> **JetBrains multi-project note**: When a JetBrains IDE is detected, Settings offers a 3-way strategy (`Auto` / `Always` / `File only`) to prevent opening unwanted new windows or LightEdit mode.
>
> **Bilingual UI (English & Chinese)**: Automatically adapts to your browser/system locale (`Auto` / `English` / `中文`) with instant live switching inside Settings.

---

## Supported Languages

- **Tree-sitter WASM AST (Inline Method Headers & Folding)**: TypeScript, TSX, JavaScript, JSX, Python, Java, Kotlin, Go, Rust.
- **Shiki Syntax Highlighting (19 Languages)**: TypeScript, TSX, JavaScript, JSX, Vue, Python, Java, Kotlin, Go, Rust, HTML, CSS, SCSS, JSON, YAML, SQL, Bash, Markdown, XML.

---

## Security & Privacy

- **100% Local**: No telemetry, no external network calls—all Git inspection, AST parsing, and Shiki highlighting run locally inside the Antigravity Sidecar process.
- **Strict Path Containment**: All file diff, jump, and native diff APIs enforce canonical path boundary checks (`realpathSync.native`), rejecting directory traversal (`../`) and external symlink escapes.
- **Injection-Safe Command Builder**: Built-in editors spawn directly without a shell; custom command templates tokenize quotes/whitespace *before* `{{var}}` substitution so filenames with spaces or quotes can never inject CLI flags.
- **Hardened Frontend & State**: Strict CSP (`default-src 'self'; script-src 'self'; object-src 'none'`), atomic `0600` writes for `prefs.json` and hook state, and explicit `--no-ext-diff --no-textconv --src-prefix=a/ --dst-prefix=b/` Git flags.

---

## Development

```bash
pnpm install
pnpm run typecheck  # Strict TypeScript type-checking (Node + Browser tsconfigs)
pnpm run build      # Rebuilds sidecars/diff_panel/ and hooks/track-agent-edits.mjs
pnpm test           # Self-contained isolated test suite (zero host IDE or repo state assumptions)
pnpm run validate   # Runs `agy plugin validate --strict .`
pnpm run install-plugin
```

## License

[MIT](./LICENSE)
