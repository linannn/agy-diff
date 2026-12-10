export type JumpMode = 'cli' | 'url';
export type JetBrainsProjectArg = 'auto' | 'always' | 'never';
export type UiLangPref = 'auto' | 'zh' | 'en';
export type ResolvedUiLang = 'zh' | 'en';
export type DiffScope = 'turn' | 'session' | 'git';
export type ScopeSelection = 'auto' | DiffScope;
export type ProjectStack = 'jvm' | 'web' | 'python' | 'go' | 'rust' | 'cpp' | 'dotnet';

export interface CustomIdeConfig {
  enabled: boolean;
  name: string;
  jumpCmd: string;
  diffCmd: string;
}

export interface Prefs {
  workspaceIde: Record<string, string>;
  defaultMode: JumpMode;
  jetbrainsProjectArg: JetBrainsProjectArg;
  uiLang: UiLangPref;
  autoRefresh: boolean;
  maxStorageMb: number;
  customCliPaths: Record<string, string>;
  customIde: CustomIdeConfig;
}

export interface PrefsPatch {
  workspaceIde?: Record<string, string>;
  defaultMode?: string;
  jetbrainsProjectArg?: string;
  uiLang?: string;
  autoRefresh?: boolean;
  maxStorageMb?: number;
  customCliPaths?: Record<string, string>;
  customIde?: Partial<CustomIdeConfig>;
}

export interface AgentEditEntry {
  path: string;
  ts?: number;
  tool?: string;
  conversationId?: string;
}

export interface AgentEditsState {
  updatedAt?: number;
  lastWorkspace?: string;
  workspaces?: string[];
  conversationWorkspaces?: Record<string, string>;
  conversationUpdatedAt?: Record<string, number>;
  editsByConversation?: Record<string, string[]>;
  recentEdits?: AgentEditEntry[];
  [key: string]: unknown;
}

export interface AstSymbol {
  kind: string;
  name: string;
  className: string;
  fullName: string;
  params: string;
  returnType?: string;
  startLine: number;
  endLine: number;
  nameLine: number;
}

export interface DisplaySymbol {
  kind: string;
  name: string;
  className?: string;
  displayClass?: string;
  fullName?: string;
  params?: string;
  startLine?: number;
  nameLine?: number;
  jumpLine: number;
}

export interface ChangedMethodSummary extends DisplaySymbol {
  added: number;
  removed: number;
  endLine?: number;
  returnType?: string;
}

export interface DiffLine {
  type: 'add' | 'del' | 'ctx';
  text: string;
  oldLine?: number | null;
  newLine?: number | null;
  anchorNewLine?: number | null;
  html?: string;
  methodDivider?: DisplaySymbol | null;
}

export interface DiffHunk {
  oldStart: number;
  oldCount?: number;
  newStart: number;
  newCount?: number;
  header?: string;
  context?: string;
  symbol?: DisplaySymbol | null;
  lines: DiffLine[];
}

export type DiffReasonCode = 'diffTooLarge' | 'fileTooLarge' | 'binaryFile';

export interface FileDiffPayload {
  ok?: boolean;
  error?: string;
  hunks?: DiffHunk[];
  truncated?: boolean;
  reachedLimit?: boolean;
  sourceTruncated?: boolean;
  omittedLines?: number;
  totalLines?: number;
  shownLines?: number;
  reason?: string;
  reasonCode?: DiffReasonCode;
  loading?: boolean;
  loadingFull?: boolean;
}

export interface SingleFileDiffResult extends FileDiffPayload {
  ok: boolean;
  path?: string;
  absPath?: string;
  hasGitDiff?: boolean;
}

export interface DiffFileCard {
  path: string;
  oldPath?: string;
  absPath: string;
  status: string;
  added: number;
  removed: number;
  firstChangedLine: number;
  diffLineCount?: number;
  astEngine?: string;
  lang?: string;
  isDeleted?: boolean;
  isGenerated?: boolean;
  committedFallback?: boolean;
  touchedByAgent?: boolean;
  methods?: ChangedMethodSummary[];
  previewDiff?: FileDiffPayload | null;
  editCount?: number;
}

export interface WorkspaceDiffResult {
  ok: boolean;
  unchanged?: boolean;
  etag?: string;
  error?: string;
  workspace?: string;
  branch?: string;
  isGitRepo?: boolean;
  diffTooLarge?: boolean;
  totalFiles?: number;
  codeFilesCount?: number;
  hiddenNoiseCount?: number;
  totalAdded?: number;
  totalRemoved?: number;
  agentTouchedCount?: number;
  files?: DiffFileCard[];
}

export interface SelectedTurnInfo {
  turnNumber: number;
  prompt: string;
  createdAt?: string;
}

export interface TurnMeta extends SelectedTurnInfo {
  fileCount: number;
  opCount?: number;
  added?: number;
  removed?: number;
  ts?: number;
}

export interface TurnView {
  ok?: boolean;
  hasTurns: boolean;
  etag?: string;
  totalFiles: number;
  totalAdded: number;
  totalRemoved: number;
  turnsMeta: TurnMeta[];
  selectedTurn: SelectedTurnInfo | null;
  files: DiffFileCard[];
}

export interface SessionView {
  totalFiles: number;
  totalAdded: number;
  totalRemoved: number;
  files: DiffFileCard[];
}

