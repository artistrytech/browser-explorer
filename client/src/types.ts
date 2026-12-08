export interface FsEntry {
  name: string;
  path: string;
  type: 'dir' | 'file' | 'symlink';
  size: number;
  mtime: number;
  hidden: boolean;
  ext: string;
  linkTarget?: string;
}

export type TransferOp = 'move' | 'copy';
/** 衝突時の扱い: 上書き (既存はゴミ箱へ) / 両方残す (連番) / スキップ */
export type TransferConflictMode = 'overwrite' | 'rename' | 'skip';

/** コピー / 移動の事前確認の対象 1 件 */
export interface TransferCheckItem {
  src: string;
  name: string;
  /** コピー先での (連番を付ける前の) パス */
  dest: string;
  /** 対象が見つからない (確認の直前に消えた等) */
  missing?: true;
  type?: 'dir' | 'file' | 'symlink';
  size?: number;
  mtime?: number;
  /** コピー先が対象の親フォルダ (移動は不可、コピーは自分自身と衝突) */
  sameDir?: boolean;
  /** コピー先が対象自身またはその配下 (移動・コピーとも不可) */
  intoSelf?: boolean;
  /** コピー先にある同名の項目 */
  conflict?: { type: 'dir' | 'file' | 'symlink'; size: number; mtime: number } | null;
}

export interface TransferCheck {
  destDir: string;
  items: TransferCheckItem[];
}

export interface TransferResult {
  src: string;
  status: 'done' | 'skipped' | 'error';
  dest?: string;
  message?: string;
}

export interface VolumeInfo {
  name: string;
  path: string;
}

export type Eol = 'CRLF' | 'LF' | 'CR';

export interface ReadResult {
  path: string;
  content: string;
  encoding: string;
  eol: Eol;
  bom: boolean;
  size: number;
  mtime: number;
}

export interface GitFileStatus {
  path: string;
  /** 名前変更 (R) の変更前パス。それ以外は null */
  oldPath: string | null;
  index: string;
  workingDir: string;
}

export interface GitStatus {
  branch: string | null;
  tracking: string | null;
  ahead: number;
  behind: number;
  files: GitFileStatus[];
  conflicted: string[];
}

export interface GitCommit {
  hash: string;
  parents: string;
  author: string;
  date: string;
  message: string;
  refs: string;
}

export interface GitBranch {
  name: string;
  current: boolean;
  commit: string;
  label: string;
  ahead?: number;
  behind?: number;
  /** 既定ブランチにマージ済みのローカルブランチ (既定ブランチ自身は除く)。一括削除の既定チェックに使う */
  merged?: boolean;
  /** 追跡先の短縮名 (例: origin/main)。表示用 */
  upstream?: string;
  /** 追跡先のリモート名 (例: origin)。同期の refspec 組み立て用 */
  upstreamRemote?: string;
  /** 追跡先のリモート側フル ref (例: refs/heads/main)。同期の refspec 組み立て用 */
  upstreamRef?: string;
  /**
   * 他のワークツリーでチェックアウト中のとき、そのワークツリーのパス。
   * git がこのワークツリーからの切替・削除・refspec 付き fetch を拒否するため、それらの対象から外す
   */
  worktree?: string;
  /** worktree がメインのワークツリーのとき true (git worktree remove で削除できない) */
  worktreeMain?: boolean;
}

/** リモート (git remote)。push 用 URL を別に設定していなければ pushUrl は fetchUrl と同じ */
export interface GitRemote {
  name: string;
  fetchUrl: string;
  pushUrl: string;
}

/** グラフ用ログの 1 コミット (002.md §5.2) */
export interface GitGraphCommit {
  hash: string;
  parents: string[];
  author: string;
  date: string;
  refs: string[];
  subject: string;
}

/** マージ/リベース/cherry-pick の進行状態 (002.md §2.2) */
export interface MergeState {
  inProgress: 'merge' | 'rebase' | 'cherry-pick' | null;
  conflicted: string[];
}

/** アプリ起点のリベースセッション (存在＝リベース中ロック) */
export interface RebaseSession {
  repo: string;
  onto: string;
  baseBranch: string;
  backupBranch: string;
  deleteBackupOnSuccess: boolean;
  createdAt: string;
}

