import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { register } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { computeNonGitFilesSig, handleFileDiffRequest, handleRewindRequest } from '../../src/server/api-handlers.ts';
import { analyzeWorkspaceDiff, getSingleFileDiff, parseUnifiedDiff } from '../../src/server/diff-engine.ts';
import { resolveAllScopedFilesBeforeAfter, resolveScopedFileBeforeAfter } from '../../src/server/diff-snapshot-resolver.ts';
import { normalizeNoIndexPatchHeaders, runGitNoIndexDiff } from '../../src/server/ide-diff-launcher.ts';
import { IDE_SPECS, buildUrl } from '../../src/server/ide-manager.ts';
import { parseVsCodeStorageJson } from '../../src/server/ide-workspace-detector.ts';
import { canonicalizePath } from '../../src/server/path-safety.ts';
import { discoverSessionTargets, isDirectMemberOfRoot } from '../../src/server/worktree-discovery.ts';
import { getAllDataDirs, loadAgentEditsState } from '../../src/server/prefs-store.ts';
import { invalidateRewindCaches, rewindChanges, undoRewind } from '../../src/server/rewind-engine.ts';
import { releaseExclusiveLock, tryAcquireExclusiveLock } from '../../src/server/runtime-utils.ts';
import { runStorageCleanup } from '../../src/server/storage-manager.ts';
import {
  buildSessionFallbackFiles,
  buildTurnView,
  getSessionSingleFileDiff,
  getTurnSingleFileDiff,
  invalidateTranscriptCache,
  parseConversationTurns,
} from '../../src/server/transcript-tracker.ts';
import type { DiffFileCard, DiffHunk } from '../../src/shared/types.ts';
import {
  canRewindFileCard,
  computeActiveTurnNumber,
  filterFileCards,
  makeCardKey,
  pathToFileUri,
  resolveCommentLineMeta,
  shouldApplyHideNoise,
  splitHunkIntoSections,
  uriToPath,
} from '../../src/shared/web-pure.ts';
import { createTranslator } from '../../src/web/i18n.ts';
import type { TestContext } from './harness.ts';