export interface TurnSnapshotSummary {
  hasExactSnapshot: boolean;
  hasPartialSnapshot: boolean;
  snapshotFiles: number;
  totalFiles: number;
  laterOverlapCount: number;
}

export interface UndoSummary {
  undoId: string;
  label: string;
  ts?: number;
  fileCount?: number;
}

export interface RewindInfo {
  etag: string;
  turnSnapshots: Record<number, TurnSnapshotSummary>;
  lastUndo: UndoSummary | null;
}

export interface RewindFileAction {
  path: string;
  absPath?: string;
  mode?: string;
  source?: string;
}

export interface RewindSkippedFile {
  path: string;
  reason: string;
}

export interface RewindResult {
  ok: boolean;
  error?: string;
  summary?: string;
  label?: string;
  sourceLabel?: string;
  undoId?: string;
  restoredFiles?: RewindFileAction[];
  deletedFiles?: RewindFileAction[];
  skippedFiles?: RewindSkippedFile[];
}

export interface UndoRewindResult {
  ok: boolean;
  error?: string;
  summary?: string;
  restoredFiles?: string[];
  deletedFiles?: string[];
  failedFiles?: RewindSkippedFile[];
}

export interface StorageStats {
  ok: boolean;
  totalBytes: number;
  maxBytes?: number;
  maxStorageMb?: number;
  blobCount?: number;
  blobBytes?: number;
  checkpointCount?: number;
  undoCount?: number;
  diffCacheCount?: number;
  diffCacheBytes?: number;
  metaBytes?: number;
  error?: string;
}

export interface StorageCleanupResult {
  ok: boolean;
  mode?: string;
  freedBytes: number;
  afterBytes?: number;
  beforeBytes?: number;
  removedFiles?: number;
  prunedSessions?: number;
  skippedLocked?: boolean;
  stats?: StorageStats;
  error?: string;
}

export interface SessionTarget {
  root: string;
  repoName: string;
  branch: string;
  kind: 'root' | 'worktree' | 'external' | string;
  parentRepo?: string;
  worktreeName?: string;
  relRoot?: string;
  sessionCount: number;
  dirtyCount: number;
  activityMs?: number;
  projectGroupId?: string;
  isAnchor?: boolean;
  isLinkedWorktree?: boolean;
}

export interface ProjectGroup {
  id: string;
  name: string;
  rootPath: string;
  order?: number;
  targets: string[];
  defaultTarget?: string;
  sessionCount: number;
  dirtyCount: number;
  isOther?: boolean;
}

export interface SessionTargetsDiscovery {
  anchorRoot: string;
  selectedRoot: string;
  latestSessionTargetRoot: string;
  hasMultipleProjects: boolean;
  targets: SessionTarget[];
  projectGroups: ProjectGroup[];
  activeProjectGroupId: string;
}

export interface DetectedIde {
  id: string;
  name: string;
  shortName: string;
  family: string;
  installed: boolean;
  running: boolean;
  supportsNativeDiff: boolean;
  cliPath?: string | null;
  appPath?: string | null;
  customInvalid?: boolean;
  urlScheme?: string;
  isCustom?: boolean;
}

export interface JumpResult {
  ok: boolean;
  ide?: string;
  ideName?: string;
  mode?: string;
  file?: string;
  line?: number;
  column?: number;
  command?: string;
  error?: string;
}

export interface OpenDiffResult {
  ok: boolean;
  ide?: string;
  ideName?: string;
  command?: string;
  leftFile?: string;
  rightFile?: string;
  source?: string;
  error?: string;
}

export type OpenAllDiffResult =
  | {
      ok: true;
      ide?: string;
      ideName?: string;
      mode?: string;
      command?: string;
      fileCount: number;
      skippedCount: number;
      scope?: string;
      label?: string;
      patchPath?: string;
    }
  | {
      ok: false;
      error?: string;
      ide?: string;
      ideName?: string;
      mode?: string;
      command?: string;
      fileCount?: number;
      skippedCount?: number;
      scope?: string;
      label?: string;
      patchPath?: string;
    };

export interface SavePrefsResult {
  ok: boolean;
  prefs: Prefs;
  ides: DetectedIde[];
  invalidCliPaths: string[];
  storage?: StorageStats;
  error?: string;
}

export interface ApiDiffUnchangedResponse {
  unchanged: true;
  etag: string;
}

export interface ApiDiffFullResponse {
  unchanged: false;
  etag: string;
  workspace: string;
  anchorWorkspace: string;
  latestSessionTargetRoot: string;
  hasMultipleProjects: boolean;
  targets: SessionTarget[];
  projectGroups: ProjectGroup[];
  activeProjectGroupId: string;
  conversationId: string;
  recentWorkspaces: string[];
  ides: DetectedIde[];
  recommendedIde: string;
  stackRecommendedIde?: string;
  workspaceStacks?: ProjectStack[];
  openedByIde: string;
  savedIde: string;
  prefs: Prefs;
  diff: WorkspaceDiffResult;
  turnView: TurnView;
  rewindInfo: RewindInfo;
  sessionView: SessionView;
}

export type ApiDiffResponse = ApiDiffUnchangedResponse | ApiDiffFullResponse;
