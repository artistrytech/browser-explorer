import { useEffect, useRef, useState } from 'react';
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';
import { api } from '../../api/client';
import { loadGitView, saveGitView, type BranchListTab } from '../../lib/gitViewMemory';
import { backupBranchRegex } from '../../lib/backupBranch';
import { useSettings } from '../../stores/settings';
import {
  loadLogLayout,
  saveLogLayout,
  LOG_LAYOUT_KEY,
  type LogLayoutDir,
} from '../../lib/logLayoutMemory';
import { loadBranchKeep, saveBranchKeep } from '../../lib/branchKeepMemory';
import { saveEnteredChild } from '../../lib/focusMemory';
import { excludeUntracked } from '../../lib/gitExclude';
import { copyText } from '../../lib/clipboard';
import { copyPathItems } from '../../lib/copyPath';
import { fileOpenMenuItems, pruneMenuItems } from '../../lib/openMenu';
import { useContextMenu, MenuItem } from '../../components/ContextMenu';
import { SyncBadge } from '../../components/SyncBadge';
import { useGit, GitTab } from '../../stores/git';
import { useUi, defaultDiffToolIndex } from '../../stores/ui';
import { useExplorer } from '../../stores/explorer';
import { useToast, toastError } from '../../stores/toast';
import { confirmDialog, confirmDialogWithOption } from '../../stores/dialog';
import { useCommitDraft } from '../../stores/commitDraft';
import { WorkingDiff, type FocusFile } from './WorkingDiff';
import { GitGraph } from './GitGraph';
import { LogPathFilter } from './LogPathFilter';
import { openCloneDialog } from './CloneDialog';
import { openGitInitDialog } from './GitInitDialog';
import { runGitCommands } from './GitCommandDialog';
import { GitToolbar, GitMergeBanner } from './GitToolbar';
import { openSyncDialog } from './SyncDialog';
import { openCommitMessagePicker } from './CommitMessageDialog';
import {
  openBackupBranchDialog,
  openCreateBranchDialog,
  openRemoteCheckoutDialog,
  openRenameBranchDialog,
} from './BranchDialog';
import { openRebaseDialog } from './Rebase';
import { openCommitDiff } from './DiffTab';
import { CommitFileDiff, commitFileLabel } from './CommitFileDiff';
import {
  CHANGES_FILE_LIST_MODE_KEY,
  COMMIT_FILE_LIST_MODE_KEY,
  CommitTreeDirName,
  CommitTreeFileName,
  COMMIT_TREE_INDENT,
  dirChangeTotals,
  treeCellStyle,
} from './CommitFileTree';
import {
  buildFileTree,
  filesInTreeOrder,
  filesUnder,
  flattenFileTree,
  loadFileListMode,
  saveFileListMode,
  toggleCollapsed,
  type FileListMode,
  type FileTreeDir,
} from '../../lib/fileTree';
import { baseName } from '../../lib/paths';
import { FileListModeToggle } from '../../components/FileListModeToggle';
import { useRebase } from '../../stores/rebase';
import type { CommitFile, CommitFilesResult, GitBranch, GitFileStatus } from '../../types';
import { openInNewTab, wantsNewTab } from '../../lib/appTabs';
import { openLocation } from '../../lib/openLocation';
import styles from './GitPanel.module.scss';
import { createCssModuleClassNames } from '../../lib/cssModule';

const cx = createCssModuleClassNames(styles);

/** コミット差分ファイルのステータス表示 (A/M/D/T) */
const COMMIT_FILE_STATUS: Record<string, { label: string; cls: string }> = {
  A: { label: '追加', cls: 'st-add' },
  M: { label: '修正', cls: 'st-mod' },
  D: { label: '削除', cls: 'st-del' },
  T: { label: '種別変更', cls: 'st-mod' },
  R: { label: '名前変更', cls: 'st-mod' },
  C: { label: 'コピー', cls: 'st-add' },
};

interface BranchTreeNode {
  key: string;
  label: string;
  branch: GitBranch | null;
  children: BranchTreeNode[];
}

interface MutableBranchTreeNode extends BranchTreeNode {
  childMap: Map<string, MutableBranchTreeNode>;
}

function createBranchTreeNode(key: string, label: string): MutableBranchTreeNode {
  return { key, label, branch: null, children: [], childMap: new Map() };
}

function branchTreeParts(branch: GitBranch): string[] {
  const parts = branch.name.split('/').filter(Boolean);
  return branch.name.startsWith('remotes/') ? parts.slice(1) : parts;
}

function buildBranchTree(branches: GitBranch[], keyPrefix: string): BranchTreeNode[] {
  const root = new Map<string, MutableBranchTreeNode>();

  for (const branch of branches) {
    const parts = branchTreeParts(branch);
    if (parts.length === 0) continue;
    let level = root;
    let node: MutableBranchTreeNode | undefined;
    let key = '';

    parts.forEach((part, index) => {
      key = key ? `${key}/${part}` : part;
      node = level.get(part);
      if (!node) {
        node = createBranchTreeNode(`${keyPrefix}:${key}`, part);
        level.set(part, node);
      }
      if (index === parts.length - 1) node.branch = branch;
      level = node.childMap;
    });
  }

  const finalize = (nodes: Iterable<MutableBranchTreeNode>): BranchTreeNode[] =>
    [...nodes]
      .sort((a, b) => a.label.localeCompare(b.label))
      .map((node) => ({
        key: node.key,
        label: node.label,
        branch: node.branch,
        children: finalize(node.childMap.values()),
      }));

  return finalize(root.values());
}

/** 折りたたみを反映した「画面に見えている行」の並び (キーボード移動の順序) */
function visibleBranchRows(
  trees: BranchTreeNode[][],
  collapsed: Set<string>,
): { node: BranchTreeNode; depth: number }[] {
  const out: { node: BranchTreeNode; depth: number }[] = [];
  const walk = (nodes: BranchTreeNode[], depth: number) => {
    for (const node of nodes) {
      out.push({ node, depth });
      if (!node.branch && !collapsed.has(node.key)) walk(node.children, depth + 1);
    }
  };
  for (const tree of trees) walk(tree, 0);
  return out;
}

/**
 * ブランチ削除の直前に、既定ブランチにマージ済みのローカルブランチ名を取り直す。
 * git branch -d は、削除対象のブランチが追跡先 (追跡先が未設定の場合は HEAD) にマージ済みかを確認する。
 * 既定ブランチにマージ済みでも、この条件を満たさなければ削除を拒否する。
 * そのため、ここで既定ブランチにマージ済みと確認できたブランチは -D で削除する。
 * この場合、削除後も対象ブランチの先端コミットには既定ブランチから到達できる。
 * ブランチ一覧の取得に失敗した場合は空集合を返す。呼び出し元では、強制削除が指定されていないブランチに -d を使う
 */
async function fetchMergedBranchNames(repo: string): Promise<Set<string>> {
  try {
    const r = await api.gitBranches(repo);
    return new Set(r.branches.filter((b) => b.merged).map((b) => b.name));
  } catch {
    return new Set();
  }
}

/** コミットの引数を組み立てる (amend + メッセージ空欄は --no-edit) */
function commitArgs(message: string, amend: boolean): string[] {
  if (amend && !message.trim()) return ['commit', '--amend', '--no-edit'];
  return amend ? ['commit', '--amend', '-m', message] : ['commit', '-m', message];
}

/** その行のファイルが作業ツリーに存在しないか (削除)。存在しないものは「開く」を出さない */
function isDeletedFile(f: GitFileStatus, staged: boolean): boolean {
  return (staged ? f.index : f.workingDir) === 'D';
}

/**
 * ステージ済みで名前変更 (R) されたファイルの変更前パス。それ以外は null。
 * 差分は変更前後の両方を渡さないと「新規追加」に見えるため、ステージ側の差分取得に添える
 */
function stagedOldPath(f: GitFileStatus): string | null {
  return f.index === 'R' ? f.oldPath : null;
}

/** 未追跡ファイル (git 管理外) か */
function isUntrackedFile(f: GitFileStatus): boolean {
  return f.index === '?' || f.workingDir === '?';
}

function statusLabel(f: GitFileStatus, staged: boolean): string {
  const c = staged ? f.index : f.workingDir;
  const map: Record<string, string> = {
    M: '変更', A: '追加', D: '削除', R: '名前変更', C: 'コピー', U: '競合', '?': '未追跡',
  };
  return map[c] ?? c;
}

/** 作業ツリー / ステージの行の文字色クラス (種別ごとに色分け) */
function statusClass(f: GitFileStatus, staged: boolean): string {
  const c = staged ? f.index : f.workingDir;
  const map: Record<string, string> = {
    M: 'wf-mod', T: 'wf-mod', A: 'wf-add', C: 'wf-add', D: 'wf-del', R: 'wf-ren', U: 'wf-conflict', '?': 'wf-untracked',
  };
  return map[c] ?? '';
}

