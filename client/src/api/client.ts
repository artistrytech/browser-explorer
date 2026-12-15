import type {
  AgyModelInfo,
  AiAgent,
  AiAgentsResult,
  AiBox,
  AiBoxPrefs,
  AiSkill,
  AiTurn,
  AppSettings,
  CodexModelInfo,
  CodeItem,
  CodeLink,
  CodeMapAiPrepareResult,
  CodeMapPrepareResult,
  CodePos,
  CodeRelation,
  AppState,
  CommitFilesResult,
  ConflictFile,
  ConflictLog,
  ConflictSides,
  ConflictVersions,
  ContentSearchParams,
  ContentSearchResult,
  Eol,
  Favorite,
  FileSearchItem,
  FsEntry,
  GitBranch,
  GitCommit,
  GitGraphCommit,
  GitRemote,
  GitStatus,
  IndexSettings,
  IndexStatus,
  LogEntry,
  LogLevel,
  LogQueryParams,
  LogSessionSummary,
  LspInstanceInfo,
  LspPreset,
  LspServerStatus,
  MergeState,
  RebaseActionResult,
  RebaseBackup,
  RebaseSession,
  ReadResult,
  Review,
  ReviewComment,
  ReviewCompare,
  ReviewDetail,
  TerminalInfo,
  TerminalListResult,
  TransferCheck,
  TransferConflictMode,
  TransferOp,
  TransferResult,
  VolumeInfo,
} from '../types';
import { getSessionId } from '../lib/session';

declare const __APP_TOKEN__: string;
export const APP_TOKEN = __APP_TOKEN__;

/**
 * 全 API 共通のヘッダ: トークン (認証) + セッション ID (ログの紐づけ。タブ単位)
 * 生の fetch を使う箇所 (エクスポート等) もこれを使う
 */
export function apiHeaders(extra?: Record<string, string>): Record<string, string> {
  return { 'x-app-token': APP_TOKEN, 'x-session-id': getSessionId(), ...extra };
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    /** サーバが発行したリクエスト ID (x-request-id)。アプリログで検索できる。届かなかった場合は null */
    public requestId: string | null = null,
  ) {
    super(message);
  }
}

/**
 * エラーレスポンス (JSON の error/message) を ApiError にして投げる。
 * 非 JSON の 500 (ボディ空) は Vite のプロキシがサーバに繋げなかったときの応答なので、
 * "Internal Server Error" ではなく接続エラーとして区別する。
 */
async function throwApiError(res: Response): Promise<never> {
  let code = 'error';
  let message = res.statusText;
  let json = false;
  try {
    const body = await res.json();
    json = true;
    code = body.error ?? code;
    message = body.message ?? message;
  } catch {
    /* not json */
  }
  const requestId = res.headers.get('x-request-id');
  if (!json && !requestId && (res.status === 500 || res.status === 502 || res.status === 504)) {
    code = 'unreachable';
    message = 'サーバーに接続できません (再起動中またはクラッシュしている可能性があります)';
  }
  throw new ApiError(res.status, code, message, requestId);
}

/**
 * fetch 自体の失敗 (ネットワーク断・サーバ停止で Vite も落ちている等) も ApiError に揃える。
 * TypeError: Failed to fetch のままだと原因が分からないため
 */
function wrapFetchError(e: unknown, url: string): never {
  if (e instanceof ApiError) throw e;
  const err = new ApiError(0, 'network', `サーバーに接続できません (${url})`);
  err.cause = e;
  throw err;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      ...apiHeaders(init?.body ? { 'Content-Type': 'application/json' } : undefined),
      ...init?.headers,
    },
  }).catch((e) => wrapFetchError(e, url));
  if (!res.ok) await throwApiError(res);
  return res.json() as Promise<T>;
}

/**
 * 添付ファイル (バイナリ) の取得。
 * ファイル名は Content-Disposition から取り出す (非 ASCII は filename*= 側を使う)
 */
async function requestFile(url: string): Promise<{ blob: Blob; filename: string }> {
  const res = await fetch(url, { headers: apiHeaders() }).catch((e) => wrapFetchError(e, url));
  if (!res.ok) await throwApiError(res);
  const cd = res.headers.get('content-disposition') ?? '';
  const star = /filename\*=UTF-8''([^;]+)/i.exec(cd);
  const plain = /filename="([^"]*)"/i.exec(cd);
  const filename = star ? decodeURIComponent(star[1]) : (plain?.[1] ?? 'download');
  return { blob: await res.blob(), filename };
}

/** バイナリ (画像等) を Blob で取得 */
async function requestBlob(url: string): Promise<Blob> {
  const res = await fetch(url, { headers: apiHeaders() }).catch((e) => wrapFetchError(e, url));
  if (!res.ok) await throwApiError(res);
  return res.blob();
}