export async function run(ctx: TestContext): Promise<void> {
  const { REPO_ROOT, tempRoot, tempDataDir, tempAppData, initGitRepo } = ctx;
  console.log('17. Testing audit regressions (transcript errors/tools, binary/large untracked, historical unwind, API routes, locks & web logic)...');

  // 17a. Transcript uppercase ERROR + step-error envelope (>400 chars) & write_to_file / replace_file_content / multi_replace_file_content
  const auditRepo = join(tempRoot, 'audit-repo');
  initGitRepo(auditRepo);
  const fA = join(auditRepo, 'a.ts');
  const fB = join(auditRepo, 'b.ts');
  const fC = join(auditRepo, 'c.ts');
  const fOnlyGit = join(auditRepo, 'only-git.ts');
  writeFileSync(fA, 'export const a = 1;\nexport const a2 = 2;\n', 'utf-8');
  writeFileSync(fB, 'export const b = 1;\n', 'utf-8');
  writeFileSync(fOnlyGit, 'export const g = 1;\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: auditRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: auditRepo, stdio: 'ignore' });

  // Modify fOnlyGit in git only (not in transcript turn)
  writeFileSync(fOnlyGit, 'export const g = 999;\n', 'utf-8');
  // Apply succeeded edits for fA, fB, fC
  writeFileSync(fA, 'export const a = 10;\nexport const a2 = 20;\n', 'utf-8');
  writeFileSync(fB, 'export const b = 2;\n', 'utf-8');
  writeFileSync(fC, 'export const c = 3;\n', 'utf-8');

  const convId = '88888888-9999-4aaa-8bbb-cccccccccccc';
  const logsDir = join(tempAppData, 'brain', convId, '.system_generated', 'logs');
  mkdirSync(logsDir, { recursive: true });
  const longErrorDetail = 'Encountered error in step execution: ' + 'verbose stack trace context '.repeat(25);
  writeFileSync(
    join(logsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-04T01:00:00Z', content: 'Edit with multiple tools and one failure' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-04T01:00:01Z',
        tool_calls: [
          {
            id: 'call_fail_upper',
            name: 'edit_file',
            args: { Path: canonicalizePath(fOnlyGit), Target: 'export const g = 1;', Replacement: 'export const g = 2;' },
          },
          {
            id: 'call_replace',
            name: 'replace_file_content',
            args: { TargetFile: canonicalizePath(fB), TargetContent: 'export const b = 1;', ReplacementContent: 'export const b = 2;', StartLine: 1 },
          },
          {
            id: 'call_multi',
            name: 'multi_replace_file_content',
            args: {
              TargetFile: canonicalizePath(fA),
              ReplacementChunks: [
                { TargetContent: 'export const a = 1;', ReplacementContent: 'export const a = 10;', StartLine: 1 },
                { TargetContent: 'export const a2 = 2;', ReplacementContent: 'export const a2 = 20;', StartLine: 2 },
              ],
            },
          },
          {
            id: 'call_write_to',
            name: 'write_to_file',
            args: { TargetFile: canonicalizePath(fC), CodeContent: 'export const c = 3;\n', Overwrite: false },
          },
        ],
      }),
      // Uppercase status: "ERROR" + >400 char step-error envelope MUST fail call_fail_upper!
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'call_fail_upper', status: 'ERROR', content: longErrorDetail }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'call_replace', content: 'Successfully replaced content in b.ts' }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'call_multi', content: 'Successfully replaced chunks in a.ts' }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'call_write_to', content: `Created ${canonicalizePath(fC)}` }),
    ].join('\n') + '\n',
    'utf-8',
  );

  invalidateTranscriptCache(convId);
  const tv = await buildTurnView(convId, auditRepo);
  assert.equal(tv.hasTurns, true);
  const tvPaths = (tv.files || []).map((f) => f.path).sort();
  assert.deepEqual(tvPaths, ['a.ts', 'b.ts', 'c.ts'], 'Failed uppercase ERROR edit must be excluded while replace/multi/write_to_file are included');

  // Committed fallback card for write_to_file must carry committedFallback: true (prevents misleading "Remove new file" UI prompt)
  const fallbackCards = await buildSessionFallbackFiles(convId, auditRepo, new Set());
  const cFallback = fallbackCards.find((f) => f.path === 'c.ts');
  assert.ok(cFallback, 'write_to_file card must appear in session fallback');
  assert.equal(cFallback.committedFallback, true, 'Session fallback cards must set committedFallback: true');

  // 17b. API route handler checks: turn-scope non-bleed + traversal block + anchor forwarding
  const turnNonBleed = await handleFileDiffRequest({
    workspace: auditRepo,
    path: 'only-git.ts',
    scope: 'turn',
    conversationId: convId,
  });
  assert.equal(turnNonBleed.status, 200);
  assert.equal(turnNonBleed.body.ok, false, '/api/file-diff in turn scope must NOT fall through to Git HEAD diff');

  const traversalRes = await handleFileDiffRequest({
    workspace: auditRepo,
    path: '../escape.ts',
    scope: 'git',
  });
  assert.equal(traversalRes.status, 400, '/api/file-diff must reject ../ path traversal with 400');

  const nonexistentTurnRes = await handleFileDiffRequest({
    workspace: auditRepo,
    path: 'b.ts',
    scope: 'turn',
    turn: '99',
    conversationId: convId,
  });
  assert.equal(nonexistentTurnRes.body.ok, false, 'Requesting a nonexistent turn must not silently return the latest turn');

  const badRewindWs = await handleRewindRequest({ scope: 'turn' });
  assert.equal(badRewindWs.status, 400);

  // 17c. Untracked binary & >512KB files stay visible in analyzeWorkspaceDiff without empty inline previewDiff
  const binFile = join(auditRepo, 'logo.bin');
  const bigFile = join(auditRepo, 'huge.txt');
  writeFileSync(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0x1a]));
  writeFileSync(bigFile, 'x'.repeat(540 * 1024), 'utf-8');
  const wsDiff = await analyzeWorkspaceDiff(auditRepo, { inlinePreviewFiles: 10 });
  assert.equal(wsDiff.ok, true);
  const binCard = wsDiff.files?.find((f) => f.path === 'logo.bin');
  const bigCard = wsDiff.files?.find((f) => f.path === 'huge.txt');
  assert.ok(binCard, 'Untracked binary file must remain in workspace diff file list');
  assert.ok(bigCard, 'Untracked >512KB file must remain in workspace diff file list');
  assert.equal(binCard.previewDiff, undefined, 'Untracked binary file must NOT get an empty inline previewDiff');
  assert.equal(bigCard.previewDiff, undefined, 'Untracked >512KB file must NOT get an empty inline previewDiff');
  const binLazy = await getSingleFileDiff(auditRepo, 'logo.bin');
  assert.equal(binLazy.ok, true);
  assert.ok(binLazy.reason?.includes('二进制'));
  const bigLazy = await getSingleFileDiff(auditRepo, 'huge.txt');
  assert.equal(bigLazy.ok, true);
  assert.ok(bigLazy.reason?.includes('512KB'));

  // 17d. parseUnifiedDiff preserves trailing spaces in filenames (only strips Git's trailing \t)
  const trailingSpaceDiff = [
    'diff --git a/note .txt b/note .txt',
    '--- a/note .txt\t',
    '+++ b/note .txt\t',
    '@@ -1 +1 @@',
    '-old',
    '+new',
  ].join('\n');
  const parsedTrail = parseUnifiedDiff(trailingSpaceDiff);
  assert.ok(parsedTrail.has('note .txt'), `Trailing space filename must be preserved; got ${[...parsedTrail.keys()].join(',')}`);

  // 17e. Historical turn snapshot resolver: unwinds later turns when nextState has existed: false, and rejects missing turnNumber
  const histRepo = join(tempRoot, 'hist-unwind-repo');
  initGitRepo(histRepo);
  const hf = join(histRepo, 'mod.ts');
  writeFileSync(hf, 'export const v = 1;\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: histRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: histRepo, stdio: 'ignore' });
  writeFileSync(hf, 'export const v = 3;\n', 'utf-8');

  const histConv = '99999999-aaaa-4bbb-8ccc-dddddddddddd';
  const histLogs = join(tempAppData, 'brain', histConv, '.system_generated', 'logs');
  mkdirSync(histLogs, { recursive: true });
  const canonHf = canonicalizePath(hf);
  writeFileSync(
    join(histLogs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-04T02:00:00Z', content: 'Turn 1' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-04T02:00:01Z',
        tool_calls: [{ id: 'h1', name: 'edit_file', args: { Path: canonHf, Target: 'export const v = 1;', Replacement: 'export const v = 2;' } }],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'h1', content: `Made 1 replacement in ${canonHf} starting at line 1` }),
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-04T02:01:00Z', content: 'Turn 2' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-04T02:01:01Z',
        tool_calls: [{ id: 'h2', name: 'edit_file', args: { Path: canonHf, Target: 'export const v = 2;', Replacement: 'export const v = 3;' } }],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'h2', content: `Made 1 replacement in ${canonHf} starting at line 1` }),
    ].join('\n') + '\n',
    'utf-8',
  );
  // Seed Turn 2 with a checkpoint that has existed: false (unusable as nextState text anchor) and NO checkpoint for Turn 1
  writeFileSync(
    join(tempDataDir, 'rewind-index.jsonl'),
    JSON.stringify({
      id: 'ckpt_h2_missing',
      ts: Date.parse('2026-12-04T02:01:01Z'),
      conversationId: histConv,
      toolCallId: 'h2',
      absPath: canonHf,
      existed: false,
      blobHash: null,
      size: 0,
    }) + '\n',
    { flag: 'a', encoding: 'utf-8' },
  );
  invalidateRewindCaches();
  invalidateTranscriptCache(histConv);
  const t1Resolved = await resolveScopedFileBeforeAfter({
    workspace: histRepo,
    relPath: 'mod.ts',
    scope: 'turn',
    conversationId: histConv,
    turnNumber: 1,
  });
  assert.equal(t1Resolved.ok, true);
  assert.equal(t1Resolved.beforeBuf.toString('utf-8'), 'export const v = 1;\n');
  assert.equal(t1Resolved.afterBuf.toString('utf-8'), 'export const v = 2;\n', 'Must unwind Turn 2 when nextState.existed is false');

  const missingTurnResolved = await resolveScopedFileBeforeAfter({
    workspace: histRepo,
    relPath: 'mod.ts',
    scope: 'turn',
    conversationId: histConv,
    turnNumber: 42,
  });
  assert.equal(missingTurnResolved.ok, false, 'Missing requested turnNumber must return ok: false');

  const missingBatchTurn = await resolveAllScopedFilesBeforeAfter({
    workspace: histRepo,
    scope: 'turn',
    conversationId: histConv,
    turnNumber: 42,
  });
  assert.equal(missingBatchTurn.ok, false, 'resolveAllScopedFilesBeforeAfter must reject missing requested turnNumber');

  // 17f. undoRewind refuses huge replaced file safely (>4MB MAX_BACKUP_BYTES)
  const rwHuge = await rewindChanges({ workspace: histRepo, scope: 'git', relPath: 'mod.ts' });
  assert.equal(rwHuge.ok, true);
  assert.ok(rwHuge.undoId);
  writeFileSync(hf, 'z'.repeat(4 * 1024 * 1024 + 64), 'utf-8');
  const blockedHugeUndo = await undoRewind({ workspace: histRepo, undoId: rwHuge.undoId });
  assert.equal(blockedHugeUndo.ok, false, 'undoRewind must refuse when post-rewind file exceeds 4MB MAX_BACKUP_BYTES');
  assert.match(blockedHugeUndo.error || '', /体积过大/, 'Must trigger the explicit MAX_BACKUP_BYTES size guard');
  // Restore mod.ts small again before cleanup
  writeFileSync(hf, 'export const v = 1;\n', 'utf-8');

  // 17f2. Parallel no-callId non-edit ERROR must NOT erase succeeding edit; stringified ReplacementChunks & Successfully created resolved
  const noIdConv = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const noIdLogs = join(tempAppData, 'brain', noIdConv, '.system_generated', 'logs');
  mkdirSync(noIdLogs, { recursive: true });
  const noIdFileA = join(auditRepo, 'noid-a.ts');
  const noIdFileB = join(auditRepo, 'noid-b.ts');
  const noIdFileC = join(auditRepo, 'noid-c.ts');
  writeFileSync(noIdFileA, 'export const x = 2;\n', 'utf-8');
  writeFileSync(noIdFileB, 'export const y = 2;\nexport const z = 2;\n', 'utf-8');
  writeFileSync(noIdFileC, 'export const fresh = true;\n', 'utf-8');
  writeFileSync(
    join(noIdLogs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-04T03:00:00Z', content: 'Parallel tools without call_id' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-04T03:00:01Z',
        tool_calls: [
          { name: 'read_file', args: { Path: '/nonexistent/other.ts' } },
          { name: 'edit_file', args: { Path: canonicalizePath(noIdFileA), Target: 'export const x = 1;', Replacement: 'export const x = 2;' } },
          {
            name: 'multi_replace_file_content',
            args: {
              TargetFile: canonicalizePath(noIdFileB),
              ReplacementChunks: JSON.stringify([
                { TargetContent: 'export const y = 1;', ReplacementContent: 'export const y = 2;', StartLine: 1 },
                { TargetContent: 'export const z = 1;', ReplacementContent: 'export const z = 2;', StartLine: 2 },
              ]),
            },
          },
          { name: 'write_to_file', args: { TargetFile: canonicalizePath(noIdFileC), CodeContent: 'export const fresh = true;\n', Overwrite: false } },
        ],
      }),
      // Unrelated read_file ERROR without call_id must NOT clobber edit_file(noid-a.ts)
      JSON.stringify({ type: 'GENERIC', status: 'ERROR', content: 'Encountered error in step execution: file does not exist' }),
      JSON.stringify({ type: 'GENERIC', content: `Made 1 replacement in ${canonicalizePath(noIdFileA)} starting at line 1` }),
      JSON.stringify({ type: 'GENERIC', content: `Successfully replaced 2 chunks in ${canonicalizePath(noIdFileB)}` }),
      JSON.stringify({ type: 'GENERIC', content: `Successfully created ${canonicalizePath(noIdFileC)}` }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateTranscriptCache(noIdConv);
  const parsedNoId = parseConversationTurns(noIdConv, { fallbackCwd: auditRepo });
  const noIdOps = parsedNoId.turns[0]?.ops || [];
  assert.equal(noIdOps.length, 4, 'All 4 ops (edit_file + 2 stringified multi_replace chunks + write_to_file) must survive');
  assert.ok(noIdOps.every((o) => !o.failed && o.resolved), 'Every succeeded op including Successfully created/replaced must be resolved and non-failed');

  // Parallel call_id write_file: `Created /repo/a.tsx` (c2) MUST NOT falsely resolve failed `/repo/a.ts` (c1)!
  const prefixConv = 'cccccccc-dddd-4eee-8fff-111111111111';
  const prefixLogs = join(tempAppData, 'brain', prefixConv, '.system_generated', 'logs');
  mkdirSync(prefixLogs, { recursive: true });
  const prefTs = join(auditRepo, 'pref.ts');
  const prefTsx = join(auditRepo, 'pref.tsx');
  writeFileSync(prefTsx, 'export const Ok = 1;\n', 'utf-8');
  writeFileSync(
    join(prefixLogs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-04T03:05:00Z', content: 'Prefix collision test' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-04T03:05:01Z',
        tool_calls: [
          { id: 'w1', name: 'write_file', args: { Path: canonicalizePath(prefTs), Content: 'export const Bad = 1;\n' } },
          { id: 'w2', name: 'write_file', args: { Path: canonicalizePath(prefTsx), Content: 'export const Ok = 1;\n' } },
        ],
      }),
      // w2 succeeds FIRST; `Created .../pref.tsx` contains `.../pref.ts` as a prefix!
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'w2', content: `Created ${canonicalizePath(prefTsx)}` }),
      // w1 then fails with is_error: true
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'w1', is_error: true, content: 'Permission denied' }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateTranscriptCache(prefixConv);
  const parsedPref = parseConversationTurns(prefixConv, { fallbackCwd: auditRepo });
  const prefOps = parsedPref.turns[0]?.ops || [];
  assert.equal(prefOps.length, 1, 'Failed write_file w1 must be filtered out even when w2 path shares prefix');
  assert.equal(prefOps[0].absPath, canonicalizePath(prefTsx));

  // resolveScopedFileBeforeAfter in turn scope must NOT bleed into Git HEAD for an untouched file
  const untouchedTurnSnap = await resolveScopedFileBeforeAfter({
    workspace: auditRepo,
    relPath: 'only-git.ts',
    scope: 'turn',
    conversationId: prefixConv,
  });
  assert.equal(untouchedTurnSnap.ok, false, 'resolveScopedFileBeforeAfter in turn scope must return ok: false when file was not edited in turn');

  // 17f3. PostToolUse rejects dangling symlink & directory; loadAgentEditsState returns cloned isolated object
  const danglingLink = join(auditRepo, 'dangling-link.ts');
  const subDirTarget = join(auditRepo, 'subdir-not-file');
  mkdirSync(subDirTarget, { recursive: true });
  let createdDangling = false;
  try {
    symlinkSync(join(tempRoot, 'missing-target.ts'), danglingLink, 'file');
    createdDangling = true;
  } catch (err) {
    if (process.platform !== 'win32') throw err;
  }
  const hookConv = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
  if (createdDangling) {
    execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')], {
      cwd: tempRoot,
      input: JSON.stringify({
        hookEventName: 'PostToolUse',
        conversationId: hookConv,
        workspacePaths: [auditRepo],
        toolCall: { name: 'edit_file', args: { Path: danglingLink } },
      }),
      env: { ...process.env, PLUGIN_DATA: tempDataDir },
      encoding: 'utf-8',
    });
  }
  execFileSync('node', [join(REPO_ROOT, 'hooks', 'track-agent-edits.mjs')], {
    cwd: tempRoot,
    input: JSON.stringify({
      hookEventName: 'PostToolUse',
      conversationId: hookConv,
      workspacePaths: [auditRepo],
      toolCall: { name: 'edit_file', args: { Path: subDirTarget } },
    }),
    env: { ...process.env, PLUGIN_DATA: tempDataDir },
    encoding: 'utf-8',
  });
  const afterUnsafeHook = loadAgentEditsState();
  assert.equal(Boolean(afterUnsafeHook?.editsByConversation?.[hookConv]?.includes(canonicalizePath(danglingLink))), false, 'Dangling symlink must not be recorded in agent-edits.json');
  assert.equal(Boolean(afterUnsafeHook?.editsByConversation?.[hookConv]?.includes(canonicalizePath(subDirTarget))), false, 'Directory must not be recorded in agent-edits.json');
  if (afterUnsafeHook) {
    const origWs = afterUnsafeHook.lastWorkspace;
    afterUnsafeHook.lastWorkspace = '/mutated/in/caller';
    assert.equal(loadAgentEditsState()?.lastWorkspace, origWs, 'loadAgentEditsState must return a cloned object, never a mutable cache reference');
  }

  // 17f4. Filenames with trailing spaces work through handleFileDiffRequest without .trim() corruption
  if (process.platform !== 'win32') {
    const spaceName = 'trailing .ts';
    writeFileSync(join(auditRepo, spaceName), 'export const spaced = 1;\n', 'utf-8');
    const spacedRes = await handleFileDiffRequest({ workspace: auditRepo, path: spaceName, scope: 'git' });
    assert.equal(spacedRes.status, 200);
    assert.equal(spacedRes.body.ok, true, 'Filename with trailing space must load via handleFileDiffRequest');
    assert.ok((spacedRes.body.hunks?.length || 0) > 0);
  }

  // 17f5. >12MB staged diff triggers diffTooLarge lazy loading in analyzeWorkspaceDiff AND clear >12MB reason in getSingleFileDiff
  const bigRepo = join(tempRoot, 'big-diff-repo');
  initGitRepo(bigRepo);
  const bigTracked = join(bigRepo, 'giant.txt');
  writeFileSync(bigTracked, 'seed\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: bigRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: bigRepo, stdio: 'ignore' });
  writeFileSync(bigTracked, (`${'0123456789abcdef'.repeat(4)}\n`).repeat(205_000), 'utf-8');
  execFileSync('git', ['add', 'giant.txt'], { cwd: bigRepo });
  const bigOverview = await analyzeWorkspaceDiff(bigRepo);
  assert.equal(bigOverview.ok, true);
  assert.equal(bigOverview.diffTooLarge, true, '>12MB diff must set diffTooLarge: true');
  const giantCard = bigOverview.files?.find((f) => f.path === 'giant.txt');
  assert.ok(giantCard, 'giant.txt must appear in diffTooLarge file list');
  assert.equal(giantCard.previewDiff, undefined, 'diffTooLarge tracked file must NOT inline an empty previewDiff');
  const giantSingle = await getSingleFileDiff(bigRepo, 'giant.txt');
  assert.equal(giantSingle.ok, true);
  assert.match(giantSingle.reason || '', /12MB/, 'Staged >12MB file must report >12MB reason instead of "No text diff"');

  // 17g. Cross-platform IDE helpers: buildUrl POSIX colons, normalizeNoIndexPatchHeaders, .code-workspace & JetBrains Community Edition
  assert.equal(
    buildUrl({ family: 'vscode', urlScheme: 'vscode' }, '/Users/dev/a:b/index.ts', 7, 2),
    'vscode://file/Users/dev/a%3Ab/index.ts:7:2',
    'POSIX literal colons must stay percent-encoded in URL scheme',
  );
  assert.equal(
    buildUrl({ family: 'zed', urlScheme: 'zed' }, 'D:\\proj\\src\\main.ts', 3, 1),
    'zed://file/D:/proj/src/main.ts:3:1',
  );

  const patchNorm = normalizeNoIndexPatchHeaders(
    [
      'diff --git a/tmp/batch/before/src/app.ts b/tmp/batch/after/src/app.ts',
      '--- a/tmp/batch/before/src/app.ts',
      '+++ b/tmp/batch/after/src/app.ts',
    ].join('\n'),
    '/tmp/batch/before',
    '/tmp/batch/after',
  );
  assert.ok(patchNorm.includes('diff --git a/src/app.ts b/src/app.ts'));
  assert.ok(patchNorm.includes('--- a/src/app.ts'));
  assert.ok(patchNorm.includes('+++ b/src/app.ts'));

  // runGitNoIndexDiff must force a/ and b/ prefixes even when repo/global git config sets diff.noprefix=true
  const noPrefixRepo = join(tempRoot, 'noprefix-repo');
  initGitRepo(noPrefixRepo);
  execFileSync('git', ['config', 'diff.noprefix', 'true'], { cwd: noPrefixRepo });
  execFileSync('git', ['config', 'diff.mnemonicPrefix', 'true'], { cwd: noPrefixRepo });
  const npBefore = join(noPrefixRepo, 'before');
  const npAfter = join(noPrefixRepo, 'after');
  mkdirSync(join(npBefore, 'src'), { recursive: true });
  mkdirSync(join(npAfter, 'src'), { recursive: true });
  writeFileSync(join(npBefore, 'src', 'demo.ts'), 'export const x = 1;\n', 'utf-8');
  writeFileSync(join(npAfter, 'src', 'demo.ts'), 'export const x = 2;\n', 'utf-8');
  const npDiffRes = await runGitNoIndexDiff(npBefore, npAfter, noPrefixRepo);
  assert.equal(npDiffRes.ok, true, 'runGitNoIndexDiff must succeed under diff.noprefix=true');
  if (npDiffRes.ok) {
    const npNorm = normalizeNoIndexPatchHeaders(npDiffRes.stdout, npBefore, npAfter);
    assert.ok(npNorm.includes('diff --git a/src/demo.ts b/src/demo.ts'), `Expected normalized a/b header under diff.noprefix=true, got:\n${npNorm}`);
    assert.ok(npNorm.includes('--- a/src/demo.ts'));
    assert.ok(npNorm.includes('+++ b/src/demo.ts'));
  }

  const wsFileDir = join(tempRoot, 'vsc-ws');
  mkdirSync(wsFileDir, { recursive: true });
  const wsFilePath = join(wsFileDir, 'demo.code-workspace');
  const subFolderA = join(wsFileDir, 'pkg-a');
  const subFolderB = join(wsFileDir, 'pkg-b');
  mkdirSync(subFolderA, { recursive: true });
  mkdirSync(subFolderB, { recursive: true });
  const parsedVsc = parseVsCodeStorageJson(
    {
      windowsState: {
        lastActiveWindow: {
          workspaceIdentifier: { configPath: pathToFileURL(wsFilePath).href },
        },
      },
    },
    {
      readFile: () => [
        '{',
        '  // JSONC single-line comment with http://example.com',
        '  /* block comment */',
        '  "settings": { "note": "keep , ] and , } inside strings" },',
        '  "folders": [',
        '    { "path": "./pkg-a" },',
        `    { "uri": ${JSON.stringify(pathToFileURL(subFolderB).href)} },`,
        '  ],',
        '}',
      ].join('\n'),
    },
  );
  assert.ok(parsedVsc.includes(canonicalizePath(subFolderA)));
  assert.ok(parsedVsc.includes(canonicalizePath(subFolderB)));

  const ideaSpec = IDE_SPECS.find((s) => s.id === 'idea');
  const pySpec = IDE_SPECS.find((s) => s.id === 'pycharm');
  assert.ok(ideaSpec?.runningPattern.test('/Applications/IntelliJ IDEA Community Edition.app/Contents/MacOS/idea'));
  assert.ok(pySpec?.runningPattern.test('/Applications/PyCharm Community Edition.app/Contents/MacOS/pycharm'));

  // 17h. Atomic stale-lock recovery
  const lockPath = join(tempRoot, '.test-atomic.lock');
  writeFileSync(lockPath, 'stale', 'utf-8');
  const oldTime = new Date(Date.now() - 60_000);
  utimesSync(lockPath, oldTime, oldTime);
  const fd = tryAcquireExclusiveLock(lockPath, 30_000);
  assert.notEqual(fd, null, 'Stale lock must be reclaimed atomically');
  if (fd !== null) releaseExclusiveLock(fd, lockPath);
  assert.equal(existsSync(lockPath), false, 'Lock file must be removed on release');

  // 17i. Pure frontend logic (`src/shared/web-pure.ts` & `src/web/i18n.ts`)
  assert.equal(uriToPath('file:///Users/dev/my%20app/a.ts'), '/Users/dev/my app/a.ts');
  assert.equal(uriToPath('file:///C:/Users/dev/my%20app/a.ts'), 'C:/Users/dev/my app/a.ts');
  assert.equal(pathToFileUri('/Users/dev/my app/a.ts'), 'file:///Users/dev/my%20app/a.ts');
  assert.equal(pathToFileUri('/Users/dev/a:b/c.ts'), 'file:///Users/dev/a%3Ab/c.ts');
  assert.equal(pathToFileUri('C:\\Users\\dev\\a.ts'), 'file:///C:/Users/dev/a.ts');

  const tZh = createTranslator('zh');
  const tEn = createTranslator('en');
  assert.equal(tZh('clickJumpLine', { line: 42 }), '点击跳到第 42 行');
  assert.equal(tEn('clickJumpLine', { line: 42 }), 'Click to jump to line 42');

  const activeTurn = computeActiveTurnNumber(2, 5);
  assert.equal(activeTurn, 2, 'activeTurnNumber must prefer loaded turnNumber over in-flight selectedTurn');
  assert.equal(makeCardKey('turn', 'src/a.ts', activeTurn), 'turn:2:src/a.ts');

  const mockFiles: DiffFileCard[] = [
    {
      path: 'src/auth.ts',
      absPath: '/repo/src/auth.ts',
      status: 'M',
      added: 5,
      removed: 1,
      firstChangedLine: 10,
      methods: [{ kind: 'function', name: 'verifyJwt', className: 'AuthService', jumpLine: 10, added: 5, removed: 1 }],
    },
    {
      path: 'pnpm-lock.yaml',
      absPath: '/repo/pnpm-lock.yaml',
      status: 'M',
      added: 100,
      removed: 50,
      firstChangedLine: 1,
      isGenerated: true,
    },
  ];
  assert.deepEqual(
    filterFileCards(mockFiles, { scope: 'git', hideNoise: true, codeFilesCount: 1 }).map((f) => f.path),
    ['src/auth.ts'],
  );
  assert.deepEqual(
    filterFileCards(mockFiles, { scope: 'git', filterQuery: 'verifyjwt', hideNoise: true, codeFilesCount: 1 }).map((f) => f.path),
    ['src/auth.ts'],
  );
  assert.deepEqual(
    filterFileCards(mockFiles, { scope: 'git', hideNoise: false, codeFilesCount: 1 }).map((f) => f.path),
    ['src/auth.ts', 'pnpm-lock.yaml'],
  );

  const mockHunk: DiffHunk = {
    oldStart: 1,
    newStart: 1,
    header: '@@ -1,4 +1,4 @@',
    symbol: { kind: 'function', name: 'alpha', jumpLine: 1 },
    lines: [
      { type: 'add', newLine: 1, text: 'function alpha() {}' },
      { type: 'del', oldLine: 2, newLine: null, anchorNewLine: 2, text: 'old()' },
      {
        type: 'add',
        newLine: 3,
        text: 'function beta() {}',
        methodDivider: { kind: 'function', name: 'beta', jumpLine: 3 },
      },
    ],
  };
  const secs = splitHunkIntoSections(makeCardKey('git', mockFiles[0].path, null), mockHunk, 0);
  assert.equal(secs.length, 2, 'Hunk with inline methodDivider must split into 2 foldable sections');
  assert.equal(secs[0].symbol?.name, 'alpha');
  assert.equal(secs[0].added, 1);
  assert.equal(secs[0].removed, 1);
  assert.equal(secs[1].kind, 'divider');
  assert.equal(secs[1].symbol?.name, 'beta');
  assert.equal(secs[1].added, 1);
  assert.equal(secs[1].removed, 0);

  // 17j. Pathless WRITE_OK_RE FIFO guards (parallel edit_file+write_file, write_file+write_file, run_command, apply_edits without callId)
  const fifoConv = 'cccccccc-dddd-4eee-8fff-111111111111';
  const fifoLogs = join(tempAppData, 'brain', fifoConv, '.system_generated', 'logs');
  mkdirSync(fifoLogs, { recursive: true });
  const fifoEditA = canonicalizePath(join(auditRepo, 'fifo-edit-a.ts'));
  const fifoWriteB = canonicalizePath(join(auditRepo, 'fifo-write-b.ts'));
  const fifoW1 = canonicalizePath(join(auditRepo, 'fifo-w1.ts'));
  const fifoW2 = canonicalizePath(join(auditRepo, 'fifo-w2.ts'));
  const fifoCmdEdit = canonicalizePath(join(auditRepo, 'fifo-cmd-edit.ts'));
  const fifoAeEdit = canonicalizePath(join(auditRepo, 'fifo-ae-edit.ts'));
  const fifoAeTarget = canonicalizePath(join(auditRepo, 'fifo-ae-target.ts'));
  const fifoErrFirstA = canonicalizePath(join(auditRepo, 'fifo-err-first-a.ts'));
  const fifoErrFirstB = canonicalizePath(join(auditRepo, 'fifo-err-first-b.ts'));
  const fifoOkFirstA = canonicalizePath(join(auditRepo, 'fifo-ok-first-a.ts'));
  const fifoOkFirstB = canonicalizePath(join(auditRepo, 'fifo-ok-first-b.ts'));
  const fifoBothFailA = canonicalizePath(join(auditRepo, 'fifo-both-fail-a.ts'));
  const fifoBothFailB = canonicalizePath(join(auditRepo, 'fifo-both-fail-b.ts'));
  const fifoSameA = canonicalizePath(join(auditRepo, 'fifo-same-a.ts'));
  const fifoSameB = canonicalizePath(join(auditRepo, 'fifo-same-b.ts'));
  writeFileSync(
    join(fifoLogs, 'transcript_full.jsonl'),
    [
      // Turn 1: edit_file(A) + write_file(B) without callId; B succeeds pathlessly first, then A fails with path
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Turn 1 parallel edit + write' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'edit_file', args: { Path: fifoEditA, Target: 'old', Replacement: 'new' } },
          { name: 'write_file', args: { Path: fifoWriteB, Content: 'export const b = 1;\n', Overwrite: true } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', content: 'Updated file.' }),
      JSON.stringify({ type: 'GENERIC', status: 'ERROR', content: `Error: target not found in ${fifoEditA}` }),

      // Turn 2: write_file(w1) + write_file(w2) without callId; w2 succeeds pathlessly first, then w1 fails with path
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Turn 2 parallel writes' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'write_file', args: { Path: fifoW1, Content: 'export const w1 = 1;\n', Overwrite: false } },
          { name: 'write_file', args: { Path: fifoW2, Content: 'export const w2 = 2;\n', Overwrite: false } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', content: 'Updated file.' }),
      JSON.stringify({ type: 'GENERIC', status: 'ERROR', content: `Error: permission denied writing ${fifoW1}` }),

      // Turn 3: run_command + edit_file without callId; run_command prints "Created ..." (matches WRITE_OK_RE), then edit fails
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Turn 3 parallel run_command + edit' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: 'npm run build' } },
          { name: 'edit_file', args: { Path: fifoCmdEdit, Target: 'x', Replacement: 'y' } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', content: 'Created dist/app.js' }),
      JSON.stringify({ type: 'GENERIC', status: 'ERROR', content: `Error: target not found in ${fifoCmdEdit}` }),

      // Turn 4: apply_edits + edit_file without callId; unrecognized MCP error must not FIFO-fail edit_file
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Turn 4 parallel apply_edits + edit' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'mcp_agy-fast_fast_apply_edits', args: { cwd: auditRepo, edits: [{ path: fifoAeTarget, hunks: [{ target: 'a', replacement: 'b' }] }] } },
          { name: 'edit_file', args: { Path: fifoAeEdit, Target: 'a', Replacement: 'b' } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', status: 'ERROR', content: 'MCP transport disconnected unexpectedly' }),
      JSON.stringify({ type: 'GENERIC', content: `Made 1 replacement in ${fifoAeEdit} starting at line 1` }),

      // Turn 5: edit_file(A) + edit_file(B) without callId; B fails pathlessly first (FIFO-fails A), then A succeeds with path
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Turn 5 pathless error then pathful edit success' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'edit_file', args: { Path: fifoErrFirstA, Target: 'oldA', Replacement: 'newA' } },
          { name: 'edit_file', args: { Path: fifoErrFirstB, Target: 'oldB', Replacement: 'newB' } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', status: 'ERROR', content: 'Error: target not found' }),
      JSON.stringify({ type: 'GENERIC', content: `Made 1 replacement in ${fifoErrFirstA} starting at line 4` }),

      // Turn 6: write_file(A) + write_file(B) without callId; B succeeds pathlessly first (FIFO-resolves A), then A succeeds with path
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Turn 6 pathless ok then pathful write success' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'write_file', args: { Path: fifoOkFirstA, Content: 'export const oa = 1;\n', Overwrite: false } },
          { name: 'write_file', args: { Path: fifoOkFirstB, Content: 'export const ob = 2;\n', Overwrite: false } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', content: 'Updated file.' }),
      JSON.stringify({ type: 'GENERIC', content: `Created ${fifoOkFirstA}` }),

      // Turn 7: 2 parallel no-callId edits both fail (B pathless ERROR -> FIFO-fails A; A pathful short error without ERROR status)
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Turn 7 pathless error then pathful short error' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'edit_file', args: { Path: fifoBothFailA, Target: 'a1', Replacement: 'a2' } },
          { name: 'edit_file', args: { Path: fifoBothFailB, Target: 'b1', Replacement: 'b2' } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', status: 'ERROR', content: 'Error: permission denied' }),
      JSON.stringify({ type: 'GENERIC', status: 'DONE', content: `Error: target not found in ${fifoBothFailA}` }),

      // Turn 8: 3 parallel no-callId edits (A fails with path, B fails pathlessly, A2 succeeds with path)
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Turn 8 same-file parallel edits with pathless error' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { name: 'edit_file', args: { Path: fifoSameA, Target: 'failTarget', Replacement: 'failRep' } },
          { name: 'edit_file', args: { Path: fifoSameB, Target: 'bTarget', Replacement: 'bRep' } },
          { name: 'edit_file', args: { Path: fifoSameA, Target: 'okTarget', Replacement: 'okRep' } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', status: 'ERROR', content: 'Error: permission denied' }),
      JSON.stringify({ type: 'GENERIC', status: 'ERROR', content: `Error: target not found in ${fifoSameA}` }),
      JSON.stringify({ type: 'GENERIC', content: `Made 1 replacement in ${fifoSameA} starting at line 9` }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateTranscriptCache(fifoConv);
  const fifoParsed = parseConversationTurns(fifoConv, { fallbackCwd: auditRepo });
  assert.deepEqual(
    fifoParsed.turns.map((t) => t.turnNumber),
    [1, 2, 4, 5, 6, 8],
    'Turn 3 and Turn 7 must be dropped when all edits fail (including displaced FIFO failure transfer)',
  );

  const t1Ok = fifoParsed.turns[0].ops;
  assert.equal(t1Ok.length, 1, 'Turn 1: pathless WRITE_OK_RE must resolve write_file(B), not steal from failing edit_file(A)');
  assert.equal(t1Ok[0].absPath, fifoWriteB);
  assert.equal(t1Ok[0].resolved, true);

  const t2Ok = fifoParsed.turns[1].ops;
  assert.equal(t2Ok.length, 1, 'Turn 2: path-matched error on w1 must overturn tentative FIFO success and keep w2 resolved');
  assert.equal(t2Ok[0].absPath, fifoW2);
  assert.equal(t2Ok[0].resolved, true);

  const t4Edit = fifoParsed.turns[2].ops.find((op) => op.absPath === fifoAeEdit);
  assert.ok(t4Edit && !t4Edit.failed && t4Edit.resolved, 'Turn 4: unresolved apply_edits transport error must not FIFO-fail parallel edit_file');

  const t5Ok = fifoParsed.turns[3].ops;
  assert.equal(t5Ok.length, 1, 'Turn 5: recovering A from tentative FIFO failure must transfer that failure onto sibling B');
  assert.equal(t5Ok[0].absPath, fifoErrFirstA);
  assert.equal(t5Ok[0].resolved, true);

  const t6Ok = fifoParsed.turns[4].ops;
  assert.equal(t6Ok.length, 2, 'Turn 6: both parallel writes must survive');
  assert.equal(t6Ok.every((op) => op.resolved && !op.failed), true, 'Turn 6: pathful write success on A must transfer displaced FIFO resolution to sibling B');

  const t8Ok = fifoParsed.turns[5].ops;
  assert.equal(t8Ok.length, 1, 'Turn 8: only the succeeding same-file edit (okTarget -> okRep) must survive');
  assert.equal(t8Ok[0].absPath, fifoSameA);
  assert.equal(t8Ok[0].tool === 'edit_file' ? t8Ok[0].replacement : '', 'okRep', 'Turn 8: must keep succeeding op3, not failed op1');

  // 17k. Tracked binary, 100%-identical rename, and 0-byte untracked file must NOT get empty previewDiff or blank hunks
  const slotRepo = join(tempRoot, 'inline-slot-repo');
  initGitRepo(slotRepo);
  writeFileSync(join(slotRepo, 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  writeFileSync(join(slotRepo, 'pure-old.ts'), 'export const unchanged = 42;\n', 'utf-8');
  writeFileSync(join(slotRepo, 'real-code.ts'), 'export const v = 1;\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: slotRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: slotRepo, stdio: 'ignore' });
  writeFileSync(join(slotRepo, 'bin.dat'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x02]));
  execFileSync('git', ['mv', 'pure-old.ts', 'pure-new.ts'], { cwd: slotRepo });
  writeFileSync(join(slotRepo, 'real-code.ts'), 'export const v = 2;\n', 'utf-8');
  writeFileSync(join(slotRepo, 'empty.py'), '', 'utf-8');
  const slotDiff = await analyzeWorkspaceDiff(slotRepo);
  assert.equal(slotDiff.ok, true);
  const trackedBinCard = slotDiff.files?.find((f) => f.path === 'bin.dat');
  const pureRenameCard = slotDiff.files?.find((f) => f.path === 'pure-new.ts');
  const emptyUntrackedCard = slotDiff.files?.find((f) => f.path === 'empty.py');
  const codeCard = slotDiff.files?.find((f) => f.path === 'real-code.ts');
  assert.ok(trackedBinCard && pureRenameCard && emptyUntrackedCard && codeCard, 'Binary, pure rename, 0-byte untracked, and code file must all appear');
  assert.equal(trackedBinCard.previewDiff, undefined, 'Tracked binary file must not receive empty previewDiff');
  assert.equal(pureRenameCard.previewDiff, undefined, '100%-identical rename must not receive empty previewDiff');
  assert.equal(emptyUntrackedCard.previewDiff, undefined, '0-byte untracked file must not receive empty previewDiff');
  assert.ok((codeCard.previewDiff?.hunks?.length || 0) > 0, 'Modified text code file must still receive previewDiff');
  const emptySingle = await getSingleFileDiff(slotRepo, 'empty.py');
  assert.equal(emptySingle.ok, true);
  assert.deepEqual(emptySingle.hunks, [], '0-byte untracked file must not synthesize a blank 0-line hunk');

  // 17l. Noise-only Git workspace: shouldApplyHideNoise returns false and resolveAllScopedFilesBeforeAfter still returns the noise files
  assert.equal(shouldApplyHideNoise({ scope: 'git', hideNoise: true, codeFilesCount: 0 }), false);
  assert.equal(shouldApplyHideNoise({ scope: 'git', hideNoise: true, codeFilesCount: 1 }), true);
  const noiseOnlyRepo = join(tempRoot, 'noise-only-repo');
  initGitRepo(noiseOnlyRepo);
  writeFileSync(join(noiseOnlyRepo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: noiseOnlyRepo });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: noiseOnlyRepo, stdio: 'ignore' });
  writeFileSync(join(noiseOnlyRepo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.1\n', 'utf-8');
  const noiseBatch = await resolveAllScopedFilesBeforeAfter({
    workspace: noiseOnlyRepo,
    scope: 'git',
    hideNoise: true,
  });
  assert.equal(noiseBatch.ok, true, 'Noise-only Git workspace must not fail batch diff when hideNoise is true');
  if (noiseBatch.ok) {
    assert.deepEqual(noiseBatch.files.map((f) => f.relPath), ['pnpm-lock.yaml']);
  }

  // 17m. Empty-file writes in Turn/Session views must not synthesize 0-line hunks or waste inline preview slots
  const emptyConv = 'dddddddd-eeee-4fff-8aaa-222222222222';
  const emptyLogs = join(tempAppData, 'brain', emptyConv, '.system_generated', 'logs');
  mkdirSync(emptyLogs, { recursive: true });
  const emptyInitFile = join(auditRepo, '__init__.py');
  const nonEmptyCodeFile = join(auditRepo, 'non-empty.ts');
  writeFileSync(emptyInitFile, '', 'utf-8');
  writeFileSync(nonEmptyCodeFile, 'export const ok = true;\n', 'utf-8');
  writeFileSync(
    join(emptyLogs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Create empty __init__.py and code file' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { id: 'emp1', name: 'write_to_file', args: { TargetFile: canonicalizePath(emptyInitFile), EmptyFile: true } },
          { id: 'emp2', name: 'write_to_file', args: { TargetFile: canonicalizePath(nonEmptyCodeFile), CodeContent: 'export const ok = true;\n' } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'emp1', content: `Created ${canonicalizePath(emptyInitFile)}` }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'emp2', content: `Created ${canonicalizePath(nonEmptyCodeFile)}` }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateTranscriptCache(emptyConv);
  const emptyTv = await buildTurnView(emptyConv, auditRepo, null, { inlinePreviewFiles: 1 });
  assert.equal(emptyTv.hasTurns, true);
  const initTurnCard = emptyTv.files.find((f) => f.path === '__init__.py');
  const codeTurnCard = emptyTv.files.find((f) => f.path === 'non-empty.ts');
  assert.ok(initTurnCard && codeTurnCard);
  assert.equal(initTurnCard.previewDiff, undefined, 'Empty write_to_file must not attach phantom 0-line previewDiff');
  assert.ok((codeTurnCard.previewDiff?.hunks?.length || 0) > 0, 'Empty write_to_file must not consume inline preview slot');
  const emptyTurnSingle = await getTurnSingleFileDiff(emptyConv, auditRepo, '__init__.py');
  assert.ok(emptyTurnSingle && emptyTurnSingle.ok);
  assert.deepEqual(emptyTurnSingle.hunks, [], 'getTurnSingleFileDiff for 0-byte write must return empty hunks');
  const emptySessionCards = await buildSessionFallbackFiles(emptyConv, auditRepo, new Set(), { inlinePreviewFiles: 1 });
  const initSessCard = emptySessionCards.find((f) => f.path === '__init__.py');
  const codeSessCard = emptySessionCards.find((f) => f.path === 'non-empty.ts');
  assert.ok(initSessCard && codeSessCard);
  assert.equal(initSessCard.previewDiff, undefined, 'Empty write in session fallback must not attach phantom previewDiff');
  assert.ok((codeSessCard.previewDiff?.hunks?.length || 0) > 0, 'Empty write in session fallback must not consume inline preview slot');
  const emptySessSingle = await getSessionSingleFileDiff(emptyConv, auditRepo, '__init__.py');
  assert.ok(emptySessSingle && emptySessSingle.ok);
  assert.deepEqual(emptySessSingle.hunks, [], 'getSessionSingleFileDiff for 0-byte write must return empty hunks');

  // 17n. Non-dot nested worktree (`worktrees/feat-a`) & untracked embedded Git repo must NOT leak into batch diff or mask noise-only fallback
  const nonDotWtDir = join(noiseOnlyRepo, 'worktrees', 'feat-a');
  mkdirSync(join(noiseOnlyRepo, 'worktrees'), { recursive: true });
  execFileSync('git', ['worktree', 'add', '-q', '-b', 'feat-a', nonDotWtDir], { cwd: noiseOnlyRepo });
  const embeddedRepo = join(noiseOnlyRepo, 'vendor', 'embedded-repo');
  initGitRepo(embeddedRepo);
  writeFileSync(join(embeddedRepo, 'sub.ts'), 'export const s = 1;\n', 'utf-8');
  assert.equal(isDirectMemberOfRoot(noiseOnlyRepo, nonDotWtDir), false, 'Nested worktree root itself must not be treated as direct member of parent');
  assert.equal(isDirectMemberOfRoot(noiseOnlyRepo, embeddedRepo), false, 'Embedded Git repo root must not be treated as direct member of parent');

  const noiseWithWtBatch = await resolveAllScopedFilesBeforeAfter({
    workspace: noiseOnlyRepo,
    scope: 'git',
    hideNoise: true,
  });
  assert.equal(noiseWithWtBatch.ok, true, 'Non-dot nested worktree / embedded repo must not break noise-only batch diff');
  if (noiseWithWtBatch.ok) {
    assert.deepEqual(noiseWithWtBatch.files.map((f) => f.relPath), ['pnpm-lock.yaml']);
    assert.equal(noiseWithWtBatch.skippedCount, 0, 'Nested worktree dir must not inflate skippedCount');
  }
  writeFileSync(join(noiseOnlyRepo, 'app.ts'), 'export const app = 1;\n', 'utf-8');
  const codeWithWtBatch = await resolveAllScopedFilesBeforeAfter({
    workspace: noiseOnlyRepo,
    scope: 'git',
    hideNoise: true,
  });
  assert.equal(codeWithWtBatch.ok, true);
  if (codeWithWtBatch.ok) {
    assert.deepEqual(codeWithWtBatch.files.map((f) => f.relPath), ['app.ts']);
    assert.equal(codeWithWtBatch.skippedCount, 0, 'Non-dot nested worktree & embedded repo must not inflate skippedCount for code batch diff');
  }

  // 17o. Linked Git worktree anchor must stay on the linked worktree across poll 1 -> poll 2 even when main repo is dirty
  writeFileSync(join(nonDotWtDir, 'wt-change.ts'), 'export const wt = 1;\n', 'utf-8');
  const wtCanon = canonicalizePath(nonDotWtDir);
  const wtPoll1 = await discoverSessionTargets({ anchorWorkspace: nonDotWtDir, skipCache: true });
  assert.equal(wtPoll1.selectedRoot, wtCanon, 'Poll 1 on linked worktree must select linked worktree');
  assert.equal(wtPoll1.anchorRoot, wtCanon, 'anchorRoot for linked worktree must preserve linked worktree identity');
  const wtPoll2 = await discoverSessionTargets({ anchorWorkspace: wtPoll1.anchorRoot, skipCache: true });
  assert.equal(wtPoll2.selectedRoot, wtCanon, 'Poll 2 using returned anchorRoot must NOT jump to main repo');

  // 17p. Transcript text args preserve quoted literals ("old" -> "new") and "null" (both native JSON and protobuf-quoted args)
  const litConv = 'eeeeeeee-ffff-4aaa-8bbb-333333333333';
  const litLogs = join(tempAppData, 'brain', litConv, '.system_generated', 'logs');
  mkdirSync(litLogs, { recursive: true });
  const litFile = join(auditRepo, 'literals.ts');
  const litProtoFile = join(auditRepo, 'literals-proto.ts');
  const litWriteFile = join(auditRepo, 'literals-write.json');
  writeFileSync(litFile, 'const a = "new";\nconst b = null;\nconst c = undefined;\n', 'utf-8');
  writeFileSync(litProtoFile, 'const p = null;\n', 'utf-8');
  writeFileSync(litWriteFile, 'null', 'utf-8');
  writeFileSync(
    join(litLogs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Replace quoted literals and null' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            id: 'lit_multi',
            name: 'multi_replace_file_content',
            args: {
              TargetFile: canonicalizePath(litFile),
              ReplacementChunks: [
                { TargetContent: '"old"', ReplacementContent: '"new"', StartLine: 1 },
                { TargetContent: 'undefined', ReplacementContent: 'null', StartLine: 2 },
                { TargetContent: 'null', ReplacementContent: 'undefined', StartLine: 3 },
              ],
            },
          },
          {
            id: 'lit_proto',
            name: 'edit_file',
            args: {
              Path: JSON.stringify(canonicalizePath(litProtoFile)),
              Target: JSON.stringify('"old"'),
              Replacement: JSON.stringify('null'),
            },
          },
          {
            id: 'lit_write',
            name: 'write_file',
            args: {
              Path: canonicalizePath(litWriteFile),
              Content: 'null',
              Overwrite: true,
            },
          },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'lit_multi', content: `Successfully replaced chunks in ${canonicalizePath(litFile)}` }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'lit_proto', content: `Made 1 replacement in ${canonicalizePath(litProtoFile)} starting at line 1` }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'lit_write', content: `Wrote ${canonicalizePath(litWriteFile)}` }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateTranscriptCache(litConv);
  const litParsed = parseConversationTurns(litConv, { fallbackCwd: auditRepo });
  assert.equal(litParsed.turns.length, 1);
  const multiOps = litParsed.turns[0].ops.filter((op) => op.absPath === canonicalizePath(litFile));
  assert.equal(multiOps.length, 3);
  assert.deepEqual(
    multiOps.map((op) => (op.tool === 'edit_file' ? [op.target, op.replacement] : [])),
    [['"old"', '"new"'], ['undefined', 'null'], ['null', 'undefined']],
    'multi_replace_file_content must preserve literal quotes and "null" without double-unquoting',
  );
  const protoOp = litParsed.turns[0].ops.find((op) => op.absPath === canonicalizePath(litProtoFile));
  assert.ok(protoOp && protoOp.tool === 'edit_file');
  assert.equal(protoOp.target, '"old"', 'Protobuf JSON-string-encoded edit_file must unquote exactly one layer');
  assert.equal(protoOp.replacement, 'null', 'Protobuf JSON-string-encoded "null" must remain string "null"');
  const writeLitOp = litParsed.turns[0].ops.find((op) => op.absPath === canonicalizePath(litWriteFile));
  assert.ok(writeLitOp && writeLitOp.tool === 'write_file');
  assert.equal(writeLitOp.content, 'null', 'Native write_file with Content "null" must remain "null", not ""');

  // Reverse-patch rewind on single-chunk native quoted literal & null replacement must succeed cleanly
  const litRevFile = join(auditRepo, 'literals-rev.ts');
  writeFileSync(litRevFile, 'const x = "new";\nconst y = null;\n', 'utf-8');
  const litRevConv = 'ffffffff-aaaa-4bbb-8ccc-444444444444';
  const litRevLogs = join(tempAppData, 'brain', litRevConv, '.system_generated', 'logs');
  mkdirSync(litRevLogs, { recursive: true });
  writeFileSync(
    join(litRevLogs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Edit quoted literal and null' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            id: 'lr1',
            name: 'multi_replace_file_content',
            args: {
              TargetFile: canonicalizePath(litRevFile),
              ReplacementChunks: [
                { TargetContent: '"old"', ReplacementContent: '"new"', StartLine: 1 },
                { TargetContent: 'undefined', ReplacementContent: 'null', StartLine: 2 },
              ],
            },
          },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'lr1', content: `Successfully replaced chunks in ${canonicalizePath(litRevFile)}` }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateTranscriptCache(litRevConv);
  const litRevRes = await rewindChanges({
    workspace: auditRepo,
    scope: 'turn',
    conversationId: litRevConv,
    relPath: 'literals-rev.ts',
  });
  assert.equal(litRevRes.ok, true, `Reverse-patch rewind with quoted/"null" literals failed: ${litRevRes.error}`);
  assert.equal(readFileSync(litRevFile, 'utf-8'), 'const x = "old";\nconst y = undefined;\n');

  // 17r. D06: MM file where working-tree reverts staged change back to HEAD must still appear in Git diff & single-file diff
  const mmRepo = join(tempRoot, 'mm-cancel-repo');
  initGitRepo(mmRepo);
  const mmFile = join(mmRepo, 'v.txt');
  writeFileSync(mmFile, 'A\n', 'utf-8');
  execFileSync('git', ['add', 'v.txt'], { cwd: mmRepo });
  execFileSync('git', ['commit', '-m', 'init mm'], { cwd: mmRepo, stdio: 'ignore' });
  writeFileSync(mmFile, 'B\n', 'utf-8');
  execFileSync('git', ['add', 'v.txt'], { cwd: mmRepo });
  writeFileSync(mmFile, 'A\n', 'utf-8');
  const mmDiff = await analyzeWorkspaceDiff(mmRepo);
  assert.equal(mmDiff.ok, true);
  assert.ok((mmDiff.files || []).some((f) => f.path === 'v.txt'), 'MM net-zero working-tree diff must still list staged file');
  const mmSingle = await getSingleFileDiff(mmRepo, 'v.txt');
  assert.equal(mmSingle.ok, true);
  assert.ok((mmSingle.hunks || []).length > 0, 'getSingleFileDiff must fall back to staged diff for MM net-zero file');

  // Also verify AD (staged new file deleted from working tree) surfaces its staged diff cleanly
  const adFile = join(mmRepo, 'staged-deleted.txt');
  writeFileSync(adFile, 'staged only\n', 'utf-8');
  execFileSync('git', ['add', 'staged-deleted.txt'], { cwd: mmRepo });
  rmSync(adFile);
  const adSingle = await getSingleFileDiff(mmRepo, 'staged-deleted.txt');
  assert.equal(adSingle.ok, true);
  assert.ok((adSingle.hunks || []).length > 0, 'getSingleFileDiff must return staged hunks for AD file');

  // 17s. D12: Pure rename batch diff preserves old/new paths and produces non-empty rename patch
  const renRepo = join(tempRoot, 'pure-rename-repo');
  initGitRepo(renRepo);
  writeFileSync(join(renRepo, 'old.txt'), 'same content\n', 'utf-8');
  execFileSync('git', ['add', 'old.txt'], { cwd: renRepo });
  execFileSync('git', ['commit', '-m', 'init rename'], { cwd: renRepo, stdio: 'ignore' });
  execFileSync('git', ['mv', 'old.txt', 'new.txt'], { cwd: renRepo });
  const renBatch = await resolveAllScopedFilesBeforeAfter({ workspace: renRepo, scope: 'git' });
  assert.equal(renBatch.ok, true);
  if (renBatch.ok) {
    assert.equal(renBatch.files.length, 1);
    assert.equal(renBatch.files[0].relPath, 'new.txt');
    assert.equal(renBatch.files[0].beforeRelPath, 'old.txt');
    const renBefore = join(tempRoot, 'ren-before');
    const renAfter = join(tempRoot, 'ren-after');
    mkdirSync(renBefore, { recursive: true });
    mkdirSync(renAfter, { recursive: true });
    writeFileSync(join(renBefore, renBatch.files[0].beforeRelPath || renBatch.files[0].relPath), renBatch.files[0].beforeBuf);
    writeFileSync(join(renAfter, renBatch.files[0].relPath), renBatch.files[0].afterBuf);
    const noIdx = await runGitNoIndexDiff(renBefore, renAfter, renRepo);
    assert.equal(noIdx.ok, true);
    if (noIdx.ok) {
      const normalized = normalizeNoIndexPatchHeaders(noIdx.stdout, renBefore, renAfter);
      assert.ok(normalized.includes('rename from old.txt'), `Expected rename from old.txt in patch:\n${normalized}`);
      assert.ok(normalized.includes('rename to new.txt'), `Expected rename to new.txt in patch:\n${normalized}`);
    }
  }

  // 17t. D13: Batch diff honors explicit includePaths even when hideNoise=true (e.g. searching pnpm-lock)
  const filterBatchRepo = join(tempRoot, 'filter-batch-repo');
  initGitRepo(filterBatchRepo);
  writeFileSync(join(filterBatchRepo, 'app.ts'), 'export const a = 1;\n', 'utf-8');
  writeFileSync(join(filterBatchRepo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.0\n', 'utf-8');
  execFileSync('git', ['add', '.'], { cwd: filterBatchRepo });
  execFileSync('git', ['commit', '-m', 'init filter batch'], { cwd: filterBatchRepo, stdio: 'ignore' });
  writeFileSync(join(filterBatchRepo, 'app.ts'), 'export const a = 2;\n', 'utf-8');
  writeFileSync(join(filterBatchRepo, 'pnpm-lock.yaml'), 'lockfileVersion: 9.1\n', 'utf-8');
  const filteredBatch = await resolveAllScopedFilesBeforeAfter({
    workspace: filterBatchRepo,
    scope: 'git',
    hideNoise: true,
    includePaths: ['pnpm-lock.yaml'],
  });
  assert.equal(filteredBatch.ok, true);
  if (filteredBatch.ok) {
    assert.deepEqual(filteredBatch.files.map((f) => f.relPath), ['pnpm-lock.yaml']);
  }

  // 17u. D11: HEAD file > 10 MB shrunk on disk must return an explicit error instead of EMPTY baseline
  const bigExternalRepo = join(tempRoot, 'big-head-external-repo');
  initGitRepo(bigExternalRepo);
  const bigExtFile = join(bigExternalRepo, 'huge.txt');
  writeFileSync(bigExtFile, Buffer.alloc(10 * 1024 * 1024 + 64, 0x78));
  execFileSync('git', ['add', 'huge.txt'], { cwd: bigExternalRepo });
  execFileSync('git', ['commit', '-m', 'add huge head'], { cwd: bigExternalRepo, stdio: 'ignore' });
  writeFileSync(bigExtFile, 'tiny\n', 'utf-8');
  const bigExtRes = await resolveScopedFileBeforeAfter({ workspace: bigExternalRepo, relPath: 'huge.txt', scope: 'git' });
  assert.equal(bigExtRes.ok, false, 'HEAD > 10 MB must fail explicitly instead of producing EMPTY baseline');
  if (!bigExtRes.ok) {
    assert.match(bigExtRes.error, /10 MB/);
  }
  rmSync(bigExternalRepo, { recursive: true, force: true });

  // 17v. D16: >4,000 line file with full=true reports reachedLimit=true; D08 empty overwrite & D10 >128KB source truncation
  const bigLinesFile = join(filterBatchRepo, 'long-4100.txt');
  writeFileSync(bigLinesFile, Array.from({ length: 4100 }, (_, i) => `line-${i + 1}`).join('\n') + '\n', 'utf-8');
  const fullBigDiff = await getSingleFileDiff(filterBatchRepo, 'long-4100.txt', { full: true });
  assert.equal(fullBigDiff.ok, true);
  assert.equal(fullBigDiff.shownLines, 4000);
  assert.equal(fullBigDiff.omittedLines, 100);
  assert.equal(fullBigDiff.truncated, true);
  assert.equal(fullBigDiff.reachedLimit, true);

  const txEdgeConv = 'eeeeeeee-1111-4222-8333-444444444444';
  const txEdgeLogs = join(tempAppData, 'brain', txEdgeConv, '.system_generated', 'logs');
  mkdirSync(txEdgeLogs, { recursive: true });
  const emptyOvFile = join(filterBatchRepo, 'emptied.txt');
  const longLineFile = join(filterBatchRepo, 'long-single.txt');
  writeFileSync(emptyOvFile, '', 'utf-8');
  writeFileSync(longLineFile, `${'x'.repeat(128 * 1024)}TAIL`, 'utf-8');
  writeFileSync(
    join(txEdgeLogs, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Empty overwrite and 128KB write' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          { id: 'ov1', name: 'write_file', args: { Path: canonicalizePath(emptyOvFile), Content: '', Overwrite: true } },
          { id: 'lg1', name: 'write_file', args: { Path: canonicalizePath(longLineFile), Content: `${'x'.repeat(128 * 1024)}TAIL`, Overwrite: false } },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'ov1', content: `Wrote ${canonicalizePath(emptyOvFile)}` }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'lg1', content: `Created ${canonicalizePath(longLineFile)}` }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateTranscriptCache(txEdgeConv);
  const emptyOvDiff = await getTurnSingleFileDiff(txEdgeConv, filterBatchRepo, 'emptied.txt', 1, { full: true });
  assert.ok(emptyOvDiff && emptyOvDiff.ok);
  assert.match(emptyOvDiff.reason || '', /覆写为空/);
  const longLineDiff = await getTurnSingleFileDiff(txEdgeConv, filterBatchRepo, 'long-single.txt', 1, { full: true });
  assert.ok(longLineDiff && longLineDiff.ok);
  assert.equal(longLineDiff.sourceTruncated, true, '128 KB truncated write_file must surface sourceTruncated=true');

  // 17w. D15: Manual cleanup encountering an active directory lock must not falsely report clean ok=true
  const busyCacheDir = join(tempDataDir, 'diff-cache');
  mkdirSync(busyCacheDir, { recursive: true });
  const busyCacheFile = join(busyCacheDir, 'pending-clean.txt');
  writeFileSync(busyCacheFile, 'cache-payload', 'utf-8');
  const gcLockFile = join(tempDataDir, '.rewind-gc.lock');
  const heldLockFd = tryAcquireExclusiveLock(gcLockFile, 60_000);
  assert.notEqual(heldLockFd, null, 'Test lock acquisition should succeed');
  try {
    const busyRes = await runStorageCleanup({ mode: 'manual' });
    assert.equal(busyRes.ok, false, 'Manual cleanup must not report ok=true when all directories are locked');
    assert.equal(busyRes.skippedLocked, true);
    assert.equal(existsSync(busyCacheFile), true);
  } finally {
    if (heldLockFd !== null) releaseExclusiveLock(heldLockFd, gcLockFile);
  }
  const cleanAfterUnlock = await runStorageCleanup({ mode: 'manual' });
  assert.equal(cleanAfterUnlock.ok, true);
  assert.equal(existsSync(busyCacheFile), false);

  // 17x. D14: Legacy rewind-index.json migration must preserve old JSON if writing rewind-index.jsonl fails
  const d14DataDir = join(tempRoot, 'd14-legacy-data');
  mkdirSync(d14DataDir, { recursive: true });
  const legacyJson = join(d14DataDir, 'rewind-index.json');
  const blockedJsonl = join(d14DataDir, 'rewind-index.jsonl');
  writeFileSync(
    legacyJson,
    JSON.stringify({
      entries: [
        { id: 'leg-1', ts: Date.now(), conversationId: 'conv-keep', absPath: '/tmp/keep.ts', existed: true, blobHash: 'a'.repeat(64), size: 10 },
      ],
    }),
    'utf-8',
  );
  // Creating a directory at rewind-index.jsonl forces renameSync to throw EISDIR/ENOTDIR
  mkdirSync(blockedJsonl, { recursive: true });
  const prevPluginData = process.env.PLUGIN_DATA;
  process.env.PLUGIN_DATA = d14DataDir;
  try {
    await runStorageCleanup({ mode: 'auto', activeConversationId: 'conv-keep' });
  } catch {
    // Cleanup may log or propagate write failure; the invariant is legacyJson survives
  } finally {
    process.env.PLUGIN_DATA = prevPluginData;
  }
  assert.equal(existsSync(legacyJson), true, 'Failed JSONL migration must NOT delete legacy rewind-index.json');

  // 17y. D15: Explicit PLUGIN_DATA + ANTIGRAVITY_APP_DATA_DIR must NOT leak into default $HOME/.gemini/antigravity
  const fakeHome = join(tempRoot, 'd15-fake-home');
  const leakConv = 'f9999999-1111-4222-8333-444444444444';
  const leakLogs = join(fakeHome, '.gemini', 'antigravity', 'brain', leakConv, '.system_generated', 'logs');
  mkdirSync(leakLogs, { recursive: true });
  writeFileSync(
    join(leakLogs, 'transcript.jsonl'),
    JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Leaked default profile' }) + '\n',
    'utf-8',
  );
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  invalidateTranscriptCache(leakConv);
  try {
    const isolatedParsed = parseConversationTurns(leakConv);
    assert.equal(isolatedParsed.found, false, 'Transcript lookup must NOT scan default $HOME/.gemini when isolated app-data & plugin-data are configured');
  } finally {
    process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    invalidateTranscriptCache(leakConv);
  }

  // 17y2. Isolated test data env must never touch host plugin_data even if ANTIGRAVITY_EXECUTABLE_DATA_DIR is set
  const fakeHostRoot = join(tempRoot, 'd01-fake-host');
  const fakeExecData = join(fakeHostRoot, 'sidecar_data', 'agy-diff', 'diff_panel', 'data');
  const fakeHostPluginCache = join(fakeHostRoot, 'plugin_data', 'agy-diff', 'diff-cache');
  mkdirSync(fakeExecData, { recursive: true });
  mkdirSync(fakeHostPluginCache, { recursive: true });
  const fakeHostMarker = join(fakeHostPluginCache, 'host-keep.txt');
  writeFileSync(fakeHostMarker, 'do-not-delete', 'utf-8');
  const prevExecData = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = fakeExecData;
  try {
    assert.deepEqual(getAllDataDirs(), [tempDataDir], 'Isolated test env must only enumerate tempDataDir even when ANTIGRAVITY_EXECUTABLE_DATA_DIR is present');
    await runStorageCleanup({ mode: 'manual' });
    assert.equal(existsSync(fakeHostMarker), true, 'Manual cleanup in isolated test env must never delete host plugin_data files');
  } finally {
    if (prevExecData === undefined) delete process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
    else process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = prevExecData;
  }

  // 17z. D16, D21, D22: Non-Git fs signature invalidates on delete; i18n preserves literal $&/$$; untracked binary/large exposes reasonCode
  const nonGitDir = join(tempRoot, 'd16-non-git');
  mkdirSync(nonGitDir, { recursive: true });
  const ngFile = join(nonGitDir, 'draft.txt');
  const outsideFile = join(tempRoot, 'outside.txt');
  writeFileSync(ngFile, 'v1\n', 'utf-8');
  writeFileSync(outsideFile, 'other\n', 'utf-8');
  const sigPresent = computeNonGitFilesSig([ngFile, outsideFile], canonicalizePath(nonGitDir));
  assert.match(sigPresent, /^[0-9a-f]{16}$/, 'Non-Git file signature must be a fixed-length SHA-1 digest');
  writeFileSync(outsideFile, 'other-changed\n', 'utf-8');
  assert.equal(
    computeNonGitFilesSig([ngFile, outsideFile], canonicalizePath(nonGitDir)),
    sigPresent,
    'Out-of-workspace file edits must not churn non-Git ETag digest',
  );
  rmSync(ngFile);
  const sigDeleted = computeNonGitFilesSig([ngFile, outsideFile], canonicalizePath(nonGitDir));
  assert.notEqual(sigPresent, sigDeleted, 'Non-Git file signature must change when file is deleted on disk');

  const enT = createTranslator('en');
  assert.equal(
    enT('promptCommentFallback', { path: 'a.ts', line: 5, label: 'a.ts:L5', text: 'Keep $& and $$ literal' }),
    'Regarding `a.ts:5` (a.ts:L5):\nKeep $& and $$ literal',
    'i18n interpolation must not interpret JS replacement patterns like $& or $$',
  );

  const d22BinFile = join(filterBatchRepo, 'img.bin');
  const largeUntracked = join(filterBatchRepo, 'big-untracked.txt');
  writeFileSync(d22BinFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
  writeFileSync(largeUntracked, 'a'.repeat(520 * 1024), 'utf-8');
  const binDiff = await getSingleFileDiff(filterBatchRepo, 'img.bin');
  assert.equal(binDiff.ok, true);
  assert.equal(binDiff.reasonCode, 'binaryFile');
  const bigUntrackedDiff = await getSingleFileDiff(filterBatchRepo, 'big-untracked.txt');
  assert.equal(bigUntrackedDiff.ok, true);
  assert.equal(bigUntrackedDiff.reasonCode, 'fileTooLarge');

  // 17z2. D05 (20261209): Session file diff must NOT fall back to old committed transcript edits
  // when the file currently has a mode-only Git change (100644 -> 100755) with 0 text hunks.
  const modeRepo = join(tempRoot, 'd05-mode-only-repo');
  initGitRepo(modeRepo);
  const modeScript = join(modeRepo, 'deploy.sh');
  writeFileSync(modeScript, '#!/bin/sh\necho v1\n', 'utf-8');
  execFileSync('git', ['add', 'deploy.sh'], { cwd: modeRepo });
  execFileSync('git', ['commit', '-m', 'init script'], { cwd: modeRepo, stdio: 'ignore' });
  // Edit in session and commit it
  writeFileSync(modeScript, '#!/bin/sh\necho v2\n', 'utf-8');
  execFileSync('git', ['add', 'deploy.sh'], { cwd: modeRepo });
  execFileSync('git', ['commit', '-m', 'update script text'], { cwd: modeRepo, stdio: 'ignore' });
  const modeConvId = '55555555-6666-7777-8888-999999999999';
  const modeLogsDir = join(tempAppData, 'brain', modeConvId, '.system_generated', 'logs');
  mkdirSync(modeLogsDir, { recursive: true });
  writeFileSync(
    join(modeLogsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-09T11:00:00Z', content: 'Update deploy.sh' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-09T11:00:01Z',
        tool_calls: [
          {
            id: 'call_mode_edit',
            name: 'edit_file',
            args: { Path: canonicalizePath(modeScript), Target: 'echo v1', Replacement: 'echo v2' },
          },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'call_mode_edit', content: 'Successfully edited deploy.sh' }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateTranscriptCache(modeConvId);
  // While Git is completely clean, session detail & external IDE snapshot SHOULD fall back to committed history
  const cleanSessionDiff = await handleFileDiffRequest({
    scope: 'session',
    workspace: modeRepo,
    path: 'deploy.sh',
    conversationId: modeConvId,
  });
  assert.equal(cleanSessionDiff.status, 200);
  assert.equal(cleanSessionDiff.body.ok, true);
  assert.ok((cleanSessionDiff.body.hunks?.length || 0) > 0, 'Clean committed session file must still fall back to session history');
  const cleanIdeSnap = await resolveScopedFileBeforeAfter({
    workspace: modeRepo,
    relPath: 'deploy.sh',
    scope: 'session',
    conversationId: modeConvId,
  });
  assert.equal(cleanIdeSnap.ok, true);
  assert.ok(cleanIdeSnap.beforeBuf.toString('utf-8').includes('echo v1'), 'Clean committed session IDE snapshot must fall back to session before');
  assert.ok(cleanIdeSnap.afterBuf.toString('utf-8').includes('echo v2'));

  // Now apply a mode-only change (staged via update-index for cross-platform, plus chmod on POSIX)
  if (process.platform !== 'win32') {
    chmodSync(modeScript, 0o755);
  } else {
    execFileSync('git', ['update-index', '--chmod=+x', 'deploy.sh'], { cwd: modeRepo });
  }
  const modeOnlySessionDiff = await handleFileDiffRequest({
    scope: 'session',
    workspace: modeRepo,
    path: 'deploy.sh',
    conversationId: modeConvId,
  });
  assert.equal(modeOnlySessionDiff.status, 200);
  assert.equal(modeOnlySessionDiff.body.ok, true);
  assert.equal(modeOnlySessionDiff.body.hasGitDiff, true, 'Mode-only Git change must report hasGitDiff=true');
  assert.equal(modeOnlySessionDiff.body.hunks?.length || 0, 0, 'Mode-only Git change must NOT fall back to old committed session hunks');
  const modeOnlyIdeSnap = await resolveScopedFileBeforeAfter({
    workspace: modeRepo,
    relPath: 'deploy.sh',
    scope: 'session',
    conversationId: modeConvId,
  });
  assert.equal(modeOnlyIdeSnap.ok, true);
  assert.equal(modeOnlyIdeSnap.source, 'git-head', 'Mode-only Git change in session IDE diff must stay on git-head baseline');
  assert.equal(modeOnlyIdeSnap.beforeBuf.toString('utf-8'), '#!/bin/sh\necho v2\n', 'Mode-only Git change must NOT leak old committed session text into IDE diff');
  assert.equal(modeOnlyIdeSnap.afterBuf.toString('utf-8'), '#!/bin/sh\necho v2\n');

  // 17z2b. D2 (20261210): Agent editing an existing `.gitignore`d config file must keep the session diff baseline
  // consistent across full sidebar detail and external IDE snapshot (NOT treat the whole file as a Git new file).
  const ignoredRepo = join(tempRoot, 'd2-ignored-session-repo');
  initGitRepo(ignoredRepo);
  writeFileSync(join(ignoredRepo, '.gitignore'), 'config.local\n', 'utf-8');
  execFileSync('git', ['add', '.gitignore'], { cwd: ignoredRepo });
  execFileSync('git', ['commit', '-m', 'ignore config.local'], { cwd: ignoredRepo, stdio: 'ignore' });
  const ignoredConfig = join(ignoredRepo, 'config.local');
  writeFileSync(ignoredConfig, 'host=127.0.0.1\nport=9090\ndebug=false\n', 'utf-8');
  const ignoredConvId = '66666666-7777-8888-9999-000000000000';
  const ignoredLogsDir = join(tempAppData, 'brain', ignoredConvId, '.system_generated', 'logs');
  mkdirSync(ignoredLogsDir, { recursive: true });
  writeFileSync(
    join(ignoredLogsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-10T10:00:00Z', content: 'Update local port' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-10T10:00:01Z',
        tool_calls: [
          {
            id: 'call_ignored_edit',
            name: 'edit_file',
            args: { Path: canonicalizePath(ignoredConfig), Target: 'port=8080', Replacement: 'port=9090' },
          },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'call_ignored_edit', content: 'Successfully edited config.local' }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateTranscriptCache(ignoredConvId);
  const ignoredDetail = await handleFileDiffRequest({
    scope: 'session',
    workspace: ignoredRepo,
    path: 'config.local',
    conversationId: ignoredConvId,
    full: '1',
  });
  assert.equal(ignoredDetail.status, 200);
  assert.equal(ignoredDetail.body.ok, true);
  const ignoredLines = (ignoredDetail.body.hunks || []).flatMap((h) => h.lines);
  assert.equal(ignoredLines.filter((l) => l.type === 'del').length, 1, 'Ignored config full detail must show 1 removed line, not full new file');
  assert.equal(ignoredLines.filter((l) => l.type === 'add').length, 1, 'Ignored config full detail must show 1 added line, not all 3 lines');
  assert.ok(ignoredLines.some((l) => l.type === 'del' && l.text.includes('port=8080')));
  assert.ok(ignoredLines.some((l) => l.type === 'add' && l.text.includes('port=9090')));

  const ignoredIdeSnap = await resolveScopedFileBeforeAfter({
    workspace: ignoredRepo,
    relPath: 'config.local',
    scope: 'session',
    conversationId: ignoredConvId,
  });
  assert.equal(ignoredIdeSnap.ok, true);
  assert.equal(ignoredIdeSnap.beforeExisted, true, 'Ignored config IDE left side must NOT be empty');
  assert.equal(ignoredIdeSnap.beforeBuf.toString('utf-8'), 'host=127.0.0.1\nport=8080\ndebug=false\n');
  assert.equal(ignoredIdeSnap.afterBuf.toString('utf-8'), 'host=127.0.0.1\nport=9090\ndebug=false\n');

  // D3 (20261210): Committed session history cards hide Git HEAD rewind action, while active/turn cards keep it
  assert.equal(canRewindFileCard('session', { committedFallback: true }), false);
  assert.equal(canRewindFileCard('session', { committedFallback: false }), true);
  assert.equal(canRewindFileCard('git', { committedFallback: false }), true);
  assert.equal(canRewindFileCard('turn', { committedFallback: true }), true);

  // 17z3. D09 (20261209): Deleted lines preserve original oldLine (-L<n>) for review comments while keeping anchor for jumps
  const delLine2 = resolveCommentLineMeta('app.ts', { type: 'del', oldLine: 2, newLine: null, anchorNewLine: 1 }, 1);
  const delLine3 = resolveCommentLineMeta('app.ts', { type: 'del', oldLine: 3, newLine: null, anchorNewLine: 1 }, 1);
  assert.deepEqual(delLine2, { commentLine: 2, lineRef: '-L2', label: 'app.ts:-L2', isDeletedLine: true });
  assert.deepEqual(delLine3, { commentLine: 3, lineRef: '-L3', label: 'app.ts:-L3', isDeletedLine: true });
  const addLine5 = resolveCommentLineMeta('app.ts', { type: 'add', oldLine: null, newLine: 5 }, 1);
  assert.deepEqual(addLine5, { commentLine: 5, lineRef: 'L5', label: 'app.ts:L5', isDeletedLine: false });
  const delNoOld = resolveCommentLineMeta('app.ts', { type: 'del', oldLine: null, newLine: null, anchorNewLine: 4 }, 1);
  assert.deepEqual(delNoOld, { commentLine: 4, lineRef: 'L4', label: 'app.ts:L4', isDeletedLine: false });

  // 17z4. 20261210: install-plugin refuses to overwrite a symlinked plugin directory (protects dev checkouts)
  const symlinkCheckout = join(tempRoot, 'dev-linked-checkout');
  mkdirSync(join(symlinkCheckout, 'assets', 'screenshots'), { recursive: true });
  writeFileSync(join(symlinkCheckout, 'README.md'), 'local uncommitted edit\n', 'utf-8');
  writeFileSync(join(symlinkCheckout, 'assets', 'screenshots', 'local-preview.png'), 'preview-bytes', 'utf-8');
  const fakeInstallHome = join(tempRoot, 'fake-install-home');
  const fakePluginsDir = join(fakeInstallHome, '.gemini', 'config', 'plugins');
  mkdirSync(fakePluginsDir, { recursive: true });
  symlinkSync(
    symlinkCheckout,
    join(fakePluginsDir, 'agy-diff'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  const installGuardRes = spawnSync(
    process.execPath,
    [join(REPO_ROOT, 'scripts', 'build-and-install.mjs'), '--install'],
    {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: fakeInstallHome, USERPROFILE: fakeInstallHome },
      encoding: 'utf-8',
    },
  );
  assert.notEqual(installGuardRes.status, 0, 'install-plugin must fail when target plugin directory is a symlink');
  assert.match(
    `${installGuardRes.stderr || ''}\n${installGuardRes.stdout || ''}`,
    /symlink/i,
    'install-plugin error must explain symlink refusal',
  );
  assert.equal(readFileSync(join(symlinkCheckout, 'README.md'), 'utf-8'), 'local uncommitted edit\n');
  assert.equal(existsSync(join(symlinkCheckout, 'assets', 'screenshots', 'local-preview.png')), true);

  // 17z5. 20261210: Staged deletion (`git rm --cached`) + modified `.gitignore`d local copy must stay STAGED-DELETED
  // in both single-file and batch external IDE snapshots (never leak local config into exported patch)
  const stagedDelRepo = join(tempRoot, 'staged-delete-ignored-ide-repo');
  initGitRepo(stagedDelRepo);
  writeFileSync(join(stagedDelRepo, 'config.local'), 'committed-value\n', 'utf-8');
  writeFileSync(join(stagedDelRepo, 'normal.txt'), 'v1\n', 'utf-8');
  execFileSync('git', ['add', 'config.local', 'normal.txt'], { cwd: stagedDelRepo });
  execFileSync('git', ['commit', '-m', 'track config.local and normal.txt'], { cwd: stagedDelRepo, stdio: 'ignore' });
  execFileSync('git', ['rm', '--cached', '-q', 'config.local'], { cwd: stagedDelRepo });
  writeFileSync(join(stagedDelRepo, '.gitignore'), 'config.local\n', 'utf-8');
  writeFileSync(join(stagedDelRepo, 'config.local'), 'local-only-sample\n', 'utf-8');
  writeFileSync(join(stagedDelRepo, 'normal.txt'), 'v2\n', 'utf-8');

  const stagedDelSingle = await resolveScopedFileBeforeAfter({
    workspace: stagedDelRepo,
    relPath: 'config.local',
    scope: 'git',
  });
  assert.equal(stagedDelSingle.ok, true);
  if (stagedDelSingle.ok) {
    assert.equal(stagedDelSingle.beforeExisted, true);
    assert.equal(stagedDelSingle.beforeBuf.toString('utf-8'), 'committed-value\n');
    assert.equal(stagedDelSingle.afterExisted, false, 'Staged-deleted ignored file must not use modified disk copy as right side');
    assert.equal(stagedDelSingle.afterBuf.length, 0);
    assert.equal(stagedDelSingle.canUseLiveRightFile, false);
    assert.equal(stagedDelSingle.rightTag, 'STAGED-DELETED');
    assert.equal(stagedDelSingle.source, 'git-staged');
  }
  const stagedDelBatch = await resolveAllScopedFilesBeforeAfter({
    workspace: stagedDelRepo,
    scope: 'git',
    includePaths: ['config.local'],
  });
  assert.equal(stagedDelBatch.ok, true);
  if (stagedDelBatch.ok) {
    assert.equal(stagedDelBatch.files.length, 1);
    assert.equal(stagedDelBatch.files[0].afterExisted, false);
    assert.equal(stagedDelBatch.files[0].rightTag, 'STAGED-DELETED');
    const bBefore = join(tempRoot, 'staged-del-patch-before');
    const bAfter = join(tempRoot, 'staged-del-patch-after');
    mkdirSync(bBefore, { recursive: true });
    mkdirSync(bAfter, { recursive: true });
    if (stagedDelBatch.files[0].beforeExisted) {
      writeFileSync(join(bBefore, 'config.local'), stagedDelBatch.files[0].beforeBuf);
    }
    if (stagedDelBatch.files[0].afterExisted) {
      writeFileSync(join(bAfter, 'config.local'), stagedDelBatch.files[0].afterBuf);
    }
    const patchRes = await runGitNoIndexDiff(bBefore, bAfter, stagedDelRepo);
    assert.equal(patchRes.ok, true);
    const patchText = normalizeNoIndexPatchHeaders(patchRes.stdout || '', bBefore, bAfter);
    assert.ok(patchText.includes('-committed-value'), 'Exported batch patch must delete committed value');
    assert.ok(!patchText.includes('local-only-sample'), 'Exported batch patch must NOT leak ignored local config');
  }
  const normalEdited = await resolveScopedFileBeforeAfter({
    workspace: stagedDelRepo,
    relPath: 'normal.txt',
    scope: 'git',
  });
  assert.equal(normalEdited.ok, true);
  if (normalEdited.ok) {
    assert.equal(normalEdited.afterExisted, true);
    assert.equal(normalEdited.afterBuf.toString('utf-8'), 'v2\n');
    assert.equal(normalEdited.rightTag, 'WORKTREE');
  }

  // 17z6. 20261210: Deleting a `.gitignore`d session file in a Git repo invalidates `/api/diff` ETag on next poll
  const pollRepo = join(tempRoot, 'poll-ignored-session-repo');
  initGitRepo(pollRepo);
  writeFileSync(join(pollRepo, '.gitignore'), 'config.local\n', 'utf-8');
  execFileSync('git', ['add', '.gitignore'], { cwd: pollRepo });
  execFileSync('git', ['commit', '-m', 'ignore config.local for poll'], { cwd: pollRepo, stdio: 'ignore' });
  const pollConfig = join(pollRepo, 'config.local');
  writeFileSync(pollConfig, 'port=9090\n', 'utf-8');
  const pollConvId = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
  const pollLogsDir = join(tempAppData, 'brain', pollConvId, '.system_generated', 'logs');
  mkdirSync(pollLogsDir, { recursive: true });
  writeFileSync(
    join(pollLogsDir, 'transcript_full.jsonl'),
    [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-10T11:00:00Z', content: 'Edit ignored config' }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-12-10T11:00:01Z',
        tool_calls: [
          {
            id: 'call_poll_ignored',
            name: 'edit_file',
            args: { Path: canonicalizePath(pollConfig), Target: 'port=8080', Replacement: 'port=9090' },
          },
        ],
      }),
      JSON.stringify({ type: 'GENERIC', tool_call_id: 'call_poll_ignored', content: 'Successfully edited config.local' }),
    ].join('\n') + '\n',
    'utf-8',
  );
  invalidateTranscriptCache(pollConvId);

  const g = globalThis as Record<string, unknown>;
  if (!g.__AGY_TEST_SIDECAR_APP__) {
    const stubMod = 'data:text/javascript,' + encodeURIComponent(
      'export class Response { constructor(body, init) { this.body = body; this.init = init; } }\n'
      + 'export class SidecarApp { constructor() { this.config = {}; this.routes = new Map(); globalThis.__AGY_TEST_SIDECAR_APP__ = this; } page() {} api(p, h) { this.routes.set(p, h); } run() {} }\n',
    );
    register('data:text/javascript,' + encodeURIComponent(
      `export async function resolve(specifier, context, next) {\n`
      + `  if (specifier === 'sidecar_sdk') return { url: ${JSON.stringify(stubMod)}, shortCircuit: true };\n`
      + `  return next(specifier, context);\n`
      + `}\n`,
    ));
    await import('../../src/server/main.ts');
  }
  const stubApp = g.__AGY_TEST_SIDECAR_APP__ as { routes: Map<string, (data: Record<string, unknown>) => Promise<Record<string, unknown>>> };
  const apiDiffHandler = stubApp.routes.get('/api/diff');
  assert.ok(apiDiffHandler, '/api/diff handler must be registered on SidecarApp');

  const firstPoll = await apiDiffHandler({ workspace: pollRepo, conversationId: pollConvId });
  assert.equal(firstPoll.unchanged, false);
  const firstSessionFiles = ((firstPoll.sessionView as { files?: DiffFileCard[] } | undefined)?.files) || [];
  const firstIgnoredCard = firstSessionFiles.find((f) => f.path === 'config.local');
  assert.ok(firstIgnoredCard, 'First poll must include ignored session file config.local');
  assert.equal(firstIgnoredCard.status, 'M');
  assert.equal(firstIgnoredCard.isDeleted, false);

  const warmPoll = await apiDiffHandler({ workspace: pollRepo, conversationId: pollConvId, etag: firstPoll.etag });
  assert.equal(warmPoll.unchanged, true, 'Unmodified ignored session file must keep ETag stable on warm poll');
  assert.equal(warmPoll.etag, firstPoll.etag);

  rmSync(pollConfig);
  const afterDeletePoll = await apiDiffHandler({ workspace: pollRepo, conversationId: pollConvId, etag: firstPoll.etag });
  assert.equal(afterDeletePoll.unchanged, false, 'Deleting ignored session file must invalidate /api/diff ETag on next poll');
  assert.notEqual(afterDeletePoll.etag, firstPoll.etag);
  assert.notEqual(
    (afterDeletePoll.turnView as { etag?: string } | undefined)?.etag,
    (firstPoll.turnView as { etag?: string } | undefined)?.etag,
    'Deleting ignored session file must also advance turnView.etag to reset frontend fileDiffCache',
  );
  const afterDeleteFiles = ((afterDeletePoll.sessionView as { files?: DiffFileCard[] } | undefined)?.files) || [];
  const deletedIgnoredCard = afterDeleteFiles.find((f) => f.path === 'config.local');
  assert.ok(deletedIgnoredCard);
  assert.equal(deletedIgnoredCard.status, 'D');
  assert.equal(deletedIgnoredCard.isDeleted, true);

  const postDeleteWarmPoll = await apiDiffHandler({ workspace: pollRepo, conversationId: pollConvId, etag: afterDeletePoll.etag });
  assert.equal(postDeleteWarmPoll.unchanged, true, 'Post-delete ETag must stabilize on subsequent poll');

  // 17z7. 20261210: Staged rename (`git mv api.ts impl.ts`) + newly created untracked shim at `api.ts`
  // must stay consistent across overview, `/api/file-diff`, single-file external IDE diff, and batch patch export.
  const renameShimRepo = join(tempRoot, 'rename-shim-repo');
  initGitRepo(renameShimRepo);
  writeFileSync(join(renameShimRepo, 'api.ts'), 'export function load() { return 1; }\n', 'utf-8');
  writeFileSync(join(renameShimRepo, 'ignored.local'), 'committed-ignored\n', 'utf-8');
  execFileSync('git', ['add', 'api.ts', 'ignored.local'], { cwd: renameShimRepo });
  execFileSync('git', ['commit', '-m', 'add api.ts and ignored.local'], { cwd: renameShimRepo, stdio: 'ignore' });
  execFileSync('git', ['mv', 'api.ts', 'impl.ts'], { cwd: renameShimRepo });
  writeFileSync(join(renameShimRepo, 'api.ts'), "export { load } from './impl';\n", 'utf-8');
  execFileSync('git', ['rm', '--cached', 'ignored.local'], { cwd: renameShimRepo, stdio: 'ignore' });
  writeFileSync(join(renameShimRepo, '.gitignore'), 'ignored.local\n', 'utf-8');
  writeFileSync(join(renameShimRepo, 'ignored.local'), 'local-secret\n', 'utf-8');

  const renameOverview = await analyzeWorkspaceDiff(renameShimRepo);
  assert.equal(renameOverview.ok, true);
  const apiOverviewCard = (renameOverview.files || []).find((f) => f.path === 'api.ts');
  const implOverviewCard = (renameOverview.files || []).find((f) => f.path === 'impl.ts');
  assert.ok(apiOverviewCard && implOverviewCard, 'Overview must list both untracked api.ts and renamed impl.ts');
  assert.equal(apiOverviewCard.status, '??');
  assert.equal(implOverviewCard.status, 'R');
  assert.equal(implOverviewCard.oldPath, 'api.ts');

  const apiSingleDiff = await getSingleFileDiff(renameShimRepo, 'api.ts');
  assert.equal(apiSingleDiff.ok, true);
  assert.equal(apiSingleDiff.hasGitDiff, true);
  const apiSingleLines = (apiSingleDiff.hunks || []).flatMap((h) => h.lines);
  assert.ok(
    apiSingleLines.some((l) => l.type === 'add' && l.text.includes("export { load } from './impl';")),
    'On-demand /api/file-diff for untracked shim at rename source must show new file lines',
  );
  assert.ok(
    !apiSingleLines.some((l) => l.type === 'del' && l.text.includes('export function load()')),
    'On-demand /api/file-diff must NOT show deleted old implementation for untracked rename-source shim',
  );

  const apiRouteDiff = await handleFileDiffRequest({ workspace: renameShimRepo, path: 'api.ts', scope: 'git' });
  assert.equal(apiRouteDiff.status, 200);
  assert.equal(apiRouteDiff.body.ok, true);
  if (apiRouteDiff.body.ok) {
    const routeLines = (apiRouteDiff.body.hunks || []).flatMap((h) => h.lines);
    assert.ok(routeLines.some((l) => l.type === 'add' && l.text.includes("export { load } from './impl';")));
    assert.ok(!routeLines.some((l) => l.type === 'del'));
  }

  const apiSingleSnap = await resolveScopedFileBeforeAfter({
    workspace: renameShimRepo,
    relPath: 'api.ts',
    scope: 'git',
  });
  assert.equal(apiSingleSnap.ok, true);
  if (apiSingleSnap.ok) {
    assert.equal(apiSingleSnap.beforeExisted, false, 'Untracked shim at rename source must compare against EMPTY');
    assert.equal(apiSingleSnap.afterExisted, true);
    assert.equal(apiSingleSnap.afterBuf.toString('utf-8'), "export { load } from './impl';\n");
    assert.equal(apiSingleSnap.canUseLiveRightFile, true);
    assert.equal(apiSingleSnap.leftTag, 'EMPTY');
    assert.equal(apiSingleSnap.rightTag, 'WORKTREE');
  }

  const renameBatch = await resolveAllScopedFilesBeforeAfter({
    workspace: renameShimRepo,
    scope: 'git',
    includePaths: ['api.ts', 'impl.ts'],
  });
  assert.equal(renameBatch.ok, true);
  if (renameBatch.ok) {
    assert.equal(renameBatch.files.length, 2);
    const rBefore = join(tempRoot, 'rename-shim-patch-before');
    const rAfter = join(tempRoot, 'rename-shim-patch-after');
    mkdirSync(rBefore, { recursive: true });
    mkdirSync(rAfter, { recursive: true });
    for (const item of renameBatch.files) {
      const safeBeforeRel = (item.beforeRelPath || item.relPath).replace(/\\/g, '/');
      if (item.beforeExisted) writeFileSync(join(rBefore, safeBeforeRel), item.beforeBuf);
      if (item.afterExisted) writeFileSync(join(rAfter, item.relPath.replace(/\\/g, '/')), item.afterBuf);
    }
    const patchRes = await runGitNoIndexDiff(rBefore, rAfter, renameShimRepo);
    assert.equal(patchRes.ok, true);
    const patchText = normalizeNoIndexPatchHeaders(patchRes.stdout || '', rBefore, rAfter);
    assert.ok(
      patchText.includes("+export { load } from './impl';"),
      'Batch IDE patch must include newly created compatibility shim api.ts',
    );
    assert.ok(
      patchText.includes('impl.ts') && patchText.includes('+export function load() { return 1; }'),
      'Batch IDE patch must also include renamed target impl.ts',
    );
  }

  // Ignored staged-deleted file in the same repo must still preserve STAGED-DELETED semantics
  const ignoredStillDelSnap = await resolveScopedFileBeforeAfter({
    workspace: renameShimRepo,
    relPath: 'ignored.local',
    scope: 'git',
  });
  assert.equal(ignoredStillDelSnap.ok, true);
  if (ignoredStillDelSnap.ok) {
    assert.equal(ignoredStillDelSnap.afterExisted, false);
    assert.equal(ignoredStillDelSnap.rightTag, 'STAGED-DELETED');
  }
  const ignoredStillDelDiff = await getSingleFileDiff(renameShimRepo, 'ignored.local');
  assert.equal(ignoredStillDelDiff.ok, true);
  assert.ok(
    (ignoredStillDelDiff.hunks || []).flatMap((h) => h.lines).some((l) => l.type === 'del' && l.text.includes('committed-ignored')),
    'Ignored staged-deleted file must keep deleted diff semantics',
  );

  // Edge case: renamed target (`impl.ts`) is edited after `git mv` (`RM api.ts -> impl.ts` + `?? api.ts`),
  // causing `git diff -M HEAD` to break rename detection and emit `deleted file mode` for `api.ts`.
  // Overview card, inline preview, on-demand detail (using card's actual oldPath or self oldPath), and IDE patch
  // must still represent the untracked compatibility shim as an added new file.
  writeFileSync(join(renameShimRepo, 'api.ts'), "export { load } from './impl';\n", 'utf-8');
  writeFileSync(join(renameShimRepo, 'impl.ts'), 'export function load() { return 2; }\n', 'utf-8');

  const editedRenameOverview = await analyzeWorkspaceDiff(renameShimRepo);
  assert.equal(editedRenameOverview.ok, true);
  const editedApiCard = (editedRenameOverview.files || []).find((f) => f.path === 'api.ts');
  const editedImplCard = (editedRenameOverview.files || []).find((f) => f.path === 'impl.ts');
  assert.ok(editedApiCard && editedImplCard, 'Overview must still list both api.ts and impl.ts after editing impl.ts');
  assert.equal(editedApiCard.status, '??');
  assert.equal(editedApiCard.oldPath, '', 'Untracked rename-source card must have empty oldPath');
  assert.equal(editedApiCard.added, 1, 'Untracked rename-source card must count added lines from disk shim');
  assert.equal(editedApiCard.removed, 0, 'Untracked rename-source card must not count deleted lines from old file');
  const editedApiPreviewLines = (editedApiCard.previewDiff?.hunks || []).flatMap((h) => h.lines);
  assert.ok(
    editedApiPreviewLines.some((l) => l.type === 'add' && l.text.includes("export { load } from './impl';")),
    'Overview inline preview must show new compatibility shim lines',
  );
  assert.ok(
    !editedApiPreviewLines.some((l) => l.type === 'del'),
    'Overview inline preview must not show deleted old implementation',
  );
  assert.equal(editedImplCard.status, 'RM');
  assert.equal(editedImplCard.oldPath, 'api.ts');

  const editedApiRouteByCard = await handleFileDiffRequest({
    workspace: renameShimRepo,
    path: 'api.ts',
    scope: 'git',
    oldPath: editedApiCard.oldPath,
  });
  assert.equal(editedApiRouteByCard.status, 200);
  assert.equal(editedApiRouteByCard.body.ok, true);
  if (editedApiRouteByCard.body.ok) {
    const lines = (editedApiRouteByCard.body.hunks || []).flatMap((h) => h.lines);
    assert.ok(lines.some((l) => l.type === 'add' && l.text.includes("export { load } from './impl';")));
    assert.ok(!lines.some((l) => l.type === 'del'));
  }

  const editedApiRouteSelfOld = await handleFileDiffRequest({
    workspace: renameShimRepo,
    path: 'api.ts',
    scope: 'git',
    oldPath: 'api.ts',
  });
  assert.equal(editedApiRouteSelfOld.status, 200);
  assert.equal(editedApiRouteSelfOld.body.ok, true);
  if (editedApiRouteSelfOld.body.ok) {
    const lines = (editedApiRouteSelfOld.body.hunks || []).flatMap((h) => h.lines);
    assert.ok(lines.some((l) => l.type === 'add' && l.text.includes("export { load } from './impl';")));
    assert.ok(!lines.some((l) => l.type === 'del'));
  }

  const editedImplRoute = await handleFileDiffRequest({
    workspace: renameShimRepo,
    path: 'impl.ts',
    scope: 'git',
    oldPath: editedImplCard.oldPath,
  });
  assert.equal(editedImplRoute.status, 200);
  assert.equal(editedImplRoute.body.ok, true);
  if (editedImplRoute.body.ok) {
    const lines = (editedImplRoute.body.hunks || []).flatMap((h) => h.lines);
    assert.ok(lines.some((l) => l.type === 'add' && l.text.includes('export function load() { return 2; }')));
  }

  // Edge case: untracked file recreated at rename source with identical content to HEAD (`worktreeMatchesHead === true`)
  writeFileSync(join(renameShimRepo, 'api.ts'), 'export function load() { return 1; }\n', 'utf-8');
  const identicalShimSnap = await resolveScopedFileBeforeAfter({
    workspace: renameShimRepo,
    relPath: 'api.ts',
    scope: 'git',
  });
  assert.equal(identicalShimSnap.ok, true);
  if (identicalShimSnap.ok) {
    assert.equal(identicalShimSnap.beforeExisted, false, 'Identical untracked shim at rename source must not become STAGED-DELETED');
    assert.equal(identicalShimSnap.afterExisted, true);
    assert.equal(identicalShimSnap.rightTag, 'WORKTREE');
  }

  console.log('   ✓ Audit regressions (transcript errors/tools, binary/large, unwind, API routes, locks & web logic) passed');
}
