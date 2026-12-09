import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { analyzeWorkspaceDiff, getSingleFileDiff } from '../../src/server/diff-engine.ts';
import { resolveAllScopedFilesBeforeAfter, resolveScopedFileBeforeAfter } from '../../src/server/diff-snapshot-resolver.ts';
import { cleanIdeProcessError, recommendIdeForWorkspace } from '../../src/server/ide-manager.ts';
import { matchOpenedIdeForWorkspace, parseJetBrainsRecentProjectsXml, parseVsCodeStorageJson } from '../../src/server/ide-workspace-detector.ts';
import { canonicalizePath } from '../../src/server/path-safety.ts';
import { loadAgentEditsState, loadPrefs, rememberWorkspaceIde, savePrefs } from '../../src/server/prefs-store.ts';
import { invalidateRewindCaches, loadRewindIndex, rewindChanges, undoRewind } from '../../src/server/rewind-engine.ts';
import { getStorageStats, runStorageCleanup } from '../../src/server/storage-manager.ts';
import { buildTurnView, getConversationEditedPaths } from '../../src/server/transcript-tracker.ts';
import { OTHER_PROJECT_GROUP_ID, discoverSessionTargets, invalidateWorktreeDiscoveryCache, isDirectMemberOfRoot, isLinkedWorktreeRoot } from '../../src/server/worktree-discovery.ts';
import type { TestContext } from './harness.ts';

