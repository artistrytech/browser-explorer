import { create } from 'zustand';
import { api } from '../api/client';
import { pushLogView, openLogInNewTab } from './ui';
import { saveGitView, loadGitView } from '../lib/gitViewMemory';
import type { GitStatus, MergeState } from '../types';

export type GitTab = 'changes' | 'log' | 'branches';

/** パス絞り込みログの条件 (002.md §1)。path はリポジトリルート相対 */
export interface LogFilter {
  path: string;
  follow: boolean;
}

/**
 * ファイル一覧オーバーレイ用の Git 状態コード
 * plan §8.1: ✔ Normal / ● Modified / ＋ Staged / ？ Untracked / ⚠ Conflicted / － Ignored
 */
export type OverlayCode = 'normal' | 'modified' | 'staged' | 'untracked' | 'conflicted' | 'ignored';

interface GitStore {
  repoRoot: string | null;
  status: GitStatus | null;
  /**
   * リポジトリ切替中 (別リポジトリへ移動してから最初の status が届くまで)。
   * この間は Git パネルの中身を出さず、切替前後の内容が混ざって見えないようにする
   */
  loading: boolean;
  /** repo 相対ではなく絶対パス → オーバーレイコード */
  overlay: Record<string, OverlayCode>;
  /** マージ/リベース/cherry-pick の進行状態 (002.md §2.2) */
  mergeState: MergeState;
  /** ログのパス絞り込み。null なら全体 (002.md §1) */
  logFilter: LogFilter | null;
  /** ログのコミット指定 (そのコミットと祖先を表示)。パス絞り込みとは排他。null なら指定なし */
  logCommit: string | null;
  /**
   * アプリから git コマンド (切替・名前変更・削除等) を実行するたびに進める番号。
   * ブランチ一覧はこれを契機に、status の取得完了を待たずに取り直す
   */
  refsVersion: number;
  /** refsVersion を進める (git コマンドの実行直後に呼ぶ) */
  notifyRefsChanged: () => void;
  checkRepo: (dirPath: string) => Promise<void>;
  refreshStatus: () => Promise<void>;
  setLogFilter: (f: LogFilter | null) => void;
  setLogCommit: (hash: string | null) => void;
  /**
   * ログをコミット指定で表示する (パス絞り込みは解除)。空文字 / null で指定を解除。
   * replace はブラウザ履歴に積まず差し替える
   */
  showLogAtCommit: (hash: string | null, opts?: { replace?: boolean }) => void;
  /**
   * 「ログを表示」: 絞り込みを設定して「ログ」タブを開く (002.md §1.2)。
   * newTab でブラウザ別タブに開く。replace はブラウザ履歴に積まず差し替える
   * (ログタブの入力欄による自動絞り込みで、打鍵の途中経過を履歴に残さないため)。
   */
  showLogFor: (
    relPath: string,
    isFile: boolean,
    opts?: { newTab?: boolean; replace?: boolean },
  ) => void;
}

function buildOverlay(root: string, status: GitStatus): Record<string, OverlayCode> {
  const overlay: Record<string, OverlayCode> = {};
  const conflicted = new Set(status.conflicted);
  for (const f of status.files) {
    const abs = `${root}/${f.path}`;
    if (conflicted.has(f.path)) {
      overlay[abs] = 'conflicted';
    } else if (f.index === '?' || f.workingDir === '?') {
      overlay[abs] = 'untracked';
    } else if (f.workingDir !== ' ' && f.workingDir !== '') {
      overlay[abs] = 'modified';
    } else {
      overlay[abs] = 'staged';
    }
    // 祖先フォルダにも「変更あり」を伝播
    let dir = abs;
    while (dir.length > root.length) {
      dir = dir.slice(0, dir.lastIndexOf('/'));
      if (dir.length >= root.length && !overlay[dir]) overlay[dir] = 'modified';
    }
  }
  return overlay;
}

const NO_MERGE: MergeState = { inProgress: null, conflicted: [] };

