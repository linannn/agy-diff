import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { fileStemOf, lineMatchesSymbol, splitTextLines } from '../shared/text-utils.ts';
import type {
  AstSymbol,
  ChangedMethodSummary,
  DiffFileCard,
  DiffHunk,
  DiffLine,
  FileDiffPayload,
  SingleFileDiffResult,
  TurnMeta,
  TurnView,
} from '../shared/types.ts';
import { extractAstSymbols } from './ast-parser.ts';
import { highlightHunks } from './highlighter.ts';
import { annotateHunksWithSymbols } from './hunk-annotator.ts';
import { canonicalizePath, resolvePathInsideRoot } from './path-safety.ts';
import { loadAgentEditsState, resolveDataDir } from './prefs-store.ts';
import { discoverSessionAppDataDirs } from './runtime-utils.ts';
import { isDirectMemberOfRoot } from './worktree-discovery.ts';

const ID_RE = /^[0-9a-f-]{8,}$/i;
const MAX_CACHED_CONVERSATIONS = 16;
const MAX_OP_TEXT_LEN = 128 * 1024;
const TAIL_CHUNK_BYTES = 2 * 1024 * 1024;

const AGY_FAST_APPLY_EDITS_TOOL = 'mcp_agy-fast_fast_apply_edits';
const AGY_FAST_SERVER = 'agy-fast_fast';