export async function run(ctx: TestContext): Promise<void> {
  const { REPO_ROOT, tempRoot, tempDataDir, tempAppData, initGitRepo } = ctx;
  console.log('11. Testing v2.1 Single-Select Worktree Switcher, Session Auto-Follow, Multi-Project Discovery & Standalone IDE Routing...');
  const wtRepo = join(tempRoot, 'wt-repo');
  initGitRepo(wtRepo);
  mkdirSync(join(wtRepo, 'src'), { recursive: true });
  writeFileSync(
    join(wtRepo, 'src', 'core.ts'),
    'export function verifyToken(tok: string): boolean {\n  return tok.length > 3;\n}\n',
    'utf-8',
  );
  writeFileSync(join(wtRepo, 'src', 'oldName.ts'), 'export const LEGACY_FLAG = true;\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: wtRepo });
  execFileSync('git', ['commit', '-m', 'initial main'], { cwd: wtRepo, stdio: 'ignore' });

  // Create a separate second Git repository to verify multi-project session auto-follow!
  const secondRepo = join(tempRoot, 'second-repo');
  initGitRepo(secondRepo);
  mkdirSync(join(secondRepo, 'src'), { recursive: true });
  writeFileSync(
    join(secondRepo, 'src', 'api.ts'),
    'export function callGateway(): number {\n  return 1;\n}\n',
    'utf-8',
  );
  execFileSync('git', ['add', '.'], { cwd: secondRepo });
  execFileSync('git', ['commit', '-m', 'init second'], { cwd: secondRepo, stdio: 'ignore' });

  // Create two nested worktrees inside `.worktree/` (intentionally NOT in .gitignore to verify strict parent/child isolation!)
  const wtFeatDir = join(wtRepo, '.worktree', 'feat-auth');
  const wtSlashDir = join(wtRepo, '.worktree', 'fix', 'login');
  execFileSync('git', ['worktree', 'add', '-b', 'feat-auth', wtFeatDir], { cwd: wtRepo, stdio: 'ignore' });
  execFileSync('git', ['worktree', 'add', '-b', 'fix/login', wtSlashDir], { cwd: wtRepo, stdio: 'ignore' });
  invalidateWorktreeDiscoveryCache();

  assert.equal(isLinkedWorktreeRoot(wtFeatDir), true, 'Linked worktree (.git file) must be detected for standalone IDE window routing');
  assert.equal(isLinkedWorktreeRoot(wtRepo), false, 'Main repo (.git directory) must NOT be marked as linked worktree');
  assert.equal(isDirectMemberOfRoot(wtRepo, join(wtFeatDir, 'src', 'core.ts')), false, 'Parent root must strictly exclude nested .worktree/* files');
  assert.equal(isDirectMemberOfRoot(wtFeatDir, join(wtFeatDir, 'src', 'core.ts')), true, 'Selected worktree root must own its own files');

  // Root `wtRepo` stays 100% clean; all edits happen inside `.worktree/feat-auth` and `.worktree/fix/login`
  writeFileSync(
    join(wtFeatDir, 'src', 'core.ts'),
    'export function verifyToken(tok: string): boolean {\n  return tok.trim().length >= 8;\n}\n',
    'utf-8',
  );
  writeFileSync(
    join(wtFeatDir, 'src', 'handler.ts'),
    'import { verifyToken } from "./core";\nexport function handleAuth(req: string) {\n  return verifyToken(req);\n}\n',
    'utf-8',
  );
  execFileSync('git', ['mv', 'src/oldName.ts', 'src/renamedName.ts'], { cwd: wtFeatDir });
  writeFileSync(
    join(wtSlashDir, 'src', 'core.ts'),
    'export function verifyToken(tok: string): boolean {\n  return Boolean(tok);\n}\n',
    'utf-8',
  );

  // 11a. Viewing parent root `wtRepo` must be 100% clean (never leaking `.worktree` container as untracked!)
  const rootOnlyDiff = await analyzeWorkspaceDiff(wtRepo);
  assert.equal(rootOnlyDiff.ok, true);
  assert.equal(rootOnlyDiff.totalFiles, 0, 'Clean parent root must report 0 files and ignore nested .worktree/* containers');

  // 11b. Target discovery with 0 session edits: discovers root + 2 worktrees, and auto-selects a dirty worktree when root is clean!
  const initialTargets = await discoverSessionTargets({
    anchorWorkspace: wtRepo,
    orderedSessionPaths: [],
  });
  assert.equal(initialTargets.targets.length, 3, 'Must discover main root + feat-auth + fix/login');
  assert.equal(initialTargets.hasMultipleProjects, false);
  assert.ok(initialTargets.targets.some((t) => t.kind === 'worktree' && t.worktreeName === 'feat-auth' && t.dirtyCount === 3));
  assert.ok(initialTargets.targets.some((t) => t.kind === 'worktree' && t.worktreeName === 'fix/login' && t.dirtyCount === 1));
  assert.notEqual(initialTargets.selectedRoot, canonicalizePath(wtRepo), 'When main root is clean and worktrees are dirty, must auto-select active worktree');

  // 11c. Single-root diff inside selected `.worktree/feat-auth`: clean single-root relative paths (`src/core.ts`), ETag, lazy diff & AST symbols!
  const featDiff = await analyzeWorkspaceDiff(wtFeatDir);
  assert.equal(featDiff.ok, true);
  assert.equal(featDiff.branch, 'feat-auth');
  assert.equal(featDiff.totalFiles, 3);
  assert.ok(featDiff.files);
  const featCore = featDiff.files.find((f) => f.path === 'src/core.ts');
  const featNew = featDiff.files.find((f) => f.path === 'src/handler.ts');
  const featRen = featDiff.files.find((f) => f.path === 'src/renamedName.ts');
  assert.ok(featCore && featCore.methods?.some((m) => m.name === 'verifyToken'), 'AST symbol extraction must work on clean relative paths inside worktree');
  assert.ok(featNew && featNew.status === '??', 'Untracked file inside worktree must be included');
  assert.ok(featRen && featRen.oldPath === 'src/oldName.ts', 'Renamed file inside worktree must have clean oldPath');

  const wtUnchanged = await analyzeWorkspaceDiff(wtFeatDir, { ifNoneMatch: featDiff.etag });
  assert.equal(wtUnchanged.unchanged, true, 'Idle poll ETag must short-circuit on linked worktree index');

  const singleWtDiff = await getSingleFileDiff(wtFeatDir, 'src/core.ts', { full: true });
  assert.ok(singleWtDiff.ok);
  assert.ok(singleWtDiff.hunks);
  assert.ok(singleWtDiff.hunks.length > 0 && singleWtDiff.hunks[0].header && !singleWtDiff.hunks[0].header.includes('(新文件)'), 'Tracked modified file in worktree must diff against worktree HEAD');
  assert.ok(singleWtDiff.hunks[0].lines.some((l) => l.type === 'del' && l.text.includes('tok.length > 3')));
  assert.ok(singleWtDiff.hunks[0].lines.some((l) => l.type === 'add' && l.text.includes('tok.trim().length >= 8')));

  // 11d. Session Auto-Follow across `.worktree/feat-auth` AND a second external repository (`secondRepo`)!
  const wtConvId = '77777777-7777-4777-8777-777777777777';
  const wtLogsDir = join(tempAppData, 'brain', wtConvId, '.system_generated', 'logs');
  mkdirSync(wtLogsDir, { recursive: true });
  const canonFeatCore = canonicalizePath(join(wtFeatDir, 'src', 'core.ts'));
  const canonSecondApi = canonicalizePath(join(secondRepo, 'src', 'api.ts'));
  writeFileSync(join(secondRepo, 'src', 'api.ts'), 'export function callGateway(): number {\n  return 2;\n}\n', 'utf-8');
  writeFileSync(
    join(wtLogsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Update auth in worktree', created_at: '2026-11-30T10:00:00Z' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:00:02Z',
        tool_calls: [{ id: 'tc_wt_1', name: 'edit_file', args: { Path: canonFeatCore, Target: 'return tok.length > 3;', Replacement: 'return tok.trim().length >= 8;' } }],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'tc_wt_1', content: `Made 1 replacement in ${canonFeatCore} starting at line 2` }),
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Also update gateway in second repo', created_at: '2026-11-30T10:01:00Z' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:01:02Z',
        tool_calls: [{ id: 'tc_wt_2', name: 'edit_file', args: { Path: canonSecondApi, Target: 'return 1;', Replacement: 'return 2;' } }],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'tc_wt_2', content: `Made 1 replacement in ${canonSecondApi} starting at line 2` }),
    ].join('\n') + '\n',
    'utf-8',
  );

  invalidateWorktreeDiscoveryCache();
  const convEdited = getConversationEditedPaths(wtConvId);
  const multiTargets = await discoverSessionTargets({
    anchorWorkspace: wtRepo,
    orderedSessionPaths: convEdited.orderedPaths,
  });
  assert.equal(multiTargets.targets.length, 4, 'Must discover main root + 2 worktrees + external secondRepo edited in session');
  assert.equal(multiTargets.hasMultipleProjects, true, 'Editing a second repo in session must flag hasMultipleProjects = true');
  assert.equal(multiTargets.selectedRoot, canonicalizePath(secondRepo), 'Session Auto-Follow must select the repo/worktree most recently edited in conversation');

  // Explicit single-select override locks onto `.worktree/feat-auth` while keeping all 4 targets available
  const lockedTargets = await discoverSessionTargets({
    anchorWorkspace: wtRepo,
    explicitTarget: wtFeatDir,
    orderedSessionPaths: convEdited.orderedPaths,
  });
  assert.equal(lockedTargets.selectedRoot, canonicalizePath(wtFeatDir), 'Explicit single-select target must override auto-follow');
  assert.equal(lockedTargets.targets.length, 4);

  // Turn view strict scoping per selected target
  const rootTurnView = await buildTurnView(wtConvId, wtRepo);
  assert.equal(rootTurnView.hasTurns, false, 'Parent root Turn view must NOT leak nested .worktree/* edits');
  const featTurnView = await buildTurnView(wtConvId, wtFeatDir);
  assert.equal(featTurnView.hasTurns, true);
  assert.equal(featTurnView.files[0].path, 'src/core.ts');
  const secondTurnView = await buildTurnView(wtConvId, secondRepo);
  assert.equal(secondTurnView.hasTurns, true);
  assert.equal(secondTurnView.files[0].path, 'src/api.ts');

  // 11e. Rewind (Git mode) + Undo directly inside selected `.worktree/feat-auth`: modified, renamed, and untracked files!
  const rwMod = await rewindChanges({
    workspace: wtFeatDir,
    scope: 'git',
    relPath: 'src/core.ts',
  });
  assert.equal(rwMod.ok, true, `Worktree modified file rewind failed: ${rwMod.error}`);
  assert.ok(rwMod.undoId);
  assert.ok(readFileSync(join(wtFeatDir, 'src', 'core.ts'), 'utf-8').includes('tok.length > 3'));
  const undoMod = await undoRewind({ workspace: wtFeatDir, undoId: rwMod.undoId });
  assert.equal(undoMod.ok, true);
  assert.ok(readFileSync(join(wtFeatDir, 'src', 'core.ts'), 'utf-8').includes('tok.trim().length >= 8'));

  const rwRen = await rewindChanges({
    workspace: wtFeatDir,
    scope: 'git',
    relPath: 'src/renamedName.ts',
  });
  assert.equal(rwRen.ok, true, `Worktree renamed file rewind failed: ${rwRen.error}`);
  assert.equal(existsSync(join(wtFeatDir, 'src', 'oldName.ts')), true);
  assert.equal(existsSync(join(wtFeatDir, 'src', 'renamedName.ts')), false);

  const rwUntracked = await rewindChanges({
    workspace: wtFeatDir,
    scope: 'git',
    relPath: 'src/handler.ts',
  });
  assert.equal(rwUntracked.ok, true);
  assert.ok(rwUntracked.undoId);
  assert.equal(existsSync(join(wtFeatDir, 'src', 'handler.ts')), false);
  const undoUntracked = await undoRewind({ workspace: wtFeatDir, undoId: rwUntracked.undoId });
  assert.equal(undoUntracked.ok, true);
  assert.equal(existsSync(join(wtFeatDir, 'src', 'handler.ts')), true);

  // 11f. Removing `.worktree/feat-auth` via `git worktree remove` must NEVER leak removed `.worktree/*` paths back into parent `wtRepo`!
  execFileSync('git', ['worktree', 'remove', '--force', wtFeatDir], { cwd: wtRepo, stdio: 'ignore' });
  assert.equal(isDirectMemberOfRoot(wtRepo, canonFeatCore), false, 'Removed .worktree/* path must NEVER leak into parent repo');
  const postRemoveRootTurn = await buildTurnView(wtConvId, wtRepo);
  assert.equal(postRemoveRootTurn.hasTurns, false, 'Parent repo Turn view must stay clean after git worktree remove');
  const postRemoveTargets = await discoverSessionTargets({
    anchorWorkspace: wtRepo,
    orderedSessionPaths: convEdited.orderedPaths,
    skipCache: true,
  });
  assert.equal(postRemoveTargets.targets.some((t) => t.worktreeName === 'feat-auth'), false, 'Removed worktree must disappear on skipCache refresh');

  // Non-existent explicit path via 📁 switcher must propagate so diff engine reports clear error
  const typoTargets = await discoverSessionTargets({
    anchorWorkspace: join(tempRoot, 'non-existent-typo-dir'),
    explicitTarget: join(tempRoot, 'non-existent-typo-dir'),
    orderedSessionPaths: [],
    skipCache: true,
  });
  assert.ok(typoTargets.selectedRoot.endsWith('non-existent-typo-dir'));
  console.log('   ✓ Single-select worktree switcher, session auto-follow, multi-project discovery, post-remove isolation & rewind/undo passed');

  console.log('12. Testing v2.1 Pure Rolling Storage Cap (FIFO Byte Eviction, Long-Term Survival Under Cap, Hook GC & 1-Click Cleanup)...');
  const prevPluginData = process.env.PLUGIN_DATA;
  const gcDir = join(tempRoot, 'gc-storage-test');
  mkdirSync(join(gcDir, 'rewind-blobs'), { recursive: true });
  mkdirSync(join(gcDir, 'diff-cache'), { recursive: true });
  process.env.PLUGIN_DATA = gcDir;

  try {
    savePrefs({ maxStorageMb: 16 });
    assert.equal(loadPrefs().maxStorageMb, 16);
    assert.equal('retentionDays' in loadPrefs(), false, 'Pure rolling cap must not persist deprecated retentionDays');

    const now = Date.now();
    const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
    const fiveMinAgoDate = new Date(now - 5 * 60 * 1000);
    const eightHoursAgoDate = new Date(now - 8 * 60 * 60 * 1000);

    const writeFakeBlob = (hexChar: string, sizeBytes: number, mtimeDate = fiveMinAgoDate): string => {
      const hash = hexChar.repeat(64);
      const p = join(gcDir, 'rewind-blobs', hash);
      writeFileSync(p, Buffer.alloc(sizeBytes, hexChar.charCodeAt(0)));
      utimesSync(p, mtimeDate, mtimeDate);
      return hash;
    };

    // 12a. A 30-day-old snapshot MUST SURVIVE when total usage (1 MB) is under the 16 MB rolling cap!
    const oldUnderCapHash = writeFakeBlob('a', 1 * 1024 * 1024);
    writeFileSync(
      join(gcDir, 'rewind-index.jsonl'),
      JSON.stringify({ id: 'ckpt_30d', ts: thirtyDaysAgo, absPath: '/tmp/30d.ts', existed: true, blobHash: oldUnderCapHash, size: 1048576 }) + '\n',
      'utf-8',
    );
    const underCapRes = await runStorageCleanup({ mode: 'auto' });
    assert.equal(underCapRes.ok, true);
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', oldUnderCapHash)), true, '30-day-old snapshot must SURVIVE when total usage <= rolling cap');

    // 12b. Exceeding 16 MB rolling cap (1 + 6 + 6 + 6 = 19 MB + 2 MB consumed Undo) -> FIFO evicts oldest until <= 16 MB!
    const consumedUndoHash = writeFakeBlob('b', 2 * 1024 * 1024);
    const validOldestHash = writeFakeBlob('c', 6 * 1024 * 1024); // Evicted FIFO (12 + 6 = 18 MB > 16 MB)
    const validMidHash = writeFakeBlob('d', 6 * 1024 * 1024);    // Survives (12 MB <= 16 MB)
    const validNewestHash = writeFakeBlob('e', 6 * 1024 * 1024); // Survives (6 MB <= 16 MB)

    writeFileSync(
      join(gcDir, 'rewind-index.jsonl'),
      [
        JSON.stringify({ id: 'ckpt_30d', ts: thirtyDaysAgo, absPath: '/tmp/30d.ts', existed: true, blobHash: oldUnderCapHash, size: 1048576 }),
        JSON.stringify({ id: 'ckpt_1', ts: now - 300_000, absPath: '/tmp/1.ts', existed: true, blobHash: validOldestHash, size: 6291456 }),
        JSON.stringify({ id: 'ckpt_2', ts: now - 200_000, absPath: '/tmp/2.ts', existed: true, blobHash: validMidHash, size: 6291456 }),
        JSON.stringify({ id: 'ckpt_3', ts: now - 100_000, absPath: '/tmp/3.ts', existed: true, blobHash: validNewestHash, size: 6291456 }),
      ].join('\n') + '\n',
      'utf-8',
    );
    writeFileSync(
      join(gcDir, 'rewind-undo.json'),
      JSON.stringify({
        version: 1,
        records: [{ undoId: 'u_done', ts: now - 600_000, workspace: '/tmp', consumed: true, files: [{ blobHash: consumedUndoHash }] }],
      }),
      'utf-8',
    );
    const oldDiffTmp = join(gcDir, 'diff-cache', 'HEAD-old.ts');
    const freshDiffTmp = join(gcDir, 'diff-cache', 'HEAD-fresh.ts');
    writeFileSync(oldDiffTmp, 'old diff', 'utf-8');
    utimesSync(oldDiffTmp, eightHoursAgoDate, eightHoursAgoDate);
    writeFileSync(freshDiffTmp, 'fresh diff', 'utf-8');

    const beforeStats = getStorageStats();
    assert.ok(beforeStats.totalBytes > 20 * 1024 * 1024, 'Initial storage should exceed 20 MB');
    assert.equal(beforeStats.checkpointCount, 4);

    const autoRes = await runStorageCleanup({ mode: 'auto' });
    assert.equal(autoRes.ok, true);
    assert.ok(autoRes.afterBytes !== undefined && autoRes.afterBytes <= 16 * 1024 * 1024, `Auto cleanup must bring usage under 16 MB rolling cap (got ${autoRes.afterBytes})`);
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', oldUnderCapHash)), false, 'Oldest 1 MB blob must be evicted FIFO when over cap');
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', consumedUndoHash)), false, 'Consumed Undo blob must be removed');
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', validOldestHash)), false, 'Oldest 6 MB blob exceeding 16 MB cap must be evicted FIFO');
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', validMidHash)), true, 'Second-newest 6 MB blob must survive');
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', validNewestHash)), true, 'Newest 6 MB blob must survive');
    assert.equal(existsSync(oldDiffTmp), false, 'Diff-cache file >6h must be removed');
    assert.equal(existsSync(freshDiffTmp), true, 'Fresh diff-cache file must survive auto cleanup');
    assert.equal(loadPrefs().maxStorageMb, 16, 'User prefs must remain intact');

    // 12c. Run manual 1-click cleanup -> must clear all snapshots & diff-cache while keeping prefs.json!
    const manualRes = await runStorageCleanup({ mode: 'manual' });
    assert.equal(manualRes.ok, true);
    assert.ok(manualRes.stats);
    assert.equal(manualRes.stats.blobCount, 0);
    assert.equal(manualRes.stats.checkpointCount, 0);
    assert.equal(manualRes.stats.diffCacheCount, 0);
    assert.ok(manualRes.afterBytes !== undefined && manualRes.afterBytes < 4096, `Manual cleanup must wipe caches cleanly (got ${manualRes.afterBytes})`);
    assert.equal(loadPrefs().maxStorageMb, 16, 'Manual cleanup must preserve prefs.json');

    // 12d. Verify Hook rolling GC (>1h .last-gc) evicts oldest blobs when total size > 16 MB!
    const hookOldestHash = writeFakeBlob('f', 10 * 1024 * 1024);
    const hookRecentHash = writeFakeBlob('9', 10 * 1024 * 1024);
    writeFileSync(
      join(gcDir, 'rewind-index.jsonl'),
      [
        JSON.stringify({ id: 'ckpt_hook_old', ts: now - 500_000, absPath: '/tmp/old.ts', existed: true, blobHash: hookOldestHash, size: 10485760 }),
        JSON.stringify({ id: 'ckpt_hook_recent', ts: now - 100_000, absPath: '/tmp/recent.ts', existed: true, blobHash: hookRecentHash, size: 10485760 }),
      ].join('\n') + '\n',
      'utf-8',
    );
    const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);
    writeFileSync(join(gcDir, '.last-gc'), String(now - 2 * 60 * 60 * 1000), 'utf-8');
    utimesSync(join(gcDir, '.last-gc'), twoHoursAgo, twoHoursAgo);

    execFileSync(
      process.execPath,
      [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs'), '--event', 'PreToolUse'],
      {
        env: { ...process.env, PLUGIN_DATA: gcDir },
        input: JSON.stringify({
          conversationId: 'conv_gc_hook',
          workspacePaths: [wtRepo],
          toolCall: { id: 'tc_gc_1', name: 'edit_file', args: { Path: join(wtRepo, 'src', 'core.ts') } },
        }),
      },
    );
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', hookOldestHash)), false, 'Hook rolling GC must evict oldest 10 MB blob when exceeding 16 MB cap');
    assert.equal(existsSync(join(gcDir, 'rewind-blobs', hookRecentHash)), true, 'Hook rolling GC must preserve newer 10 MB blob within 16 MB cap');
  } finally {
    process.env.PLUGIN_DATA = prevPluginData;
  }
  console.log('   ✓ Pure rolling storage cap (FIFO eviction & under-cap survival), Hook GC & 1-click manual cleanup passed');

  console.log('14. Testing automatic cleanup of deleted Antigravity sessions (storage-manager + SessionStart hook)...');
  {
    const prevPluginData14 = process.env.PLUGIN_DATA;
    const prevAppData14 = process.env.ANTIGRAVITY_APP_DATA_DIR;
    const cleanDataDir = join(tempRoot, 'del-session-data');
    const cleanAppDir = join(tempRoot, 'del-session-app');
    mkdirSync(join(cleanDataDir, 'rewind-blobs'), { recursive: true });
    mkdirSync(join(cleanAppDir, 'conversations'), { recursive: true });
    mkdirSync(join(cleanAppDir, 'brain'), { recursive: true });
    process.env.PLUGIN_DATA = cleanDataDir;
    process.env.ANTIGRAVITY_APP_DATA_DIR = cleanAppDir;

    try {
      const aliveId = '11111111-aaaa-bbbb-cccc-111111111111';
      const deletedId = '22222222-aaaa-bbbb-cccc-222222222222';
      const deletedId2 = '33333333-aaaa-bbbb-cccc-333333333333';
      const brandNewId = '44444444-aaaa-bbbb-cccc-444444444444';
      const brandNewWsOnlyId = '55555555-aaaa-bbbb-cccc-555555555555';
      const activeOldId = '66666666-aaaa-bbbb-cccc-666666666666';
      const nonUuidId = 'legacy-non-uuid-session';

      // Alive session exists in conversations/*.db + brain/<id>/.system_generated
      writeFileSync(join(cleanAppDir, 'conversations', `${aliveId}.db`), 'sqlite-stub', 'utf-8');
      mkdirSync(join(cleanAppDir, 'brain', aliveId, '.system_generated', 'logs'), { recursive: true });
      // Deleted session has NO .db and only a leftover `.user_uploaded` shell dir (real Antigravity deletion artifact!)
      mkdirSync(join(cleanAppDir, 'brain', deletedId, '.user_uploaded'), { recursive: true });

      const now = Date.now();
      const tenMinAgo = now - 10 * 60 * 1000;
      const tenMinAgoDate = new Date(tenMinAgo);
      const fiveSecAgo = now - 5 * 1000;
      const freshDate = new Date(fiveSecAgo);

      const writeBlob = (hexChar: string, content: string, mtimeDate = tenMinAgoDate): string => {
        const hash = hexChar.repeat(64);
        const p = join(cleanDataDir, 'rewind-blobs', hash);
        writeFileSync(p, content, 'utf-8');
        utimesSync(p, mtimeDate, mtimeDate);
        return hash;
      };
      const sharedHash = writeBlob('1', 'shared-content', tenMinAgoDate);
      const deletedOnlyHash = writeBlob('2', 'deleted-only-content', tenMinAgoDate);
      const deletedFreshTouchedHash = writeBlob('5', 'concurrent-live-writer-touched', freshDate);
      const deletedOnlyHash2 = writeBlob('3', 'deleted-only-content-2', tenMinAgoDate);
      const brandNewHash = writeBlob('4', 'brand-new-content', freshDate);

      writeFileSync(
        join(cleanDataDir, 'agent-edits.json'),
        JSON.stringify({
          lastWorkspace: '/tmp/ws',
          workspaces: ['/tmp/ws'],
          conversationWorkspaces: {
            [aliveId]: '/tmp/ws',
            [deletedId]: '/tmp/ws',
            [brandNewId]: '/tmp/ws',
            [brandNewWsOnlyId]: '/tmp/ws',
            [activeOldId]: '/tmp/ws',
            [nonUuidId]: '/tmp/ws',
          },
          conversationUpdatedAt: {
            [aliveId]: tenMinAgo,
            [deletedId]: tenMinAgo,
            [brandNewId]: fiveSecAgo,
            [brandNewWsOnlyId]: fiveSecAgo, // brand-new session with NO recentEdits yet!
            [activeOldId]: tenMinAgo,
            [nonUuidId]: tenMinAgo,
          },
          editsByConversation: {
            [aliveId]: ['/tmp/ws/alive.ts'],
            [deletedId]: ['/tmp/ws/gone.ts'],
            [brandNewId]: ['/tmp/ws/shared-path.ts'], // displaced from recentEdits by aliveId below!
            [activeOldId]: ['/tmp/ws/active-old.ts'],
            [nonUuidId]: ['/tmp/ws/non-uuid.ts'],
          },
          recentEdits: [
            { path: '/tmp/ws/shared-path.ts', tool: 'edit_file', conversationId: aliveId, ts: now },
            { path: '/tmp/ws/gone.ts', tool: 'mcp_agy-fast_fast_apply_edits', conversationId: deletedId, ts: tenMinAgo },
          ],
          updatedAt: now,
        }),
        'utf-8',
      );
      writeFileSync(
        join(cleanDataDir, 'rewind-index.jsonl'),
        [
          JSON.stringify({ id: 'ckpt_alive', ts: tenMinAgo, conversationId: aliveId, absPath: '/tmp/ws/alive.ts', existed: true, blobHash: sharedHash, size: 14 }),
          JSON.stringify({ id: 'ckpt_del_shared', ts: tenMinAgo, conversationId: deletedId, absPath: '/tmp/ws/gone-shared.ts', existed: true, blobHash: sharedHash, size: 14 }),
          JSON.stringify({ id: 'ckpt_del_only', ts: tenMinAgo, conversationId: deletedId, absPath: '/tmp/ws/gone.ts', existed: true, blobHash: deletedOnlyHash, size: 20 }),
          JSON.stringify({ id: 'ckpt_del_fresh_blob', ts: tenMinAgo, conversationId: deletedId, absPath: '/tmp/ws/gone-fresh.ts', existed: true, blobHash: deletedFreshTouchedHash, size: 30 }),
          JSON.stringify({ id: 'ckpt_brand_new', ts: fiveSecAgo, conversationId: brandNewId, absPath: '/tmp/ws/new.ts', existed: true, blobHash: brandNewHash, size: 17 }),
          JSON.stringify({ id: 'ckpt_active_old', ts: tenMinAgo, conversationId: activeOldId, absPath: '/tmp/ws/active-old.ts', existed: true, blobHash: sharedHash, size: 14 }),
          JSON.stringify({ id: 'ckpt_non_uuid', ts: tenMinAgo, conversationId: nonUuidId, absPath: '/tmp/ws/non-uuid.ts', existed: true, blobHash: sharedHash, size: 14 }),
        ].join('\n') + '\n',
        'utf-8',
      );
      writeFileSync(
        join(cleanDataDir, 'rewind-undo.json'),
        JSON.stringify({
          version: 1,
          records: [
            { undoId: 'u_alive', ts: tenMinAgo, conversationId: aliveId, workspace: '/tmp/ws', consumed: false, files: [{ blobHash: sharedHash }] },
            { undoId: 'u_deleted', ts: tenMinAgo, conversationId: deletedId, workspace: '/tmp/ws', consumed: false, files: [{ blobHash: deletedOnlyHash }] },
          ],
        }),
        'utf-8',
      );

      // 14a. Periodic auto cleanup (pruneDeletedSessions: false) must NOT scan/prune sessions;
      const periodicRes = await runStorageCleanup({ mode: 'auto' });
      assert.equal(periodicRes.ok, true);
      assert.equal(periodicRes.prunedSessions, 0, 'Periodic auto cleanup must skip deleted-session scanning');
      assert.equal(Boolean(loadAgentEditsState()?.editsByConversation?.[deletedId]), true, 'Periodic auto cleanup must leave session scan to startup/SessionStart');

      // 14b. Fail-closed check on POSIX: unreadable conversations/ dir MUST NOT delete any session!
      if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
        const convDirPath = join(cleanAppDir, 'conversations');
        chmodSync(convDirPath, 0o000);
        try {
          const failClosedRes = await runStorageCleanup({ mode: 'auto', pruneDeletedSessions: true });
          assert.equal(failClosedRes.prunedSessions, 0, 'Unreadable session store must fail closed and prune 0 sessions');
          assert.equal(Boolean(loadAgentEditsState()?.editsByConversation?.[deletedId]), true);
        } finally {
          chmodSync(convDirPath, 0o755);
        }
      }

      // 14c. Startup auto cleanup (pruneDeletedSessions: true) prunes deleted session while preserving:
      // alive, brand-new (even with displaced recentEdits or workspace-only), activeConversationId, non-UUID, shared blob, AND freshly-touched concurrent blob!
      const cleanRes = await runStorageCleanup({ mode: 'auto', pruneDeletedSessions: true, activeConversationId: activeOldId });
      assert.equal(cleanRes.ok, true);
      assert.equal(cleanRes.prunedSessions, 1, 'Startup cleanup must prune exactly 1 deleted session');

      const stateAfter = loadAgentEditsState();
      assert.equal(Boolean(stateAfter?.editsByConversation?.[deletedId]), false, 'Deleted session must be removed from editsByConversation');
      assert.equal(Boolean(stateAfter?.conversationWorkspaces?.[deletedId]), false, 'Deleted session must be removed from conversationWorkspaces');
      assert.equal(Boolean(stateAfter?.conversationUpdatedAt?.[deletedId]), false, 'Deleted session must be removed from conversationUpdatedAt');
      assert.equal((stateAfter?.recentEdits || []).some((e) => e.conversationId === deletedId), false, 'Deleted session must be removed from recentEdits');
      assert.equal(Boolean(stateAfter?.editsByConversation?.[aliveId]), true, 'Alive session must be preserved');
      assert.equal(Boolean(stateAfter?.editsByConversation?.[brandNewId]), true, 'Brand-new session with displaced recentEdits must be preserved via conversationUpdatedAt');
      assert.equal(Boolean(stateAfter?.conversationWorkspaces?.[brandNewWsOnlyId]), true, 'Brand-new workspace-only session inside grace period must be preserved');
      assert.equal(Boolean(stateAfter?.editsByConversation?.[activeOldId]), true, 'activeConversationId must be preserved even past grace period');
      assert.equal(Boolean(stateAfter?.editsByConversation?.[nonUuidId]), true, 'Non-UUID session records must never be pruned');

      const idxAfter = loadRewindIndex().entries;
      assert.equal(idxAfter.some((e) => e.conversationId === deletedId), false, 'Deleted session checkpoints must be removed');
      assert.equal(idxAfter.some((e) => e.conversationId === aliveId), true, 'Alive session checkpoints must remain');
      assert.equal(idxAfter.some((e) => e.conversationId === brandNewId), true, 'Brand-new session checkpoints must remain');
      assert.equal(idxAfter.some((e) => e.conversationId === activeOldId), true, 'activeConversationId checkpoints must remain');
      assert.equal(idxAfter.some((e) => e.conversationId === nonUuidId), true, 'Non-UUID checkpoints must remain');
      assert.equal(existsSync(join(cleanDataDir, 'rewind-blobs', deletedOnlyHash)), false, 'Old deleted-session exclusive blob must be swept');
      assert.equal(existsSync(join(cleanDataDir, 'rewind-blobs', deletedFreshTouchedHash)), true, 'Freshly touched blob (<2m grace) must NEVER be deleted even if referenced by a deleted session');
      assert.equal(existsSync(join(cleanDataDir, 'rewind-blobs', sharedHash)), true, 'Blob still referenced by alive session must survive');
      assert.equal(existsSync(join(cleanDataDir, 'rewind-blobs', brandNewHash)), true, 'Brand-new session blob must survive');

      const undoAfter = (JSON.parse(readFileSync(join(cleanDataDir, 'rewind-undo.json'), 'utf-8')) as {
        records: Array<{ conversationId?: string }>;
      }).records;
      assert.equal(undoAfter.some((r) => r.conversationId === deletedId), false, 'Deleted session undo record must be removed');
      assert.equal(undoAfter.some((r) => r.conversationId === aliveId), true, 'Alive session undo record must remain');

      // 14d. PreToolUse hourly GC must NOT prune deleted sessions, while SessionStart hook MUST prune them!
      appendFileSync(
        join(cleanDataDir, 'rewind-index.jsonl'),
        JSON.stringify({ id: 'ckpt_del2', ts: tenMinAgo, conversationId: deletedId2, absPath: '/tmp/ws/gone2.ts', existed: true, blobHash: deletedOnlyHash2, size: 22 }) + '\n',
        'utf-8',
      );
      const curState = loadAgentEditsState();
      assert.ok(curState?.editsByConversation && curState.conversationWorkspaces && curState.recentEdits);
      assert.equal(curState.recentEdits.some((e) => e.conversationId === aliveId), true, 'Alive session entry in recentEdits must survive cleanup');
      curState.editsByConversation[deletedId2] = ['/tmp/ws/gone2.ts'];
      curState.conversationWorkspaces[deletedId2] = '/tmp/ws';
      curState.conversationUpdatedAt = { ...(curState.conversationUpdatedAt || {}), [deletedId2]: tenMinAgo };
      curState.recentEdits.push({ path: '/tmp/ws/gone2.ts', tool: 'edit_file', conversationId: deletedId2, ts: tenMinAgo });
      writeFileSync(join(cleanDataDir, 'agent-edits.json'), JSON.stringify(curState, null, 2), 'utf-8');
      const twoHoursAgo14 = new Date(now - 2 * 60 * 60 * 1000);
      writeFileSync(join(cleanDataDir, '.last-gc'), String(now - 2 * 60 * 60 * 1000), 'utf-8');
      utimesSync(join(cleanDataDir, '.last-gc'), twoHoursAgo14, twoHoursAgo14);

      const preNoPruneTarget = join(tempRoot, 'pre-gc-no-prune.ts');
      writeFileSync(preNoPruneTarget, 'export const z = 1;\n', 'utf-8');
      execFileSync(
        process.execPath,
        [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs'), '--event', 'PreToolUse'],
        {
          cwd: tempRoot,
          env: { ...process.env, PLUGIN_DATA: cleanDataDir, ANTIGRAVITY_APP_DATA_DIR: cleanAppDir },
          input: JSON.stringify({ conversationId: aliveId, workspacePaths: [tempRoot], toolCall: { id: 'tc-pre-noprune', name: 'edit_file', args: { Path: preNoPruneTarget } } }),
          encoding: 'utf-8',
        },
      );
      assert.equal(loadRewindIndex().entries.some((e) => e.conversationId === deletedId2), true, 'PreToolUse hourly GC must NOT scan/prune deleted sessions');

      const ssOut = execFileSync(
        process.execPath,
        [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs'), '--event', 'SessionStart'],
        {
          cwd: tempRoot,
          env: { ...process.env, PLUGIN_DATA: cleanDataDir, ANTIGRAVITY_APP_DATA_DIR: cleanAppDir },
          input: JSON.stringify({ conversationId: aliveId, workspacePaths: ['/tmp/ws'] }),
          encoding: 'utf-8',
        },
      );
      assert.equal(ssOut.trim(), '{}');
      const stateAfterHook = loadAgentEditsState();
      assert.equal(Boolean(stateAfterHook?.editsByConversation?.[deletedId2]), false, 'SessionStart hook must prune deleted session from agent-edits.json');
      assert.equal(existsSync(join(cleanDataDir, 'rewind-blobs', deletedOnlyHash2)), false, 'SessionStart hook must sweep old deleted session exclusive blob');
      assert.equal(loadRewindIndex().entries.some((e) => e.conversationId === deletedId2), false, 'SessionStart hook must prune deleted session checkpoints');
      assert.equal(loadRewindIndex().entries.some((e) => e.conversationId === aliveId), true, 'SessionStart hook must keep alive session checkpoints');
    } finally {
      process.env.PLUGIN_DATA = prevPluginData14;
      process.env.ANTIGRAVITY_APP_DATA_DIR = prevAppData14;
    }
  }
  console.log('   ✓ Automatic cleanup of deleted sessions (storage-manager + SessionStart hook) passed');

  console.log('15. Testing Top-Level Multi-Project Folder Grouping (extraWorkspaces + Worktrees + Other Bucket)...');
  {
    const pgBase = join(tempRoot, 'project-groups');
    const projA = join(pgBase, 'proj-alpha');
    const projB = join(pgBase, 'proj-beta');
    const projBWt = join(projB, '.worktrees', 'feat-beta');
    const extRepo = join(pgBase, 'ext-utils');
    const nonGitScratch = join(pgBase, 'scratch-notes', 'note.md');

    initGitRepo(projA);
    writeFileSync(join(projA, 'a.ts'), 'export const a = 1;\n', 'utf-8');
    execFileSync('git', ['add', '.'], { cwd: projA, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init alpha'], { cwd: projA, stdio: 'ignore' });

    initGitRepo(projB);
    writeFileSync(join(projB, 'b.ts'), 'export const b = 1;\n', 'utf-8');
    execFileSync('git', ['add', '.'], { cwd: projB, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init beta'], { cwd: projB, stdio: 'ignore' });
    mkdirSync(join(projB, '.worktrees'), { recursive: true });
    execFileSync('git', ['worktree', 'add', '-b', 'feat-beta', projBWt], { cwd: projB, stdio: 'ignore' });
    writeFileSync(join(projBWt, 'b.ts'), 'export const b = 2;\n', 'utf-8');

    initGitRepo(extRepo);
    writeFileSync(join(extRepo, 'ext.ts'), 'export const e = 1;\n', 'utf-8');
    execFileSync('git', ['add', '.'], { cwd: extRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init ext'], { cwd: extRepo, stdio: 'ignore' });
    writeFileSync(join(extRepo, 'ext.ts'), 'export const e = 2;\n', 'utf-8');

    mkdirSync(dirname(nonGitScratch), { recursive: true });
    writeFileSync(nonGitScratch, '# scratch\n', 'utf-8');

    const canonA = canonicalizePath(projA);
    const canonB = canonicalizePath(projB);
    const canonBWt = canonicalizePath(projBWt);
    const canonExt = canonicalizePath(extRepo);

    // 15a. Single configured repo with no external edits -> 1 group (UI hides project bar)
    const singleGroupRes = await discoverSessionTargets({
      anchorWorkspace: projA,
      orderedSessionPaths: [],
      skipCache: true,
    });
    assert.equal(singleGroupRes.projectGroups.length, 1, 'Single project with no external edits must have 1 group');
    assert.equal(singleGroupRes.projectGroups[0].id, canonA);
    assert.equal(singleGroupRes.projectGroups[0].isOther, false);
    assert.equal(singleGroupRes.activeProjectGroupId, canonA);

    // 15b. Multi-root Project (projA + projB) with no external edits -> 2 groups, no __other__, projB worktrees grouped under projB
    const twoFoldersRes = await discoverSessionTargets({
      anchorWorkspace: projA,
      extraWorkspaces: [projB],
      orderedSessionPaths: [join(projBWt, 'b.ts')],
      skipCache: true,
    });
    assert.equal(twoFoldersRes.projectGroups.length, 2, 'Two Project folders with no external edits must produce 2 groups without Other');
    assert.deepEqual(
      twoFoldersRes.projectGroups.map((g) => g.id),
      [canonA, canonB],
      'Project groups must preserve Antigravity folder registration order',
    );
    const grpB = twoFoldersRes.projectGroups[1];
    assert.equal(grpB.name, 'proj-beta');
    assert.equal(grpB.targets.includes(canonB), true, 'projB root must belong to projB group');
    assert.equal(grpB.targets.includes(canonBWt), true, 'projB linked worktree must be discovered and grouped under projB');
    assert.equal(grpB.defaultTarget, canonBWt, 'projB defaultTarget must prefer latest session-edited worktree');
    assert.equal(grpB.sessionCount, 1);
    assert.equal(twoFoldersRes.selectedRoot, canonBWt);
    assert.equal(twoFoldersRes.activeProjectGroupId, canonB);

    // 15c. Add external unowned Git repo + non-Git scratch file -> 3rd __other__ group holds ONLY extRepo (not non-Git scratch)
    const withOtherRes = await discoverSessionTargets({
      anchorWorkspace: projA,
      extraWorkspaces: [projB],
      orderedSessionPaths: [join(projBWt, 'b.ts'), nonGitScratch, join(extRepo, 'ext.ts')],
      skipCache: true,
    });
    assert.equal(withOtherRes.projectGroups.length, 3, 'External Git repo must create 3rd Other group');
    assert.deepEqual(
      withOtherRes.projectGroups.map((g) => g.id),
      [canonA, canonB, OTHER_PROJECT_GROUP_ID],
    );
    const grpOther = withOtherRes.projectGroups[2];
    assert.equal(grpOther.isOther, true);
    assert.deepEqual(grpOther.targets, [canonExt], 'Other group must include external Git repo and exclude non-Git scratch');
    assert.equal(grpOther.defaultTarget, canonExt);
    assert.equal(grpOther.sessionCount, 1);
    assert.equal(withOtherRes.selectedRoot, canonExt);
    assert.equal(withOtherRes.activeProjectGroupId, OTHER_PROJECT_GROUP_ID);

    // 15d. Explicitly selecting projA switches activeProjectGroupId back to projA while keeping all 3 groups
    const switchBackRes = await discoverSessionTargets({
      anchorWorkspace: projA,
      extraWorkspaces: [projB],
      explicitTarget: projA,
      orderedSessionPaths: [join(projBWt, 'b.ts'), join(extRepo, 'ext.ts')],
      skipCache: true,
    });
    assert.equal(switchBackRes.projectGroups.length, 3);
    assert.equal(switchBackRes.selectedRoot, canonA);
    assert.equal(switchBackRes.activeProjectGroupId, canonA);
  }
  console.log('   ✓ Top-level multi-project folder grouping (extraWorkspaces + worktrees + Other bucket) passed');

  console.log('16. Testing Smart Opened-IDE Detection, Clean IDE Errors, Historical Turn Diff & Batch Diff...');
  {
    // 16a. JetBrains recentProjects.xml & VS Code storage.json parsers
    const fakeHome = join(tempRoot, 'fake-home');
    const jbProjA = join(fakeHome, 'code', 'alpha & beta');
    const jbProjClosed = join(fakeHome, 'code', 'closed-proj');
    const jbXml = `<application><component name="RecentProjectsManager"><option name="additionalInfo"><map>
      <entry key="$USER_HOME$/code/alpha &amp; beta"><value><RecentProjectMetaInfo opened="true" /></value></entry>
      <entry key="$USER_HOME$/code/closed-proj"><value><RecentProjectMetaInfo frameTitle="closed" /></value></entry>
    </map></option></component></application>`;
    const jbParsed = parseJetBrainsRecentProjectsXml(jbXml, fakeHome);
    assert.deepEqual(jbParsed, [canonicalizePath(jbProjA)], 'Must extract only opened="true" JetBrains projects with decoded entities');
    assert.equal(jbParsed.includes(canonicalizePath(jbProjClosed)), false);

    const vscFolderA = join(tempRoot, 'vsc-open-a');
    const vscFolderB = join(tempRoot, 'vsc-open-b');
    const toFileUri = (p: string): string => `file://${p.replace(/\\/g, '/').startsWith('/') ? '' : '/'}${p.replace(/\\/g, '/')}`;
    const vscStorage = JSON.stringify({
      windowsState: {
        lastActiveWindow: { folder: toFileUri(vscFolderA) },
        openedWindows: [{ folder: toFileUri(vscFolderB) }],
      },
    });
    const vscParsed = parseVsCodeStorageJson(vscStorage);
    assert.deepEqual(vscParsed, [canonicalizePath(vscFolderA), canonicalizePath(vscFolderB)]);

    // 16b. recommendIdeForWorkspace priority: running IDE holding folder open > saved preference
    const mockWs = join(tempRoot, 'smart-ide-ws');
    const mockSub = join(mockWs, 'packages', 'web');
    mkdirSync(mockSub, { recursive: true });
    rememberWorkspaceIde(canonicalizePath(mockWs), 'idea');
    const mockIdes = [
      { id: 'idea', installed: true, running: true },
      { id: 'zed', installed: true, running: true },
      { id: 'vscode', installed: true, running: false },
    ];
    const openedInZed = new Map([['zed', [canonicalizePath(mockWs)]]]);
    assert.equal(
      recommendIdeForWorkspace(mockIdes, mockWs, [], { openedWorkspacesByIde: openedInZed }),
      'zed',
      'Running IDE that has current folder open must override saved workspace IDE',
    );
    assert.equal(
      recommendIdeForWorkspace(mockIdes, mockSub, [], { openedWorkspacesByIde: openedInZed }),
      'zed',
      'Child folder inside an opened monorepo root must also match that running IDE',
    );
    const openedInBoth = new Map([
      ['zed', [canonicalizePath(mockWs)]],
      ['idea', [canonicalizePath(mockWs)]],
    ]);
    assert.equal(
      recommendIdeForWorkspace(mockIdes, mockWs, [], { openedWorkspacesByIde: openedInBoth }),
      'idea',
      'When two running IDEs both have the folder open, saved preference must break the tie',
    );
    assert.equal(
      recommendIdeForWorkspace(mockIdes, mockWs, [], { openedWorkspacesByIde: new Map() }),
      'idea',
      'When no running IDE has the folder open, must fall back to saved workspace IDE',
    );
    assert.equal(
      matchOpenedIdeForWorkspace(mockIdes, mockWs, new Map([['vscode', [canonicalizePath(mockWs)]]])),
      null,
      'Non-running IDE must never be matched as currently open',
    );

    // 16c. cleanIdeProcessError filters harmless JVM/agent noise and keeps stdout error + exit code
    const noisyStderr = [
      'WARNING: package jdk.internal.org.objectweb.asm not in java.base',
      'WARNING: package jdk.internal.org.objectweb.asm.tree not in java.base',
      '================',
      'ja-netfilter 2022.2.0',
      'A javaagent framework :)',
    ].join('\n');
    assert.equal(cleanIdeProcessError('', noisyStderr, 1, null), '进程退出码 1');
    assert.equal(
      cleanIdeProcessError('Cannot connect to running IDE instance', noisyStderr, 1, null),
      'Cannot connect to running IDE instance (exit 1)',
    );

    // 16d. Historical Turn-scoped & Session-scoped external Diff reconstruction (#10 + #6)
    const tdRepo = join(tempRoot, 'turn-diff-repo');
    initGitRepo(tdRepo);
    const tdFile = join(tdRepo, 'src', 'calc.ts');
    const tdFile2 = join(tdRepo, 'src', 'extra.ts');
    mkdirSync(join(tdRepo, 'src'), { recursive: true });
    writeFileSync(tdFile, 'export const v = 0;\n', 'utf-8');
    writeFileSync(tdFile2, 'export const e = 0;\n', 'utf-8');
    writeFileSync(join(tdRepo, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf-8');
    execFileSync('git', ['add', '.'], { cwd: tdRepo, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init v0'], { cwd: tdRepo, stdio: 'ignore' });

    // Simulate pre-session change (v0 -> v1), Turn 1 (v1 -> v2), Turn 2 (v2 -> v3 + extra.ts)
    const v1 = 'export const v = 1;\n';
    const v2 = 'export const v = 2;\n';
    const v3 = 'export const v = 3;\n';
    writeFileSync(tdFile, v3, 'utf-8');
    writeFileSync(tdFile2, 'export const e = 2;\n', 'utf-8');
    writeFileSync(join(tdRepo, 'package-lock.json'), '{"lockfileVersion":4}\n', 'utf-8');

    const tdConvId = '55555555-5555-4555-8555-555555555555';
    const tdLogsDir = join(tempAppData, 'brain', tdConvId, '.system_generated', 'logs');
    mkdirSync(tdLogsDir, { recursive: true });
    const canonTdFile = canonicalizePath(tdFile);
    const canonTdFile2 = canonicalizePath(tdFile2);
    writeFileSync(
      join(tdLogsDir, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Turn 1 update calc', created_at: '2026-12-01T10:00:00Z' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T10:00:02Z',
          tool_calls: [{ id: 'tc_td_1', name: 'edit_file', args: { Path: canonTdFile, Target: 'export const v = 1;', Replacement: 'export const v = 2;' } }],
        }),
        JSON.stringify({ type: 'GENERIC', tool_call_id: 'tc_td_1', content: `Made 1 replacement in ${canonTdFile} starting at line 1` }),
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Turn 2 update calc and extra', created_at: '2026-12-01T10:01:00Z' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T10:01:02Z',
          tool_calls: [
            { id: 'tc_td_2', name: 'edit_file', args: { Path: canonTdFile, Target: 'export const v = 2;', Replacement: 'export const v = 3;' } },
            { id: 'tc_td_3', name: 'edit_file', args: { Path: canonTdFile2, Target: 'export const e = 0;', Replacement: 'export const e = 2;' } },
          ],
        }),
        JSON.stringify({ type: 'GENERIC', tool_call_id: 'tc_td_2', content: `Made 1 replacement in ${canonTdFile} starting at line 1` }),
        JSON.stringify({ type: 'GENERIC', tool_call_id: 'tc_td_3', content: `Made 1 replacement in ${canonTdFile2} starting at line 1` }),
      ].join('\n') + '\n',
      'utf-8',
    );

    // First test WITHOUT PreToolUse snapshots (reverse-patch historical turn reconstruction)
    invalidateRewindCaches();
    const t1NoSnap = await resolveScopedFileBeforeAfter({
      workspace: tdRepo,
      relPath: 'src/calc.ts',
      scope: 'turn',
      conversationId: tdConvId,
      turnNumber: 1,
    });
    assert.ok(t1NoSnap.ok);
    assert.equal(t1NoSnap.beforeBuf.toString('utf-8'), v1, 'Turn 1 without snapshot must reconstruct v1 as before');
    assert.equal(t1NoSnap.afterBuf.toString('utf-8'), v2, 'Turn 1 without snapshot must reconstruct v2 (NOT v3!) as after');
    assert.equal(t1NoSnap.canUseLiveRightFile, false, 'Historical Turn 1 must use snapshot right file, never live Turn 2 file');

    // Now write exact PreToolUse snapshots for Turn 1 (v1) and Turn 2 (v2)
    const blobsDir16 = join(tempDataDir, 'rewind-blobs');
    mkdirSync(blobsDir16, { recursive: true });
    const { createHash } = await import('node:crypto');
    const hashV1 = createHash('sha256').update(v1).digest('hex');
    const hashV2 = createHash('sha256').update(v2).digest('hex');
    writeFileSync(join(blobsDir16, hashV1), v1, 'utf-8');
    writeFileSync(join(blobsDir16, hashV2), v2, 'utf-8');
    appendFileSync(
      join(tempDataDir, 'rewind-index.jsonl'),
      [
        JSON.stringify({ id: 'ckpt_td_1', ts: Date.parse('2026-12-01T10:00:01Z'), conversationId: tdConvId, toolCallId: 'tc_td_1', absPath: canonTdFile, existed: true, blobHash: hashV1, size: v1.length }),
        JSON.stringify({ id: 'ckpt_td_2', ts: Date.parse('2026-12-01T10:01:01Z'), conversationId: tdConvId, toolCallId: 'tc_td_2', absPath: canonTdFile, existed: true, blobHash: hashV2, size: v2.length }),
      ].join('\n') + '\n',
      'utf-8',
    );
    invalidateRewindCaches();

    const t1WithSnap = await resolveScopedFileBeforeAfter({
      workspace: tdRepo,
      relPath: 'src/calc.ts',
      scope: 'turn',
      conversationId: tdConvId,
      turnNumber: 1,
    });
    assert.ok(t1WithSnap.ok);
    assert.equal(t1WithSnap.beforeBuf.toString('utf-8'), v1);
    assert.equal(t1WithSnap.afterBuf.toString('utf-8'), v2);
    assert.equal(t1WithSnap.canUseLiveRightFile, false);

    const t2WithSnap = await resolveScopedFileBeforeAfter({
      workspace: tdRepo,
      relPath: 'src/calc.ts',
      scope: 'turn',
      conversationId: tdConvId,
      turnNumber: 2,
    });
    assert.ok(t2WithSnap.ok);
    assert.equal(t2WithSnap.beforeBuf.toString('utf-8'), v2);
    assert.equal(t2WithSnap.afterBuf.toString('utf-8'), v3);
    assert.equal(t2WithSnap.canUseLiveRightFile, true, 'Latest turn may open live disk file on right side for direct editing');

    const sessSnap = await resolveScopedFileBeforeAfter({
      workspace: tdRepo,
      relPath: 'src/calc.ts',
      scope: 'session',
      conversationId: tdConvId,
    });
    assert.ok(sessSnap.ok);
    assert.equal(sessSnap.beforeBuf.toString('utf-8'), 'export const v = 0;\n', 'Uncommitted session diff must match sidebar/README and compare against HEAD (v0)');
    assert.equal(sessSnap.afterBuf.toString('utf-8'), v3);

    const gitSnap = await resolveScopedFileBeforeAfter({
      workspace: tdRepo,
      relPath: 'src/calc.ts',
      scope: 'git',
      conversationId: tdConvId,
    });
    assert.ok(gitSnap.ok);
    assert.equal(gitSnap.beforeBuf.toString('utf-8'), 'export const v = 0;\n', 'Git diff must compare against HEAD (v0)');
    assert.equal(gitSnap.afterBuf.toString('utf-8'), v3);

    // 16d-2. D11: MM net-zero working tree & AD staged-then-deleted must resolve staged content for external IDE
    const mmFile = join(tdRepo, 'src', 'staged-only.ts');
    writeFileSync(mmFile, 'export const s = 0;\n', 'utf-8');
    execFileSync('git', ['add', 'src/staged-only.ts'], { cwd: tdRepo });
    execFileSync('git', ['commit', '-m', 'add staged-only'], { cwd: tdRepo, stdio: 'ignore' });
    writeFileSync(mmFile, 'export const s = 1;\n', 'utf-8');
    execFileSync('git', ['add', 'src/staged-only.ts'], { cwd: tdRepo });
    writeFileSync(mmFile, 'export const s = 0;\n', 'utf-8');
    const mmResolved = await resolveScopedFileBeforeAfter({ workspace: tdRepo, relPath: 'src/staged-only.ts', scope: 'git' });
    assert.equal(mmResolved.ok, true);
    if (mmResolved.ok) {
      assert.equal(mmResolved.beforeBuf.toString('utf-8'), 'export const s = 0;\n');
      assert.equal(mmResolved.afterBuf.toString('utf-8'), 'export const s = 1;\n', 'MM net-zero must fall back to staged blob');
      assert.equal(mmResolved.source, 'git-staged');
    }
    const adIdeFile = join(tdRepo, 'src', 'ad-ide.ts');
    writeFileSync(adIdeFile, 'export const ad = 1;\n', 'utf-8');
    execFileSync('git', ['add', 'src/ad-ide.ts'], { cwd: tdRepo });
    rmSync(adIdeFile);
    const adResolved = await resolveScopedFileBeforeAfter({ workspace: tdRepo, relPath: 'src/ad-ide.ts', scope: 'git' });
    assert.equal(adResolved.ok, true, `AD external diff resolution failed: ${adResolved.ok ? '' : adResolved.error}`);
    if (adResolved.ok) {
      assert.equal(adResolved.beforeExisted, false);
      assert.equal(adResolved.afterBuf.toString('utf-8'), 'export const ad = 1;\n');
      assert.equal(adResolved.source, 'git-staged');
    }
    // Clean up extra staged test files before batch checks
    execFileSync('git', ['reset', '-q', 'HEAD', '--', 'src/staged-only.ts', 'src/ad-ide.ts'], { cwd: tdRepo });

    // Unmerged conflict file whose working tree matches HEAD must NOT be misclassified as STAGED-DELETED
    const uuIdeRepo = join(tempRoot, 'uu-ide-repo');
    initGitRepo(uuIdeRepo);
    const uuFile = join(uuIdeRepo, 'conflict.txt');
    writeFileSync(uuFile, 'base\n', 'utf-8');
    execFileSync('git', ['add', 'conflict.txt'], { cwd: uuIdeRepo });
    execFileSync('git', ['commit', '-m', 'base'], { cwd: uuIdeRepo, stdio: 'ignore' });
    execFileSync('git', ['checkout', '-b', 'other'], { cwd: uuIdeRepo, stdio: 'ignore' });
    writeFileSync(uuFile, 'theirs\n', 'utf-8');
    execFileSync('git', ['commit', '-am', 'theirs'], { cwd: uuIdeRepo, stdio: 'ignore' });
    execFileSync('git', ['checkout', 'main'], { cwd: uuIdeRepo, stdio: 'ignore' });
    writeFileSync(uuFile, 'ours\n', 'utf-8');
    execFileSync('git', ['commit', '-am', 'ours'], { cwd: uuIdeRepo, stdio: 'ignore' });
    try {
      execFileSync('git', ['merge', 'other'], { cwd: uuIdeRepo, stdio: 'ignore' });
    } catch {
      // Expected merge conflict
    }
    writeFileSync(uuFile, 'ours\n', 'utf-8');
    const uuResolved = await resolveScopedFileBeforeAfter({ workspace: uuIdeRepo, relPath: 'conflict.txt', scope: 'git' });
    assert.equal(uuResolved.ok, true);
    if (uuResolved.ok) {
      assert.notEqual(uuResolved.rightTag, 'STAGED-DELETED', 'Unmerged conflict matching HEAD must NOT be reported as STAGED-DELETED');
      assert.equal(uuResolved.afterExisted, true);
    }

    // 16d-3. D12: Committed session file falls back to provable earliest snapshot (v1 -> v3),
    // and never mislabels a later intermediate snapshot as SESSION-BEFORE when first edit lacks a snapshot
    const committedRepo = join(tempRoot, 'committed-session-repo');
    initGitRepo(committedRepo);
    const cFile = join(committedRepo, 'a.ts');
    writeFileSync(cFile, 'export const a = 0;\n', 'utf-8');
    execFileSync('git', ['add', '.'], { cwd: committedRepo });
    execFileSync('git', ['commit', '-m', 'v0'], { cwd: committedRepo, stdio: 'ignore' });
    writeFileSync(cFile, 'export const a = 3;\n', 'utf-8');
    execFileSync('git', ['commit', '-am', 'commit session edits'], { cwd: committedRepo, stdio: 'ignore' });

    const cConv = '56666666-5555-4555-8555-555555555555';
    const cLogs = join(tempAppData, 'brain', cConv, '.system_generated', 'logs');
    mkdirSync(cLogs, { recursive: true });
    const canonCFile = canonicalizePath(cFile);
    writeFileSync(
      join(cLogs, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-01T11:00:00Z', content: 'Edit twice' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T11:00:02Z',
          tool_calls: [
            { id: 'c_op1', name: 'write_file', args: { Path: canonCFile, Content: 'export const a = 2;\n', Overwrite: true } },
            { id: 'c_op2', name: 'write_file', args: { Path: canonCFile, Content: 'export const a = 3;\n', Overwrite: true } },
          ],
        }),
        JSON.stringify({ type: 'GENERIC', tool_call_id: 'c_op1', content: `Wrote ${canonCFile}` }),
        JSON.stringify({ type: 'GENERIC', tool_call_id: 'c_op2', content: `Wrote ${canonCFile}` }),
      ].join('\n') + '\n',
      'utf-8',
    );
    const hashMid = createHash('sha256').update('export const a = 2;\n').digest('hex');
    writeFileSync(join(blobsDir16, hashMid), 'export const a = 2;\n', 'utf-8');
    appendFileSync(
      join(tempDataDir, 'rewind-index.jsonl'),
      JSON.stringify({ id: 'ckpt_c_2', ts: Date.parse('2026-12-01T11:00:03Z'), conversationId: cConv, toolCallId: 'c_op2', absPath: canonCFile, existed: true, blobHash: hashMid, size: 20 }) + '\n',
      'utf-8',
    );
    invalidateRewindCaches();
    const midOnlySess = await resolveScopedFileBeforeAfter({ workspace: committedRepo, relPath: 'a.ts', scope: 'session', conversationId: cConv });
    assert.equal(midOnlySess.ok, true);
    if (midOnlySess.ok) {
      assert.notEqual(midOnlySess.source, 'session-snapshot', 'Must NOT label intermediate c_op2 snapshot as SESSION-BEFORE');
    }
    const hashStart = createHash('sha256').update('export const a = 1;\n').digest('hex');
    writeFileSync(join(blobsDir16, hashStart), 'export const a = 1;\n', 'utf-8');
    appendFileSync(
      join(tempDataDir, 'rewind-index.jsonl'),
      JSON.stringify({ id: 'ckpt_c_1', ts: Date.parse('2026-12-01T11:00:01Z'), conversationId: cConv, toolCallId: 'c_op1', absPath: canonCFile, existed: true, blobHash: hashStart, size: 20 }) + '\n',
      'utf-8',
    );
    invalidateRewindCaches();
    const provableSess = await resolveScopedFileBeforeAfter({ workspace: committedRepo, relPath: 'a.ts', scope: 'session', conversationId: cConv });
    assert.equal(provableSess.ok, true);
    if (provableSess.ok) {
      assert.equal(provableSess.source, 'session-snapshot');
      assert.equal(provableSess.beforeBuf.toString('utf-8'), 'export const a = 1;\n');
      assert.equal(provableSess.afterBuf.toString('utf-8'), 'export const a = 3;\n');
    }

    // 16e. Batch all-files diff resolution per scope + recursive diff-cache cleanup
    const batchT1 = await resolveAllScopedFilesBeforeAfter({
      workspace: tdRepo,
      scope: 'turn',
      conversationId: tdConvId,
      turnNumber: 1,
    });
    assert.ok(batchT1.ok);
    assert.deepEqual(batchT1.files.map((f) => f.relPath), ['src/calc.ts'], 'Turn 1 batch diff must include only Turn 1 files');

    const batchGitCodeOnly = await resolveAllScopedFilesBeforeAfter({
      workspace: tdRepo,
      scope: 'git',
      hideNoise: true,
    });
    assert.ok(batchGitCodeOnly.ok);
    assert.equal(batchGitCodeOnly.files.some((f) => f.relPath === 'package-lock.json'), false, 'hideNoise must exclude lockfiles in git batch diff');
    assert.equal(batchGitCodeOnly.files.some((f) => f.relPath === 'src/calc.ts'), true);

    const batchDir = join(tempDataDir, 'diff-cache', 'batch-turn-1-abcd1234', 'before');
    mkdirSync(batchDir, { recursive: true });
    writeFileSync(join(batchDir, 'calc.ts'), v1, 'utf-8');
    const statsWithBatch = getStorageStats();
    assert.ok((statsWithBatch.diffCacheBytes ?? 0) >= v1.length, 'getStorageStats must count files inside diff-cache/batch-* subdirectories');
    await runStorageCleanup({ mode: 'manual' });
    assert.equal(existsSync(join(tempDataDir, 'diff-cache', 'batch-turn-1-abcd1234')), false, 'Manual cleanup must recursively remove diff-cache/batch-* directories');

    // 16f. Historical turn not touched by later turns must isolate post-turn manual edits;
    // session batch diff must preserve staged Git rename mapping; in-repo symlink retarget must explain sidebar fallback
    const extraDiffRepo = join(tempRoot, 'extra-diff-cases');
    initGitRepo(extraDiffRepo);
    const histFile = join(extraDiffRepo, 'only-t1.ts');
    const t2OtherFile = join(extraDiffRepo, 'only-t2.ts');
    const oldRenamedFile = join(extraDiffRepo, 'old-name.txt');
    const oneTarget = join(extraDiffRepo, 'one.txt');
    const twoTarget = join(extraDiffRepo, 'two.txt');
    writeFileSync(histFile, 'export const h = 1;\n', 'utf-8');
    writeFileSync(t2OtherFile, 'export const o = 1;\n', 'utf-8');
    writeFileSync(oldRenamedFile, 'before rename line\n', 'utf-8');
    writeFileSync(oneTarget, 'one contents\n', 'utf-8');
    writeFileSync(twoTarget, 'two contents\n', 'utf-8');
    let extraSymlinkOk = true;
    try {
      symlinkSync('one.txt', join(extraDiffRepo, 'active'));
    } catch (err: unknown) {
      if (process.platform === 'win32' && (err as NodeJS.ErrnoException)?.code === 'EPERM') extraSymlinkOk = false;
      else throw err;
    }
    execFileSync('git', ['add', '.'], { cwd: extraDiffRepo });
    execFileSync('git', ['commit', '-m', 'init extra diff cases'], { cwd: extraDiffRepo, stdio: 'ignore' });

    // Stage rename and edit new path
    execFileSync('git', ['mv', 'old-name.txt', 'new-name.txt'], { cwd: extraDiffRepo });
    const newRenamedFile = join(extraDiffRepo, 'new-name.txt');
    writeFileSync(newRenamedFile, 'before rename line\nedited by agent\n', 'utf-8');
    // Turn 1 edits histFile (v1 -> v2), Turn 2 edits only t2OtherFile + newRenamedFile, then user appends manual-only to histFile
    writeFileSync(histFile, 'export const h = 2;\n// manual-only\n', 'utf-8');
    writeFileSync(t2OtherFile, 'export const o = 2;\n', 'utf-8');

    const extraConv = '57777777-6666-4666-8666-666666666666';
    const extraLogs = join(tempAppData, 'brain', extraConv, '.system_generated', 'logs');
    mkdirSync(extraLogs, { recursive: true });
    const canonHistFile = canonicalizePath(histFile);
    const canonT2Other = canonicalizePath(t2OtherFile);
    const canonNewRenamed = canonicalizePath(newRenamedFile);
    writeFileSync(
      join(extraLogs, 'transcript.jsonl'),
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-01T12:00:00Z', content: 'Turn 1' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T12:00:02Z',
          tool_calls: [{ id: 'ex_t1', name: 'edit_file', args: { Path: canonHistFile, Target: 'export const h = 1;', Replacement: 'export const h = 2;' } }],
        }),
        JSON.stringify({ type: 'GENERIC', tool_call_id: 'ex_t1', content: `Made 1 replacement in ${canonHistFile} starting at line 1` }),
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-01T12:01:00Z', content: 'Turn 2' }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          created_at: '2026-12-01T12:01:02Z',
          tool_calls: [
            { id: 'ex_t2_a', name: 'edit_file', args: { Path: canonT2Other, Target: 'export const o = 1;', Replacement: 'export const o = 2;' } },
            { id: 'ex_t2_b', name: 'edit_file', args: { Path: canonNewRenamed, Target: 'before rename line', Replacement: 'before rename line\nedited by agent' } },
          ],
        }),
        JSON.stringify({ type: 'GENERIC', tool_call_id: 'ex_t2_a', content: `Made 1 replacement in ${canonT2Other} starting at line 1` }),
        JSON.stringify({ type: 'GENERIC', tool_call_id: 'ex_t2_b', content: `Made 1 replacement in ${canonNewRenamed} starting at line 1` }),
      ].join('\n') + '\n',
      'utf-8',
    );
    const hBefore = 'export const h = 1;\n';
    const hashHBefore = createHash('sha256').update(hBefore).digest('hex');
    const oBefore = 'export const o = 1;\n';
    const hashOBefore = createHash('sha256').update(oBefore).digest('hex');
    mkdirSync(blobsDir16, { recursive: true });
    writeFileSync(join(blobsDir16, hashHBefore), hBefore, 'utf-8');
    writeFileSync(join(blobsDir16, hashOBefore), oBefore, 'utf-8');
    appendFileSync(
      join(tempDataDir, 'rewind-index.jsonl'),
      [
        JSON.stringify({ id: 'ckpt_ex_1', ts: Date.parse('2026-12-01T12:00:01Z'), conversationId: extraConv, toolCallId: 'ex_t1', absPath: canonHistFile, existed: true, blobHash: hashHBefore, size: hBefore.length }),
        JSON.stringify({ id: 'ckpt_ex_2', ts: Date.parse('2026-12-01T12:01:01Z'), conversationId: extraConv, toolCallId: 'ex_t2_a', absPath: canonT2Other, existed: true, blobHash: hashOBefore, size: oBefore.length }),
      ].join('\n') + '\n',
      'utf-8',
    );
    invalidateRewindCaches();

    const histTurn1 = await resolveScopedFileBeforeAfter({
      workspace: extraDiffRepo,
      relPath: 'only-t1.ts',
      scope: 'turn',
      conversationId: extraConv,
      turnNumber: 1,
    });
    assert.ok(histTurn1.ok);
    assert.equal(histTurn1.beforeBuf.toString('utf-8'), 'export const h = 1;\n');
    assert.equal(histTurn1.afterBuf.toString('utf-8'), 'export const h = 2;\n', 'Historical turn diff must NOT include manual edits made after subsequent turns');
    assert.equal(histTurn1.canUseLiveRightFile, false, 'Historical turn diff must NOT open live disk file');

    const latestTurn2 = await resolveScopedFileBeforeAfter({
      workspace: extraDiffRepo,
      relPath: 'only-t2.ts',
      scope: 'turn',
      conversationId: extraConv,
      turnNumber: 2,
    });
    assert.ok(latestTurn2.ok);
    assert.equal(latestTurn2.canUseLiveRightFile, true, 'Latest turn keeps live disk right file for direct editing');

    const sessionBatch = await resolveAllScopedFilesBeforeAfter({
      workspace: extraDiffRepo,
      scope: 'session',
      conversationId: extraConv,
    });
    assert.ok(sessionBatch.ok);
    const renamedSnap = sessionBatch.files.find((f) => f.relPath === 'new-name.txt');
    assert.ok(renamedSnap, 'Session batch diff must include edited renamed file');
    assert.equal(renamedSnap.beforeExisted, true, 'Session batch diff must resolve HEAD via rename oldPath instead of treating as new file');
    assert.equal(renamedSnap.beforeBuf.toString('utf-8'), 'before rename line\n');

    if (extraSymlinkOk) {
      rmSync(join(extraDiffRepo, 'active'));
      symlinkSync('two.txt', join(extraDiffRepo, 'active'));
      const symRes = await resolveScopedFileBeforeAfter({
        workspace: extraDiffRepo,
        relPath: 'active',
        scope: 'git',
      });
      assert.equal(symRes.ok, false, 'In-repo symlink retarget must fail cleanly instead of diffing target against itself');
      if (!symRes.ok) {
        assert.match(symRes.error, /符号链接/);
      }
    }
  }
  console.log('   ✓ Smart opened-IDE detection, clean IDE errors, historical turn diff & batch diff passed');
}