/** dirPath がリポジトリ root 配下か */
function isUnder(dirPath: string, root: string): boolean {
  return dirPath === root || dirPath.startsWith(`${root}/`);
}

/** checkRepo の世代番号。パス移動が連続したとき、古い isRepo 応答で上書きしないための番号 */
let checkSeq = 0;

export const useGit = create<GitStore>((set, get) => ({
  repoRoot: null,
  status: null,
  loading: false,
  overlay: {},
  mergeState: NO_MERGE,
  logFilter: null,
  logCommit: null,
  refsVersion: 0,

  notifyRefsChanged: () => set((s) => ({ refsVersion: s.refsVersion + 1 })),

  checkRepo: async (dirPath) => {
    const seq = ++checkSeq;
    const prevRoot = get().repoRoot;
    // 現在のリポジトリの外へ移動した時点で切替中にする (isRepo の応答を待たず古い内容を隠す)
    if (prevRoot && !isUnder(dirPath, prevRoot)) set({ loading: true });
    const cleared = {
      repoRoot: null,
      status: null,
      loading: false,
      overlay: {},
      mergeState: NO_MERGE,
      logFilter: null,
      logCommit: null,
    };
    try {
      const { isRepo, root } = await api.isRepo(dirPath);
      if (seq !== checkSeq) return; // その後さらに移動した (新しい checkRepo に任せる)
      if (isRepo && root) {
        if (get().repoRoot !== root) {
          // 初回検出 (null → repo) は URL から復元した logFilter / logCommit を保持する
          const keepFilter = get().repoRoot === null;
          set({
            repoRoot: root,
            status: null,
            loading: true,
            overlay: {},
            mergeState: NO_MERGE,
            ...(keepFilter ? {} : { logFilter: null, logCommit: null }),
          });
        } else {
          // 同じリポジトリ内の移動。最初の status がまだ届いていなければ切替中のまま
          set({ repoRoot: root, loading: get().status === null });
        }
        await get().refreshStatus();
      } else {
        set(cleared);
      }
    } catch {
      if (seq === checkSeq) set(cleared);
    }
  },

  refreshStatus: async () => {
    const root = get().repoRoot;
    if (!root) return;
    try {
      const [status, mergeState] = await Promise.all([
        api.gitStatus(root),
        api.gitMergeState(root).catch(() => NO_MERGE),
      ]);
      // 待っている間に別リポジトリへ切り替わっていたら、古いリポジトリの結果は捨てる
      if (get().repoRoot !== root) return;
      set({ status, loading: false, overlay: buildOverlay(root, status), mergeState });
    } catch {
      /* repo が消えた等 */
      if (get().repoRoot === root) set({ loading: false });
    }
  },

  setLogFilter: (logFilter) => set({ logFilter }),
  setLogCommit: (logCommit) => set({ logCommit }),

  showLogAtCommit: (hash, { replace = false } = {}) => {
    const commit = hash?.trim() || null;
    set({ logFilter: null, logCommit: commit });
    pushLogView(null, replace, commit);
  },

  showLogFor: (relPath, isFile, { newTab = false, replace = false } = {}) => {
    const repo = get().repoRoot;
    // リポジトリルート自体 ('') は全体表示 = 絞り込みなし
    const filter = relPath ? { path: relPath, follow: isFile } : null;
    if (newTab) {
      // 別タブで開く: sessionStorage は別タブで開くときに複製されるので、
      // 差分ファイル一覧のフィルタ初期値を一時的に対象パスへ差し替えてから開く
      const prev = repo ? loadGitView(repo)?.filesFilter ?? '' : '';
      if (repo) saveGitView(repo, { filesFilter: relPath });
      openLogInNewTab(filter);
      if (repo) saveGitView(repo, { filesFilter: prev });
      return;
    }
    // 差分ファイル一覧のフィルタ初期値として対象パスを設定 (GitPanel が復元する)
    if (repo) saveGitView(repo, { filesFilter: relPath });
    set({ logFilter: filter, logCommit: null });
    // ブラウザ履歴に追加 (URL に対象の相対パスを含める)
    pushLogView(filter, replace);
  },
}));