/** バックアップブランチ 1 件 (ツールメニューでの削除対象) */
export interface RebaseBackup {
  name: string;
  hash: string;
  date: string;
  subject: string;
}

/** start/continue/abort の結果。phase で後続 UI を分岐する */
export interface RebaseActionResult {
  ok: boolean;
  /** backup=バックアップ失敗 / conflict=競合で停止 / done=成功完了 / failed=開始失敗 / desynced=git 実状態とズレ / aborted=中止完了 */
  phase: 'backup' | 'conflict' | 'done' | 'failed' | 'desynced' | 'aborted';
  output?: string;
  notes?: string[];
  warnings?: string[];
  wipBranch?: string | null;
  session?: RebaseSession | null;
  mergeState?: MergeState;
}

export interface ConflictFile {
  path: string;
  kind: string;
  binary: boolean;
}

export interface ConflictVersions {
  path: string;
  base: string | null;
  ours: string | null;
  theirs: string | null;
  working: string | null;
  kind: string;
  binary: boolean;
}

/** 競合の片側 (自分 / 相手) が具体的にどのブランチ・コミットか */
export interface ConflictSide {
  /** ブランチ名など (特定できなければ null) */
  name: string | null;
  hash: string | null;
  subject: string | null;
  /** 補足 (リベース時の「リベース先」など) */
  note: string | null;
}

export interface ConflictSides {
  operation: MergeState['inProgress'];
  ours: ConflictSide;
  /** 相手側が特定できない場合は null */
  theirs: ConflictSide | null;
}

/** 競合ファイルのログ比較 (片側)。unique = 分岐点 (merge-base) 以降にこの側だけで入ったコミット */
export interface ConflictLogSide {
  ref: string;
  hash: string | null;
  commits: (GitGraphCommit & { unique: boolean })[];
}

export interface ConflictLog {
  path: string;
  base: string | null;
  ours: ConflictLogSide;
  /** 相手側の参照が特定できない場合は null */
  theirs: ConflictLogSide | null;
}

/** コミットの差分ファイル 1 件 (行数はバイナリ時 null) */
export interface CommitFile {
  path: string;
  status: string; // A / M / D / T / R (名前変更) / C (コピー)
  /** 名前変更・コピー元のパス (それ以外は null) */
  oldPath: string | null;
  added: number | null;
  deleted: number | null;
  binary: boolean;
}

export interface CommitFilesResult {
  hash: string;
  author: string;
  date: string;
  message: string;
  files: CommitFile[];
  /** 表示上限 (config.json の commitFilesLimit) */
  limit: number;
}

export interface Favorite {
  path: string;
  label: string;
}

export interface RecentItem {
  path: string;
  kind: string;
  openedAt: string;
}

export interface AppState {
  settings: Record<string, unknown>;
  favorites: Favorite[];
  repositories: string[];
  recents: RecentItem[];
}

export type SortKey = 'name' | 'type' | 'size' | 'mtime';
export type ViewMode = 'details' | 'list' | 'icons';

// --- GUI で編集する設定 (サーバの appConfigStore と対応) ---

/** 外部ツール定義 (設定編集用: command/args も含む) */
export interface ExternalToolDef {
  id: string;
  label: string;
  command: string;
  args?: string[];
  group?: string;
  kind?: 'file' | 'dir' | 'any';
  extensions?: string[];
  confirm?: boolean;
}

/** 差分ツール定義 (設定編集用) */
export interface DiffToolDef {
  id: string;
  label: string;
  command: string;
  args?: string[];
  default?: boolean;
}