/** tab は最上位タブ (コミット/ログ/ブランチ) から与えられる */
export function GitPanel({ tab }: { tab: GitTab }) {
  const { repoRoot, status, loading, refreshStatus, logFilter, logCommit, refsVersion } = useGit();
  const show = useToast((s) => s.show);
  const [message, setMessage] = useState('');
  const [amend, setAmend] = useState(false);
  const [busy, setBusy] = useState(false);
  // null = 読み込み中 (リポジトリ切替直後に前のリポジトリの一覧を見せないため)
  const [branches, setBranches] = useState<GitBranch[] | null>(null);
  // リポジトリ切替のたびに増やす世代番号。切替前に開始した取得の応答で、ブランチ一覧を上書きしないために使う
  const branchesGen = useRef(0);
  /**
   * ブランチ一覧を取得中か。取得中に再取得を要求された場合は、最後に要求されたリポジトリのルートパスを
   * branchesPending に保持し、取得完了後にそのパスで 1 回だけ再取得する
   */
  const branchesInFlight = useRef(false);
  const branchesPending = useRef<string | null>(null);
  /**
   * ブランチ一覧の取得。git 操作の直後は、status の更新や .git の監視をきっかけに取得要求が続く。
   * 要求ごとに取得して古い応答を破棄すると、要求が続く間は一覧が更新されない。
   * そこで、進行中の取得が完了したらその結果を一覧に反映し、その間に届いた要求は完了後の 1 回の再取得にまとめる
   */
  const loadBranches = (root: string) => {
    if (branchesInFlight.current) {
      branchesPending.current = root;
      return;
    }
    branchesInFlight.current = true;
    const gen = branchesGen.current;
    api
      .gitBranches(root)
      .then((r) => {
        if (gen === branchesGen.current) setBranches(r.branches);
      })
      .catch((e) => {
        if (gen === branchesGen.current) toastError(e);
      })
      .finally(() => {
        // リポジトリ切替時に取得状態を初期化しているため、切替前に開始した取得の完了処理は省略する
        if (gen !== branchesGen.current) return;
        branchesInFlight.current = false;
        const next = branchesPending.current;
        branchesPending.current = null;
        if (next) loadBranches(next);
      });
  };
  const [collapsedBranchGroups, setCollapsedBranchGroups] = useState<Set<string>>(new Set());
  /** ローカルブランチの一括削除モード。ON の間はブランチの他操作を止める */
  const [bulkMode, setBulkMode] = useState(false);
  /** 一括削除の対象ブランチ名 (チェック済み) */
  const [bulkTargets, setBulkTargets] = useState<Set<string>>(new Set());
  /** 強制削除 (-D) するブランチ名 */
  const [bulkForce, setBulkForce] = useState<Set<string>>(new Set());
  /** 一括削除の対象から常に外すブランチ名 (localStorage にリポジトリ単位で保持) */
  const [keepBranches, setKeepBranches] = useState<Set<string>>(new Set());
  /** ブランチ一覧の選択 (フォーカス) 行。BranchTreeNode.key。sessionStorage に保持 */
  const [selectedBranchKey, setSelectedBranchKeyState] = useState<string | null>(null);
  /** ブランチ一覧の内部タブ (ローカル / リモート / バックアップ)。sessionStorage に保持 */
  const [branchListTab, setBranchListTabState] = useState<BranchListTab>('local');
  /** バックアップとみなすローカルブランチの名前パターン (設定) */
  const backupPattern = useSettings((s) => s.settings.backupBranchPattern);
  const branchListRef = useRef<HTMLDivElement>(null);
  const commitMessageRef = useRef<HTMLTextAreaElement>(null);
  /** コミットタブ 変更一覧の選択 (フォーカス)。キーは `S:`(ステージ側)/`W:`(作業ツリー側)+path */
  const [selKeys, setSelKeys] = useState<Set<string>>(new Set());
  /** Shift 範囲選択の起点 */
  const [anchorKey, setAnchorKey] = useState<string | null>(null);
  const [commitDetail, setCommitDetail] = useState<CommitFilesResult | null>(null);
  const [branchLogFocus, setBranchLogFocus] = useState<{ branchName: string; hash: string } | null>(null);
  /** 差分ファイル一覧のフィルタ (パス部分一致)。sessionStorage に保持 */
  const [fileFilter, setFileFilter] = useState('');
  /** 差分ファイル一覧のフォーカス行 (マーキングのみ。履歴には積まず sessionStorage に保持) */
  const [focusedFile, setFocusedFileState] = useState<string | null>(null);
  const setFocusedFile = (p: string | null) => {
    setFocusedFileState(p);
    if (repoRoot) saveGitView(repoRoot, { focusedFile: p });
  };
  /** 差分ファイル一覧の表示形式 (一覧 / ツリー。localStorage に保持し、コミット詳細ダイアログと共通) */
  const [fileListMode, setFileListModeState] = useState<FileListMode>(() =>
    loadFileListMode(COMMIT_FILE_LIST_MODE_KEY),
  );
  const changeFileListMode = (mode: FileListMode) => {
    setFileListModeState(mode);
    saveFileListMode(COMMIT_FILE_LIST_MODE_KEY, mode);
  };
  /** コミットタブの変更一覧の表示形式 (一覧 / ツリー。localStorage に保持) */
  const [changesListMode, setChangesListModeState] = useState<FileListMode>(() =>
    loadFileListMode(CHANGES_FILE_LIST_MODE_KEY),
  );
  const changeChangesListMode = (mode: FileListMode) => {
    setChangesListModeState(mode);
    saveFileListMode(CHANGES_FILE_LIST_MODE_KEY, mode);
  };
  /** コミットタブのツリー表示で折り畳んだフォルダ。キーは `S:`(ステージ側)/`W:`(作業ツリー側)+フォルダのパス */
  const [collapsedChangeDirs, setCollapsedChangeDirs] = useState<ReadonlySet<string>>(new Set());
  /** ツリー表示で折り畳んだフォルダ (選択中のコミットの間だけ。sessionStorage に保持) */
  const [collapsedFileDirs, setCollapsedFileDirsState] = useState<ReadonlySet<string>>(new Set());
  const setCollapsedFileDirs = (next: ReadonlySet<string>) => {
    setCollapsedFileDirsState(next);
    if (repoRoot) saveGitView(repoRoot, { collapsedFileDirs: [...next] });
  };
  /** ログタブの分割レイアウト。方向は再描画が要るので state、サイズはドラッグ中に頻繁に変わるので ref */
  const [initialLogLayout] = useState(loadLogLayout);
  const [logDir, setLogDir] = useState<LogLayoutDir>(initialLogLayout.dir);
  const logSizes = useRef(initialLogLayout.sizes);
  const openMenu = useContextMenu((s) => s.open);
  /** 差分表示に使う外部ツール (config.jsonc の diffTools。index が識別子) */
  const diffTools = useUi((s) => s.diffTools);
  /** コンテキストメニューの表示設定 (ファイルタブと同じ id で「開く」項目を間引く) */
  const menuConfig = useUi((s) => s.menuConfig);
  /** 既定の差分ツール (config の default: true)。未設定ならアプリ内の 2 ペイン差分 */
  const defaultTool = defaultDiffToolIndex(diffTools);

  const explorerPath = useExplorer((s) => s.path);

  const setSelectedBranchKey = (key: string | null) => {
    setSelectedBranchKeyState(key);
    if (repoRoot) saveGitView(repoRoot, { selectedBranchKey: key });
  };

  /** ドラッグ確定時にだけ localStorage へ書き出す (ドラッグ中は ref の更新のみ) */
  const persistLogLayout = () => saveLogLayout({ dir: logDir, sizes: logSizes.current });

  // 別タブでレイアウトを変えたら、こちらのタブにも反映する (localStorage の storage イベント)
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key !== null && e.key !== LOG_LAYOUT_KEY) return; // key=null は clear()
      const layout = loadLogLayout();
      logSizes.current = layout.sizes;
      setLogDir(layout.dir);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  const changeLogDir = (dir: LogLayoutDir) => {
    setLogDir(dir);
    saveLogLayout({ dir, sizes: logSizes.current });
  };

  /** コミット選択: 詳細を取得しつつ sessionStorage に保持 (タブ復帰時に復元) */
  const selectCommit = (hash: string) => {
    if (!repoRoot) return;
    // コミットが変われば以前のフォーカス・フォルダの折り畳みは無効
    saveGitView(repoRoot, { hash, focusedFile: null, collapsedFileDirs: [] });
    setFocusedFileState(null);
    setCollapsedFileDirsState(new Set());
    api.gitCommitFiles(repoRoot, hash).then(setCommitDetail).catch(toastError);
  };

  // タブ復帰/リポジトリ切替時: 保存済みの選択コミット・ファイルフィルタ・フォーカス行を復元
  useEffect(() => {
    setCommitDetail(null);
    setFocusedFileState(null);
    if (!repoRoot) return;
    const saved = loadGitView(repoRoot);
    setFileFilter(saved?.filesFilter ?? '');
    setFocusedFileState(saved?.focusedFile ?? null);
    setCollapsedFileDirsState(new Set(saved?.collapsedFileDirs ?? []));
    setCollapsedBranchGroups(new Set(saved?.collapsedBranchGroups ?? []));
    setSelectedBranchKeyState(saved?.selectedBranchKey ?? null);
    setBranchListTabState(saved?.branchListTab ?? 'local');
    if (saved?.hash) {
      api.gitCommitFiles(repoRoot, saved.hash).then(setCommitDetail).catch(() => {
        saveGitView(repoRoot, { hash: null, focusedFile: null }); // 消えたコミット (reset 等) は破棄
      });
    }
  }, [repoRoot]);

  // ログの絞り込み対象が変わったら、フィルタの初期値をそのパスにする (解除時は空欄)
  const prevLogFilterRef = useRef(logFilter);
  useEffect(() => {
    if (prevLogFilterRef.current === logFilter) return; // マウント直後は sessionStorage の復元を優先
    prevLogFilterRef.current = logFilter;
    const v = logFilter?.path ?? '';
    setFileFilter(v);
    if (repoRoot) saveGitView(repoRoot, { filesFilter: v });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [logFilter]);

  const changeFileFilter = (v: string) => {
    setFileFilter(v);
    if (repoRoot) saveGitView(repoRoot, { filesFilter: v });
  };

  /** コミット欄 (入力欄・amend・ボタン) のどこかにフォーカスがあるか */
  const [commitFocused, setCommitFocused] = useState(false);
  // タブ/リポジトリ切替でコミット欄が作り直されると blur が届かないので戻しておく
  useEffect(() => setCommitFocused(false), [tab, repoRoot]);

  /**
   * コミット欄を全体表示するか。メッセージが空でフォーカスも無ければ入力欄より下 (amend・ボタン) を畳む。
   * amend 中はメッセージ空欄でも (--no-edit で) コミットできるので、チェックを外せるよう全体表示のまま
   */
  const commitExpanded = message.length > 0 || commitFocused || amend;

  useEffect(() => {
    const el = commitMessageRef.current;
    if (!el) return;
    el.style.height = 'auto';
    // border-box なので枠線分を足す (足りないと max-height 未満でもスクロールバーが出る)
    el.style.height = `${el.scrollHeight + el.offsetHeight - el.clientHeight}px`;
  }, [message, tab, commitExpanded]);

  // 外部から積まれた下書き (cherry-pick --no-commit 後の MERGE_MSG など) を入力欄へ載せる
  const commitDraft = useCommitDraft((s) => s.draft);
  useEffect(() => {
    if (commitDraft === null) return;
    setMessage(commitDraft);
    useCommitDraft.getState().clear();
  }, [commitDraft]);

  // 入力欄へのフォーカスの要求 (コマンドパレットの「コミット」)。
  // 変更一覧の読み込み前は入力欄がまだ無いので、できるまで要求を残しておく
  const commitFocusRequested = useCommitDraft((s) => s.focusRequested);
  useEffect(() => {
    if (!commitFocusRequested || tab !== 'changes') return;
    const el = commitMessageRef.current;
    if (!el) return;
    useCommitDraft.getState().clearFocusRequest();
    el.focus();
    // 既にフォーカスがあると focus イベントが来ないので、全体表示は明示的に切り替える
    // (開発時の StrictMode では上のリセットが続けてもう一度走る)
    setCommitFocused(true);
  }, [commitFocusRequested, tab, status]);

  // 一括削除モードは「ブランチ」タブ専用。他タブへ移ったりリポジトリが変わったらキャンセル扱い
  useEffect(() => {
    if (tab !== 'branches') {
      setBulkMode(false);
      setBulkTargets(new Set());
      setBulkForce(new Set());
    }
  }, [tab]);

  // リポジトリ切替時の初期化。取得中の古いリポジトリの応答を無効化するため世代番号も進める。
  // 下の一覧取得より先に置く: マウント時 (レビュー等の別ビューから戻ったとき) は両方が同時に走るので、
  // 逆順だと取得直後に世代が進んで応答が捨てられ「読み込み中…」のまま止まる
  useEffect(() => {
    setBulkMode(false);
    setBulkTargets(new Set());
    setBulkForce(new Set());
    setKeepBranches(repoRoot ? loadBranchKeep(repoRoot) : new Set());
    setBranches(null);
    branchesGen.current++;
    branchesInFlight.current = false;
    branchesPending.current = null;
  }, [repoRoot]);

  // アプリ外でのチェックアウト等で status が更新されたときに加え、
  // アプリ内での git 操作の直後に refsVersion が進んだときにも、ブランチ一覧を再取得する
  useEffect(() => {
    if (repoRoot && tab === 'branches' && !loading) loadBranches(repoRoot);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [repoRoot, tab, status, loading, refsVersion]);

  // キーボードで選択を動かしたとき、その行が隠れていればスクロールして見せる
  useEffect(() => {
    if (tab !== 'branches' || !selectedBranchKey) return;
    branchListRef.current
      ?.querySelector(`[data-branch-key="${CSS.escape(selectedBranchKey)}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [selectedBranchKey, tab]);

  if (!repoRoot) {
    return (
      <div className={cx("git-panel")}>
        <div className={cx("empty-hint")}>
          <p>このフォルダは Git リポジトリではありません。</p>
          <button
            className={cx("btn")}
            onClick={() => openGitInitDialog(explorerPath)}
          >
            git init…
          </button>{' '}
          <button className={cx("btn")} onClick={() => openCloneDialog(explorerPath)}>
            Git Clone…
          </button>
        </div>
      </div>
    );
  }

  const run = async (fn: () => Promise<unknown>, successMsg?: string) => {
    setBusy(true);
    try {
      await fn();
      if (successMsg) show('success', successMsg);
      await refreshStatus();
    } catch (e) {
      toastError(e);
    } finally {
      setBusy(false);
    }
  };

  const staged = (status?.files ?? []).filter((f) => f.index !== ' ' && f.index !== '?' && f.index !== '');
  const unstaged = (status?.files ?? []).filter(
    (f) => (f.workingDir !== ' ' && f.workingDir !== '') || f.index === '?',
  );

  // ツリー表示の行 (折り畳んだフォルダの中身は含めない)。一覧表示では null
  const changeTree = (files: GitFileStatus[], side: 'S' | 'W') => {
    if (changesListMode !== 'tree') return null;
    const collapsed = new Set(
      [...collapsedChangeDirs].flatMap((k) => (k.startsWith(`${side}:`) ? [k.slice(2)] : [])),
    );
    return flattenFileTree(buildFileTree(files), collapsed);
  };
  const stagedTree = changeTree(staged, 'S');
  const unstagedTree = changeTree(unstaged, 'W');
  /** 表示の並び (ツリー表示ではフォルダ → ファイルの順。折り畳んだフォルダの中も含め、選択は保つ) */
  const shownChangeFiles = (files: GitFileStatus[]) =>
    changesListMode === 'tree' ? filesInTreeOrder(buildFileTree(files)) : files;

  // 変更一覧の表示順 (ステージ済み → 変更)。範囲選択・選択操作はこの並びを基準にする
  const orderedRows = [
    ...shownChangeFiles(staged).map((f) => ({ key: `S:${f.path}`, side: true as const, f })),
    ...shownChangeFiles(unstaged).map((f) => ({ key: `W:${f.path}`, side: false as const, f })),
  ];

  /** 行クリック: 単一選択 / Ctrl でトグル / Shift で範囲選択 */
  const rowClick = (e: React.MouseEvent, key: string) => {
    if (e.shiftKey && anchorKey) {
      const a = orderedRows.findIndex((r) => r.key === anchorKey);
      const b = orderedRows.findIndex((r) => r.key === key);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        setSelKeys(new Set(orderedRows.slice(lo, hi + 1).map((r) => r.key)));
        return;
      }
    }
    if (e.ctrlKey || e.metaKey) {
      setSelKeys((prev) => {
        const next = new Set(prev);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
      });
    } else {
      setSelKeys(new Set([key]));
    }
    setAnchorKey(key);
  };

  const selectSingle = (key: string) => {
    setSelKeys(new Set([key]));
    setAnchorKey(key);
  };

  /** 右クリック時のフォーカス: 未選択の行なら単一選択にし、選択済み (複数選択中も含む) なら維持 */
  const focusForMenu = (key: string) => {
    if (selKeys.has(key)) return;
    setSelKeys(new Set([key]));
    setAnchorKey(key);
  };

  const selectedStaged = orderedRows.filter((r) => r.side && selKeys.has(r.key)).map((r) => r.f.path);
  const selectedUnstaged = orderedRows.filter((r) => !r.side && selKeys.has(r.key)).map((r) => r.f.path);

  // フォーカス中ファイルの差分 (WorkingDiff 用)。消えた行のキーは自然に除外される
  const focusFiles: FocusFile[] = orderedRows
    .filter((r) => selKeys.has(r.key))
    .map((r) => ({
      path: r.f.path,
      side: r.side ? 'staged' : 'unstaged',
      oldPath: r.side ? stagedOldPath(r.f) : null,
      untracked: !r.side && (r.f.index === '?' || r.f.workingDir === '?'),
    }));

  // コミット実行可否 (メッセージ or amend があり、ステージ済みがある or amend)
  const canCommit = !busy && (!!message.trim() || amend) && (staged.length > 0 || amend);

  // Commit All 実行可否 (未ステージ・未追跡もまとめてステージするので、変更が 1 件でもあればよい)
  const canCommitAll =
    !busy && (!!message.trim() || amend) && (staged.length > 0 || unstaged.length > 0 || amend);

  /**
   * コミット結果の後始末。成功したらメッセージを履歴に保存し入力を初期化する。
   * amend でメッセージ空欄のときは --no-edit なので履歴保存はしない。
   */
  const afterCommit = (ok: boolean, msg: string) => {
    if (!ok) return;
    if (msg) void api.gitAddCommitMessage(msg, repoRoot).catch(() => {}); // 履歴保存 (失敗は無視)
    setMessage('');
    setAmend(false);
  };

  /** ステージ済みの変更をコミットする */
  const doCommit = () => {
    if (!canCommit) return;
    const msg = message.trim();
    void runGitCommands(repoRoot, [commitArgs(message, amend)], 'Commit').then((ok) =>
      afterCommit(ok, msg),
    );
  };

  /**
   * 未追跡を含むすべての変更を git add -A でステージしてからコミットする。
   * 影響範囲が大きいので、実行前に確認ダイアログを出す。
   */
  const doCommitAll = () => {
    if (!canCommitAll) return;
    const msg = message.trim();
    const untrackedCount = unstaged.filter(isUntrackedFile).length;
    void confirmDialog(
      'Commit All',
      '未追跡ファイルを含む、すべての変更をステージしてコミットします。\n' +
        `(ステージ済み ${staged.length} 件 / 未ステージ ${unstaged.length} 件` +
        `${untrackedCount > 0 ? ` (うち未追跡 ${untrackedCount} 件)` : ''})\n` +
        'よろしいですか?',
    ).then((ok) => {
      if (!ok) return;
      void runGitCommands(repoRoot, [['add', '-A'], commitArgs(message, amend)], 'Commit All').then(
        (done) => afterCommit(done, msg),
      );
    });
  };

  /**
   * Ctrl+Enter (mac は ⌘+Enter) のコミット。
   * ステージ済みが 1 件も無いときは Commit では何も起きないので Commit All に振る
   * (確認ダイアログは doCommitAll 側で出る)。
   * amend はステージ無しでも「直前のコミットのメッセージ修正」として成立するので Commit のまま。
   */
  const commitByShortcut = () => {
    if (staged.length === 0 && !amend) doCommitAll();
    else doCommit();
  };

  /** 過去のコミットメッセージから選んで入力欄に設定する */
  const pickCommitMessage = () => {
    void openCommitMessagePicker(repoRoot).then((m) => {
      if (m !== null) setMessage(m);
    });
  };

  /** 現在のリポジトリの直前のコミット (HEAD) のメッセージを入力欄に設定する */
  const applyLastCommitMessage = async () => {
    try {
      const [last] = (await api.gitBranchMessages(repoRoot, 1)).messages;
      if (!last) {
        show('info', 'コミットがまだありません');
        return;
      }
      setMessage(last);
    } catch (e) {
      toastError(e);
    }
  };

  // 差分ファイル一覧: パス部分一致フィルタ → 表示上限 (config.json の commitFilesLimit)
  const filterText = fileFilter.trim().toLowerCase();
  const matchedFiles = commitDetail
    ? filterText
      ? // 名前変更は変更前のパスでも引っかかるようにする
        commitDetail.files.filter((f) => commitFileLabel(f).toLowerCase().includes(filterText))
      : commitDetail.files
    : [];
  const filesLimit = commitDetail?.limit ?? 100;
  const shownFiles = matchedFiles.slice(0, filesLimit);
  /** ツリー表示の行 (折り畳んだフォルダの中身は含めない)。一覧表示では null */
  const fileTreeRows =
    fileListMode === 'tree' ? flattenFileTree(buildFileTree(shownFiles), collapsedFileDirs) : null;

  /**
   * 外部差分ツールで開くメニュー項目 (設定の diffTools)。
   * 送るのはツールの id と比較対象だけで、コマンドはサーバ側の設定からのみ解決される。
   */
  const diffToolItems = (
    filePath: string,
    mode: 'commit' | 'staged' | 'worktree',
    hash?: string,
    oldPath?: string | null,
  ): MenuItem[] =>
    diffTools.map((t) => ({
      label: t.label,
      action: () => void api.gitDiffTool(t.id, repoRoot, filePath, mode, hash, oldPath).catch(toastError),
    }));

  /** ダブルクリック時の差分表示: 既定ツールがあればそれ、無ければアプリ内の 2 ペイン差分 */
  const openDefaultCommitDiff = (f: CommitFile, detail: CommitFilesResult) => {
    if (defaultTool >= 0) {
      void api
        .gitDiffTool(diffTools[defaultTool].id, repoRoot, f.path, 'commit', detail.hash, f.oldPath)
        .catch(toastError);
      return;
    }
    openCommitDiff({
      repo: repoRoot,
      hash: detail.hash,
      path: f.path,
      oldPath: f.oldPath,
      subject: detail.message.split('\n')[0],
    });
  };

  const openDefaultWorkingDiff = (f: GitFileStatus, stagedSide: boolean) => {
    if (defaultTool >= 0) {
      const mode = stagedSide ? 'staged' : 'worktree';
      void api
        .gitDiffTool(diffTools[defaultTool].id, repoRoot, f.path, mode, undefined, stagedSide ? stagedOldPath(f) : null)
        .catch(toastError);
      return;
    }
    // 既定の外部ツールが無ければアプリ内差分 (フォーカス) にフォールバック
    selectSingle(`${stagedSide ? 'S' : 'W'}:${f.path}`);
  };

  const currentBranch = status?.branch ?? null;
  const isRemoteBranch = (b: GitBranch) => b.name.startsWith('remotes/');
  const isRemoteHead = (b: GitBranch) => /^remotes\/[^/]+\/HEAD$/.test(b.name);

  /**
   * 他のワークツリーでチェックアウト中のブランチを開く。
   * git はこのワークツリーでの切替を拒否するので、代わりにそのワークツリーをブランチタブのまま開く
   */
  const openBranchWorktree = (b: GitBranch, newTab = false) => {
    if (!b.worktree) return;
    openLocation(b.worktree, { keepView: true, newTab });
  };

  /**
   * ブランチをチェックアウトしている他のワークツリーを削除する (git worktree remove)。
   * 既定では未コミットの変更や未追跡ファイルがあると git が拒否するので、
   * ダイアログの「強制削除」で --force を付けられるようにする。ブランチ自体は残る
   */
  const removeBranchWorktree = (b: GitBranch) => {
    const worktree = b.worktree;
    if (!worktree || b.worktreeMain) return;
    void confirmDialogWithOption(
      'ワークツリー削除',
      `${b.name} をチェックアウトしているワークツリーを削除しますか?\n${worktree}\n\n` +
        'フォルダごと削除します。ブランチは残ります。',
      '強制削除 (--force): 未コミットの変更や未追跡ファイルがあっても削除する',
      { danger: true },
    ).then(({ ok, checked }) => {
      if (!ok) return;
      void runGitCommands(
        repoRoot,
        [['worktree', 'remove', ...(checked ? ['--force'] : []), worktree]],
        'ワークツリー削除',
      );
    });
  };

  /** ローカルブランチへの切替。作業ツリーに影響する操作なので確認を挟む */
  const checkoutBranch = (b: GitBranch) => {
    if (b.current || isRemoteBranch(b)) return;
    const worktree = b.worktree;
    if (worktree) {
      void confirmDialog(
        'ブランチ切替',
        `${b.name} は他のワークツリー (${worktree}) でチェックアウト中のため、ここでは切り替えられません。\nそのワークツリーを開きますか?`,
      ).then((ok) => {
        if (ok) openBranchWorktree(b);
      });
      return;
    }
    void confirmDialog(
      'ブランチ切替',
      `${currentBranch ?? 'HEAD'} から ${b.name} へ切り替えますか?`,
    ).then((ok) => {
      if (ok) void runGitCommands(repoRoot, [['checkout', b.name]], 'ブランチ切替');
    });
  };

  const checkoutRemoteBranch = (b: GitBranch) => {
    if (!isRemoteBranch(b) || isRemoteHead(b)) return;
    openRemoteCheckoutDialog(b.name);
  };

  const copyBranchName = async (name: string) => {
    try {
      await copyText(name);
      show('success', 'ブランチ名をコピーしました');
    } catch (e) {
      toastError(e);
    }
  };

  /**
   * ブランチ削除。通常は、マージ状況を確認する -d を使う。
   * ダイアログで「強制削除」を選択した場合は、Git のマージ確認を省く -D を使う。
   * 削除直前に既定ブランチにマージ済みと確認できた場合も -D で削除する (fetchMergedBranchNames を参照)
   */
  const deleteBranch = (b: GitBranch) => {
    void confirmDialogWithOption(
      'ブランチ削除',
      `${b.name} を削除しますか?`,
      '強制削除 (-D): マージされていないコミットがあっても削除する',
      { danger: true },
    ).then(async ({ ok, checked }) => {
      if (!ok) return;
      const force = checked || (await fetchMergedBranchNames(repoRoot)).has(b.name);
      void runGitCommands(repoRoot, [['branch', force ? '-D' : '-d', b.name]], 'ブランチ削除');
    });
  };

  const branchDoubleClick = (b: GitBranch) => {
    if (isRemoteBranch(b)) checkoutRemoteBranch(b);
    else checkoutBranch(b);
  };

  /** ブランチ行のメニュー。マウスダウンで選択済みなので、対象は常に選択行 (key) の分岐 */
  const branchMenu = (e: React.MouseEvent, b: GitBranch, key: string) => {
    e.preventDefault();
    setSelectedBranchKey(key);
    const remote = isRemoteBranch(b);
    const items: MenuItem[] = remote
      ? [
          {
            label: 'チェックアウト',
            disabled: isRemoteHead(b),
            action: () => checkoutRemoteBranch(b),
          },
          {
            label: 'ブランチを作成…',
            disabled: isRemoteHead(b),
            action: () => openCreateBranchDialog(b.name),
          },
        ]
      : [
          ...(b.worktree
            ? [
                { label: 'ワークツリーを開く', action: () => openBranchWorktree(b) },
                { label: 'ワークツリーを別タブで開く', action: () => openBranchWorktree(b, true) },
              ]
            : [
                {
                  label: '切替',
                  disabled: b.current,
                  action: () => checkoutBranch(b),
                },
              ]),
          {
            // 単独同期。切り替えずに追跡先へ早送りできる (ヘッダの「同期」を 1 件に絞ったもの)
            // 他のワークツリーで使用中のブランチは git が更新を拒否するので、そのワークツリーで Pull する
            label: 'リモートから更新…',
            disabled: !b.upstream || !!b.worktree,
            action: () => openSyncDialog(b.name),
          },
          {
            // 現在のブランチを切り替えずに、この行のブランチを起点に作れる
            label: 'ブランチを作成…',
            action: () => openCreateBranchDialog(b.name),
          },
          {
            label: 'バックアップ…',
            action: () => openBackupBranchDialog(b.name),
          },
          {
            label: 'マージ',
            disabled: b.current,
            action: () =>
              void confirmDialog('マージ', `${b.name} を ${currentBranch ?? 'HEAD'} にマージしますか?`).then((ok) => {
                if (ok) void runGitCommands(repoRoot, [['merge', b.name]], 'マージ');
              }),
          },
          {
            label: 'リベース',
            disabled: b.current || !currentBranch,
            action: () => currentBranch && openRebaseDialog(b.name, currentBranch),
          },
          {
            label: '名前変更',
            action: () => openRenameBranchDialog(b.name),
          },
          {
            label: '削除',
            disabled: b.current || !!b.worktree,
            danger: true,
            action: () => deleteBranch(b),
          },
          ...(b.worktree
            ? [
                {
                  // メインのワークツリーは git が削除を拒否する
                  label: b.worktreeMain ? 'ワークツリーを削除 (メインのため不可)' : 'ワークツリーを削除…',
                  disabled: !!b.worktreeMain,
                  danger: true,
                  action: () => removeBranchWorktree(b),
                },
              ]
            : []),
        ];
    openMenu(e.clientX, e.clientY, items);
  };

  const toggleBranchGroup = (key: string) => {
    setCollapsedBranchGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      saveGitView(repoRoot, { collapsedBranchGroups: [...next] });
      return next;
    });
  };

  // ローカルブランチのうち、名前が設定のパターンに一致するものはバックアップとして別タブに分ける
  const backupRe = backupBranchRegex(backupPattern);
  const isBackupBranch = (b: GitBranch) => !isRemoteBranch(b) && !!backupRe?.test(b.name);
  const localBranches = (branches ?? []).filter((b) => !isRemoteBranch(b) && !isBackupBranch(b));
  const remoteBranches = (branches ?? []).filter((b) => isRemoteBranch(b));
  const backupBranches = (branches ?? []).filter(isBackupBranch);
  const branchTabs: { id: BranchListTab; label: string; branches: GitBranch[] }[] = [
    { id: 'local', label: 'ローカル', branches: localBranches },
    { id: 'remote', label: 'リモート', branches: remoteBranches },
    { id: 'backup', label: 'バックアップ', branches: backupBranches },
  ];
  /** 表示中のタブのブランチ。キーの接頭辞をタブ id にして、折りたたみ・選択をタブごとに区別する */
  const shownBranches = branchTabs.find((t) => t.id === branchListTab)?.branches ?? [];
  const shownBranchTree = buildBranchTree(shownBranches, branchListTab);
  /** 表示順の行 (キーボード移動用)。表示中のタブの中だけを移動する */
  const branchRows = visibleBranchRows([shownBranchTree], collapsedBranchGroups);
  const allBranchRows = visibleBranchRows([shownBranchTree], new Set());
  const selectableBranchRows = branchRows.filter((r) => r.node.branch);
  const selectedBranch = allBranchRows.find((r) => r.node.key === selectedBranchKey)?.node.branch ?? null;

  // --- ローカルブランチの一括削除 ---

  /**
   * 削除対象にできるブランチ。表示中のタブがローカル / バックアップのときだけ
   * (カレントブランチ・他のワークツリーで使用中・「常に除外」は削除不可)
   */
  const bulkDeletable = (branchListTab === 'remote' ? [] : shownBranches).filter(
    (b) => !b.current && !b.worktree && !keepBranches.has(b.name),
  );
  const bulkTargetBranches = bulkDeletable.filter((b) => bulkTargets.has(b.name));

  /** モード開始。既定ブランチにマージ済みのものは最初からチェックしておく (常に除外は対象外) */
  const startBulkMode = () => {
    setBulkTargets(new Set(bulkDeletable.filter((b) => b.merged).map((b) => b.name)));
    setBulkForce(new Set());
    setBulkMode(true);
  };

  /**
   * 「常に除外」の切替。ON にしたらその場で削除対象からも外す。
   * 設定はリポジトリ単位で localStorage に保存し、次回以降も引き継ぐ
   */
  const toggleBranchKeep = (name: string) => {
    const next = new Set(keepBranches);
    if (next.has(name)) {
      next.delete(name);
    } else {
      next.add(name);
      if (bulkTargets.has(name)) {
        const targets = new Set(bulkTargets);
        targets.delete(name);
        setBulkTargets(targets);
      }
      if (bulkForce.has(name)) {
        const force = new Set(bulkForce);
        force.delete(name);
        setBulkForce(force);
      }
    }
    setKeepBranches(next);
    saveBranchKeep(repoRoot, next);
  };

  const exitBulkMode = () => {
    setBulkMode(false);
    setBulkTargets(new Set());
    setBulkForce(new Set());
  };

  /** 内部タブの切替。一括削除の対象は表示中のタブのブランチなので、切り替えたらモードを抜ける */
  const changeBranchListTab = (id: BranchListTab) => {
    if (id === branchListTab) return;
    exitBulkMode();
    setBranchListTabState(id);
    saveGitView(repoRoot, { branchListTab: id });
  };

  /** 対象チェックの切替。外したら強制チェックも一緒に外す */
  const toggleBulkTarget = (name: string) => {
    const next = new Set(bulkTargets);
    if (next.has(name)) {
      next.delete(name);
      if (bulkForce.has(name)) {
        const force = new Set(bulkForce);
        force.delete(name);
        setBulkForce(force);
      }
    } else {
      next.add(name);
    }
    setBulkTargets(next);
  };

  /** 強制チェックの切替。ON にしたときは削除対象にも入れる (強制だけ ON は意味がないため) */
  const toggleBulkForce = (name: string) => {
    const next = new Set(bulkForce);
    if (next.has(name)) next.delete(name);
    else {
      next.add(name);
      if (!bulkTargets.has(name)) setBulkTargets(new Set(bulkTargets).add(name));
    }
    setBulkForce(next);
  };

  /** 確認ダイアログを挟んで一括削除。失敗しても後続を続け、結果ダイアログでまとめて通知する */
  const runBulkDelete = () => {
    const targets = bulkTargetBranches;
    if (targets.length === 0) return;
    const LIST_MAX = 20;
    const lines = targets.slice(0, LIST_MAX).map((b) => `・${b.name}${bulkForce.has(b.name) ? ' (強制)' : ''}`);
    if (targets.length > LIST_MAX) lines.push(`…ほか ${targets.length - LIST_MAX} 件`);
    void confirmDialog(
      'ローカルブランチの一括削除',
      `以下の ${targets.length} 件のローカルブランチを削除します。よろしいですか?\n` +
        '(途中で失敗しても残りの削除は続行し、結果をまとめて表示します)\n\n' +
        lines.join('\n'),
      true,
    ).then(async (ok) => {
      if (!ok) return;
      exitBulkMode();
      const merged = await fetchMergedBranchNames(repoRoot);
      void runGitCommands(
        repoRoot,
        targets.map((b) => ['branch', bulkForce.has(b.name) || merged.has(b.name) ? '-D' : '-d', b.name]),
        'ローカルブランチの一括削除',
        { continueOnError: true },
      );
    });
  };

  const moveBranchSelection = (delta: number) => {
    if (selectableBranchRows.length === 0) return;
    const idx = selectableBranchRows.findIndex((r) => r.node.key === selectedBranchKey);
    const next =
      idx < 0
        ? delta > 0
          ? 0
          : selectableBranchRows.length - 1
        : Math.min(selectableBranchRows.length - 1, Math.max(0, idx + delta));
    setSelectedBranchKey(selectableBranchRows[next].node.key);
  };

  /** ↑↓ で葉ブランチの選択移動、Enter で切替。枝行はクリックで開閉するだけで選択対象にしない */
  const branchListKeyDown = (e: React.KeyboardEvent) => {
    const row = selectableBranchRows.find((r) => r.node.key === selectedBranchKey) ?? null;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveBranchSelection(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveBranchSelection(-1);
    } else if (e.key === ' ' && bulkMode) {
      // 一括削除モードではスペースで削除対象のチェックを切り替える
      const b = row?.node.branch;
      if (!b || isRemoteBranch(b) || b.current || b.worktree || keepBranches.has(b.name)) return;
      e.preventDefault();
      toggleBulkTarget(b.name);
    } else if (e.key === 'Enter') {
      if (!row || bulkMode) return; // 一括削除中はブランチ操作を止める
      e.preventDefault();
      if (row.node.branch) branchDoubleClick(row.node.branch);
    }
  };

  const renderBranchTree = (tree: BranchTreeNode[]) =>
    tree.length > 0 ? (
      tree.map((node) => renderBranchNode(node))
    ) : (
      <div className={cx("branch-empty")}>
        {branchListTab === 'backup'
          ? backupRe
            ? `バックアップブランチはありません (名前のパターン: ${backupPattern.trim()})`
            : 'バックアップの名前パターンが未設定か不正です (設定 › 一般)'
          : 'ブランチはありません'}
      </div>
    );

  const renderBranchNode = (node: BranchTreeNode, depth = 0): React.ReactNode => {
    const indent = 4 + depth * 16;
    const selected = selectedBranchKey === node.key;
    if (node.branch) {
      const b = node.branch;
      const remote = isRemoteBranch(b);
      // 一括削除モード中はローカルブランチだけが選択対象
      // (カレントブランチ・他のワークツリーで使用中・「常に除外」のブランチは削除不可)
      const bulkRow = bulkMode && !remote;
      const kept = keepBranches.has(b.name);
      const checkable = bulkRow && !b.current && !b.worktree && !kept;
      return (
        <div
          key={node.key}
          data-branch-key={node.key}
          className={cx(
            `branch-row branch-leaf${selected ? ' selected' : ''}${bulkMode && !checkable ? ' branch-locked' : ''}`,
          )}
          style={{ paddingLeft: `${indent}px` }}
          // マウスダウンで選択 (右クリックでもここで選択されるのでメニューは選択行が対象)
          onMouseDown={() => setSelectedBranchKey(node.key)}
          onClick={() => {
            if (checkable) toggleBulkTarget(b.name);
          }}
          onDoubleClick={() => {
            if (!bulkMode) branchDoubleClick(b);
          }}
          onContextMenu={(e) => {
            if (bulkMode) e.preventDefault(); // 一括削除中はブランチ操作を止める
            else branchMenu(e, b, node.key);
          }}
          title={
            bulkMode
              ? checkable
                ? 'クリックで削除対象の選択を切り替え'
                : remote
                  ? '一括削除の対象はローカルブランチのみです'
                  : b.current
                    ? 'カレントブランチは削除できません'
                    : b.worktree
                      ? `他のワークツリー (${b.worktree}) でチェックアウト中のため削除できません`
                      : '「常に除外」が設定されています'
              : 'クリックで選択、右クリックでメニュー、ダブルクリックで操作'
          }
        >
          {bulkRow && (
            <input
              type="checkbox"
              className={cx("branch-check")}
              checked={bulkTargets.has(b.name)}
              disabled={!checkable}
              aria-label={`${b.name} を削除対象にする`}
              onClick={(e) => e.stopPropagation()}
              onChange={() => toggleBulkTarget(b.name)}
            />
          )}
          <span className={cx(`branch-name${b.current ? ' branch-current' : ''}`)} title={b.name}>
            {b.current ? '● ' : '  '}
            {node.label}
          </span>
          {b.ahead !== undefined && b.behind !== undefined && (
            <SyncBadge ahead={b.ahead} behind={b.behind} className={cx('branch-sync')} />
          )}
          {b.worktree && (
            <span className={cx("branch-worktree")} title={`他のワークツリーでチェックアウト中: ${b.worktree}`}>
              ワークツリー
            </span>
          )}
          {bulkRow && b.merged && !kept && (
            <span className={cx("branch-merged")} title="既定ブランチにマージ済み">
              マージ済
            </span>
          )}
          {bulkRow ? (
            <>
              <span className={cx("branch-spacer")} />
              <label
                className={cx("branch-keep")}
                title="常に除外: このブランチを一括削除の対象にしない (この設定はブラウザに保存されます)"
                onClick={(e) => e.stopPropagation()}
              >
                <input type="checkbox" checked={kept} onChange={() => toggleBranchKeep(b.name)} />
                常に除外
              </label>
              <label
                className={cx("branch-force")}
                title="強制削除 (-D): マージされていないコミットがあっても削除する"
                onClick={(e) => e.stopPropagation()}
              >
                <input
                  type="checkbox"
                  checked={bulkForce.has(b.name)}
                  disabled={!checkable}
                  onChange={() => toggleBulkForce(b.name)}
                />
                強制
              </label>
            </>
          ) : (
            <button
              className={cx("branch-copy")}
              title="ブランチ名をコピー"
              aria-label={`${b.name} をコピー`}
              onClick={(e) => {
                e.stopPropagation();
                void copyBranchName(b.name);
              }}
              onDoubleClick={(e) => e.stopPropagation()}
              onContextMenu={(e) => e.stopPropagation()}
            >
              <span className={cx("branch-copy-icon")} aria-hidden="true" />
            </button>
          )}
        </div>
      );
    }

    const collapsed = collapsedBranchGroups.has(node.key);
    return (
      <div key={node.key}>
        <div
          data-branch-key={node.key}
          className={cx("branch-row branch-folder")}
          style={{ paddingLeft: `${indent}px` }}
          onClick={() => toggleBranchGroup(node.key)}
          onContextMenu={(e) => e.preventDefault()}
          title={collapsed ? 'クリックで展開' : 'クリックで折りたたみ'}
        >
          <button className={cx("branch-toggle")} tabIndex={-1}>
            {collapsed ? '▶' : '▼'}
          </button>
          <span className={cx("branch-folder-name")} title={node.key}>{node.label}</span>
        </div>
        {!collapsed && node.children.map((child) => renderBranchNode(child, depth + 1))}
      </div>
    );
  };

  /** 変更ファイル行 (コミットタブ) の右クリックメニュー */
  const workingFileMenu = (e: React.MouseEvent, f: GitFileStatus, stagedSide: boolean, key: string) => {
    e.preventDefault();
    focusForMenu(key); // 未選択なら単一選択、選択済みなら現在の選択を維持
    // メニュー操作の対象は現在の選択 (未選択の行なら focusForMenu 後のその 1 行)。
    // setState は非同期なので、この場では選択後の状態を自前で組み立てて使う
    const effKeys = selKeys.has(key) ? selKeys : new Set([key]);
    const rowsIn = orderedRows.filter((r) => effKeys.has(r.key));
    const stagePaths = rowsIn.filter((r) => !r.side).map((r) => r.f.path); // 未ステージ側 → ステージ
    const unstagePaths = rowsIn.filter((r) => r.side).map((r) => r.f.path); // ステージ側 → 解除
    const allPaths = [...new Set(rowsIn.map((r) => r.f.path))]; // 破棄対象 (ファイル単位)

    const items: MenuItem[] = [];
    // 「ステージ」「解除」はメニュー先頭。機能は「選択をステージ/解除」と同じ (現在の選択を対象)
    if (stagePaths.length > 0) {
      items.push({
        label: `ステージ${stagePaths.length > 1 ? ` (${stagePaths.length})` : ''}`,
        action: () => void run(() => api.gitStage(repoRoot, stagePaths)),
      });
    }
    if (unstagePaths.length > 0) {
      items.push({
        label: `解除${unstagePaths.length > 1 ? ` (${unstagePaths.length})` : ''}`,
        action: () => void run(() => api.gitUnstage(repoRoot, unstagePaths)),
      });
    }
    // 「破棄」はファイル差分全体 (ステージ済み含む) を破棄。未ステージ/ステージ済みどちらも同じ動作
    items.push({
      label: `破棄${allPaths.length > 1 ? ` (${allPaths.length})` : ''}`,
      danger: true,
      action: () =>
        void confirmDialog(
          '変更を破棄',
          allPaths.length === 1
            ? `${allPaths[0]} の変更をすべて破棄しますか?`
            : `選択した ${allPaths.length} 件の変更をすべて破棄しますか?`,
          true,
        ).then((ok) => {
          if (ok)
            void run(
              () => api.gitDiscard(repoRoot, allPaths, true).then(() => useExplorer.getState().refresh()),
              '破棄しました',
            );
        }),
    });
    // 「パスをコピー」はファイルタブと同じ内容 (リポジトリの相対パス → 絶対パス)。対象は現在の選択
    const copyPathMenu = pruneMenuItems(
      [
        {
          id: 'groupCopyPath',
          label: 'パスをコピー',
          submenu: [
            ...copyPathItems('リポジトリの相対パスをコピー', allPaths),
            ...copyPathItems('パスをコピー', allPaths.map((p) => `${repoRoot}/${p}`)),
          ],
        },
      ],
      menuConfig,
    );
    if (copyPathMenu.length > 0) items.push({ separator: true }, ...copyPathMenu);
    // 未追跡ファイルを .git/info/exclude へ (このリポジトリのローカル設定。共有はされない)
    items.push(
      { separator: true },
      {
        label: '未追跡ファイルを除外する',
        disabled: !isUntrackedFile(f),
        action: () => void excludeUntracked(repoRoot, f.path),
      },
    );
    // パス絞り込みログ (ファイルタブの「Gitログ」と同じ)。Ctrl+クリック (mac は ⌘) / 中クリックは別タブ
    items.push(
      { separator: true },
      {
        label: 'Gitログ',
        newTab: true,
        action: (ev) => useGit.getState().showLogFor(f.path, true, { newTab: wantsNewTab(ev) }),
      },
    );
    const tools = stagedSide
      ? diffToolItems(f.path, 'staged', undefined, stagedOldPath(f))
      : diffToolItems(f.path, 'worktree');
    if (tools.length > 0) items.push({ separator: true }, ...tools);
    // 「開く」はファイルタブと同じ内容 (エディタ / 別ウィンドウ / OS 連携 / 外部ツール)。
    // 対象は右クリックした 1 ファイルのみで、削除済みファイルは開けないので出さない
    if (!isDeletedFile(f, stagedSide)) {
      const openItems = pruneMenuItems(fileOpenMenuItems(`${repoRoot}/${f.path}`), menuConfig);
      if (openItems.length > 0) items.push({ separator: true }, { label: '開く', submenu: openItems });
    }
    openMenu(e.clientX, e.clientY, items);
  };

  /** 差分ファイル行の右クリックメニュー。存在チェック後に開く (場所に移動の活性判定) */
  const commitFileMenu = (e: React.MouseEvent, f: CommitFile, detail: CommitFilesResult) => {
    e.preventDefault();
    const hash = detail.hash;
    setFocusedFile(f.path); // 右クリックでもフォーカスを当てる
    const { clientX: x, clientY: y } = e;
    const abs = `${repoRoot}/${f.path}`;
    void api
      .stat(abs)
      .then(() => true)
      .catch(() => false)
      .then((exists) => {
        const short = hash.slice(0, 7);
        const items: MenuItem[] = [
          {
            label: '差分を表示',
            // Ctrl+クリック (mac は ⌘) / 中クリックは別タブで開く
            newTab: true,
            action: (ev) =>
              openCommitDiff(
                {
                  repo: repoRoot,
                  hash,
                  path: f.path,
                  oldPath: f.oldPath,
                  subject: detail.message.split('\n')[0],
                },
                wantsNewTab(ev),
              ),
          },
          // 外部差分ツール (WinMerge / Meld など) でコミット前後を比較
          ...diffToolItems(f.path, 'commit', hash, f.oldPath),
          { separator: true },
          {
            label: 'ログを表示',
            // Ctrl+クリック (mac は ⌘) / 中クリックは別タブで開く
            newTab: true,
            action: (ev) => useGit.getState().showLogFor(f.path, true, { newTab: wantsNewTab(ev) }),
          },
          {
            label: 'ファイル場所に移動',
            disabled: !exists,
            newTab: true,
            action: (ev) => {
              const slash = abs.lastIndexOf('/');
              const dir = abs.slice(0, slash);
              // 移動先でこのファイルにフォーカスが当たるように記録してから遷移する
              // (新規タブは sessionStorage が複製されるので、別タブで開くより先に保存する)
              saveEnteredChild(dir, f.path.slice(f.path.lastIndexOf('/') + 1), 0);
              if (wantsNewTab(ev)) {
                // Ctrl+クリック (mac は ⌘) / 中クリックは別タブで開く
                openInNewTab(`${location.pathname}?path=${encodeURIComponent(dir)}`);
              } else {
                void useExplorer.getState().navigate(dir);
              }
            },
          },
          { separator: true },
          {
            label: `このバージョンに戻す (${short})`,
            action: () =>
              void confirmDialog(
                'このバージョンに戻す',
                `${f.path} を ${short} コミット後の内容に置き換えます。作業ツリーの変更は失われます。よろしいですか?`,
                true,
              ).then((ok) => {
                if (ok)
                  void runGitCommands(
                    repoRoot,
                    [['restore', '--source', hash, '--worktree', '--', f.path]],
                    'このバージョンに戻す',
                  );
              }),
          },
          {
            label: `一つ前のバージョンに戻す (${short}^)`,
            action: () =>
              void confirmDialog(
                '一つ前のバージョンに戻す',
                `${f.path} を ${short} コミット前の内容に置き換えます。作業ツリーの変更は失われます。よろしいですか?`,
                true,
              ).then((ok) => {
                if (ok)
                  void runGitCommands(
                    repoRoot,
                    [['restore', '--source', `${hash}^`, '--worktree', '--', f.path]],
                    '一つ前のバージョンに戻す',
                  );
              }),
          },
        ];
        openMenu(x, y, items);
      });
  };

  /** ツリー表示の字下げ (ステータスの後ろのファイル名部分) */
  const changeTreeIndent = (depth: number): React.CSSProperties => ({ paddingLeft: depth * COMMIT_TREE_INDENT });

  /** 変更一覧のフォルダ行。クリックで開閉し、ボタンで配下をまとめてステージ / 解除する */
  const changeDirRow = (d: FileTreeDir<GitFileStatus>, stagedSide: boolean, depth: number) => {
    const key = `${stagedSide ? 'S' : 'W'}:${d.path}`;
    const open = !collapsedChangeDirs.has(key);
    const paths = filesUnder(d).map((f) => f.path);
    return (
      <div
        key={`dir:${key}`}
        className={cx('git-file-row git-dir-row')}
        title={`${d.path}\nクリックで開閉`}
        onClick={() => setCollapsedChangeDirs(toggleCollapsed(collapsedChangeDirs, key))}
      >
        <span className={cx('git-file-name')}>
          <span className={cx('git-file-status')} />{' '}
          <span style={changeTreeIndent(depth)}>
            <CommitTreeDirName dir={d} open={open} />
          </span>
        </span>
        <button
          className={cx('status-btn')}
          title={stagedSide ? `${d.path} 配下をステージ解除` : `${d.path} 配下をステージ`}
          onClick={(e) => {
            e.stopPropagation();
            void run(() => (stagedSide ? api.gitUnstage(repoRoot, paths) : api.gitStage(repoRoot, paths)));
          }}
        >
          {stagedSide ? '−' : '＋'}
        </button>
      </div>
    );
  };

  /** ステージ済み / 変更の一覧本体 (一覧 or ツリー) */
  const changeRows = (files: GitFileStatus[], tree: ReturnType<typeof changeTree>, stagedSide: boolean) =>
    tree
      ? tree.map((r) => (r.kind === 'dir' ? changeDirRow(r.node, stagedSide, r.depth) : fileRow(r.file, stagedSide, r.depth)))
      : files.map((f) => fileRow(f, stagedSide));

  /** 変更一覧のファイル行。ツリー表示 (depth あり) ではファイル名だけを字下げして出す */
  const fileRow = (f: GitFileStatus, stagedSide: boolean, depth: number | null = null) => {
    const key = `${stagedSide ? 'S' : 'W'}:${f.path}`;
    const selected = selKeys.has(key);
    return (
      <div
        key={key}
        className={cx(`git-file-row${selected ? ' selected' : ''}`)}
        onClick={(e) => rowClick(e, key)}
        onDoubleClick={() => openDefaultWorkingDiff(f, stagedSide)}
        onContextMenu={(e) => workingFileMenu(e, f, stagedSide, key)}
      >
        <span
          className={cx("git-file-name")}
          title={
            `${f.path}\nクリックで選択 / Ctrl・Shift で複数選択 / 右クリックでメニュー` +
            (defaultTool >= 0 ? `\nダブルクリックで ${diffTools[defaultTool].label}` : '')
          }
        >
          <span className={cx(`git-file-status ${statusClass(f, stagedSide)}`)}>{statusLabel(f, stagedSide)}</span>{' '}
          {depth === null ? (
            f.path
          ) : (
            <span style={changeTreeIndent(depth)}>
              {baseName(f.path)}
              {f.oldPath && <span className={cx('git-file-old')}>← {f.oldPath}</span>}
            </span>
          )}
        </span>
        {stagedSide ? (
          <button
            className={cx("status-btn")}
            title="ステージ解除"
            onClick={(e) => {
              e.stopPropagation();
              void run(() => api.gitUnstage(repoRoot, [f.path]));
            }}
          >
            −
          </button>
        ) : (
          <>
            <button
              className={cx("status-btn")}
              title="ステージ"
              onClick={(e) => {
                e.stopPropagation();
                void run(() => api.gitStage(repoRoot, [f.path]));
              }}
            >
              ＋
            </button>
            <button
              className={cx("status-btn danger")}
              title="変更を破棄"
              onClick={(e) => {
                e.stopPropagation();
                void confirmDialog('変更を破棄', `${f.path} の変更を破棄しますか?`, true).then((ok) => {
                  if (ok)
                    void run(
                      () => api.gitDiscard(repoRoot, [f.path]).then(() => useExplorer.getState().refresh()),
                      '破棄しました',
                    );
                });
              }}
            >
              ↩
            </button>
          </>
        )}
      </div>
    );
  };

  // --- ログタブの 3 ペイン (グラフ / コミット詳細 / 差分プレビュー) ---

  const logGraphPane = (
    // コミット DAG をグラフ描画 (002.md §5)。パス絞り込み時も同じグラフ表示
    <>
      {/* 直接入力 + 補完でパスを絞り込む (ファイルタブからの「Gitログ」もここに反映される)。
          プルダウンで「コミット指定」に切り替えると、ハッシュを入力してそのコミットからのログを出す */}
      <LogPathFilter repoRoot={repoRoot} filter={logFilter} commit={logCommit} />
      <GitGraph
        repo={repoRoot}
        selectedHash={commitDetail?.hash ?? null}
        onSelect={selectCommit}
        filter={logFilter}
        rev={logCommit}
      />
    </>
  );

  /** 差分ファイル一覧のファイル行。ツリー表示 (depth あり) ではファイル名だけを字下げして出す */
  const commitFileRow = (f: CommitFile, detail: CommitFilesResult, depth: number | null) => {
    const st = COMMIT_FILE_STATUS[f.status] ?? { label: f.status, cls: 'st-mod' };
    return (
      <tr
        key={f.path}
        className={cx(focusedFile === f.path ? 'focused' : '')}
        title={
          defaultTool >= 0
            ? `クリックでプレビュー / ダブルクリックで ${diffTools[defaultTool].label} / 右クリックでメニュー`
            : 'クリックでプレビュー / ダブルクリックで差分を表示 / 右クリックでメニュー'
        }
        onClick={() => setFocusedFile(f.path)}
        onDoubleClick={() => openDefaultCommitDiff(f, detail)}
        onContextMenu={(e) => commitFileMenu(e, f, detail)}
      >
        <td className={cx(`cf-status ${st.cls}`)}>{st.label}</td>
        {depth === null ? (
          <td className={cx("cf-path")} title={commitFileLabel(f)}>{commitFileLabel(f)}</td>
        ) : (
          <td className={cx("cf-path")} title={commitFileLabel(f)} style={treeCellStyle(depth)}>
            <CommitTreeFileName file={f} />
          </td>
        )}
        <td className={cx("num cf-added")}>{f.binary ? '–' : `+${f.added ?? 0}`}</td>
        <td className={cx("num cf-deleted")}>{f.binary ? '–' : `−${f.deleted ?? 0}`}</td>
      </tr>
    );
  };

  const commitDetailPane = commitDetail ? (
    <div className={cx("commit-detail")}>
      <div className={cx("commit-detail-head")}>
        {/* 1 行目を見出し、2 行目以降は本文として全体を表示する */}
        <div className={cx("commit-full-message")}>
          <b>{commitDetail.message.split('\n')[0]}</b>
          {commitDetail.message.includes('\n') && (
            <div className={cx("commit-body")}>
              {commitDetail.message.split('\n').slice(1).join('\n').replace(/^\n+|\s+$/g, '')}
            </div>
          )}
        </div>
        <div className={cx("log-meta")}>
          {commitDetail.author} · {commitDetail.date} · {commitDetail.hash.slice(0, 12)}
        </div>
      </div>
      <div className={cx("cf-filter-bar")}>
        <input
          className={cx("cf-filter")}
          type="text"
          placeholder="パスで絞り込み (部分一致)"
          value={fileFilter}
          onChange={(e) => changeFileFilter(e.target.value)}
        />
        <span className={cx("cf-count")}>
          {matchedFiles.length}/{commitDetail.files.length} 件
        </span>
        <FileListModeToggle mode={fileListMode} onChange={changeFileListMode} />
      </div>
      {/* 差分ファイル一覧: クリックでプレビュー、ダブルクリックで 2 ペイン差分タブ、右クリックでメニュー */}
      <table className={cx("commit-files")}>
        <thead>
          <tr>
            <th>ステータス</th>
            <th>ファイル</th>
            <th className={cx("num")}>追加</th>
            <th className={cx("num")}>削除</th>
          </tr>
        </thead>
        <tbody>
          {fileTreeRows
            ? fileTreeRows.map((r) => {
                if (r.kind === 'file') return commitFileRow(r.file, commitDetail, r.depth);
                const open = !collapsedFileDirs.has(r.node.path);
                const total = dirChangeTotals(r.node);
                return (
                  <tr
                    key={`dir:${r.node.path}`}
                    title={r.node.path}
                    onClick={() => setCollapsedFileDirs(toggleCollapsed(collapsedFileDirs, r.node.path))}
                  >
                    <td className={cx('cf-status')} />
                    <td className={cx('cf-path')} style={treeCellStyle(r.depth)}>
                      <CommitTreeDirName dir={r.node} open={open} />
                    </td>
                    <td className={cx('num cf-added cf-dir-total')}>+{total.added}</td>
                    <td className={cx('num cf-deleted cf-dir-total')}>−{total.deleted}</td>
                  </tr>
                );
              })
            : shownFiles.map((f) => commitFileRow(f, commitDetail, null))}
        </tbody>
      </table>
      {commitDetail.files.length === 0 && <div className={cx("empty-hint")}>変更ファイルはありません</div>}
      {commitDetail.files.length > 0 && matchedFiles.length === 0 && (
        <div className={cx("empty-hint")}>フィルタに一致するファイルがありません</div>
      )}
      {matchedFiles.length > shownFiles.length && (
        <div className={cx("commit-files-hint")}>
          表示上限 {filesLimit} 件 (該当 {matchedFiles.length} 件)。上限は config.json の commitFilesLimit
          で変更できます
        </div>
      )}
      <div className={cx("commit-files-hint")}>
        {defaultTool >= 0
          ? `行をダブルクリックすると ${diffTools[defaultTool].label} で差分を開きます (アプリ内の差分は右クリック →「差分を表示」)`
          : '行をダブルクリックすると 2 ペインの差分を表示します'}
      </div>
    </div>
  ) : (
    <div className={cx("empty-hint")}>コミットを選択すると差分ファイル一覧を表示します</div>
  );

  // フィルタや別コミットの選択で一覧から消えたファイルはプレビューしない
  const previewFile =
    (commitDetail && focusedFile && commitDetail.files.find((f) => f.path === focusedFile)) || null;
  const previewPane =
    commitDetail && previewFile ? (
      <CommitFileDiff
        repo={repoRoot}
        hash={commitDetail.hash}
        path={previewFile.path}
        oldPath={previewFile.oldPath}
      />
    ) : (
      <div className={cx("empty-hint")}>ファイルを選択すると差分を表示します</div>
    );

  /** 分割ハンドル。方向によってカーソル (col-resize / row-resize) を変える */
  const resizeHandle = (dir: LogLayoutDir) => (
    <PanelResizeHandle
      className={cx(dir === 'horizontal' ? 'resize-handle-col' : 'resize-handle-row')}
      // ドラッグ中は ref だけ更新し、確定時にまとめて保存する
      onDragging={(dragging) => {
        if (!dragging) persistLogLayout();
      }}
    />
  );
  const innerDir: LogLayoutDir = logDir === 'horizontal' ? 'vertical' : 'horizontal';

  return (
    <div className={cx("git-panel")}>
      <GitToolbar
        busy={busy}
        lockBranchOps={bulkMode}
        onBackupDeleted={() => {
          if (tab === 'branches') loadBranches(repoRoot);
        }}
      >
        {/* ログタブの分割方向 (localStorage に保持。別タブ・再起動後も引き継ぐ) */}
        {tab === 'log' && (
          <>
            <button
              className={cx(`status-btn${logDir === 'horizontal' ? ' on' : ''}`)}
              title="左右に分割 (右下に差分プレビュー)"
              onClick={() => changeLogDir('horizontal')}
            >
              ⬌ 左右
            </button>
            <button
              className={cx(`status-btn${logDir === 'vertical' ? ' on' : ''}`)}
              title="上下に分割 (右下に差分プレビュー)"
              onClick={() => changeLogDir('vertical')}
            >
              ⬍ 上下
            </button>
          </>
        )}
      </GitToolbar>

      <GitMergeBanner />

      {loading ? (
        // リポジトリ切替中: 前後のリポジトリの内容が混ざって見えないよう、status が届くまで本体を出さない
        <div className={cx("git-body")}>
          <div className={cx("empty-hint")}>読み込み中…</div>
        </div>
      ) : tab === 'log' ? (
        // ログタブ: グラフ + コミット詳細 + 差分プレビューの 3 ペイン。
        // 分割方向を変えたら保存済みサイズを読み直したいので key で作り直す
        <PanelGroup
          key={logDir}
          direction={logDir}
          className={cx("git-body")}
          onLayout={(sizes) => {
            logSizes.current[logDir].main = sizes[0];
          }}
        >
          <Panel defaultSize={logSizes.current[logDir].main} minSize={15}>
            {/* スクロールは .graph-rows 側に持たせる (スクロール位置の保存/復元のため) */}
            <div className={cx("log-pane")}>{logGraphPane}</div>
          </Panel>
          {resizeHandle(logDir)}
          <Panel minSize={20}>
            <PanelGroup
              direction={innerDir}
              onLayout={(sizes) => {
                logSizes.current[logDir].detail = sizes[0];
              }}
            >
              <Panel defaultSize={logSizes.current[logDir].detail} minSize={15}>
                <div className={cx("log-pane log-pane-scroll")}>{commitDetailPane}</div>
              </Panel>
              {resizeHandle(innerDir)}
              <Panel minSize={15}>
                <div className={cx("log-pane log-pane-scroll")}>{previewPane}</div>
              </Panel>
            </PanelGroup>
          </Panel>
        </PanelGroup>
      ) : (
        <div className={cx("git-body")}>
          <div className={cx(`git-left${tab === 'branches' ? ' branch-host' : ' changes-host'}`)}>
            {tab === 'changes' && (
              <>
                {/* 変更一覧だけがスクロールし、コミット欄は下部に固定表示 */}
                <div className={cx("changes-list")}>
                  <div className={cx("git-section-title")}>
                    ステージ済み ({staged.length})
                    <span className={cx("git-section-actions")}>
                      {selectedStaged.length > 0 && (
                        <button
                          className={cx("status-btn")}
                          title="選択したファイルをステージ解除"
                          onClick={() => void run(() => api.gitUnstage(repoRoot, selectedStaged))}
                        >
                          選択を解除 ({selectedStaged.length})
                        </button>
                      )}
                      {staged.length > 0 && (
                        <button
                          className={cx("status-btn")}
                          onClick={() => void run(() => api.gitUnstage(repoRoot, staged.map((f) => f.path)))}
                        >
                          すべて解除
                        </button>
                      )}
                      <FileListModeToggle mode={changesListMode} onChange={changeChangesListMode} />
                    </span>
                  </div>
                  {changeRows(staged, stagedTree, true)}
                  <div className={cx("git-section-title")}>
                    変更 ({unstaged.length})
                    <span className={cx("git-section-actions")}>
                      {selectedUnstaged.length > 0 && (
                        <button
                          className={cx("status-btn")}
                          title="選択したファイルをステージ"
                          onClick={() => void run(() => api.gitStage(repoRoot, selectedUnstaged))}
                        >
                          選択をステージ ({selectedUnstaged.length})
                        </button>
                      )}
                      {unstaged.length > 0 && (
                        <button
                          className={cx("status-btn")}
                          onClick={() => void run(() => api.gitStage(repoRoot, unstaged.map((f) => f.path)))}
                        >
                          すべてステージ
                        </button>
                      )}
                    </span>
                  </div>
                  {changeRows(unstaged, unstagedTree, false)}
                </div>

                <div
                  className={cx("commit-box")}
                  onFocus={() => setCommitFocused(true)}
                  onBlur={(e) => {
                    // コミット欄の中でフォーカスが移るだけ (Tab で amend へ等) なら全体表示のまま
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setCommitFocused(false);
                  }}
                  onMouseDown={(e) => {
                    // 入力欄以外 (amend・ボタン) のクリックではフォーカスを移さない。移すと mousedown の時点で
                    // 表示が切り替わり (入力欄の blur で amend・ボタンが消える)、クリックが空振りする
                    if (e.target !== commitMessageRef.current) e.preventDefault();
                  }}
                >
                  {/* 見出しは折りたたまない (入力中に表示が切り替わっても textarea の位置が変わらない) */}
                  <div className={cx("commit-message-head")}>
                    <span className={cx("git-section-title-text")}>コミットメッセージ</span>
                    <span className={cx("commit-message-actions")}>
                      <button
                        className={cx("status-btn")}
                        title="直前のコミットのメッセージを入力欄に反映する"
                        onClick={() => void applyLastCommitMessage()}
                      >
                        前回のメッセージ
                      </button>
                      <button
                        className={cx("status-btn")}
                        title="過去のコミットメッセージから選ぶ"
                        onClick={pickCommitMessage}
                      >
                        履歴から選ぶ
                      </button>
                    </span>
                  </div>
                  <div className={cx("commit-message-row")}>
                    <textarea
                      ref={commitMessageRef}
                      className={cx("commit-message")}
                      rows={1}
                      placeholder="コミットメッセージ (Ctrl+Enter でコミット)"
                      value={message}
                      onChange={(e) => setMessage(e.target.value)}
                      onKeyDown={(e) => {
                        // Ctrl+Enter (mac は ⌘+Enter) でコミット実行
                        if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                          e.preventDefault();
                          commitByShortcut();
                        }
                      }}
                    />
                  </div>
                  {commitExpanded && (
                    <>
                      <label className={cx("amend-label")}>
                        <input type="checkbox" checked={amend} onChange={(e) => setAmend(e.target.checked)} />
                        amend (直前のコミットを修正)
                      </label>
                      <div>
                        <button className={cx("btn primary")} disabled={!canCommit} onClick={doCommit}>
                          Commit
                        </button>{' '}
                        <button
                          className={cx("btn")}
                          disabled={!canCommitAll}
                          title="未追跡を含むすべての変更をステージしてコミットする"
                          onClick={doCommitAll}
                        >
                          Commit All
                        </button>
                      </div>
                    </>
                  )}
                </div>
              </>
            )}

            {tab === 'branches' && (
              <div className={cx("git-branches")}>
                {/* 作成ボタンは固定 (一覧だけがスクロールする) */}
                <div className={cx("branch-toolbar")}>
                  <button className={cx("btn")} disabled={bulkMode} onClick={() => openCreateBranchDialog()}>
                    ＋ ブランチ作成
                  </button>
                  <button
                    className={cx("btn")}
                    disabled={bulkMode || !currentBranch}
                    onClick={() => currentBranch && openRenameBranchDialog(currentBranch)}
                  >
                    名前変更
                  </button>
                  <button
                    className={cx("btn")}
                    disabled={bulkMode}
                    title={`現在のブランチ (${currentBranch ?? 'HEAD'}) をバックアップする (別ブランチを作成するか、リネームするかを選べる)`}
                    onClick={() => openBackupBranchDialog(currentBranch ?? '')}
                  >
                    バックアップ
                  </button>
                  {bulkMode ? (
                    <>
                      <button
                        className={cx("btn danger")}
                        disabled={bulkTargetBranches.length === 0}
                        onClick={runBulkDelete}
                      >
                        削除 ({bulkTargetBranches.length})
                      </button>
                      <button className={cx("btn")} onClick={exitBulkMode}>
                        キャンセル
                      </button>
                    </>
                  ) : (
                    <button
                      className={cx("btn")}
                      disabled={bulkDeletable.length === 0}
                      title={
                        branchListTab === 'remote'
                          ? '一括削除はローカル / バックアップのタブで使えます'
                          : '表示中のタブのブランチをチェックしてまとめて削除する'
                      }
                      onClick={startBulkMode}
                    >
                      🗑 一括削除
                    </button>
                  )}
                </div>
                <div className={cx("branch-tabs")} role="tablist">
                  {branchTabs.map((t) => (
                    <button
                      key={t.id}
                      role="tab"
                      aria-selected={branchListTab === t.id}
                      className={cx(`branch-tab${branchListTab === t.id ? ' active' : ''}`)}
                      onClick={() => changeBranchListTab(t.id)}
                    >
                      {t.label}
                      {branches !== null && <span className={cx("branch-tab-count")}>{t.branches.length}</span>}
                    </button>
                  ))}
                </div>
                {bulkMode && (
                  <div className={cx("branch-bulk-hint")}>
                    削除するブランチをチェックしてください
                    (既定ブランチにマージ済みのものは自動でチェック済み)。
                    「常に除外」にしたブランチは以後チェックされません (この設定はブラウザに保存されます)。
                    一括削除中は他のブランチ操作はできません。
                  </div>
                )}
                <div
                  className={cx("branch-list")}
                  ref={branchListRef}
                  tabIndex={0}
                  onKeyDown={branchListKeyDown}
                >
                  {branches === null ? (
                    <div className={cx("empty-hint")}>読み込み中…</div>
                  ) : (
                    <div className={cx("branch-section")}>{renderBranchTree(shownBranchTree)}</div>
                  )}
                </div>
              </div>
            )}
          </div>

          <div className={cx(`git-right${tab === 'branches' ? ' branch-log-host' : ''}`)}>
            {tab === 'changes' ? (
              focusFiles.length > 0 ? (
                <WorkingDiff repo={repoRoot} files={focusFiles} onApplied={() => void refreshStatus()} />
              ) : (
                <div className={cx("empty-hint")}>
                  ファイルを選択すると差分を表示します (Ctrl / Shift で複数選択)
                </div>
              )
            ) : tab === 'branches' ? (
              selectedBranch ? (
                <GitGraph
                  repo={repoRoot}
                  selectedHash={branchLogFocus?.branchName === selectedBranch.name ? branchLogFocus.hash : null}
                  onSelect={(hash) => setBranchLogFocus({ branchName: selectedBranch.name, hash })}
                  branch={selectedBranch.name}
                  readOnly={bulkMode}
                />
              ) : (
                <div className={cx("empty-hint")}>ブランチを選択するとログを表示します</div>
              )
            ) : (
              <div className={cx("empty-hint")}>ファイルを選択すると差分を表示します</div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