const get = <T>(url: string) => request<T>(url);
const post = <T>(url: string, body: unknown) =>
  request<T>(url, { method: 'POST', body: JSON.stringify(body) });
/** 中断できる POST (AI での生成など時間のかかるもの) */
const postAbortable = <T>(url: string, body: unknown, signal?: AbortSignal) =>
  request<T>(url, { method: 'POST', body: JSON.stringify(body), signal });
const put = <T>(url: string, body: unknown) =>
  request<T>(url, { method: 'PUT', body: JSON.stringify(body) });
const del = <T>(url: string, body: unknown) =>
  request<T>(url, { method: 'DELETE', body: JSON.stringify(body) });

const q = encodeURIComponent;

export const api = {
  // --- fs ---
  volumes: () => get<{ volumes: VolumeInfo[]; home: string }>('/api/fs/volumes'),
  list: (path: string) => get<{ path: string; entries: FsEntry[] }>(`/api/fs/list?path=${q(path)}`),
  stat: (path: string) =>
    get<FsEntry & { ctime: number; mode: number }>(`/api/fs/stat?path=${q(path)}`),
  exists: (path: string) => get<{ exists: boolean }>(`/api/fs/exists?path=${q(path)}`),
  read: (path: string, encoding?: string) =>
    get<ReadResult>(`/api/fs/read?path=${q(path)}${encoding ? `&encoding=${q(encoding)}` : ''}`),
  /** ファイルの内容を Blob で取得 (Markdown プレビュー内の画像用) */
  readBlob: (path: string) => requestBlob(`/api/fs/raw?path=${q(path)}`),
  write: (body: { path: string; content: string; encoding?: string; eol?: Eol; bom?: boolean }) =>
    post<{ ok: true; size: number; mtime: number }>('/api/fs/write', body),
  mkdir: (path: string) => post<{ ok: true; path: string }>('/api/fs/mkdir', { path }),
  /** recordExt: 作成したファイルの拡張子を「新規ファイル」の候補として記録する */
  create: (path: string, recordExt = false) =>
    post<{ ok: true; path: string }>('/api/fs/create', { path, recordExt }),
  /** 「新規ファイル」で作成した拡張子 (先頭の '.' 無し・新しい順) */
  newFileExts: () => get<{ exts: string[] }>('/api/fs/new-file-exts'),
  rename: (path: string, newName: string) =>
    post<{ ok: true; path: string }>('/api/fs/rename', { path, newName }),
  /** items: 移動元 → 移動先 (同名があると連番) の対応。同じフォルダへの移動は含まない */
  move: (src: string[], destDir: string) =>
    post<{ ok: true; moved: string[]; items: { src: string; dest: string }[] }>('/api/fs/move', { src, destDir }),
  /** from を to へ戻す (移動・名前の変更の「元に戻す」用。to に別の項目があれば 409 で何もしない) */
  relocate: (items: { from: string; to: string }[]) =>
    post<{ ok: true; moved: string[] }>('/api/fs/relocate', { items }),
  copy: (src: string[], destDir: string) =>
    post<{ ok: true; copied: string[] }>('/api/fs/copy', { src, destDir }),
  /** コピー / 移動の事前確認 (対象ごとの情報と、コピー先での衝突) */
  transferCheck: (src: string[], destDir: string) =>
    post<TransferCheck>('/api/fs/transfer/check', { src, destDir }),
  /** 確認付きのコピー / 移動。項目ごとの結果を返す (途中で失敗しても残りを続ける) */
  transfer: (op: TransferOp, destDir: string, items: { src: string; onConflict?: TransferConflictMode }[]) =>
    post<{ results: TransferResult[] }>('/api/fs/transfer', { op, destDir, items }),
  /** deletedAt: 削除を始めた時刻 (ゴミ箱からの復元 trashRestore に渡す) */
  delete: (paths: string[], permanent = false) =>
    del<{ ok: true; deletedAt: number }>('/api/fs/delete', { paths, permanent }),
  /** ゴミ箱に送った paths を元の場所へ戻す (Windows のみ。since は delete の deletedAt) */
  trashRestore: (paths: string[], since: number) =>
    post<{ ok: true; restored: string[] }>('/api/fs/trash/restore', { paths, since }),
  search: (dir: string, query: string) =>
    get<{ results: FsEntry[] }>(`/api/fs/search?dir=${q(dir)}&query=${q(query)}`),

  // --- 検索インデックス (Git リポジトリ単位) ---
  searchIndexStatus: (repo: string) => get<IndexStatus>(`/api/search-index/status?repo=${q(repo)}`),
  searchIndexEnable: (repo: string, settings: IndexSettings) =>
    post<IndexStatus>('/api/search-index/enable', { repo, settings }),
  searchIndexDisable: (repo: string) => post<IndexStatus>('/api/search-index/disable', { repo }),
  searchIndexSettings: (repo: string, settings: IndexSettings) =>
    put<IndexStatus>('/api/search-index/settings', { repo, settings }),
  /** 全体を照合し直す (rebuild は中身を捨てて作り直す) */
  searchIndexRescan: (repo: string, rebuild: boolean) =>
    post<IndexStatus>('/api/search-index/rescan', { repo, rebuild }),
  /** ファイル名のあいまい検索 (クイックオープン) */
  searchIndexFiles: (repo: string, query: string, limit = 50, signal?: AbortSignal) =>
    request<{ items: FileSearchItem[] }>(
      `/api/search-index/files?repo=${q(repo)}&q=${q(query)}&limit=${limit}`,
      { signal },
    ),
  /** 内容の検索 (入力のたびに前の要求は signal で取り消す) */
  searchIndexContent: (repo: string, params: ContentSearchParams, maxResults: number, signal?: AbortSignal) =>
    postAbortable<ContentSearchResult>('/api/search-index/search', { repo, ...params, maxResults }, signal),

  // --- config ---
  uiConfig: () =>
    get<{
      contextMenu: Record<string, boolean>;
      externalTools: {
        id: string;
        label: string;
        group?: string;
        kind?: 'file' | 'dir' | 'any';
        extensions?: string[];
        confirm?: boolean;
      }[];
      diffTools: { id: string; label: string; isDefault?: boolean }[];
      extDefaults: Record<string, string>;
    }>('/api/config'),

  // 設定編集 (command/args も含む全項目)
  getSettings: () => get<AppSettings>('/api/settings'),
  putSettings: (partial: Partial<AppSettings>) => put<AppSettings>('/api/settings', partial),

  // --- AI チャット ---
  aiAgents: (refresh = false) => get<AiAgentsResult>(`/api/ai/agents${refresh ? '?refresh=1' : ''}`),
  aiCodexModels: () => get<{ models: CodexModelInfo[] }>('/api/ai/codex-models'),
  aiAgyModels: () => get<{ models: AgyModelInfo[] }>('/api/ai/agy-models'),
  aiBoxes: () => get<{ boxes: AiBox[] }>('/api/ai/boxes'),
  /** Box のベースフォルダで agent が使えるスキル */
  aiSkills: (boxId: number, agent: AiAgent) =>
    get<{ skills: AiSkill[] }>(`/api/ai/boxes/${boxId}/skills?agent=${agent}`),
  /** Box と会話 (新しい方から limit 件。before を付けるとそれより古いもの) */
  /** Box と会話 (draft は送信欄の書きかけの依頼) */
  aiBox: (id: number, opts: { limit?: number; before?: number } = {}) =>
    get<{ box: AiBox; turns: AiTurn[]; hasMore: boolean; draft: string }>(
      `/api/ai/boxes/${id}?limit=${opts.limit ?? ''}${opts.before ? `&before=${opts.before}` : ''}`,
    ),
  /** 会話の削除 (older = それより古い会話もまとめて削除) */
  aiDeleteTurns: (id: number, turnId: number, older: boolean) =>
    post<{ deleted: number[]; box: AiBox }>(`/api/ai/boxes/${id}/turns/delete`, { turnId, older }),
  aiCreateBox: (name: string, cwd: string) => post<AiBox>('/api/ai/boxes', { name, cwd }),
  aiUpdateBox: (id: number, patch: { name?: string; cwd?: string; prefs?: AiBoxPrefs }) =>
    request<AiBox>(`/api/ai/boxes/${id}`, { method: 'PATCH', body: JSON.stringify(patch) }),
  /**
   * 送信欄の書きかけの依頼を保存する (空文字なら消す)。
   * keepalive はページを閉じる直前の保存用 (ページが閉じても送信を続ける)
   */
  aiSaveDraft: (id: number, text: string, keepalive = false) =>
    request<{ ok: true }>(`/api/ai/boxes/${id}/draft`, {
      method: 'PUT',
      body: JSON.stringify({ text }),
      keepalive,
    }),
  aiDeleteBox: (id: number) => del<{ ok: true }>(`/api/ai/boxes/${id}`, {}),
  aiSend: (
    id: number,
    body: {
      agent: AiAgent;
      mode: 'new' | 'continue';
      /** 続ける会話の番号 (mode=continue のとき。省くとその AI の最後の会話) */
      thread?: number;
      model: string;
      effort: string;
      /** 空 = 設定の既定値 */
      permission: string;
      prompt: string;
    },
  ) => post<AiTurn>(`/api/ai/boxes/${id}/send`, body),
  aiCancel: (turnId: number) => post<{ ok: boolean }>(`/api/ai/turns/${turnId}/cancel`, {}),

  // --- コードマップ (言語サーバ / AI で参照元・参照先を調べる) ---
  codeMapServers: (root?: string) =>
    get<{ servers: LspServerStatus[]; running: LspInstanceInfo[]; presets: LspPreset[] }>(
      `/api/codemap/servers${root ? `?root=${q(root)}` : ''}`,
    ),
  codeMapStop: (body: { serverId?: string; root?: string } = {}) =>
    post<{ stopped: number }>('/api/codemap/stop', body),
  codeMapPrepare: (body: { path: string; position: CodePos; content?: string }) =>
    post<CodeMapPrepareResult>('/api/codemap/prepare', body),
  codeMapExpand: (body: { item: CodeItem; relation: CodeRelation; serverId: string; root: string }) =>
    post<{ links: CodeLink[]; notices: string[] }>('/api/codemap/expand', body),
  codeMapAiPrepare: (body: { agent: AiAgent; path: string; position: CodePos; word: string }, signal?: AbortSignal) =>
    postAbortable<CodeMapAiPrepareResult>('/api/codemap/ai', body, signal),
  codeMapAiExpand: (
    body: { agent: AiAgent; item: CodeItem; relation: 'callers' | 'callees'; root: string },
    signal?: AbortSignal,
  ) => postAbortable<{ links: CodeLink[] }>('/api/codemap/ai', body, signal),

  // --- アプリ内のターミナル (入出力は WS の /ws/terminal) ---
  terminals: () => get<TerminalListResult>('/api/terminal'),
  /** シェルを起動する (shellId 省略 = 設定の既定のシェル。cwd がファイルならその親のフォルダ) */
  terminalCreate: (body: { cwd: string; shellId?: string; cols?: number; rows?: number }) =>
    post<TerminalInfo & { instance: string }>('/api/terminal', body),
  terminalRename: (id: number, name: string) =>
    request<TerminalInfo>(`/api/terminal/${id}`, { method: 'PATCH', body: JSON.stringify({ name }) }),
  terminalKill: (id: number) => del<{ ok: boolean }>(`/api/terminal/${id}`, {}),

  // --- git ---
  isRepo: (path: string) =>
    get<{ isRepo: boolean; root?: string }>(`/api/git/is-repo?path=${q(path)}`),
  gitStatus: (repo: string) => get<GitStatus>(`/api/git/status?repo=${q(repo)}`),
  gitEntriesStatus: (repo: string, dir: string, names: string[]) =>
    post<{ ignored: string[]; untracked: string[] }>('/api/git/entries-status', { repo, dir, names }),
  gitLog: (repo: string, opts: { limit?: number; skip?: number; path?: string; follow?: boolean } = {}) =>
    get<{ commits: GitCommit[] }>(
      `/api/git/log?repo=${q(repo)}&limit=${opts.limit ?? 100}` +
        `${opts.skip ? `&skip=${opts.skip}` : ''}` +
        `${opts.path ? `&path=${q(opts.path)}` : ''}` +
        `${opts.follow ? '&follow=true' : ''}`,
    ),
  gitGraph: (
    repo: string,
    opts: {
      all?: boolean;
      branch?: string;
      /** コミット指定: そのコミットと祖先のログ (branch / all より優先) */
      rev?: string;
      limit?: number;
      skip?: number;
      path?: string;
      follow?: boolean;
    } = {},
  ) =>
    get<{ commits: GitGraphCommit[] }>(
      `/api/git/graph?repo=${q(repo)}&limit=${opts.limit ?? 200}` +
        `${opts.skip ? `&skip=${opts.skip}` : ''}${opts.all ? '&all=true' : ''}` +
        `${opts.branch ? `&branch=${q(opts.branch)}` : ''}` +
        `${opts.rev ? `&rev=${q(opts.rev)}` : ''}` +
        `${opts.path ? `&path=${q(opts.path)}` : ''}` +
        `${opts.follow ? '&follow=true' : ''}`,
    ),
  gitCommitFiles: (repo: string, hash: string) =>
    get<CommitFilesResult>(`/api/git/commit-files?repo=${q(repo)}&hash=${q(hash)}`),
  /** oldPath は名前変更されたファイルの変更前パス (親コミット側の取得に使う) */
  gitCommitFileDiff: (repo: string, hash: string, path: string, oldPath?: string | null) =>
    get<{ path: string; before: string | null; after: string | null; binary: boolean }>(
      `/api/git/commit-file-diff?repo=${q(repo)}&hash=${q(hash)}&path=${q(path)}` +
        (oldPath ? `&oldPath=${q(oldPath)}` : ''),
    ),
  /** コミット内 1 ファイルの unified 差分 (ログタブのプレビュー用) */
  gitCommitFilePatch: (repo: string, hash: string, path: string, oldPath?: string | null) =>
    get<{ diff: string }>(
      `/api/git/commit-file-patch?repo=${q(repo)}&hash=${q(hash)}&path=${q(path)}` +
        (oldPath ? `&oldPath=${q(oldPath)}` : ''),
    ),
  /**
   * 任意のリビジョンのファイル内容 (差分のシンタックスハイライト用)。
   * rev はコミット / '' でインデックス / 'worktree' で作業ツリー。
   */
  gitFileContent: (repo: string, rev: string, path: string) =>
    get<{ content: string | null; binary: boolean }>(
      `/api/git/file-content?repo=${q(repo)}&rev=${q(rev)}&path=${q(path)}`,
    ),
  gitShow: (repo: string, hash: string) =>
    get<{ hash: string; author: string; date: string; message: string; patch: string }>(
      `/api/git/show?repo=${q(repo)}&hash=${q(hash)}`,
    ),
  /** oldPath はステージ済みで名前変更されたファイルの変更前パス (リネームとして差分を得る) */
  gitDiff: (repo: string, path?: string, staged = false, untracked = false, oldPath?: string | null) =>
    get<{ diff: string }>(
      `/api/git/diff?repo=${q(repo)}${path ? `&path=${q(path)}` : ''}&staged=${staged}` +
        (untracked ? '&untracked=true' : '') +
        (oldPath ? `&oldPath=${q(oldPath)}` : ''),
    ),
  /** Hunk・行単位の部分ステージ/解除。reverse でステージ解除、cached=false で作業ツリーへ適用 (破棄) */
  gitApplyPatch: (repo: string, patch: string, reverse: boolean, cached = true) =>
    post<{ ok: true }>('/api/git/apply-patch', { repo, patch, reverse, cached }),
  /** 外部差分ツール (設定の diffTools) で比較を開く。tool は設定の id */
  gitDiffTool: (
    tool: string,
    repo: string,
    path: string,
    mode: 'commit' | 'staged' | 'worktree',
    hash?: string,
    oldPath?: string | null,
  ) =>
    post<{ ok: true; command: string; left: string; right: string }>('/api/git/difftool', {
      tool,
      repo,
      path,
      mode,
      hash,
      oldPath,
    }),
  gitStage: (repo: string, paths: string[]) => post<{ ok: true }>('/api/git/stage', { repo, paths }),
  gitUnstage: (repo: string, paths: string[]) =>
    post<{ ok: true }>('/api/git/unstage', { repo, paths }),
  gitDiscard: (repo: string, paths: string[], full = false) =>
    post<{ ok: true }>('/api/git/discard', { repo, paths, full }),
  /**
   * アーカイブ: 対象パス (repo 相対。空ならリポジトリ全体) の HEAD 時点の内容を zip で取得。
   * 作業ツリーの未コミット変更は含まれない
   */
  gitArchive: (repo: string, paths: string[]) =>
    requestFile(`/api/git/archive?repo=${q(repo)}${paths.map((p) => `&path=${q(p)}`).join('')}`),
  /** HEAD 時点のリポジトリ全体を一時フォルダへ展開し、展開先のパスを返す */
  gitExtractArchive: (repo: string) => post<{ path: string }>('/api/git/archive/extract', { repo }),
  /**
   * HEAD 時点のリポジトリを .git ごと一時フォルダへ複製 (git clone --local) し、複製先のパスを返す。
   * originUrl は付け替えた origin の URL (元に origin が無ければ null で、origin は元のパスのまま)
   */
  gitCloneToTemp: (repo: string) =>
    post<{ path: string; branch: string | null; originUrl: string | null }>('/api/git/archive/clone', { repo }),
  gitCommit: (repo: string, message: string, amend = false) =>
    post<{ ok: true; commit: string }>('/api/git/commit', { repo, message, amend }),
  /**
   * 現在のブランチのコミットメッセージ全文 (新しい順・重複なし・最大 limit 件)。
   * 先頭が直前のコミット。コミットが無ければ空配列
   */
  gitBranchMessages: (repo: string, limit = 20) =>
    get<{ messages: string[] }>(`/api/git/branch-messages?repo=${q(repo)}&limit=${limit}`),
  /**
   * 直近のコミットメッセージ (再利用候補。新しい順・重複なし・最大 20 件)。
   * repo を渡すとそのリポジトリの履歴のみ、省略すると全リポジトリ分
   */
  gitCommitMessages: (repo?: string) =>
    get<{ messages: string[] }>(`/api/git/commit-messages${repo ? `?repo=${q(repo)}` : ''}`),
  /** コミット成功時にメッセージを履歴へ記録 (リポジトリ単位) */
  gitAddCommitMessage: (message: string, repo: string) =>
    post<{ ok: true }>('/api/git/commit-messages', { message, repo }),
  /** 除外パターンを .git/info/exclude に追加 (既にあれば added:false) */
  gitExclude: (repo: string, pattern: string) =>
    post<{ ok: true; added: boolean }>('/api/git/exclude', { repo, pattern }),
  gitPush: (repo: string) => post<{ ok: true }>('/api/git/push', { repo }),
  gitPull: (repo: string) => post<{ ok: true }>('/api/git/pull', { repo }),
  gitFetch: (repo: string) => post<{ ok: true }>('/api/git/fetch', { repo }),
  gitBranches: (repo: string) =>
    get<{ current: string; defaultBranch: string | null; branches: GitBranch[] }>(
      `/api/git/branches?repo=${q(repo)}`,
    ),
  gitBranch: (repo: string, action: 'create' | 'checkout' | 'delete', name: string) =>
    post<{ ok: true }>('/api/git/branch', { repo, action, name }),
  gitMerge: (repo: string, branch: string) => post<{ ok: true }>('/api/git/merge', { repo, branch }),
  gitStash: (repo: string, action: 'save' | 'pop' | 'list') =>
    post<{ ok: true; list?: unknown[] }>('/api/git/stash', { repo, action }),
  gitInit: (
    path: string,
    opts: { defaultBranch?: string; userName?: string; userEmail?: string } = {},
  ) => post<{ ok: true }>('/api/git/init', { path, ...opts }),
  /** git init ダイアログの初期値: 親の設定と、登録済みのリポジトリで使っているユーザ名 / メールアドレス */
  gitInitOptions: (path: string, repos: string[]) =>
    post<{
      parent: { name: string; email: string; defaultBranch: string };
      candidates: { name: string; email: string; repo: string }[];
    }>('/api/git/init-options', { path, repos }),
  /** git コマンド実行: 非 0 終了でも HTTP 200 で ok:false が返る */
  // --- リポジトリ単位の認証設定 (鍵のパス等の参照のみ保存。秘密情報は保持しない) ---
  gitAuthGet: (repo: string) =>
    get<{
      auth: { sshKey: string; credentialHelper: string };
      /** ワークツリーのとき、設定を共有するメインのワークツリーのパス */
      sharedWith: string | null;
      sshKeys: string[];
      remotes: { name: string; url: string }[];
    }>(`/api/git/auth?repo=${q(repo)}`),
  gitAuthSet: (repo: string, sshKey: string, credentialHelper: string) =>
    post<{ ok: true; auth: { sshKey: string; credentialHelper: string } }>('/api/git/auth', {
      repo,
      sshKey,
      credentialHelper,
    }),
  gitAuthTest: (repo: string, remote: string) =>
    post<{ ok: boolean; command: string; output: string }>('/api/git/auth/test', { repo, remote }),

  // --- リモートの設定 (同期ダイアログの「リモート」タブ) ---
  gitRemotes: (repo: string) => get<{ remotes: GitRemote[] }>(`/api/git/remotes?repo=${q(repo)}`),
  /** pushUrl は空欄で fetch と同じ URL に戻す。update で newName を変えると rename する */
  gitRemote: (
    repo: string,
    body:
      | { action: 'add'; name: string; url: string; pushUrl?: string }
      | { action: 'update'; name: string; newName: string; url: string; pushUrl?: string }
      | { action: 'remove'; name: string },
  ) => post<{ ok: true }>('/api/git/remote', { repo, ...body }),

  /**
   * needsSignIn: HTTPS の認証で失敗した (interactive:true で再実行すると GCM のサインイン画面を出せる)。
   * interactive: GCM のサインイン画面を許可して実行する (ユーザーが再試行を選んだときのみ)
   */
  gitExec: (repo: string, args: string[], opts: { interactive?: boolean } = {}) =>
    post<{ ok: boolean; code: number; command: string; output: string; needsSignIn?: boolean }>(
      '/api/git/exec',
      { repo, args, ...(opts.interactive ? { interactive: true } : {}) },
    ),
  /** interactive: GCM のサインイン画面を許可する (新しいリポジトリは資格情報が未保存のことが多いため常に true) */
  gitClone: (body: {
    url: string;
    dir: string;
    branch?: string;
    depth?: number;
    recursive?: boolean;
    interactive?: boolean;
  }) =>
    post<{ ok: true; id: string }>('/api/git/clone', body),

  // --- git: 競合解消 (002.md §2) ---
  gitMergeState: (repo: string) => get<MergeState>(`/api/git/merge-state?repo=${q(repo)}`),
  /** git が用意した次回コミットのメッセージ (MERGE_MSG)。無ければ空文字 */
  gitMergeMsg: (repo: string) => get<{ message: string }>(`/api/git/merge-msg?repo=${q(repo)}`),
  gitConflicts: (repo: string, dir?: string) =>
    get<{ files: ConflictFile[] }>(`/api/git/conflicts?repo=${q(repo)}${dir ? `&dir=${q(dir)}` : ''}`),
  gitConflictVersions: (repo: string, path: string) =>
    get<ConflictVersions>(`/api/git/conflict/versions?repo=${q(repo)}&path=${q(path)}`),
  gitConflictSides: (repo: string, theirs?: string) =>
    get<ConflictSides>(`/api/git/conflict/sides?repo=${q(repo)}${theirs ? `&theirs=${q(theirs)}` : ''}`),
  gitConflictLog: (repo: string, path: string, theirs?: string) =>
    get<ConflictLog>(
      `/api/git/conflict/log?repo=${q(repo)}&path=${q(path)}${theirs ? `&theirs=${q(theirs)}` : ''}`,
    ),
  gitConflictResolve: (repo: string, path: string, content: string) =>
    post<{ ok: true }>('/api/git/conflict/resolve', { repo, path, content }),
  gitConflictTake: (repo: string, paths: string[], side: 'ours' | 'theirs') =>
    post<{ ok: true }>('/api/git/conflict/take', { repo, paths, side }),
  gitMergeContinue: (repo: string) => post<{ ok: true }>('/api/git/merge/continue', { repo }),
  gitMergeAbort: (repo: string) => post<{ ok: true }>('/api/git/merge/abort', { repo }),

  // --- git: リベース (アプリ起点。バックアップ + セッションによる全画面ロック) ---
  gitRebaseSession: (repo: string) =>
    get<{ session: RebaseSession | null; mergeState: MergeState }>(
      `/api/git/rebase/session?repo=${q(repo)}`,
    ),
  gitRebaseStart: (repo: string, onto: string, deleteBackupOnSuccess: boolean, backupBranch: string) =>
    post<RebaseActionResult>('/api/git/rebase/start', { repo, onto, deleteBackupOnSuccess, backupBranch }),
  gitRebaseContinue: (repo: string) => post<RebaseActionResult>('/api/git/rebase/continue', { repo }),
  gitRebaseAbort: (repo: string) => post<RebaseActionResult>('/api/git/rebase/abort', { repo }),
  gitRebaseSessionClear: (repo: string) => post<{ ok: true }>('/api/git/rebase/session/clear', { repo }),
  /** pattern はバックアップ判定の正規表現 (lib/backupBranch.ts の backupBranchRegex の source) */
  gitRebaseBackups: (repo: string, pattern: string) =>
    get<{ backups: RebaseBackup[] }>(`/api/git/rebase/backups?repo=${q(repo)}&pattern=${q(pattern)}`),
  gitRebaseBackupDelete: (repo: string, name: string, pattern: string) =>
    post<{ ok: true; output: string }>('/api/git/rebase/backups/delete', { repo, name, pattern }),

  // --- git: グラフ上のコミット操作 (002.md §5.5) ---
  gitCheckoutCommit: (repo: string, hash: string) =>
    post<{ ok: true }>('/api/git/checkout-commit', { repo, hash }),
  gitReset: (repo: string, hash: string, mode: 'soft' | 'mixed' | 'hard') =>
    post<{ ok: true }>('/api/git/reset', { repo, hash, mode }),
  /** 「直前のコミットを取り消す」用: HEAD のコミット・戻り先・HEAD を含むリモート追跡ブランチ */
  gitUndoCommitInfo: (repo: string) =>
    get<{
      branch: string | null;
      head: {
        hash: string;
        shortHash: string;
        subject: string;
        message: string;
        author: string;
        date: string;
        parentCount: number;
      } | null;
      parent: { hash: string; shortHash: string; subject: string } | null;
      remotes: string[];
    }>(`/api/git/undo-commit-info?repo=${q(repo)}`),
  gitCherryPick: (repo: string, hash: string) => post<{ ok: true }>('/api/git/cherry-pick', { repo, hash }),
  gitTag: (repo: string, name: string, hash: string) =>
    post<{ ok: true }>('/api/git/tag', { repo, name, hash }),

  // --- os 連携 (002.md §4) ---
  osPlatform: () => get<{ platform: string }>('/api/os/platform'),
  osOpenFileManager: (path: string) => post<{ ok: true }>('/api/os/open-in-file-manager', { path }),
  osOpenTerminal: (path: string) => post<{ ok: true }>('/api/os/open-in-terminal', { path }),
  osRunTool: (tool: string, paths: string[]) => post<{ ok: true }>('/api/os/run-tool', { tool, paths }),

  // --- クイックアクセス (002.md §7) ---
  quickaccessList: () => get<{ favorites: Favorite[] }>('/api/quickaccess'),
  quickaccessAdd: (path: string, label?: string) =>
    post<{ ok: true; added: boolean; favorites: Favorite[] }>('/api/quickaccess', { path, label }),
  quickaccessRemove: (path: string) =>
    del<{ ok: true; removed: boolean; favorites: Favorite[] }>('/api/quickaccess', { path }),
  quickaccessReorder: (paths: string[]) =>
    post<{ ok: true; favorites: Favorite[] }>('/api/quickaccess/reorder', { paths }),

  // --- コードレビュー (レビュータブ) ---
  reviewList: (repo: string) => get<{ reviews: Review[] }>(`/api/review/list?repo=${q(repo)}`),
  /** headType / baseType = 'commit' では headBranch / baseBranch にコミットのハッシュ (短縮形可) を渡す */
  reviewCreate: (body: {
    repo: string;
    title: string;
    baseBranch: string;
    headBranch: string;
    headType: 'branch' | 'commit';
    baseType: 'branch' | 'commit';
    compare: ReviewCompare;
  }) =>
    post<{ review: Review }>('/api/review', body),
  reviewUpdate: (id: number, patch: { title?: string; summary?: string }) =>
    put<{ review: Review }>('/api/review', { id, ...patch }),
  /** 手動のクローズ / 再オープン */
  reviewSetStatus: (id: number, status: 'open' | 'closed') =>
    post<{ review: Review }>('/api/review/status', { id, status }),
  reviewDelete: (id: number) => del<{ ok: true }>('/api/review', { id }),
  reviewDetail: (id: number) => get<ReviewDetail>(`/api/review/detail?id=${id}`),
  /** 未コミットの変更 (作業ツリー vs HEAD) を、レビュー詳細と同じ形で得る */
  reviewWorktree: (repo: string) => get<ReviewDetail>(`/api/review/worktree?repo=${q(repo)}`),
  reviewWorktreeFilePatch: (repo: string, path: string, oldPath?: string | null) =>
    get<{ diff: string }>(
      `/api/review/worktree/file-patch?repo=${q(repo)}&path=${q(path)}${oldPath ? `&oldPath=${q(oldPath)}` : ''}`,
    ),
  /** レビュー内 1 ファイルの unified 差分 (文脈行はサーバ側で広めに取る) */
  reviewFilePatch: (id: number, path: string, oldPath?: string | null) =>
    get<{ diff: string }>(
      `/api/review/file-patch?id=${id}&path=${q(path)}${oldPath ? `&oldPath=${q(oldPath)}` : ''}`,
    ),
  /** 対象ブランチの先端を取り直して固定し直す (差分が変わったファイルのコメントは outdated に) */
  reviewRefresh: (id: number) =>
    post<{ review: Review; outdated: number; changed: string[] }>('/api/review/refresh', { id }),
  reviewAddComment: (body: {
    id: number;
    path: string;
    oldPath: string | null;
    side: 'old' | 'new';
    lineStart: number;
    lineEnd: number;
    body: string;
  }) => post<{ comment: ReviewComment }>('/api/review/comment', body),
  reviewUpdateComment: (id: number, patch: { body?: string; resolved?: boolean; outdated?: boolean }) =>
    put<{ comment: ReviewComment }>('/api/review/comment', { id, ...patch }),
  reviewDeleteComment: (id: number) => del<{ ok: true }>('/api/review/comment', { id }),
  reviewSetViewed: (id: number, path: string, viewed: boolean) =>
    post<{ ok: true }>('/api/review/viewed', { id, path, viewed }),
  /** 未解決コメントの Markdown */
  reviewExport: (id: number) => get<{ markdown: string; count: number }>(`/api/review/export?id=${id}`),

  // --- アプリログ (services/logger.ts) ---
  logQuery: (p: LogQueryParams) => {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(p)) {
      if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
    }
    return get<{ entries: LogEntry[]; hasMore: boolean }>(`/api/log?${params}`);
  },
  logSessions: () => get<{ sessions: LogSessionSummary[] }>('/api/log/sessions'),
  logStats: () => get<{ count: number; retentionDays: number }>('/api/log/stats'),
  logClear: () => del<{ ok: true; deleted: number }>('/api/log', {}),
  /** クライアント側のエラー等をサーバのログへ送る (失敗しても呼び出し側には伝えない) */
  logClient: (level: LogLevel, message: string, event?: string, detail?: Record<string, unknown>) =>
    post<{ ok: true }>('/api/log/client', { level, message, event, detail }).catch(() => ({ ok: true as const })),

  // --- state ---
  getState: () => get<AppState>('/api/state'),
  putState: (partial: Partial<AppState>) => put<{ ok: true }>('/api/state', partial),
  importState: (state: Partial<AppState>) => post<{ ok: true }>('/api/state/import', state),
};