const TOOL_ERROR_PREFIX_RE = /^(?:Error|Failed|Cannot|Unable|Invalid|Permission denied)\b/i;
const TOOL_ERROR_BODY_RE = /(?:target not found|does not exist|already exists|not found in file|no match|failed to edit|failed to write)/i;
const EDIT_OK_RE = /Made \d+ replacements? in (.+?) starting at line (\d+)/;
const WRITE_OK_RE = /^(?:Created|Updated|Wrote|Appended|Overwrote|Successfully (?:created|wrote|updated|replaced|edited|applied))\b/i;
const APPLY_EDITS_OK_RE = /^Applied edits to (\d+) file\(s\)(?: \((\d+) unchanged\))?:/;
const APPLY_EDITS_PARTIAL_RE = /^Partial edit applied \((\d+)\/(\d+) file\(s\) written(?:, (\d+) unchanged)?; (\d+) file\(s\) failed/;
const APPLY_EDITS_DRY_RUN_RE = /^(?:Dry run validated \d+ file\(s\)|Partial dry-run \()/;
const APPLY_EDITS_ABORT_RE = /^(?:Validation failed \(0 files modified\)|Atomic edit aborted \(0 files modified\)|Edit aborted \(0 files modified\)|Write failed \(changes rolled back\)|Error: '(?:edits|cwd)' |Error:[^\r\n]*\(0 files modified\))/;
const APPLY_EDITS_ROLLBACK_INCOMPLETE_RE = /^Write failed \(rollback incomplete\b/;

export interface TranscriptEditOp {
  callId: string;
  groupId?: string;
  tool: 'edit_file' | 'apply_edits_hunk';
  absPath: string;
  rawPath: string;
  target: string;
  replacement: string;
  targetTruncated: boolean;
  replacementTruncated: boolean;
  startLineHint: number | null;
  replaceAll?: boolean;
  cwdGuessed?: boolean;
  resolved: boolean;
  failed: boolean;
  fifoFailed?: boolean;
  fifoResolved?: boolean;
  uncertain?: boolean;
  createdAt: string;
}

export interface TranscriptWriteOp {
  callId: string;
  groupId?: string;
  tool: 'write_file' | 'apply_edits_create';
  absPath: string;
  rawPath: string;
  content: string;
  contentTruncated: boolean;
  overwrite: boolean;
  append: boolean;
  startLineHint: number | null;
  cwdGuessed?: boolean;
  resolved: boolean;
  failed: boolean;
  fifoFailed?: boolean;
  fifoResolved?: boolean;
  uncertain?: boolean;
  createdAt: string;
}

export type TranscriptOp = TranscriptEditOp | TranscriptWriteOp;

export interface TranscriptTurn {
  turnNumber: number;
  prompt: string;
  createdAt: string;
  ops: TranscriptOp[];
}

export interface ParsedConversationTurns {
  found: boolean;
  etag: string;
  turns: TranscriptTurn[];
}

interface PendingApplyEditsFile {
  absPath: string;
  relKeys: Set<string>;
  baseName: string;
  ops: TranscriptOp[];
}

interface PendingApplyEditsBatch {
  callId: string;
  dryRun: boolean;
  noOps: boolean;
  resolved: boolean;
  files: PendingApplyEditsFile[];
}

interface TranscriptParserState {
  filePath: string;
  ino: number;
  fallbackCwd: string;
  fallbackAuthoritative: boolean;
  key: string;
  offset: number;
  remainderBuf: Buffer;
  allTurns: TranscriptTurn[];
  currentTurn: TranscriptTurn | null;
  turnCounter: number;
  pendingEditOps: TranscriptOp[];
  pendingApplyEditsBatches: PendingApplyEditsBatch[];
  hasOtherToolsInStep: boolean;
  synthGroupCounter: number;
  parsed: ParsedConversationTurns | null;
}

const transcriptCache = new Map<string, TranscriptParserState>();

export function invalidateTranscriptCache(conversationId = ''): void {
  if (!conversationId) {
    transcriptCache.clear();
    return;
  }
  const prefix = `${conversationId}|`;
  for (const k of [...transcriptCache.keys()]) {
    if (k === conversationId || k.startsWith(prefix)) transcriptCache.delete(k);
  }
}

function findAppDataDirs(): string[] {
  return discoverSessionAppDataDirs([resolveDataDir()]).filter((dir) => existsSync(join(dir, 'brain')));
}

function locateTranscriptFile(conversationId: string): string | null {
  if (!conversationId || !ID_RE.test(conversationId)) return null;
  for (const appData of findAppDataDirs()) {
    const logsDir = join(appData, 'brain', conversationId, '.system_generated', 'logs');
    const fullPath = join(logsDir, 'transcript_full.jsonl');
    if (existsSync(fullPath)) return fullPath;
    const compactPath = join(logsDir, 'transcript.jsonl');
    if (existsSync(compactPath)) return compactPath;
  }
  return null;
}

function resolveSessionFallbackCwd(
  conversationId: string,
  callerFallbackCwd = '',
): { cwd: string; authoritative: boolean } {
  if (conversationId) {
    const state = loadAgentEditsState();
    const recordedWs = state?.conversationWorkspaces?.[conversationId];
    if (typeof recordedWs === 'string' && recordedWs.trim() && isAbsolute(recordedWs.trim())) {
      return { cwd: canonicalizePath(recordedWs.trim()), authoritative: true };
    }
  }
  if (callerFallbackCwd && typeof callerFallbackCwd === 'string' && isAbsolute(callerFallbackCwd.trim())) {
    return { cwd: canonicalizePath(callerFallbackCwd.trim()), authoritative: false };
  }
  return { cwd: '', authoritative: false };
}

function unquoteArg(val: unknown): unknown {
  if (typeof val !== 'string') return val;
  if ((val.startsWith('"') && val.endsWith('"')) || val === 'true' || val === 'false' || val === 'null' || /^-?\d+$/.test(val)) {
    try {
      return JSON.parse(val);
    } catch {
      return val;
    }
  }
  return val;
}

function isJsonStringEncoded(val: unknown): boolean {
  return typeof val === 'string' && val.length >= 2 && val.startsWith('"') && val.endsWith('"');
}

function readTextArg(val: unknown, protoJsonEncoded: boolean): string {
  if (val === undefined || val === null) return '';
  if (typeof val !== 'string') return String(val);
  if (protoJsonEncoded && isJsonStringEncoded(val)) {
    try {
      const parsed: unknown = JSON.parse(val);
      if (typeof parsed === 'string') return parsed;
    } catch {
      // fall through to raw string
    }
  }
  return val;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v && typeof v === 'object' && !Array.isArray(v));
}

function parseMaybeJsonValue(val: unknown): unknown {
  const unquoted = unquoteArg(val);
  if (typeof unquoted !== 'string') return unquoted;
  const trimmed = unquoted.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  return unquoted;
}

function expandHomePath(p: string): string {
  const s = String(p || '');
  if (!s.trim()) return '';
  if (s === '~') return homedir();
  if (s.startsWith('~/') || s.startsWith('~\\')) return join(homedir(), s.slice(2));
  return s;
}

function normalizeRelPosix(p: string): string {
  const raw = String(p || '');
  if (!raw.trim()) return '';
  return raw
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/\/+$/, '');
}

function stripTranscriptEnvelope(content: string): { body: string; unwrapped: string; hadStepErrorPrefix: boolean } {
  let text = String(content ?? '');
  while (/^(?:Created At|Completed At):[^\r\n]*(?:\r?\n|$)/.test(text)) {
    text = text.replace(/^(?:Created At|Completed At):[^\r\n]*(?:\r?\n|$)/, '');
  }
  const body = text.trim();
  const hadStepErrorPrefix = /^Encountered error in step execution:\s*/i.test(body);
  const unwrapped = hadStepErrorPrefix
    ? body.replace(/^Encountered error in step execution:\s*/i, '').trim()
    : body;
  return { body, unwrapped, hadStepErrorPrefix };
}

interface RawToolCall {
  name?: string;
  id?: string;
  call_id?: string;
  args?: Record<string, unknown>;
}

interface RawTranscriptStep {
  type?: string;
  source?: string;
  content?: unknown;
  created_at?: string;
  tool_calls?: RawToolCall[];
  tool_call_id?: string;
  call_id?: string;
  is_error?: boolean;
  status?: string;
}

function extractApplyEditsCall(tc: RawToolCall | null | undefined): { dryRun: boolean; cwd: string; edits: unknown[] } | null {
  const name = tc?.name;
  const args = tc?.args || {};
  let innerArgs: Record<string, unknown> | null = null;

  if (name === AGY_FAST_APPLY_EDITS_TOOL) {
    innerArgs = isPlainObject(args) ? args : {};
  } else if (name === 'call_mcp_tool') {
    const server = String(unquoteArg(args.ServerName) || '').trim();
    const tool = String(unquoteArg(args.ToolName) || '').trim();
    if (server === AGY_FAST_SERVER && tool === 'apply_edits') {
      const parsedArgs = parseMaybeJsonValue(args.Arguments);
      innerArgs = isPlainObject(parsedArgs) ? parsedArgs : {};
    }
  }
  if (!innerArgs) return null;

  const dryRunVal = unquoteArg(innerArgs.dryRun);
  const dryRun = dryRunVal === true || dryRunVal === 'true';
  const parsedEdits = parseMaybeJsonValue(innerArgs.edits);
  const edits = Array.isArray(parsedEdits) ? parsedEdits : [];
  const cwdVal = String(unquoteArg(innerArgs.cwd) || '').trim();
  return { dryRun, cwd: cwdVal, edits };
}

function normalizeApplyEditsHunk(rawHunk: unknown): {
  target: string;
  replacement: string;
  startLineHint: number | null;
  replaceAll: boolean;
} | null {
  if (!isPlainObject(rawHunk)) return null;
  const targetVal = rawHunk.target ?? rawHunk.oldText ?? rawHunk.old_string;
  const replacementVal = rawHunk.replacement ?? rawHunk.newText ?? rawHunk.new_string;
  if (typeof targetVal !== 'string' || typeof replacementVal !== 'string') return null;
  const startLineNum = Number(unquoteArg(rawHunk.startLine));
  const replaceAllVal = unquoteArg(rawHunk.replaceAll);
  return {
    target: targetVal,
    replacement: replacementVal,
    startLineHint: Number.isFinite(startLineNum) && startLineNum > 0 ? Math.trunc(startLineNum) : null,
    replaceAll: replaceAllVal === true || replaceAllVal === 'true',
  };
}

function matchBatchFile(
  batch: PendingApplyEditsBatch,
  rawKey: string,
  { allowBasename = true }: { allowBasename?: boolean } = {},
): { file: PendingApplyEditsFile; exact: boolean } | null {
  const key = normalizeRelPosix(rawKey);
  if (!key) return null;
  for (const f of batch.files) {
    if (f.relKeys.has(key)) return { file: f, exact: true };
  }
  if (!allowBasename) return null;
  const base = basename(key);
  if (base) {
    const hits = batch.files.filter((f) => f.baseName === base);
    if (hits.length === 1) return { file: hits[0], exact: false };
  }
  return null;
}

function pickPendingApplyEditsBatch(
  pendingBatches: PendingApplyEditsBatch[],
  stepCallId: string,
  pathHints: string[] = [],
  { mode = 'real' }: { mode?: 'real' | 'dryRun' | 'any' } = {},
): PendingApplyEditsBatch | null {
  const unresolved = pendingBatches.filter((b) => {
    if (b.resolved) return false;
    if (mode === 'dryRun') return Boolean(b.dryRun);
    if (mode === 'real') return !b.dryRun && !b.noOps;
    return true; // 'any': real, dryRun, or noOps placeholders
  });
  if (unresolved.length === 0) return null;

  if (stepCallId) {
    const byId = unresolved.find((b) => b.callId && b.callId === stepCallId);
    if (byId) return byId;
    if (unresolved.some((b) => Boolean(b.callId))) return null;
  }

  if (pathHints.length > 0 && unresolved.length > 1) {
    // Count how many unresolved batches contain each basename so ambiguous basenames never outscore exact paths
    const basenameBatchCounts = new Map<string, number>();
    for (const b of unresolved) {
      const seenBases = new Set(b.files.map((f) => f.baseName).filter(Boolean));
      for (const base of seenBases) {
        basenameBatchCounts.set(base, (basenameBatchCounts.get(base) || 0) + 1);
      }
    }

    let best: PendingApplyEditsBatch | null = null;
    let bestScore = 0;
    for (const b of unresolved) {
      let score = 0;
      for (const h of pathHints) {
        const normH = normalizeRelPosix(h);
        const exactHit = matchBatchFile(b, normH, { allowBasename: false });
        if (exactHit) {
          score += 100;
        } else {
          const base = basename(normH);
          if (base && basenameBatchCounts.get(base) === 1 && matchBatchFile(b, normH, { allowBasename: true })) {
            score += 1;
          }
        }
      }
      if (score > bestScore) {
        best = b;
        bestScore = score;
      }
    }
    if (best) return best;
  }

  return unresolved[0] || null;
}

function resolveApplyEditsGenericStep(
  step: RawTranscriptStep,
  parserState: TranscriptParserState,
  { body, unwrapped }: { body: string; unwrapped: string },
): boolean {
  const pendingBatches = parserState.pendingApplyEditsBatches || [];
  if (!pendingBatches.some((b) => !b.resolved)) return false;

  const stepCallId = step.tool_call_id || step.call_id || '';

  // 0. Dry run receipts ONLY resolve dryRun placeholder batches and NEVER cancel real edit batches
  if (APPLY_EDITS_DRY_RUN_RE.test(unwrapped)) {
    const dryHints: string[] = [];
    for (const rawLine of unwrapped.split(/\r?\n/)) {
      const m = /^- (.+?)(?:\s+hunk\s+#\d+)?:/.exec(rawLine.trim());
      if (m) dryHints.push(normalizeRelPosix(m[1]));
    }
    const dryBatch = pickPendingApplyEditsBatch(pendingBatches, stepCallId, dryHints, { mode: 'dryRun' });
    if (dryBatch) dryBatch.resolved = true;
    return true;
  }

  // 1. Full applied (including optional unchanged no-ops and optional Verify PASS/FAIL/TIMEOUT/ERROR)
  const okMatch = APPLY_EDITS_OK_RE.exec(unwrapped);
  if (okMatch) {
    const writtenCount = Number(okMatch[1]);
    const unchangedCount = Number(okMatch[2] || 0);
    const summaryLines = unwrapped.split(/\r?\n/);
    const appliedKeys: string[] = [];
    const unchangedKeys: string[] = [];
    let listOmitted = /\blist omitted\b/i.test(summaryLines[0] || '');
    for (let i = 1; i < summaryLines.length; i++) {
      const line = summaryLines[i].trim();
      if (!line) break; // Blank line separates file summary from Verify or diff blocks
      if (line.startsWith('...')) {
        listOmitted = true;
        continue;
      }
      const m = /^- (.+?):\s*(.+)$/.exec(line);
      if (!m) continue;
      const key = normalizeRelPosix(m[1]);
      if (/^unchanged\s*\(no-op\b/i.test(m[2].trim())) {
        unchangedKeys.push(key);
      } else {
        appliedKeys.push(key);
      }
    }
    const batch = pickPendingApplyEditsBatch(pendingBatches, stepCallId, [...appliedKeys, ...unchangedKeys], { mode: 'real' });
    if (!batch) return true;

    batch.resolved = true;
    const appliedFiles = new Set(
      appliedKeys.map((k) => matchBatchFile(batch, k)?.file).filter((f): f is PendingApplyEditsFile => Boolean(f)),
    );
    const unchangedFiles = new Set(
      unchangedKeys.map((k) => matchBatchFile(batch, k)?.file).filter((f): f is PendingApplyEditsFile => Boolean(f)),
    );
    const allUnchangedKnown = unchangedCount === 0 || unchangedFiles.size >= unchangedCount;

    for (const f of batch.files) {
      let markFailed = false;
      let markUncertain = false;
      if (writtenCount === 0 || unchangedFiles.has(f)) {
        markFailed = true;
      } else if (appliedFiles.has(f)) {
        markFailed = false;
      } else if (listOmitted && !allUnchangedKnown) {
        // Verify diagnostics displaced summary lines while unchanged files remain unaccounted for
        markUncertain = true;
      }
      for (const op of f.ops) {
        op.resolved = true;
        if (markFailed) op.failed = true;
        if (markUncertain) op.uncertain = true;
      }
    }
    return true;
  }

  // 2. Partial best-effort applied (isError: true on MCP, status: ERROR in transcript, some files written!)
  const partialMatch = APPLY_EDITS_PARTIAL_RE.exec(unwrapped);
  if (partialMatch) {
    const writtenCount = Number(partialMatch[1]);
    const noOpCount = Number(partialMatch[3] || 0);
    const failedFileCount = Number(partialMatch[4]);
    const appliedKeys: string[] = [];
    const unchangedKeys: string[] = [];
    const failedKeys: string[] = [];
    let appliedOmitted = /\blist omitted\b/i.test(unwrapped)
      || /\.\.\.\s*\(\+\d+\s+more applied file\(s\) omitted/i.test(unwrapped);
    let failedOmitted = false;

    let section = '';
    for (const rawLine of unwrapped.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (/^Failed\b/i.test(line)) {
        section = 'failed';
        continue;
      }
      if (/^Applied:/i.test(line)) {
        section = 'applied';
        if (/list omitted/i.test(line)) appliedOmitted = true;
        continue;
      }
      if (/^Verify\b/i.test(line)) {
        section = '';
        continue;
      }
      if (section === 'failed' && /^\.\.\./.test(line)) {
        failedOmitted = true;
        continue;
      }
      if (section === 'applied' && /^\.\.\./.test(line)) {
        appliedOmitted = true;
        continue;
      }
      if (section === 'applied' && line.startsWith('- ')) {
        const m = /^- (.+?):\s*(.+)$/.exec(line);
        if (m) {
          const key = normalizeRelPosix(m[1]);
          if (/^unchanged\s*\(no-op\b/i.test(m[2].trim())) unchangedKeys.push(key);
          else appliedKeys.push(key);
        }
      } else if (section === 'failed' && line.startsWith('- ')) {
        const m = /^- (.+?)(?:\s+hunk\s+#\d+)?:/.exec(line);
        if (m) failedKeys.push(normalizeRelPosix(m[1]));
      }
    }

    const batch = pickPendingApplyEditsBatch(pendingBatches, stepCallId, [...appliedKeys, ...unchangedKeys, ...failedKeys], { mode: 'real' });
    if (!batch) return true;

    batch.resolved = true;
    const appliedFiles = new Set(
      appliedKeys.map((k) => matchBatchFile(batch, k)?.file).filter((f): f is PendingApplyEditsFile => Boolean(f)),
    );
    const unchangedFiles = new Set(
      unchangedKeys.map((k) => matchBatchFile(batch, k)?.file).filter((f): f is PendingApplyEditsFile => Boolean(f)),
    );
    const failedFiles = new Set(
      failedKeys.map((k) => matchBatchFile(batch, k)?.file).filter((f): f is PendingApplyEditsFile => Boolean(f)),
    );
    const remainderUniquelyApplied = !failedOmitted && noOpCount === 0 && failedFiles.size >= failedFileCount;

    for (const f of batch.files) {
      let markFailed = false;
      let markUncertain = false;
      if (writtenCount === 0 || unchangedFiles.has(f) || failedFiles.has(f)) {
        markFailed = true;
      } else if (appliedFiles.has(f)) {
        markFailed = false;
      } else if (!appliedOmitted && appliedFiles.size > 0) {
        markFailed = true;
      } else if (appliedOmitted) {
        if (!remainderUniquelyApplied) {
          // Omitted failures or no-ops prevent proving this unlisted file was written
          markFailed = true;
          markUncertain = true;
        }
      }
      for (const op of f.ops) {
        op.resolved = true;
        if (markFailed) op.failed = true;
        if (markUncertain) op.uncertain = true;
      }
    }
    return true;
  }

  // 3. Explicit 0-files-modified abort/validation/rollback (may belong to a dryRun, noOps, or real batch!)
  if (APPLY_EDITS_ABORT_RE.test(unwrapped)) {
    const errorHints: string[] = [];
    for (const rawLine of unwrapped.split(/\r?\n/)) {
      const m = /^- (.+?)(?:\s+hunk\s+#\d+)?:/.exec(rawLine.trim());
      if (m) errorHints.push(normalizeRelPosix(m[1]));
    }
    const batch = pickPendingApplyEditsBatch(pendingBatches, stepCallId, errorHints, { mode: 'any' });
    if (batch) {
      batch.resolved = true;
      for (const f of batch.files) {
        for (const op of f.ops) {
          op.resolved = true;
          op.failed = true;
        }
      }
    }
    return true;
  }

  // 4. Write failed with incomplete rollback -> per-file disk state is uncertain; mark uncertain so rewind will NOT guess
  if (APPLY_EDITS_ROLLBACK_INCOMPLETE_RE.test(unwrapped)) {
    const batch = pickPendingApplyEditsBatch(pendingBatches, stepCallId, [], { mode: 'real' });
    if (batch) {
      batch.resolved = true;
      for (const f of batch.files) {
        for (const op of f.ops) {
          op.resolved = true;
          op.uncertain = true;
        }
      }
    }
    return true;
  }

  // 5. Tool schema validation failure or explicit callId-matched error targeting an unresolved batch
  const isErrorStep = step.is_error === true || /^error$/i.test(String(step.status || ''));
  if (/^Encountered error in tool validation:/i.test(body)) {
    const matchesById = Boolean(stepCallId && pendingBatches.some((b) => !b.resolved && b.callId === stepCallId));
    const mentionsEdits = /\/edits\b|'edits'|"edits"|apply_edits/i.test(body);
    if (matchesById || mentionsEdits) {
      const batch = pickPendingApplyEditsBatch(pendingBatches, stepCallId, [], { mode: 'any' });
      if (batch) {
        batch.resolved = true;
        for (const f of batch.files) {
          for (const op of f.ops) {
            op.resolved = true;
            op.failed = true;
          }
        }
        return true;
      }
    }
  } else if (isErrorStep && stepCallId) {
    const byId = pendingBatches.find((b) => !b.resolved && b.callId === stepCallId);
    if (byId) {
      byId.resolved = true;
      for (const f of byId.files) {
        for (const op of f.ops) {
          op.resolved = true;
          op.failed = true;
        }
      }
      return true;
    }
  }

  return false;
}

function extractUserPromptSnippet(content: unknown): string {
  const raw = String(content || '');
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw);
  const text = (m ? m[1] : raw).replace(/\s+/g, ' ').trim();
  return text.length > 48 ? `${text.slice(0, 47)}…` : text;
}

/**
 * Compact LCS line diff between oldLines and newLines with 2 lines of context.
 * Trims common prefix & suffix FIRST so small edits inside large blocks still run exact LCS.
 */
export function buildHunkFromReplacement(targetText: string, replacementText: string, startLine = 1): DiffHunk[] {
  const oldLines = targetText === '' ? [] : String(targetText).split(/\r?\n/);
  const newLines = replacementText === '' ? [] : String(replacementText).split(/\r?\n/);

  let pre = 0;
  while (pre < oldLines.length && pre < newLines.length && oldLines[pre] === newLines[pre]) pre++;
  let suf = 0;
  while (
    suf < oldLines.length - pre
    && suf < newLines.length - pre
    && oldLines[oldLines.length - 1 - suf] === newLines[newLines.length - 1 - suf]
  ) {
    suf++;
  }

  const midOld = oldLines.slice(pre, oldLines.length - suf);
  const midNew = newLines.slice(pre, newLines.length - suf);

  const ops: Array<{ type: 'ctx' | 'del' | 'add'; text: string }> = [];
  for (let k = 0; k < pre; k++) ops.push({ type: 'ctx', text: oldLines[k] });

  if (midOld.length > 0 && midNew.length > 0 && midOld.length * midNew.length <= 40000) {
    const n = midOld.length;
    const m = midNew.length;
    const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (midOld[i] === midNew[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
        else dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midOld[i] === midNew[j]) {
        ops.push({ type: 'ctx', text: midOld[i] });
        i++;
        j++;
      } else if (dp[i + 1][j] >= dp[i][j + 1]) {
        ops.push({ type: 'del', text: midOld[i] });
        i++;
      } else {
        ops.push({ type: 'add', text: midNew[j] });
        j++;
      }
    }
    while (i < n) ops.push({ type: 'del', text: midOld[i++] });
    while (j < m) ops.push({ type: 'add', text: midNew[j++] });
  } else {
    for (const t of midOld) ops.push({ type: 'del', text: t });
    for (const t of midNew) ops.push({ type: 'add', text: t });
  }

  for (let k = oldLines.length - suf; k < oldLines.length; k++) ops.push({ type: 'ctx', text: oldLines[k] });

  let oldLn = startLine;
  let newLn = startLine;
  const numbered: DiffLine[] = ops.map((op) => {
    if (op.type === 'ctx') {
      const row: DiffLine = { type: 'ctx', oldLine: oldLn, newLine: newLn, text: op.text };
      oldLn++;
      newLn++;
      return row;
    }
    if (op.type === 'del') {
      const row: DiffLine = { type: 'del', oldLine: oldLn, newLine: null, anchorNewLine: Math.max(1, newLn), text: op.text };
      oldLn++;
      return row;
    }
    const row: DiffLine = { type: 'add', oldLine: null, newLine: newLn, text: op.text };
    newLn++;
    return row;
  });

  const changedIndices: number[] = [];
  for (let idx = 0; idx < numbered.length; idx++) {
    if (numbered[idx].type !== 'ctx') changedIndices.push(idx);
  }
  if (changedIndices.length === 0) return [];

  const hunks: DiffLine[][] = [];
  const CONTEXT = 2;
  let groupStart = Math.max(0, changedIndices[0] - CONTEXT);
  let groupEnd = Math.min(numbered.length - 1, changedIndices[0] + CONTEXT);

  for (let k = 1; k < changedIndices.length; k++) {
    const idx = changedIndices[k];
    if (idx - CONTEXT <= groupEnd + 1) {
      groupEnd = Math.min(numbered.length - 1, idx + CONTEXT);
    } else {
      hunks.push(numbered.slice(groupStart, groupEnd + 1));
      groupStart = Math.max(0, idx - CONTEXT);
      groupEnd = Math.min(numbered.length - 1, idx + CONTEXT);
    }
  }
  hunks.push(numbered.slice(groupStart, groupEnd + 1));

  return hunks.map((lines) => {
    const firstOld = lines.find((l) => l.oldLine != null)?.oldLine ?? startLine;
    const firstNew = lines.find((l) => l.newLine != null)?.newLine ?? startLine;
    const oldCount = lines.filter((l) => l.type !== 'add').length;
    const newCount = lines.filter((l) => l.type !== 'del').length;
    return {
      header: `@@ -${firstOld},${oldCount} +${firstNew},${newCount} @@`,
      oldStart: firstOld,
      newStart: firstNew,
      lines,
    };
  });
}

function lineNumberAtIndex(text: string, idx: number): number {
  let line = 1;
  for (let i = 0; i < idx; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Finds the line number of `needle` inside `fileText` (normalizing CRLF -> LF).
 * When `hintLine` is provided, picks the occurrence nearest to `hintLine`.
 */
function findLineInCurrentFile(fileText: string, needle: string, hintLine: number | null = null): number | null {
  if (!fileText || !needle) return hintLine || null;
  const hay = String(fileText).replace(/\r\n/g, '\n');
  const ned = String(needle).replace(/\r\n/g, '\n');

  const findNearest = (sub: string): number | null => {
    if (!sub) return null;
    const matches: number[] = [];
    let pos = 0;
    while (matches.length < 32) {
      const idx = hay.indexOf(sub, pos);
      if (idx < 0) break;
      matches.push(lineNumberAtIndex(hay, idx));
      pos = idx + Math.max(1, sub.length);
    }
    if (matches.length === 0) return null;
    if (!hintLine || matches.length === 1) return matches[0];
    let best = matches[0];
    let bestDist = Math.abs(best - hintLine);
    for (let i = 1; i < matches.length; i++) {
      const d = Math.abs(matches[i] - hintLine);
      if (d < bestDist) {
        best = matches[i];
        bestDist = d;
      }
    }
    return best;
  };

  const exact = findNearest(ned);
  if (exact) return exact;
  if (hintLine) return hintLine;

  const nedLines = ned.split('\n');
  const firstIdx = nedLines.findIndex((l) => l.trim().length >= 8);
  if (firstIdx < 0) return null;
  const found = findNearest(nedLines[firstIdx]);
  return found ? Math.max(1, found - firstIdx) : null;
}

function findAllLinesInCurrentFile(fileText: string, needle: string, maxMatches = 32): number[] {
  if (!fileText || !needle) return [];
  const hay = String(fileText).replace(/\r\n/g, '\n');
  const ned = String(needle).replace(/\r\n/g, '\n');
  if (!ned) return [];
  const lines: number[] = [];
  const seen = new Set<number>();
  let pos = 0;
  let scannedIdx = 0;
  let curLine = 1;
  let inspected = 0;
  while (lines.length < maxMatches && inspected < 256) {
    const idx = hay.indexOf(ned, pos);
    if (idx < 0) break;
    inspected++;
    for (let i = scannedIdx; i < idx; i++) {
      if (hay.charCodeAt(i) === 10) curLine++;
    }
    scannedIdx = idx;
    if (!seen.has(curLine)) {
      seen.add(curLine);
      lines.push(curLine);
    }
    pos = idx + Math.max(1, ned.length);
  }
  return lines;
}

function isInsideRoot(rootCanon: string, absPath: string): boolean {
  return isDirectMemberOfRoot(rootCanon, absPath);
}

function processTranscriptLine(line: string, parserState: TranscriptParserState): void {
  if (!line || !line.trim()) return;
  if (
    !line.includes('"USER_INPUT"')
    && !line.includes('"PLANNER_RESPONSE"')
    && !line.includes('"GENERIC"')
  ) {
    return;
  }

  let step: RawTranscriptStep;
  try {
    step = JSON.parse(line) as RawTranscriptStep;
  } catch {
    return;
  }

  if (step.type === 'USER_INPUT' && step.source === 'USER_EXPLICIT') {
    parserState.turnCounter++;
    parserState.currentTurn = {
      turnNumber: parserState.turnCounter,
      prompt: extractUserPromptSnippet(step.content),
      createdAt: step.created_at || '',
      ops: [],
    };
    parserState.allTurns.push(parserState.currentTurn);
    parserState.pendingEditOps = [];
    parserState.pendingApplyEditsBatches = [];
    return;
  }

  if (!parserState.currentTurn) {
    parserState.turnCounter = 1;
    parserState.currentTurn = {
      turnNumber: 1,
      prompt: '当前对话',
      createdAt: step.created_at || '',
      ops: [],
    };
    parserState.allTurns.push(parserState.currentTurn);
  }

  if (step.type === 'PLANNER_RESPONSE' && Array.isArray(step.tool_calls)) {
    parserState.pendingEditOps = [];
    parserState.pendingApplyEditsBatches = [];
    parserState.hasOtherToolsInStep = false;
    for (const tc of step.tool_calls) {
      const name = tc?.name;
      const args = tc?.args || {};
      const callId = tc?.id || tc?.call_id || '';
      const groupId = callId || `__g_${++parserState.synthGroupCounter}`;
      if (name === 'edit_file' || name === 'replace_file_content') {
        const rawPathArg = args.Path || args.path || args.TargetFile;
        const protoJsonEncoded = isJsonStringEncoded(rawPathArg);
        const rawPath = String(unquoteArg(rawPathArg) ?? '');
        const rawTarget = readTextArg(args.Target ?? args.TargetContent, protoJsonEncoded);
        const rawReplacement = readTextArg(args.Replacement ?? args.ReplacementContent, protoJsonEncoded);
        const target = rawTarget.slice(0, MAX_OP_TEXT_LEN);
        const replacement = rawReplacement.slice(0, MAX_OP_TEXT_LEN);
        const rawStart = Number(unquoteArg(args.StartLine));
        const startLineHint = Number.isFinite(rawStart) && rawStart > 0 ? Math.floor(rawStart) : null;
        const replaceAll = unquoteArg(args.AllowMultiple) === true;
        if (rawPath.trim() && isAbsolute(rawPath)) {
          const absPath = canonicalizePath(rawPath);
          const op: TranscriptEditOp = {
            callId,
            groupId,
            tool: 'edit_file',
            absPath,
            rawPath,
            target,
            replacement,
            targetTruncated: rawTarget.length > MAX_OP_TEXT_LEN,
            replacementTruncated: rawReplacement.length > MAX_OP_TEXT_LEN,
            startLineHint,
            ...(replaceAll ? { replaceAll: true } : {}),
            resolved: false,
            failed: false,
            createdAt: step.created_at || '',
          };
          parserState.currentTurn.ops.push(op);
          parserState.pendingEditOps.push(op);
        }
      } else if (name === 'multi_replace_file_content') {
        const rawPath = String(unquoteArg(args.TargetFile || args.Path || args.path) ?? '');
        const parsedChunks = parseMaybeJsonValue(args.ReplacementChunks);
        const chunks = Array.isArray(parsedChunks) ? parsedChunks : [];
        if (rawPath.trim() && isAbsolute(rawPath) && chunks.length > 0) {
          const absPath = canonicalizePath(rawPath);
          for (const rawChunk of chunks) {
            if (!rawChunk || typeof rawChunk !== 'object') continue;
            const chunk = rawChunk as Record<string, unknown>;
            const rawTarget = readTextArg(chunk.TargetContent ?? chunk.Target, false);
            const rawReplacement = readTextArg(chunk.ReplacementContent ?? chunk.Replacement, false);
            const rawStart = Number(unquoteArg(chunk.StartLine));
            const startLineHint = Number.isFinite(rawStart) && rawStart > 0 ? Math.floor(rawStart) : null;
            const replaceAll = unquoteArg(chunk.AllowMultiple) === true;
            const op: TranscriptEditOp = {
              callId,
              groupId,
              tool: 'edit_file',
              absPath,
              rawPath,
              target: rawTarget.slice(0, MAX_OP_TEXT_LEN),
              replacement: rawReplacement.slice(0, MAX_OP_TEXT_LEN),
              targetTruncated: rawTarget.length > MAX_OP_TEXT_LEN,
              replacementTruncated: rawReplacement.length > MAX_OP_TEXT_LEN,
              startLineHint,
              ...(replaceAll ? { replaceAll: true } : {}),
              resolved: false,
              failed: false,
              createdAt: step.created_at || '',
            };
            parserState.currentTurn.ops.push(op);
            parserState.pendingEditOps.push(op);
          }
        }
      } else if (name === 'write_file' || name === 'write_to_file') {
        const rawPathArg = args.Path || args.path || args.TargetFile;
        const protoJsonEncoded = isJsonStringEncoded(rawPathArg);
        const rawPath = String(unquoteArg(rawPathArg) ?? '');
        const rawContent = unquoteArg(args.EmptyFile) === true
          ? ''
          : readTextArg(args.Content ?? args.CodeContent, protoJsonEncoded);
        const content = rawContent.slice(0, MAX_OP_TEXT_LEN);
        const overwrite = unquoteArg(args.Overwrite) === true;
        const append = unquoteArg(args.Append) === true;
        if (rawPath.trim() && isAbsolute(rawPath)) {
          const absPath = canonicalizePath(rawPath);
          const op: TranscriptWriteOp = {
            callId,
            groupId,
            tool: 'write_file',
            absPath,
            rawPath,
            content,
            contentTruncated: rawContent.length > MAX_OP_TEXT_LEN,
            overwrite,
            append,
            startLineHint: append ? null : 1,
            resolved: false,
            failed: false,
            createdAt: step.created_at || '',
          };
          parserState.currentTurn.ops.push(op);
          parserState.pendingEditOps.push(op);
        }
      } else {
        const aeCall = extractApplyEditsCall(tc);
        if (!aeCall) {
          parserState.hasOtherToolsInStep = true;
        }
        if (aeCall) {
          const fallbackCwd = parserState.fallbackCwd || '';
          const expandedCallCwd = expandHomePath(aeCall.cwd);
          let baseCwd = '';
          if (expandedCallCwd) {
            baseCwd = isAbsolute(expandedCallCwd)
              ? resolve(expandedCallCwd)
              : (fallbackCwd ? resolve(fallbackCwd, expandedCallCwd) : '');
          } else if (fallbackCwd) {
            baseCwd = fallbackCwd;
          }
          const canonBaseCwd = baseCwd ? canonicalizePath(baseCwd) : '';
          const cwdGuessed = !(expandedCallCwd && isAbsolute(expandedCallCwd)) && !parserState.fallbackAuthoritative;

          const batchFilesByKey = new Map<string, PendingApplyEditsFile>();
          for (const rawEntry of aeCall.edits) {
            if (!isPlainObject(rawEntry)) continue;
            const rawPathOrig = String(unquoteArg(rawEntry.path || rawEntry.Path || rawEntry.file_path) ?? '');
            if (!rawPathOrig.trim()) continue;
            const expandedPath = expandHomePath(rawPathOrig);
            if (!expandedPath || expandedPath.includes('\0')) continue;
            const isExplicitAbs = isAbsolute(expandedPath);

            const relKeys = new Set<string>();
            if (!isExplicitAbs) {
              const kRaw = normalizeRelPosix(rawPathOrig);
              if (kRaw) relKeys.add(kRaw);
            }

            let resolvedPath = '';
            if (isExplicitAbs) {
              resolvedPath = resolve(expandedPath);
            } else if (baseCwd) {
              resolvedPath = resolve(baseCwd, expandedPath);
            }
            const absPath = resolvedPath ? canonicalizePath(resolvedPath) : '';
            if (baseCwd && resolvedPath) {
              const kRel = normalizeRelPosix(relative(baseCwd, resolvedPath));
              if (kRel) relKeys.add(kRel);
            }
            if (canonBaseCwd && absPath) {
              const kCanonRel = normalizeRelPosix(relative(canonBaseCwd, absPath));
              if (kCanonRel) relKeys.add(kCanonRel);
            }

            const fileMapKey = absPath || `raw:${normalizeRelPosix(rawPathOrig)}`;
            let fileRec = batchFilesByKey.get(fileMapKey);
            if (!fileRec) {
              fileRec = {
                absPath,
                relKeys,
                baseName: basename(absPath || rawPathOrig),
                ops: [],
              };
              batchFilesByKey.set(fileMapKey, fileRec);
            } else {
              for (const k of relKeys) fileRec.relKeys.add(k);
            }

            // Dry-run batches record path hints ONLY so abort/dry-run receipts match without emitting ops
            if (aeCall.dryRun) continue;
            if (!absPath) continue;
            if (!isExplicitAbs && cwdGuessed && !existsSync(resolvedPath)) continue;

            const entryOps: TranscriptOp[] = [];
            if (typeof rawEntry.create === 'string') {
              const rawContent = rawEntry.create;
              const overwriteVal = unquoteArg(rawEntry.overwrite);
              entryOps.push({
                callId,
                tool: 'apply_edits_create',
                absPath,
                rawPath: rawPathOrig,
                content: rawContent.slice(0, MAX_OP_TEXT_LEN),
                contentTruncated: rawContent.length > MAX_OP_TEXT_LEN,
                overwrite: overwriteVal === true || overwriteVal === 'true',
                append: false,
                startLineHint: 1,
                cwdGuessed: !isExplicitAbs && cwdGuessed,
                resolved: false,
                failed: false,
                createdAt: step.created_at || '',
              });
            } else if (rawEntry.hunks !== undefined) {
              const parsedHunks = parseMaybeJsonValue(rawEntry.hunks);
              if (Array.isArray(parsedHunks)) {
                for (const rawHunk of parsedHunks) {
                  const norm = normalizeApplyEditsHunk(rawHunk);
                  if (!norm) continue;
                  entryOps.push({
                    callId,
                    tool: 'apply_edits_hunk',
                    absPath,
                    rawPath: rawPathOrig,
                    target: norm.target.slice(0, MAX_OP_TEXT_LEN),
                    replacement: norm.replacement.slice(0, MAX_OP_TEXT_LEN),
                    targetTruncated: norm.target.length > MAX_OP_TEXT_LEN,
                    replacementTruncated: norm.replacement.length > MAX_OP_TEXT_LEN,
                    startLineHint: norm.startLineHint,
                    replaceAll: norm.replaceAll,
                    cwdGuessed: !isExplicitAbs && cwdGuessed,
                    resolved: false,
                    failed: false,
                    createdAt: step.created_at || '',
                  });
                }
              }
            }

            for (const op of entryOps) {
              fileRec.ops.push(op);
              parserState.currentTurn.ops.push(op);
            }
          }

          const batchFiles = [...batchFilesByKey.values()];
          const hasAnyOps = batchFiles.some((f) => f.ops.length > 0);
          parserState.pendingApplyEditsBatches.push({
            callId,
            dryRun: aeCall.dryRun,
            noOps: !aeCall.dryRun && !hasAnyOps,
            resolved: false,
            files: batchFiles,
          });
        }
      }
    }
    return;
  }

  if (step.type === 'GENERIC' && (parserState.pendingEditOps.length > 0 || (parserState.pendingApplyEditsBatches || []).length > 0)) {
    const content = typeof step.content === 'string' ? step.content : '';
    const envelope = stripTranscriptEnvelope(content);

    // Handle `agy-fast` batch receipts first so they never cross-match parallel edit_file/write_file ops
    if (resolveApplyEditsGenericStep(step, parserState, envelope)) {
      return;
    }

    if (parserState.pendingEditOps.length === 0) return;

    const trimmed = envelope.unwrapped;
    const stepCallId = step.tool_call_id || step.call_id || '';
    const anyOpHasCallId = parserState.pendingEditOps.some((op) => Boolean(op.callId));

    const expandOpGroup = (
      anchor: TranscriptOp,
      { includeFifoFailed = false, includeFifoResolved = false }: { includeFifoFailed?: boolean; includeFifoResolved?: boolean } = {},
    ): TranscriptOp[] => {
      if (!anchor.groupId) return [anchor];
      return parserState.pendingEditOps.filter(
        (op) => op.groupId === anchor.groupId
          && (!op.resolved || (includeFifoFailed && op.fifoFailed) || (includeFifoResolved && op.fifoResolved)),
      );
    };

    const matchPendingGroup = (
      pathHint = '',
      {
        allowFifo = true,
        allowRecoverFifoFailed = false,
        allowRecoverFifoResolved = false,
        preferTool,
      }: {
        allowFifo?: boolean;
        allowRecoverFifoFailed?: boolean;
        allowRecoverFifoResolved?: boolean;
        preferTool?: TranscriptOp['tool'];
      } = {},
    ): { targets: TranscriptOp[]; usedFifo: boolean } => {
      if (stepCallId) {
        const byId = parserState.pendingEditOps.filter(
          (op) => (!op.resolved || (allowRecoverFifoResolved && op.fifoResolved)) && op.callId === stepCallId,
        );
        if (byId.length > 0) return { targets: byId, usedFifo: false };
        // Never fall through to a DIFFERENT tool_call_id when parallel calls carry IDs!
        if (anyOpHasCallId) return { targets: [], usedFifo: false };
      }
      if (pathHint) {
        const canonHint = canonicalizePath(pathHint);
        const byPath = parserState.pendingEditOps.find(
          (op) => (!op.resolved
            || (allowRecoverFifoFailed && op.fifoFailed)
            || (allowRecoverFifoResolved && op.fifoResolved))
            && (op.absPath === canonHint || op.rawPath === pathHint),
        );
        if (byPath) {
          return {
            targets: expandOpGroup(byPath, {
              includeFifoFailed: allowRecoverFifoFailed,
              includeFifoResolved: allowRecoverFifoResolved,
            }),
            usedFifo: false,
          };
        }
      }
      if (!allowFifo) return { targets: [], usedFifo: false };
      const preferred = preferTool
        ? parserState.pendingEditOps.find((op) => !op.resolved && op.tool === preferTool)
        : undefined;
      const first = preferred || parserState.pendingEditOps.find((op) => !op.resolved);
      return first ? { targets: expandOpGroup(first), usedFifo: true } : { targets: [], usedFifo: false };
    };

    const explicitErrFlag = step.is_error === true
      || /^error$/i.test(String(step.status || ''))
      || envelope.hadStepErrorPrefix;
    const hasUnresolvedApplyEdits = (parserState.pendingApplyEditsBatches || []).some((b) => !b.resolved);
    const canUsePathlessFifo = (!stepCallId || !anyOpHasCallId)
      && !parserState.hasOtherToolsInStep
      && !hasUnresolvedApplyEdits;

    const transferDisplacedFifo = (displacedFailed: boolean, displacedResolved: boolean): void => {
      if (displacedFailed && !anyOpHasCallId && !parserState.hasOtherToolsInStep && !hasUnresolvedApplyEdits) {
        const nextOp = parserState.pendingEditOps.find((op) => !op.resolved);
        if (nextOp) {
          for (const op of expandOpGroup(nextOp)) {
            op.failed = true;
            op.fifoFailed = true;
            op.fifoResolved = false;
            op.resolved = true;
          }
        }
      } else if (displacedResolved && !parserState.hasOtherToolsInStep && !hasUnresolvedApplyEdits) {
        const preferred = parserState.pendingEditOps.find((op) => !op.resolved && op.tool === 'write_file');
        const nextOp = preferred || parserState.pendingEditOps.find((op) => !op.resolved);
        if (nextOp) {
          for (const op of expandOpGroup(nextOp)) {
            op.failed = false;
            op.fifoFailed = false;
            op.fifoResolved = true;
            op.resolved = true;
          }
        }
      }
    };

    // 1. Check explicit success patterns BEFORE error patterns (never treat explicit error steps as success)
    const editOk = !explicitErrFlag ? EDIT_OK_RE.exec(content) : null;
    if (editOk) {
      const matchedPath = editOk[1];
      const lineNum = Number(editOk[2]);
      const { targets, usedFifo } = matchPendingGroup(matchedPath, {
        allowFifo: canUsePathlessFifo,
        allowRecoverFifoFailed: true,
        allowRecoverFifoResolved: true,
        preferTool: 'edit_file',
      });
      const displacedFailed = !usedFifo && targets.some((op) => op.fifoFailed);
      const displacedResolved = !usedFifo && targets.some((op) => op.fifoResolved);
      for (const targetOp of targets) {
        if (targets.length === 1 && Number.isFinite(lineNum) && lineNum > 0) targetOp.startLineHint = lineNum;
        targetOp.failed = false;
        targetOp.fifoFailed = false;
        targetOp.fifoResolved = usedFifo;
        targetOp.resolved = true;
      }
      transferDisplacedFifo(displacedFailed, displacedResolved);
      return;
    }

    const matchesPathWithBoundary = (text: string, targetPath: string): boolean => {
      if (!text || !targetPath) return false;
      let pos = 0;
      while ((pos = text.indexOf(targetPath, pos)) !== -1) {
        const before = pos > 0 ? text[pos - 1] : '';
        const endIdx = pos + targetPath.length;
        const after = endIdx < text.length ? text[endIdx] : '';
        const beforeOk = !before || /[\s"'`(:,[{]/.test(before);
        const afterOk = !after
          || /[\s"'`),:;\]}!?]/.test(after)
          || (after === '.' && (endIdx + 1 >= text.length || /\s/.test(text[endIdx + 1])));
        if (beforeOk && afterOk) return true;
        pos = endIdx;
      }
      return false;
    };

    const findBestPathMatch = (
      { includeFifoFailed = false, includeFifoResolved = false }: { includeFifoFailed?: boolean; includeFifoResolved?: boolean } = {},
    ): TranscriptOp | null => {
      let best: TranscriptOp | null = null;
      let bestLen = -1;
      for (const op of parserState.pendingEditOps) {
        if (op.resolved && !(includeFifoFailed && op.fifoFailed) && !(includeFifoResolved && op.fifoResolved)) continue;
        let matchedLen = -1;
        if (matchesPathWithBoundary(content, op.rawPath)) matchedLen = Math.max(matchedLen, op.rawPath.length);
        if (matchesPathWithBoundary(content, op.absPath)) matchedLen = Math.max(matchedLen, op.absPath.length);
        if (matchedLen > bestLen) {
          best = op;
          bestLen = matchedLen;
        }
      }
      return best;
    };

    if (!explicitErrFlag && (WRITE_OK_RE.test(trimmed) || WRITE_OK_RE.test(envelope.body))) {
      let targets: TranscriptOp[] = [];
      let usedFifo = false;
      if (stepCallId && anyOpHasCallId) {
        targets = parserState.pendingEditOps.filter((op) => (!op.resolved || op.fifoResolved) && op.callId === stepCallId);
      } else {
        const pathHit = findBestPathMatch({ includeFifoFailed: true, includeFifoResolved: true });
        if (pathHit) {
          targets = expandOpGroup(pathHit, { includeFifoFailed: true, includeFifoResolved: true });
        } else {
          const matched = matchPendingGroup('', { allowFifo: canUsePathlessFifo, preferTool: 'write_file' });
          targets = matched.targets;
          usedFifo = matched.usedFifo;
        }
      }
      const displacedFailed = !usedFifo && targets.some((op) => op.fifoFailed);
      const displacedResolved = !usedFifo && targets.some((op) => op.fifoResolved);
      for (const targetOp of targets) {
        targetOp.failed = false;
        targetOp.fifoFailed = false;
        targetOp.fifoResolved = usedFifo;
        targetOp.resolved = true;
      }
      transferDisplacedFifo(displacedFailed, displacedResolved);
      return;
    }

    // 2. Check errors — scoped strictly to matching callId or explicit path/short error message
    const looksLikeShortError = trimmed.length > 0
      && trimmed.length <= 400
      && (TOOL_ERROR_PREFIX_RE.test(trimmed) || TOOL_ERROR_BODY_RE.test(trimmed));

    if (explicitErrFlag || looksLikeShortError) {
      if (stepCallId && anyOpHasCallId) {
        const byId = parserState.pendingEditOps.filter((op) => (!op.resolved || op.fifoResolved) && op.callId === stepCallId);
        const displacedResolved = byId.some((op) => op.fifoResolved);
        for (const op of byId) {
          op.failed = true;
          op.fifoResolved = false;
          op.resolved = true;
        }
        transferDisplacedFifo(false, displacedResolved);
        return;
      }
      // Without matching callId, only mark an op group failed if its path appears in the error text
      // (including ops tentatively resolved or failed by an earlier pathless FIFO receipt).
      const pathMatch = findBestPathMatch({ includeFifoFailed: true, includeFifoResolved: true });
      if (pathMatch) {
        const group = expandOpGroup(pathMatch, { includeFifoFailed: true, includeFifoResolved: true });
        const displacedFifoFailed = group.some((op) => op.fifoFailed);
        const displacedFifoSuccess = group.some((op) => op.fifoResolved);
        for (const op of group) {
          op.failed = true;
          op.fifoFailed = false;
          op.fifoResolved = false;
          op.resolved = true;
        }
        // If this failed op had absorbed an earlier pathless FIFO failure or success, transfer that
        // tentative attribution to the next unresolved sibling op.
        transferDisplacedFifo(displacedFifoFailed, displacedFifoSuccess);
      } else if (explicitErrFlag && !anyOpHasCallId && !parserState.hasOtherToolsInStep && !hasUnresolvedApplyEdits) {
        // Only fall back to pathless FIFO failure when no parallel non-edit tools or apply_edits batches ran in the same step
        const nextOp = parserState.pendingEditOps.find((op) => !op.resolved);
        if (nextOp) {
          for (const op of expandOpGroup(nextOp)) {
            op.failed = true;
            op.fifoFailed = true;
            op.fifoResolved = false;
            op.resolved = true;
          }
        }
      }
    }
  }
}

/**
 * Incrementally parses a conversation's transcript_full.jsonl (or transcript.jsonl)
 * using byte-level 0x0a line framing so multi-byte UTF-8 characters (e.g. Chinese) are
 * NEVER corrupted across chunk boundaries, short reads loop to completion, and inode
 * changes reset cleanly.
 */
export function parseConversationTurns(
  conversationId: string,
  { fallbackCwd = '' }: { fallbackCwd?: string } = {},
): ParsedConversationTurns {
  const filePath = locateTranscriptFile(conversationId);
  if (!filePath) return { found: false, etag: 'none', turns: [] };

  let st;
  try {
    st = statSync(filePath);
  } catch {
    return { found: false, etag: 'none', turns: [] };
  }

  const fb = resolveSessionFallbackCwd(conversationId, fallbackCwd);
  const normFallback = fb.cwd;
  const cacheKey = `${conversationId}|${normFallback}|${fb.authoritative ? '1' : '0'}`;

  const cached = transcriptCache.get(cacheKey);
  const expectedKey = `${filePath}:${st.ino}:${st.mtimeMs}:${st.size}`;
  if (cached && cached.key === expectedKey && cached.parsed) {
    return cached.parsed;
  }

  const canTail = Boolean(
    cached
    && cached.filePath === filePath
    && cached.ino === st.ino
    && st.size >= cached.offset,
  );

  const parserState: TranscriptParserState = canTail && cached
    ? cached
    : {
        filePath,
        ino: st.ino,
        fallbackCwd: normFallback,
        fallbackAuthoritative: fb.authoritative,
        key: '',
        offset: 0,
        remainderBuf: Buffer.alloc(0),
        allTurns: [],
        currentTurn: null,
        turnCounter: 0,
        pendingEditOps: [],
        pendingApplyEditsBatches: [],
        hasOtherToolsInStep: false,
        synthGroupCounter: 0,
        parsed: null,
      };

  const bytesToRead = st.size - parserState.offset;
  if (bytesToRead > 0) {
    const chunkBuf = Buffer.allocUnsafe(Math.min(TAIL_CHUNK_BYTES, bytesToRead));
    const fd = openSync(filePath, 'r');
    try {
      let remaining = bytesToRead;
      while (remaining > 0) {
        const want = Math.min(chunkBuf.length, remaining);
        const n = readSync(fd, chunkBuf, 0, want, parserState.offset);
        if (n <= 0) break;
        parserState.offset += n;
        remaining -= n;

        const slice = chunkBuf.subarray(0, n);
        const combined = parserState.remainderBuf.length > 0
          ? Buffer.concat([parserState.remainderBuf, slice])
          : slice;

        let lineStart = 0;
        for (let i = 0; i < combined.length; i++) {
          if (combined[i] === 0x0a) {
            const lineBuf = combined.subarray(lineStart, i);
            if (lineBuf.length > 0) {
              processTranscriptLine(lineBuf.toString('utf-8'), parserState);
            }
            lineStart = i + 1;
          }
        }
        const tail = combined.subarray(lineStart);
        parserState.remainderBuf = tail.length > 0 ? Buffer.from(tail) : Buffer.alloc(0);
      }
    } finally {
      closeSync(fd);
    }

    // Consume trailing non-newline-terminated line only if it is already valid complete UTF-8 JSON
    if (parserState.remainderBuf.length > 0) {
      const lastNonWs = parserState.remainderBuf.toString('utf-8').trim();
      if (lastNonWs.endsWith('}') && !lastNonWs.includes('\uFFFD')) {
        try {
          JSON.parse(lastNonWs);
          processTranscriptLine(lastNonWs, parserState);
          parserState.remainderBuf = Buffer.alloc(0);
        } catch {
          // Incomplete JSON line — keep raw bytes untouched until next append
        }
      }
    }
  }

  const editingTurns = parserState.allTurns
    .map((t) => ({
      ...t,
      ops: t.ops.filter((op) => !op.failed),
    }))
    .filter((t) => t.ops.length > 0);

  const parsed: ParsedConversationTurns = {
    found: true,
    etag: `${filePath}:${st.ino}:${st.mtimeMs}:${parserState.offset}`,
    turns: editingTurns,
  };
  parserState.key = parsed.etag;
  parserState.parsed = parsed;

  transcriptCache.set(cacheKey, parserState);
  if (transcriptCache.size > MAX_CACHED_CONVERSATIONS) {
    const oldest = transcriptCache.keys().next().value;
    if (oldest !== undefined) transcriptCache.delete(oldest);
  }
  return parsed;
}

async function buildFileCardFromOps(
  absPath: string,
  ops: TranscriptOp[],
  rootCanon: string,
  { previewLines = 60, includePreview = true, isFull = false }: { previewLines?: number; includePreview?: boolean; isFull?: boolean } = {},
): Promise<DiffFileCard> {
  const relPath = rootCanon && isInsideRoot(rootCanon, absPath)
    ? relative(rootCanon, absPath).replace(/\\/g, '/')
    : absPath;
  let exists = false;
  let currentContent = '';
  try {
    if (existsSync(absPath)) {
      const lst = lstatSync(absPath);
      exists = true;
      // Reject symlinks and verify strict containment inside rootCanon before reading!
      const safe = !rootCanon || resolvePathInsideRoot(rootCanon, absPath, { allowMissing: false }).ok;
      if (safe && !lst.isSymbolicLink() && lst.isFile() && lst.size <= 512 * 1024) {
        const raw = readFileSync(absPath, 'utf-8');
        if (!raw.includes('\0')) currentContent = raw;
      }
    }
  } catch {
    // ignore
  }

  const hunks: DiffHunk[] = [];
  let added = 0;
  let removed = 0;
  let isNewWrite = false;

  for (const op of ops) {
    if (op.tool === 'edit_file' || op.tool === 'apply_edits_hunk') {
      const locatedLines = op.replaceAll && currentContent && op.replacement
        ? findAllLinesInCurrentFile(currentContent, op.replacement)
        : [];
      const targetLines = locatedLines.length > 0
        ? locatedLines
        : [
            op.startLineHint
              ? (findLineInCurrentFile(currentContent, op.replacement, op.startLineHint) || op.startLineHint)
              : (findLineInCurrentFile(currentContent, op.replacement) || 1),
          ];
      for (const locatedLine of targetLines) {
        const opHunks = buildHunkFromReplacement(op.target, op.replacement, locatedLine);
        for (const h of opHunks) {
          for (const l of h.lines) {
            if (l.type === 'add') added++;
            else if (l.type === 'del') removed++;
          }
          hunks.push(h);
        }
      }
    } else if (op.tool === 'write_file' || op.tool === 'apply_edits_create') {
      isNewWrite = !op.overwrite && !op.append;
      const writeLines = splitTextLines(op.content);
      added += writeLines.length;
      let startLn = 1;
      let label = '新建文件';
      if (op.append) {
        label = '追加内容';
        const totalDiskLines = splitTextLines(currentContent).length || writeLines.length;
        const guess = Math.max(1, totalDiskLines - writeLines.length + 1);
        startLn = findLineInCurrentFile(currentContent, op.content, guess) || guess;
      } else if (op.overwrite) {
        label = '整文件重写';
      }
      if (writeLines.length > 0) {
        hunks.push({
          header: `@@ -0,0 +${startLn},${writeLines.length} @@ (${label})`,
          oldStart: 0,
          newStart: startLn,
          lines: writeLines.map((text, idx) => ({
            type: 'add',
            oldLine: null,
            newLine: startLn + idx,
            text,
          })),
        });
      }
    }
  }

  const touchedMethods: ChangedMethodSummary[] = [];
  let allAstSymbols: AstSymbol[] = [];
  let astEngine = 'none';
  let lang = '';
  const stem = fileStemOf(relPath);

  if (exists && currentContent && hunks.length > 0) {
    try {
      const ast = await extractAstSymbols(currentContent, absPath);
      astEngine = ast.engine;
      lang = ast.lang;
      allAstSymbols = ast.symbols || [];
      const addedLinesSet = new Set<number>();
      for (const h of hunks) {
        for (const l of h.lines) {
          if (l.type === 'add' && l.newLine != null) addedLinesSet.add(l.newLine);
        }
      }

      for (const sym of ast.symbols.filter((s) => s.kind !== 'class')) {
        let mAdd = 0;
        let mDel = 0;
        let jumpLine = sym.nameLine || sym.startLine;
        let found = false;
        for (const h of hunks) {
          for (const l of h.lines) {
            if (l.type === 'ctx') continue;
            if (lineMatchesSymbol(l, sym, addedLinesSet)) {
              const ln = l.newLine ?? l.anchorNewLine ?? sym.startLine;
              if (l.type === 'add') {
                mAdd++;
                if (!found) { jumpLine = ln; found = true; }
              } else if (l.type === 'del') {
                mDel++;
                if (!found) { jumpLine = ln; found = true; }
              }
            }
          }
        }
        if (mAdd > 0 || mDel > 0) {
          const displayClass = sym.className && sym.className !== stem
            ? (sym.className.startsWith(`${stem}.`) ? sym.className.slice(stem.length + 1) : sym.className)
            : '';
          touchedMethods.push({
            kind: sym.kind,
            name: sym.name,
            className: sym.className,
            displayClass,
            fullName: sym.fullName,
            params: sym.params,
            startLine: sym.startLine,
            endLine: sym.endLine,
            nameLine: sym.nameLine,
            jumpLine,
            added: mAdd,
            removed: mDel,
          });
        }
      }
    } catch {
      // ignore AST failures
    }
  }

  const hasSourceTruncated = ops.some(
    (op) => ('targetTruncated' in op && (op.targetTruncated || op.replacementTruncated))
      || ('contentTruncated' in op && op.contentTruncated),
  );
  const hasEmptyOverwrite = hunks.length === 0
    && ops.some((op) => (op.tool === 'write_file' || op.tool === 'apply_edits_create') && op.overwrite);

  let previewDiff: FileDiffPayload | null = null;
  if (includePreview && hunks.length > 0) {
    let totalDiffLines = 0;
    for (const h of hunks) totalDiffLines += h.lines.length;
    let remaining = previewLines;
    const previewHunks: DiffHunk[] = [];
    for (const h of hunks) {
      if (remaining <= 0) break;
      if (h.lines.length <= remaining) {
        previewHunks.push(h);
        remaining -= h.lines.length;
      } else {
        previewHunks.push({ ...h, lines: h.lines.slice(0, remaining) });
        remaining = 0;
      }
    }
    const annotatedPreview = annotateHunksWithSymbols(previewHunks, allAstSymbols, stem);
    const highlightedPreview = await highlightHunks(annotatedPreview, relPath);
    const shownLines = highlightedPreview.reduce((s, h) => s + h.lines.length, 0);
    const omittedLines = Math.max(0, totalDiffLines - shownLines);
    previewDiff = {
      ok: true,
      hunks: highlightedPreview,
      totalLines: totalDiffLines,
      shownLines,
      truncated: omittedLines > 0,
      ...(isFull && omittedLines > 0 ? { reachedLimit: true } : {}),
      ...(hasSourceTruncated ? { sourceTruncated: true } : {}),
      omittedLines,
    };
  } else if (includePreview && hasEmptyOverwrite) {
    previewDiff = {
      ok: true,
      hunks: [],
      totalLines: 0,
      shownLines: 0,
      truncated: false,
      omittedLines: 0,
      reason: '整文件覆写为空（未展示原有删除行，可点击 Diff 查看对比）',
    };
  }

  const firstCh = hunks[0]?.lines.find((l) => l.type !== 'ctx');
  const firstChangedLine = firstCh?.newLine ?? firstCh?.anchorNewLine ?? hunks[0]?.newStart ?? 1;

  return {
    path: relPath,
    absPath,
    status: !exists ? 'D' : (isNewWrite ? 'A' : 'M'),
    isDeleted: !exists,
    isGenerated: false,
    touchedByAgent: true,
    editCount: ops.length,
    added,
    removed,
    firstChangedLine,
    astEngine,
    lang,
    methods: touchedMethods,
    ...(previewDiff ? { previewDiff } : {}),
  };
}

export interface BuildTurnViewOptions {
  previewLines?: number;
  inlinePreviewFiles?: number;
  fallbackCwd?: string;
}

/**
 * Builds rich turn-level file cards strictly scoped inside `workspaceRoot`.
 * Requires non-empty `workspaceRoot` so out-of-workspace files are NEVER returned.
 */
export async function buildTurnView(
  conversationId: string,
  workspaceRoot: string,
  requestedTurnNumber: number | null = null,
  { previewLines = 60, inlinePreviewFiles = 6, fallbackCwd = '' }: BuildTurnViewOptions = {},
): Promise<TurnView> {
  const rootCanon = workspaceRoot && typeof workspaceRoot === 'string' && workspaceRoot.trim()
    ? canonicalizePath(workspaceRoot)
    : '';
  const parsed = parseConversationTurns(conversationId, { fallbackCwd: fallbackCwd || rootCanon });
  if (!rootCanon || !parsed.found || parsed.turns.length === 0) {
    return {
      ok: true,
      hasTurns: false,
      turnsMeta: [],
      selectedTurn: null,
      files: [],
      totalFiles: 0,
      totalAdded: 0,
      totalRemoved: 0,
    };
  }

  const scopedTurns = parsed.turns
    .map((t) => ({
      ...t,
      ops: t.ops.filter((op) => isInsideRoot(rootCanon, op.absPath)),
    }))
    .filter((t) => t.ops.length > 0);

  if (scopedTurns.length === 0) {
    return {
      ok: true,
      hasTurns: false,
      etag: parsed.etag,
      turnsMeta: [],
      selectedTurn: null,
      files: [],
      totalFiles: 0,
      totalAdded: 0,
      totalRemoved: 0,
    };
  }

  const turnsMeta: TurnMeta[] = scopedTurns.map((t) => {
    const uniqueFiles = new Set(t.ops.map((op) => op.absPath));
    return {
      turnNumber: t.turnNumber,
      prompt: t.prompt || `第 ${t.turnNumber} 轮`,
      createdAt: t.createdAt,
      fileCount: uniqueFiles.size,
      opCount: t.ops.length,
    };
  });

  const chosenTurn = (requestedTurnNumber
    ? scopedTurns.find((t) => t.turnNumber === Number(requestedTurnNumber))
    : null) || scopedTurns[scopedTurns.length - 1];

  const fileMap = new Map<string, TranscriptOp[]>();
  for (const op of chosenTurn.ops) {
    let list = fileMap.get(op.absPath);
    if (!list) {
      list = [];
      fileMap.set(op.absPath, list);
    }
    list.push(op);
  }

  const files: DiffFileCard[] = [];
  let inlinedCount = 0;
  for (const [absPath, ops] of fileMap.entries()) {
    const card = await buildFileCardFromOps(absPath, ops, rootCanon, {
      previewLines,
      includePreview: inlinedCount < inlinePreviewFiles,
    });
    files.push(card);
    if (card.previewDiff) inlinedCount++;
  }

  return {
    ok: true,
    hasTurns: true,
    etag: parsed.etag,
    turnsMeta,
    selectedTurn: {
      turnNumber: chosenTurn.turnNumber,
      prompt: chosenTurn.prompt || `第 ${chosenTurn.turnNumber} 轮`,
      createdAt: chosenTurn.createdAt,
    },
    files,
    totalFiles: files.length,
    totalAdded: files.reduce((s, f) => s + f.added, 0),
    totalRemoved: files.reduce((s, f) => s + f.removed, 0),
  };
}

/**
 * Loads full turn-scoped diff for a single file inside `workspaceRoot`.
 */
export async function getTurnSingleFileDiff(
  conversationId: string,
  workspaceRoot: string,
  relOrAbsPath: string,
  requestedTurnNumber: number | null = null,
  { full = false, fallbackCwd = '' }: { full?: boolean; fallbackCwd?: string } = {},
): Promise<SingleFileDiffResult | null> {
  const rootCanon = workspaceRoot && typeof workspaceRoot === 'string' && workspaceRoot.trim()
    ? canonicalizePath(workspaceRoot)
    : '';
  const parsed = parseConversationTurns(conversationId, { fallbackCwd: fallbackCwd || rootCanon });
  if (!rootCanon || !parsed.found || parsed.turns.length === 0) return null;

  const scopedTurns = parsed.turns
    .map((t) => ({ ...t, ops: t.ops.filter((op) => isInsideRoot(rootCanon, op.absPath)) }))
    .filter((t) => t.ops.length > 0);
  if (scopedTurns.length === 0) return null;

  const chosenTurn = requestedTurnNumber
    ? scopedTurns.find((t) => t.turnNumber === Number(requestedTurnNumber))
    : scopedTurns[scopedTurns.length - 1];
  if (!chosenTurn) return null;

  const matchingOps: TranscriptOp[] = [];
  let matchedAbs = '';
  for (const op of chosenTurn.ops) {
    const rel = relative(rootCanon, op.absPath).replace(/\\/g, '/');
    if (rel === relOrAbsPath || op.absPath === relOrAbsPath) {
      matchedAbs = op.absPath;
      matchingOps.push(op);
    }
  }
  if (!matchingOps.length || !matchedAbs) return null;
  const card = await buildFileCardFromOps(matchedAbs, matchingOps, rootCanon, {
    previewLines: full ? 4000 : 200,
    includePreview: true,
    isFull: full,
  });
  return {
    ok: true,
    path: card.path,
    hunks: [],
    totalLines: 0,
    shownLines: 0,
    truncated: false,
    omittedLines: 0,
    ...(card.previewDiff || {}),
  };
}

/**
 * Builds fallback file cards across ALL turns of a conversation for workspace files already committed.
 */
export async function buildSessionFallbackFiles(
  conversationId: string,
  workspaceRoot: string,
  excludeAbsPaths: Set<string> = new Set(),
  { previewLines = 60, inlinePreviewFiles = 6, fallbackCwd = '' }: BuildTurnViewOptions = {},
): Promise<DiffFileCard[]> {
  const rootCanon = workspaceRoot && typeof workspaceRoot === 'string' && workspaceRoot.trim()
    ? canonicalizePath(workspaceRoot)
    : '';
  const parsed = parseConversationTurns(conversationId, { fallbackCwd: fallbackCwd || rootCanon });
  if (!rootCanon || !parsed.found || parsed.turns.length === 0) return [];

  const opsByAbs = new Map<string, TranscriptOp[]>();
  for (const t of parsed.turns) {
    for (const op of t.ops) {
      if (excludeAbsPaths.has(op.absPath)) continue;
      if (!isInsideRoot(rootCanon, op.absPath)) continue;
      let list = opsByAbs.get(op.absPath);
      if (!list) {
        list = [];
        opsByAbs.set(op.absPath, list);
      }
      list.push(op);
    }
  }

  const cards: DiffFileCard[] = [];
  let inlinedCount = 0;
  for (const [absPath, ops] of opsByAbs.entries()) {
    const card = await buildFileCardFromOps(absPath, ops, rootCanon, {
      previewLines,
      includePreview: inlinedCount < inlinePreviewFiles,
    });
    cards.push({ ...card, committedFallback: true });
    if (card.previewDiff) inlinedCount++;
  }
  return cards;
}

/**
 * Loads full conversation-scoped edit diff for a single workspace file.
 * Requires non-empty `workspaceRoot` and strictly enforces `isInsideRoot(rootCanon, op.absPath)`.
 */
export async function getSessionSingleFileDiff(
  conversationId: string,
  workspaceRoot: string,
  relOrAbsPath: string,
  { full = false, fallbackCwd = '' }: { full?: boolean; fallbackCwd?: string } = {},
): Promise<SingleFileDiffResult | null> {
  const rootCanon = workspaceRoot && typeof workspaceRoot === 'string' && workspaceRoot.trim()
    ? canonicalizePath(workspaceRoot)
    : '';
  const parsed = parseConversationTurns(conversationId, { fallbackCwd: fallbackCwd || rootCanon });
  if (!rootCanon || !parsed.found || parsed.turns.length === 0) return null;

  const matchingOps: TranscriptOp[] = [];
  let matchedAbs = '';
  for (const t of parsed.turns) {
    for (const op of t.ops) {
      if (!isInsideRoot(rootCanon, op.absPath)) continue;
      const rel = relative(rootCanon, op.absPath).replace(/\\/g, '/');
      if (rel === relOrAbsPath || op.absPath === relOrAbsPath) {
        matchedAbs = op.absPath;
        matchingOps.push(op);
      }
    }
  }
  if (!matchingOps.length || !matchedAbs) return null;
  const card = await buildFileCardFromOps(matchedAbs, matchingOps, rootCanon, {
    previewLines: full ? 4000 : 200,
    includePreview: true,
    isFull: full,
  });
  return {
    ok: true,
    path: card.path,
    hunks: [],
    totalLines: 0,
    shownLines: 0,
    truncated: false,
    omittedLines: 0,
    ...(card.previewDiff || {}),
  };
}

/**
 * Returns the set AND chronological sequence of all canonical file absolute paths edited
 * across the conversation (`orderedPaths` last item = latest file touched in this session).
 */
export function getConversationEditedPaths(
  conversationId: string,
  { fallbackCwd = '' }: { fallbackCwd?: string } = {},
): { paths: Set<string>; orderedPaths: string[]; turnsCount: number; etag: string } {
  const parsed = parseConversationTurns(conversationId, { fallbackCwd });
  const paths = new Set<string>();
  const orderedPaths: string[] = [];
  for (const t of parsed.turns) {
    for (const op of t.ops) {
      paths.add(op.absPath);
      orderedPaths.push(op.absPath);
    }
  }
  return { paths, orderedPaths, turnsCount: parsed.turns.length, etag: parsed.etag };
}
