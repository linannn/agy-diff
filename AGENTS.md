# agy-diff

Antigravity 侧边栏插件，提供 Turn / 工作区 / 分支三视图 Shiki Diff 查看、Turn Rewind 快照回滚、Tree-sitter AST 方法头标注与外部 IDE 跳转。

## 结构

- `src/server/`：Sidecar HTTP 服务、Git Diff/快照回滚、Tree-sitter AST、Shiki 高亮、transcript 解析、worktree 与 IDE 联动。
- `src/web/`：无框架 TS 侧边栏前端。
- `src/hooks/`：编辑前后快照钩子源码（`hooks.json` 指向构建后的 `hooks/track-agent-edits.mjs`）。
- `src/shared/`：前后端共享类型与纯逻辑。
- `scripts/`：构建安装（`build-and-install.mjs`）与回归测试（`scripts/tests/`）。

## 命令

```bash
pnpm run typecheck       # 检查 Node + src/web 两套 tsconfig
pnpm run build           # 打包 sidecar/hook、拷贝 WASM、同步版本号
pnpm test [filter]       # 跑回归测试（可传套件过滤词，如 pnpm test rewind）
pnpm run install-plugin  # 构建并原地安装到 ~/.gemini/config/plugins/agy-diff
pnpm run validate        # 在临时白名单目录跑 agy plugin validate --strict
```

- 改过 `src/hooks/` 后必须先 `build` 再 `test`（hook 测试执行打包后的 `.mjs`）。
- CI 会校验 `build` 后 `sidecars/`、`hooks/`、`plugin.json` 无 diff，提交前必须重新 `build`。

## 约束

- **禁止手改产物**：源码在 `src/`，不要直接改 `sidecars/` 和 `hooks/track-agent-edits.mjs`。
- **版本号**：以 `package.json` 为准（`build` 自动同步 `plugin.json` 等），发版同步更新 `src/web/render-chrome.ts` 的版本兜底值。
- **双 tsconfig**：根配置无 DOM 类型，`src/web` 无 Node 类型；需单测的前端纯逻辑放 `src/shared/web-pure.ts`。
- **Node 20 兼容**：`node:sqlite` 保持动态 `import` 并在 esbuild 标为 `external`，保留 `sqlite3` CLI 回退。
- **安全边界**：仓库文件访问走 `src/server/path-safety.ts`（防软链逃逸与 `.git` 篡改）；`git`/IDE 调用统一 `execFile` 禁 shell；Webview 保持严格 CSP，动态内容统一用 `esc()` 转义。
- **Hook 与测试隔离**：工具 matcher 需同步维护 `hooks.json`、`src/hooks/track-agent-edits.ts`、`src/server/transcript-tracker.ts`；测试走临时隔离目录，严禁读写宿主 `~/.gemini`。