/** GET/PUT /api/settings の本体 */
export interface AppSettings {
  commitFilesLimit: number;
  contextMenu: Record<string, boolean>;
  externalTools: ExternalToolDef[];
  diffTools: DiffToolDef[];
  extDefaults: Record<string, string>;
  /** アプリログの保存日数 (既定 30) */
  logRetentionDays: number;
  /** AI チャットで選べるモデル名 (AI ごと) */
  aiModels: Record<AiAgent, string[]>;
  /** Codex のサンドボックス (codex exec の sandbox_mode) */
  aiCodexSandbox: 'read-only' | 'workspace-write' | 'danger-full-access';
  /** Claude の権限モード (claude -p の --permission-mode) */
  aiClaudePermission: 'acceptEdits' | 'auto' | 'plan' | 'dontAsk' | 'manual' | 'bypassPermissions';
  /** Antigravity CLI の権限モード (agy の --mode / --sandbox / --dangerously-skip-permissions) */
  aiAgyPermission: 'accept-edits' | 'auto' | 'plan' | 'sandbox' | 'bypassPermissions';
  /** アプリ内のターミナルで開くシェル (TerminalShell.id) */
  terminalShell: string;
  /** コードマップに使う言語サーバ */
  lspServers: LspServerDef[];
}

// --- アプリ内のターミナル (server/services/terminal.ts) ---

export interface TerminalShell {
  id: string;
  label: string;
}

export interface TerminalInfo {
  id: number;
  /** 表示名 (空 = 作業フォルダ名) */
  name: string;
  shellId: string;
  shellLabel: string;
  cwd: string;
  createdAt: number;
}

export interface TerminalListResult {
  shells: TerminalShell[];
  defaultShell: string;
  terminals: TerminalInfo[];
  /** サーバの起動ごとの ID (再起動すると変わる。接続時に照らし合わせる) */
  instance: string;
}

// --- AI チャット (server/services/aiStore.ts / aiRunner.ts) ---

export type AiAgent = 'codex' | 'claude' | 'agy';

export interface AiAgentInfo {
  available: boolean;
  path: string | null;
  version: string | null;
}

/** codex / claude の有無と、選べるモデル (設定) ・effort・権限 */
export interface AiAgentsResult {
  agents: Record<AiAgent, AiAgentInfo>;
  models: Record<AiAgent, string[]>;
  efforts: Record<AiAgent, string[]>;
  /** 選べる権限 (Codex はサンドボックス、Claude は権限モード) */
  permissions: Record<AiAgent, string[]>;
  /** 権限の既定値 (設定画面の値。依頼で未指定のときに使う) */
  defaultPermissions: Record<AiAgent, string>;
}

/** 送信欄で選べるスキル (Claude は /名前、Codex は $名前 で依頼に書く) */
export interface AiSkill {
  name: string;
  description: string;
  /** project = ベースフォルダ (〜リポジトリのルート)、user = ホーム、system = Codex の同梱 */
  source: 'project' | 'user' | 'system';
}

/** 「続ける」の対象 (AI ごとに最後の会話)。sessionId は CLI から受け取るまで null */
export interface AiSession {
  thread: number;
  sessionId: string | null;
}

/** 送信欄の選択 (AI・AI ごとのモデル / effort / 権限)。空文字 = 既定 */
export interface AiBoxPrefs {
  agent: AiAgent;
  model: Record<AiAgent, string>;
  effort: Record<AiAgent, string>;
  permission: Record<AiAgent, string>;
}

export interface AiBox {
  id: number;
  name: string;
  cwd: string;
  sessions: Partial<Record<AiAgent, AiSession>>;
  /** 送信欄の選択 (Box を開いたときに復元する)。まだ保存していなければ null */
  prefs: AiBoxPrefs | null;
  createdAt: string;
  updatedAt: string;
  /** 最後に使った日時 (最新の依頼の日時。依頼が無ければ作成日時) */
  lastActiveAt: string;
  running: boolean;
}

export type AiItem =
  | { kind: 'text'; key: string; text: string }
  | { kind: 'reasoning'; key: string; text: string }
  | { kind: 'tool'; key: string; title: string; detail?: string; output?: string; status: 'running' | 'done' | 'error' }
  | { kind: 'error'; key: string; text: string };

export type AiTurnStatus = 'running' | 'done' | 'error' | 'canceled';

