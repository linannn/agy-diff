#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf-8');
}

function loadState(stateFile) {
  try {
    if (existsSync(stateFile)) {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf-8'));
      if (parsed && typeof parsed === 'object') {
        return {
          lastWorkspace: typeof parsed.lastWorkspace === 'string' ? parsed.lastWorkspace : '',
          workspaces: Array.isArray(parsed.workspaces) ? parsed.workspaces : [],
          conversationWorkspaces: parsed.conversationWorkspaces && typeof parsed.conversationWorkspaces === 'object'
            ? parsed.conversationWorkspaces
            : {},
          editsByConversation: parsed.editsByConversation && typeof parsed.editsByConversation === 'object'
            ? parsed.editsByConversation
            : {},
          recentEdits: Array.isArray(parsed.recentEdits) ? parsed.recentEdits : [],
          updatedAt: Number(parsed.updatedAt) || 0,
        };
      }
    }
  } catch {
    // ignore corrupt state
  }
  return {
    lastWorkspace: '',
    workspaces: [],
    conversationWorkspaces: {},
    editsByConversation: {},
    recentEdits: [],
    updatedAt: 0,
  };
}

function capObjectKeys(obj, maxKeys = 30) {
  const entries = Object.entries(obj || {});
  if (entries.length <= maxKeys) return obj;
  return Object.fromEntries(entries.slice(-maxKeys));
}

function resolveFallbackDataDir() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(base, 'agy-diff');
  }
  const cacheHome = process.env.XDG_CACHE_HOME || join(homedir(), '.cache');
  return join(cacheHome, 'agy-diff');
}

async function main() {
  const raw = await readStdin();
  let payload = {};
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    payload = {};
  }

  const dataDir = process.env.PLUGIN_DATA || resolveFallbackDataDir();
  const stateFile = join(dataDir, 'agent-edits.json');
  mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
  const state = loadState(stateFile);

  const wsList = Array.isArray(payload.workspacePaths) ? payload.workspacePaths.filter(Boolean) : [];
  const cwd = typeof payload.cwd === 'string' && payload.cwd ? payload.cwd : '';
  const primaryWs = wsList[0] || cwd || state.lastWorkspace;
  const convId = typeof payload.conversationId === 'string' ? payload.conversationId : '';

  if (primaryWs) {
    state.lastWorkspace = primaryWs;
    state.workspaces = [primaryWs, ...state.workspaces.filter((w) => w !== primaryWs)].slice(0, 12);
  }
  if (convId && primaryWs) {
    state.conversationWorkspaces[convId] = primaryWs;
  }

  const toolName = payload.toolCall?.name || '';
  if (payload.hookEventName === 'PostToolUse' && (toolName === 'edit_file' || toolName === 'write_file')) {
    const args = payload.toolCall?.args || {};
    const editedPath = String(args.Path || args.path || args.TargetFile || '').trim();
    if (editedPath && !editedPath.includes('\0')) {
      const entry = {
        path: editedPath,
        tool: toolName,
        conversationId: convId,
        ts: Date.now(),
      };
      state.recentEdits = [entry, ...state.recentEdits.filter((e) => e.path !== editedPath)].slice(0, 50);
      if (convId) {
        const list = Array.isArray(state.editsByConversation[convId]) ? state.editsByConversation[convId] : [];
        state.editsByConversation[convId] = [editedPath, ...list.filter((p) => p !== editedPath)].slice(0, 50);
      }
    }
  }

  state.conversationWorkspaces = capObjectKeys(state.conversationWorkspaces, 30);
  state.editsByConversation = capObjectKeys(state.editsByConversation, 30);
  state.updatedAt = Date.now();
  const tmpFile = `${stateFile}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`;
  try {
    writeFileSync(tmpFile, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmpFile, stateFile);
  } catch {
    try { rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
  }
  process.stdout.write('{}\n');
}

main().catch(() => {
  process.stdout.write('{}\n');
});