export interface AiTurn {
  id: number;
  boxId: number;
  thread: number;
  agent: AiAgent;
  mode: 'new' | 'continue';
  model: string;
  effort: string;
  /** Codex のサンドボックス / Claude の権限モード (実行時の値) */
  permission: string;
  prompt: string;
  cwd: string;
  items: AiItem[];
  status: AiTurnStatus;
  error: string | null;
  sessionId: string | null;
  usage: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface CodexModelInfo {
  slug: string;
  displayName: string;
  hidden: boolean;
  efforts: string[];
}

export interface AgyModelInfo {
  slug: string;
  displayName: string;
}

// --- アプリログ (server/services/logger.ts) ---

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogSource = 'server' | 'client';

export interface LogEntry {
  id: number;
  /** ISO 8601 (UTC) */
  ts: string;
  level: LogLevel;
  source: LogSource;
  /** access / error / event / crash / client 等 */
  event: string;
  sessionId: string | null;
  requestId: string | null;
  message: string;
  detail: Record<string, unknown> | null;
}

/** /api/log のクエリ。level は「これ以上」 */
export interface LogQueryParams {
  q?: string;
  level?: LogLevel;
  source?: LogSource;
  session?: string;
  request?: string;
  from?: string;
  to?: string;
  before?: number;
  limit?: number;
}

export interface LogSessionSummary {
  sessionId: string;
  firstTs: string;
  lastTs: string;
  count: number;
  errors: number;
}

// --- コードレビュー (レビュータブ) ---

/**
 * レビュー 1 件。base...head (merge-base 基準) の差分を、作成時に確定した
 * 2 つのコミット (baseCommit = merge-base / headCommit) のスナップショットとして持つ。
 */
/** レビューの比較方法: merge-base = 3 点比較 (分岐点から) / direct = 2 点比較 (先端どうしを直接) */
export type ReviewCompare = 'merge-base' | 'direct';

export interface Review {
  id: number;
  /**
   * branch = 特定ブランチが対象 (作成時のコミットを固定)
   * commit = コミットのハッシュを直接指定 (そのコミットに固定)
   * head = HEAD が対象 (開くたびに HEAD と比較の基準を取り直す。コメントは保存しない)
   * worktree = 未コミットの変更 (一覧の先頭に固定の疑似レビュー。id は WORKTREE_REVIEW_ID)
   */
  kind: 'branch' | 'commit' | 'head' | 'worktree';
  /** 比較方法: merge-base = 3 点比較 (分岐点から) / direct = 2 点比較 (先端どうしを直接) */
  compare: ReviewCompare;
  /** 取り込み先の種類: branch = ブランチ / commit = コミットのハッシュ (baseBranch は短縮ハッシュ) */
  baseType: 'branch' | 'commit';
  repo: string;
  title: string;
  /** レビュー全体のメモ (Markdown 出力の冒頭に入る) */
  summary: string;
  baseBranch: string;
  headBranch: string;
  baseCommit: string;
  headCommit: string;
  status: 'open' | 'closed';
  /** manual (手動) / branch-deleted (対象ブランチが消えた) */
  closedReason: string | null;
  createdAt: string;
  updatedAt: string;
  /** コメント総数 */
  comments: number;
  /** 未解決かつ outdated でないコメント数 */
  unresolved: number;
}

/** 行コメント。side 側の lineStart〜lineEnd に紐づく (単一行なら同値) */
export interface ReviewComment {
  id: number;
  reviewId: number;
  path: string;
  oldPath: string | null;
  side: 'old' | 'new';
  lineStart: number;
  lineEnd: number;
  body: string;
  resolved: boolean;
  /** 「最新に更新」で差分が変わり、行位置を保証できなくなったコメント */
  outdated: boolean;
  createdAt: string;
  updatedAt: string;
}

/** GET /api/review/detail */
export interface ReviewDetail {
  review: Review;
  files: CommitFile[];
  comments: ReviewComment[];
  /** 確認済みにしたファイル (変更後パス) */
  viewed: string[];
  /** 差分を表示できるか (リポジトリ喪失・コミットが失われた場合に false) */
  available: boolean;
  headExists: boolean;
  /** 固定したコミット以降、対象ブランチに積まれた新しいコミット数 */
  newCommits: number;
  /** 2 点比較で、固定したコミット以降に取り込み先へ積まれた新しいコミット数 */
  newBaseCommits: number;
}

// --- コードマップ (server/services/lsp.ts・codeMapAi.ts) ---

export interface LspServerDef {
  id: string;
  label: string;
  /** 対象の拡張子 (ドット無し・小文字) */
  extensions: string[];
  /** コマンド名 (PATH・プロジェクトの node_modules/.bin から探す) または絶対パス */
  command: string;
  /** 引数。${root} / ${dataDir} を展開する */
  args: string[];
  /** プロジェクトのフォルダを決めるファイル */
  rootMarkers: string[];
  enabled: boolean;
}

/** GET /api/codemap/servers の定義ごとの状態 */
export interface LspServerStatus extends LspServerDef {
  /** 見つかったコマンドのパス (見つからなければ null) */
  resolved: string | null;
  /** プリセットのインストール方法 */
  install: string | null;
}

/** 言語サーバのプリセット (設定画面の「プリセットから追加」) */
export interface LspPreset extends Omit<LspServerDef, 'enabled'> {
  install: string;
}

/** 起動中の言語サーバ */
export interface LspInstanceInfo {
  serverId: string;
  label: string;
  root: string;
  command: string;
  state: 'starting' | 'ready' | 'exited';
  progress: string[];
  startedAt: number;
  lastUsed: number;
}

/** 位置 (0 始まり・UTF-16 単位。LSP と同じ) */
export interface CodePos {
  line: number;
  character: number;
}

export interface CodeRange {
  start: CodePos;
  end: CodePos;
}

/** マップのノード (クラス・メソッド・関数など) */
export interface CodeItem {
  name: string;
  /** LSP の SymbolKind */
  kind: number;
  detail?: string;
  path: string;
  range: CodeRange;
  selectionRange: CodeRange;
  /** 言語サーバの階層の項目 (展開するときにそのまま返す) */
  call?: unknown;
  type?: unknown;
  /** プロジェクトの外 (ライブラリ等) */
  external?: boolean;
}

/** 展開の結果: 相手のノードと、呼び出し / 参照している箇所 (sitePath のファイル内) */
export interface CodeLink {
  item: CodeItem;
  sitePath: string;
  sites: CodeRange[];
}

export type CodeRelation = 'callers' | 'callees' | 'references' | 'supertypes' | 'subtypes';

export interface CodeMapPrepareResult {
  serverId: string;
  serverLabel: string;
  root: string;
  items: CodeItem[];
  notices: string[];
}

export interface CodeMapAiPrepareResult {
  root: string;
  item: CodeItem;
  links: Record<'callers' | 'callees', CodeLink[]>;
}

/** 検索インデックスの設定 (リポジトリごと。server/src/services/searchIndex.ts) */
export interface IndexSettings {
  /** 除外するフォルダ / ファイル (glob。/ を含まなければどの階層の名前にも一致) */
  excludes: string[];
  /** .gitignore 等で無視されるファイルを除く */
  useGitignore: boolean;
  /** 内容を入れるファイルサイズの上限 (KB) */
  maxFileKB: number;
}

export interface IndexStatus {
  repo: string;
  enabled: boolean;
  state: 'off' | 'building' | 'ready' | 'error';
  files: number;
  contentFiles: number;
  progress: { done: number; total: number } | null;
  updatedAt: number | null;
  error: string | null;
  settings: IndexSettings;
  dbBytes: number;
}

export interface ContentSearchParams {
  query: string;
  matchCase: boolean;
  wholeWord: boolean;
  regex: boolean;
  include: string;
  exclude: string;
}

export interface ContentMatchLine {
  /** 1 始まりの行番号 */
  line: number;
  /** 最初の一致の桁 (1 始まり) と終わり */
  column: number;
  endColumn: number;
  /** 表示用の行 (先頭の空白を除き、長い行は切り詰めたもの) */
  text: string;
  /** text の中の一致の範囲 [start, end) */
  ranges: [number, number][];
}

export interface ContentFileResult {
  /** リポジトリルートからの相対パス */
  path: string;
  matches: ContentMatchLine[];
}

export interface ContentSearchResult {
  files: ContentFileResult[];
  matchCount: number;
  truncated: boolean;
  searchedFiles: number;
  elapsedMs: number;
  building: boolean;
}

export interface FileSearchItem {
  /** リポジトリルートからの相対パス */
  path: string;
  score: number;
  /** 一致した文字の位置 (path の中) */
  indices: number[];
}
