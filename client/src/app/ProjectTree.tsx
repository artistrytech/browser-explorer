import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api } from '../api/client';
import { useExplorer } from '../stores/explorer';
import { useEditor } from '../stores/editor';
import { useGit, type OverlayCode } from '../stores/git';
import { useSettings } from '../stores/settings';
import { useUi } from '../stores/ui';
import { deleteSelection, moveEntries, openWithDefault, renameEntry } from '../lib/fileOps';
import { entryMenuItems, folderMenuItems, openMenuWithGitignore } from '../lib/entryMenu';
import { openDirInNewWindow } from '../lib/openMenu';
import { promptDialog } from '../stores/dialog';
import { sortEntries } from '../lib/entrySort';
import { baseName, fileIcon, parentPath } from '../lib/paths';
import { loadProjectExpanded, saveProjectExpanded } from '../lib/sidebarMemory';
import { GitOverlay } from '../components/GitOverlay';
import { Chevron } from './FolderTree';
import type { FsEntry } from '../types';
import styles from './Sidebar.module.scss';
import { createCssModuleClassNames } from '../lib/cssModule';

const cx = createCssModuleClassNames(styles);

/** 子要素の読み込み状態。未読み込みはキー自体が無い */
type Children = FsEntry[] | 'loading' | 'error';

/** ツリーの 1 行 */
type Row =
  | { type: 'entry'; entry: FsEntry; rel: string; depth: number; dirCode?: OverlayCode }
  | { type: 'note'; key: string; text: string; depth: number };

/** abs が root 自身か配下ならリポジトリ相対パス、それ以外は null (Windows のドライブパスは大文字小文字を区別しない) */
function relOf(abs: string, root: string): string | null {
  const ci = /^[A-Za-z]:/.test(root);
  const a = ci ? abs.toLowerCase() : abs;
  const r = ci ? root.toLowerCase() : root;
  if (a === r) return '';
  const prefix = r.endsWith('/') ? r : `${r}/`;
  return a.startsWith(prefix) ? abs.slice(prefix.length) : null;
}

/** リポジトリ相対パスの祖先フォルダ (浅い順)。ルート ('') は含まない */
function ancestorsOf(rel: string): string[] {
  const parts = rel.split('/');
  return parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
}

/** フォルダ直下の「無視 (.gitignore) / Git 管理外」の名前 */
interface DirStatus {
  ignored: Set<string>;
  untracked: Set<string>;
}

/** フォルダの親 (リポジトリ相対)。直下なら '' */
function parentRel(rel: string): string {
  return rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
}

/** rel が dir の配下か (dir 自身は含まない。dir が '' (ルート) なら常に配下) */
function isUnderRel(rel: string, dir: string): boolean {
  return dir === '' ? rel !== '' : rel.startsWith(`${dir}/`);
}

/** ドラッグするエントリのパス (JSON 配列)。ファイル一覧と同じ形式なので、ツリーと一覧の間でも移動できる */
const DRAG_TYPE = 'application/x-entries';

/** ドラッグ中に閉じたフォルダの上で待つと開くまでの時間 (ミリ秒) */
const DRAG_EXPAND_DELAY = 700;

/**
 * ファイルタブの表示中のフォルダを dir にする。ファイルタブ以外 (エディタ・ログ等) を開いているときは
 * タブを切り替えず、履歴にも積まずに URL の path だけ差し替える
 */
function syncExplorerFolder(dir: string): void {
  const ex = useExplorer.getState();
  if (ex.path === dir) return;
  if (useUi.getState().view === 'files') {
    void ex.navigate(dir);
    return;
  }
  void ex.navigate(dir, false).then(() => {
    const path = useExplorer.getState().path;
    const params = new URLSearchParams(location.search);
    params.set('path', path);
    history.replaceState({ ...history.state, path }, '', `${location.pathname}?${params}`);
  });
}

/** すべて折りたたむ (VS Code の同名ボタンと同じ図案) */
function CollapseAllIcon() {
  return (
    <svg className={cx('project-action-icon')} viewBox="0 0 16 16" aria-hidden="true">
      <rect x="2.5" y="2.5" width="11" height="11" rx="1.5" />
      <line x1="5.5" y1="8" x2="10.5" y2="8" />
    </svg>
  );
}

function RefreshIcon() {
  return (
    <svg className={cx('project-action-icon')} viewBox="0 0 16 16" aria-hidden="true">
      <path d="M13 8a5 5 0 1 1-1.5-3.6" />
      <polyline points="12,1.8 12,4.6 9.2,4.6" />
    </svg>
  );
}

/**
 * プロジェクトツリー (VS Code のエクスプローラ相当)。リポジトリのルート配下のファイル / フォルダを表示する。
 * - フォルダのクリック (Enter) は開閉して、ファイルタブの表示中のフォルダもそのフォルダにする (タブは切り替えない)。
 *   ファイルのクリックでそのファイルを開く (一覧のダブルクリックと同じ既定の開き方)
 * - 右クリックはファイルタブと同じメニュー。行以外の空白ではリポジトリのルートを対象にする
 * - Git の状態はファイル一覧と同じマーク (✔ ● ＋ ？ ⚠ －) をアイコンの右下に重ねて表示する
 * - ↑↓ で選択の移動、→ / ← で展開 / 折り畳み (親へ移動)、Enter で開く、F2 で名前の変更、
 *   Delete でゴミ箱へ (Shift+Delete は完全に削除)
 * - 行をフォルダ (ファイルの上ならそのフォルダ、空白ならルート) へドラッグ & ドロップで移動する。
 *   移動・名前の変更・ゴミ箱への削除はトーストの「元に戻す」で直近の 1 操作だけ戻せる
 */
export function ProjectTree({ repoRoot }: { repoRoot: string }) {
  const status = useGit((s) => s.status);
  const refreshStatus = useGit((s) => s.refreshStatus);
  const explorerPath = useExplorer((s) => s.path);
  const explorerEntries = useExplorer((s) => s.entries);
  const showHidden = useSettings((s) => s.settings.showHidden);
  const repoLabel = useSettings((s) => s.settings.repoLabels[repoRoot]);
  const view = useUi((s) => s.view);
  const editorPath = useEditor((s) => s.activePath);

  const [expanded, setExpanded] = useState<Set<string>>(() => loadProjectExpanded(repoRoot));
  const [children, setChildren] = useState<Record<string, Children>>({});
  /** フォルダ (リポジトリ相対) → 直下の無視 / 管理外の判定 */
  const [dirStatus, setDirStatus] = useState<Record<string, DirStatus>>({});
  const [selected, setSelected] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const pendingScroll = useRef(false);
  /** 無視 / 管理外の判定を取得済みの名前の並び (フォルダごと)。中身が変わらなければ取り直さない */
  const statusKey = useRef<Record<string, string>>({});
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  /** ドロップ先のフォルダ (リポジトリ相対。'' はルート = 空白)。ドラッグ中でなければ null */
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  /** ツリーからドラッグ中の項目の絶対パス (dragover では dataTransfer の中身を読めないため控えておく) */
  const dragSrc = useRef<string[] | null>(null);
  /** ドラッグ中に閉じたフォルダを開くタイマー */
  const expandTimer = useRef<{ rel: string; id: number } | null>(null);

  const absOf = useCallback(
    (rel: string) => (rel ? `${repoRoot.replace(/\/$/, '')}/${rel}` : repoRoot),
    [repoRoot],
  );

  /** 直下の無視 / 管理外の判定を取得する。名前の並びが前回と同じなら何もしない */
  const checkEntriesStatus = useCallback(
    (rel: string, entries: FsEntry[]) => {
      const names = entries.map((e) => e.name);
      const key = [...names].sort().join('/');
      if (statusKey.current[rel] === key) return;
      statusKey.current[rel] = key;
      api
        .gitEntriesStatus(repoRoot, rel, names)
        .then((r) =>
          setDirStatus((m) => ({ ...m, [rel]: { ignored: new Set(r.ignored), untracked: new Set(r.untracked) } })),
        )
        .catch(() => {
          delete statusKey.current[rel];
        });
    },
    [repoRoot],
  );

  /** フォルダの中身を取得する。読み込み済みなら表示はそのまま裏で取り直す */
  const load = useCallback(
    (rel: string) => {
      setChildren((c) => (Array.isArray(c[rel]) ? c : { ...c, [rel]: 'loading' }));
      api
        .list(absOf(rel))
        .then((r) => {
          const entries = r.entries.filter((e) => e.name !== '.git');
          setChildren((c) => ({ ...c, [rel]: entries }));
          checkEntriesStatus(rel, entries);
        })
        .catch(() => setChildren((c) => (Array.isArray(c[rel]) ? c : { ...c, [rel]: 'error' })));
    },
    [absOf, checkEntriesStatus],
  );

  /** ルートと展開中のフォルダをすべて取り直す */
  const reloadAll = useCallback(() => {
    load('');
    for (const rel of expandedRef.current) load(rel);
  }, [load]);

  useEffect(() => {
    reloadAll();
  }, [reloadAll]);

  useEffect(() => {
    saveProjectExpanded(repoRoot, expanded);
  }, [repoRoot, expanded]);

  // Git の状態が更新されたとき (フォーカス復帰・ファイル変更・Git 操作の後) に中身も取り直す。
  // ファイル変更の監視は表示中フォルダの直下だけなので、ツリー側はこの契機で追従する。
  // 無視 / 管理外の判定も取り直す (コミットで新規ファイルが管理下になる、.gitignore の変更など、
  // フォルダの中身の名前が変わらなくても判定は変わるため)
  const statusSeen = useRef(status);
  useEffect(() => {
    if (statusSeen.current === status) return;
    statusSeen.current = status;
    statusKey.current = {};
    reloadAll();
  }, [status, reloadAll]);

  // 一覧で開いているフォルダがリポジトリ内なら、その中身は一覧の内容で置き換える
  const initialEntries = useRef(explorerEntries);
  useEffect(() => {
    if (explorerEntries === initialEntries.current) return;
    const rel = relOf(explorerPath, repoRoot);
    if (rel === null) return;
    const entries = explorerEntries.filter((e) => e.name !== '.git');
    setChildren((c) => ({ ...c, [rel]: entries }));
    checkEntriesStatus(rel, entries);
  }, [explorerPath, explorerEntries, repoRoot, checkEntriesStatus]);

  /** rel の祖先を展開し、描画後に見える位置へスクロールする */
  const reveal = useCallback(
    (rel: string) => {
      const ancestors = ancestorsOf(rel);
      pendingScroll.current = true;
      const missing = ancestors.filter((p) => !expandedRef.current.has(p));
      if (missing.length === 0) return;
      setExpanded((s) => new Set([...s, ...missing]));
      for (const p of missing) load(p);
    },
    [load],
  );

  // エディタで表示中のファイル (プレビュー表示を含む) を選択状態にして、ツリー上で見える位置まで展開する
  const activeFile = view === 'editor' ? editorPath : null;
  useEffect(() => {
    if (!activeFile) return;
    const rel = relOf(activeFile, repoRoot);
    if (rel === null || rel === '') return;
    setSelected(rel);
    reveal(rel);
  }, [activeFile, repoRoot, reveal]);

  const rows = useMemo(() => {
    const out: Row[] = [];
    /** parentCode: 親フォルダが無視 / 管理外なら、配下も同じ扱いにする */
    const walk = (dir: string, depth: number, parentCode: OverlayCode | undefined) => {
      const kids = children[dir];
      if (kids === undefined || kids === 'loading') {
        out.push({ type: 'note', key: `${dir}:loading`, text: '読み込み中…', depth });
        return;
      }
      if (kids === 'error') {
        out.push({ type: 'note', key: `${dir}:error`, text: '(開けません)', depth });
        return;
      }
      const st = dirStatus[dir];
      const list = sortEntries(kids, 'name', true, showHidden);
      if (dir === '' && list.length === 0) {
        out.push({ type: 'note', key: ':empty', text: '(空のフォルダ)', depth });
      }
      for (const entry of list) {
        const rel = dir ? `${dir}/${entry.name}` : entry.name;
        const dirCode: OverlayCode | undefined =
          parentCode === 'ignored' || st?.ignored.has(entry.name)
            ? 'ignored'
            : parentCode === 'untracked' || st?.untracked.has(entry.name)
              ? 'untracked'
              : undefined;
        out.push({ type: 'entry', entry, rel, depth, dirCode });
        if (entry.type === 'dir' && expanded.has(rel)) walk(rel, depth + 1, dirCode);
      }
    };
    walk('', 0, undefined);
    return out;
  }, [children, expanded, dirStatus, showHidden]);

  // 選択の移動や reveal の後、選択中の行を見える位置へスクロールする
  useEffect(() => {
    if (!pendingScroll.current) return;
    const el = rootRef.current?.querySelector('[data-selected="true"]');
    if (!el) return;
    pendingScroll.current = false;
    el.scrollIntoView({ block: 'nearest' });
  });

  const setOpen = (rel: string, open: boolean) => {
    if (open === expanded.has(rel)) return;
    setExpanded((s) => {
      const next = new Set(s);
      if (open) next.add(rel);
      else next.delete(rel);
      return next;
    });
    if (open) load(rel);
  };

  const activate = (entry: FsEntry, rel: string) => {
    setSelected(rel);
    if (entry.type === 'dir') {
      setOpen(rel, !expanded.has(rel));
      syncExplorerFolder(entry.path);
    } else openWithDefault(entry);
  };

  const select = (rel: string | null) => {
    setSelected(rel);
    pendingScroll.current = true;
  };

  /** 名前の変更・移動で rel が変わったら、展開状態も新しいパスへ引き継ぐ */
  const moveExpanded = (from: string, to: string) => {
    setExpanded((s) => {
      if (![...s].some((r) => r === from || isUnderRel(r, from))) return s;
      return new Set([...s].map((r) => (r === from ? to : isUnderRel(r, from) ? to + r.slice(from.length) : r)));
    });
  };

  /**
   * 移動 (from → to は絶対パス) に合わせて展開状態を引き継ぎ、1 件なら移動後の項目を選択して見える位置へ出す。
   * ドラッグ & ドロップでの移動の後と、移動・名前の変更を「元に戻す」で戻した後に使う
   */
  const followMoves = (moves: { from: string; to: string }[]) => {
    for (const { from, to } of moves) {
      const f = relOf(from, repoRoot);
      const t = relOf(to, repoRoot);
      if (f && t) moveExpanded(f, t);
    }
    const movedRel = moves.length === 1 ? relOf(moves[0].to, repoRoot) : null;
    if (movedRel) {
      setSelected(movedRel);
      reveal(movedRel);
    }
  };

  /** 名前の変更 (F2 / 右クリック)。変更後の項目を選択し、「元に戻す」付きのトーストを出す */
  const renameRow = (entry: FsEntry, rel: string) => {
    void promptDialog('名前の変更', entry.name, { selectStem: entry.type !== 'dir' }).then(async (name) => {
      if (name && name !== entry.name) {
        const dest = await renameEntry(entry.path, name, { undoable: true, onUndoMoves: followMoves });
        const destRel = dest ? relOf(dest, repoRoot) : null;
        if (destRel) {
          moveExpanded(rel, destRel);
          select(destRel);
        }
      }
      rootRef.current?.focus();
    });
  };

  /**
   * 削除 (Delete はゴミ箱へ、Shift+Delete は確認のうえ完全に削除)。
   * 削除できたら次の行 (無ければ前の行) を選択する。ゴミ箱へ送った場合は「元に戻す」で戻せる
   */
  const deleteRow = (rel: string, path: string, permanent: boolean, entryRows: Extract<Row, { type: 'entry' }>[]) => {
    const idx = entryRows.findIndex((r) => r.rel === rel);
    const next = entryRows.slice(idx + 1).find((r) => !isUnderRel(r.rel, rel)) ?? entryRows[idx - 1];
    void deleteSelection(permanent, [path], { undoable: true }).then((ok) => {
      if (ok) select(next?.rel ?? null);
      rootRef.current?.focus();
    });
  };

  /** 行の右クリックメニュー。ファイルタブの一覧と同じ項目を、右クリックした項目 1 件を対象に出す */
  const openRowMenu = (e: React.MouseEvent, entry: FsEntry, rel: string, dirCode: OverlayCode | undefined) => {
    e.preventDefault();
    // 空白のメニュー (openRootMenu) へバブリングさせない
    e.stopPropagation();
    setSelected(rel);
    const dir = parentPath(entry.path);
    const untracked = dirCode === 'untracked' || useGit.getState().overlay[entry.path] === 'untracked';
    openMenuWithGitignore(e.clientX, e.clientY, entry.type === 'dir' ? entry.path : null, (gitignoreMissing) =>
      entryMenuItems({
        entry,
        targets: [entry],
        fileDir: dir,
        untracked,
        openInNewWindow: openDirInNewWindow,
        dualPaneLeft: dir,
        rename: () => renameRow(entry, rel),
        gitignoreMissing,
        undoableDelete: true,
      }),
    );
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    const entryRows = rows.filter((r): r is Extract<Row, { type: 'entry' }> => r.type === 'entry');
    if (entryRows.length === 0) return;
    const idx = entryRows.findIndex((r) => r.rel === selected);
    const cur = idx >= 0 ? entryRows[idx] : null;
    const isDir = cur?.entry.type === 'dir';
    switch (e.key) {
      case 'ArrowDown':
        select(entryRows[Math.min(idx + 1, entryRows.length - 1)].rel);
        break;
      case 'ArrowUp':
        select(entryRows[Math.max(idx - 1, 0)].rel);
        break;
      case 'Home':
        select(entryRows[0].rel);
        break;
      case 'End':
        select(entryRows[entryRows.length - 1].rel);
        break;
      case 'ArrowRight':
        if (!cur || !isDir) return;
        if (!expanded.has(cur.rel)) setOpen(cur.rel, true);
        else if (entryRows[idx + 1]?.depth === cur.depth + 1) select(entryRows[idx + 1].rel);
        break;
      case 'ArrowLeft':
        if (!cur) return;
        if (isDir && expanded.has(cur.rel)) setOpen(cur.rel, false);
        else if (cur.depth > 0) select(parentRel(cur.rel));
        break;
      case 'Enter':
        if (!cur) return;
        activate(cur.entry, cur.rel);
        break;
      case 'F2':
        if (!cur) return;
        renameRow(cur.entry, cur.rel);
        break;
      case 'Delete':
        if (!cur) return;
        deleteRow(cur.rel, cur.entry.path, e.shiftKey, entryRows);
        break;
      default:
        return;
    }
    e.preventDefault();
  };

  // --- ドラッグ & ドロップ (フォルダへ移動。ファイルの上に落とすとそのファイルのフォルダへ、空白はルートへ) ---

  const clearExpandTimer = () => {
    if (expandTimer.current) window.clearTimeout(expandTimer.current.id);
    expandTimer.current = null;
  };

  /** 閉じたフォルダの上でしばらく待ったら開く */
  const scheduleExpand = (rel: string | null) => {
    if (expandTimer.current?.rel === rel) return;
    clearExpandTimer();
    if (rel === null || expandedRef.current.has(rel)) return;
    expandTimer.current = {
      rel,
      id: window.setTimeout(() => {
        expandTimer.current = null;
        setOpen(rel, true);
      }, DRAG_EXPAND_DELAY),
    };
  };

  const endDrag = () => {
    dragSrc.current = null;
    setDropTarget(null);
    clearExpandTimer();
  };

  /** srcs を destRel へ移動できるか (自分自身・自分の配下・今と同じフォルダへは移動しない) */
  const canMoveTo = (srcs: string[], destRel: string) =>
    srcs.every((src) => {
      const srcRel = relOf(src, repoRoot);
      if (srcRel === null) return true; // リポジトリの外 (ファイル一覧から) は移動先だけ見る
      return srcRel !== destRel && !isUnderRel(destRel, srcRel) && parentRel(srcRel) !== destRel;
    });

  const onDragStart = (e: React.DragEvent, entry: FsEntry, rel: string) => {
    setSelected(rel);
    dragSrc.current = [entry.path];
    e.dataTransfer.setData(DRAG_TYPE, JSON.stringify([entry.path]));
    // ファイル一覧へ落とした場合は Ctrl でコピーもできる (ツリーへ落とすと常に移動)
    e.dataTransfer.effectAllowed = 'copyMove';
  };

  /** 行 (row が null なら空白) の上を通過中。ドロップできる場所なら受け入れて強調する */
  const onDragOverTarget = (e: React.DragEvent, row: { entry: FsEntry; rel: string } | null) => {
    if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.stopPropagation();
    const destRel = row ? (row.entry.type === 'dir' ? row.rel : parentRel(row.rel)) : '';
    scheduleExpand(row?.entry.type === 'dir' ? row.rel : null);
    if (dragSrc.current && !canMoveTo(dragSrc.current, destRel)) {
      // preventDefault しない = ドロップ不可 (禁止カーソル)
      setDropTarget(null);
      return;
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    setDropTarget(destRel);
  };

  const onDragLeaveTree = (e: React.DragEvent) => {
    // ツリーの外へ出たときだけ強調を消す (行から行への移動でも dragleave は起きる)
    if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return;
    setDropTarget(null);
    clearExpandTimer();
  };

  const onDrop = (e: React.DragEvent) => {
    const destRel = dropTarget;
    endDrag();
    const raw = e.dataTransfer.getData(DRAG_TYPE);
    if (!raw || destRel === null) return;
    e.preventDefault();
    e.stopPropagation();
    let srcs: string[];
    try {
      srcs = JSON.parse(raw) as string[];
    } catch {
      return;
    }
    if (!Array.isArray(srcs) || srcs.length === 0 || !canMoveTo(srcs, destRel)) return;
    void moveEntries(srcs, absOf(destRel), { undoable: true, onUndoMoves: followMoves }).then((items) => {
      if (!items || items.length === 0) return;
      followMoves(items.map((i) => ({ from: i.src, to: i.dest })));
      rootRef.current?.focus();
    });
  };

  useEffect(() => () => clearExpandTimer(), []);

  const collapseAll = () => setExpanded(new Set());

  const refresh = () => {
    statusKey.current = {};
    reloadAll();
    void refreshStatus();
  };

  /** 行以外の空白の右クリックメニュー。ファイルタブの空白と同じ項目を、リポジトリのルートを対象に出す */
  const openRootMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    openMenuWithGitignore(e.clientX, e.clientY, repoRoot, (gitignoreMissing) =>
      folderMenuItems({ dir: repoRoot, openInNewWindow: openDirInNewWindow, refresh, gitignoreMissing }),
    );
  };

  const label = repoLabel || baseName(repoRoot) || repoRoot;

  return (
    <div className={cx('project')} onContextMenu={openRootMenu}>
      <div className={cx('project-head')}>
        <span className={cx('project-title')} title={repoRoot}>
          {label}
          {status?.branch && <span className={cx('project-branch')}> ({status.branch})</span>}
        </span>
        <button className={cx('project-action')} title="最新の情報に更新" onClick={refresh}>
          <RefreshIcon />
        </button>
        <button className={cx('project-action')} title="すべて折りたたむ" onClick={collapseAll}>
          <CollapseAllIcon />
        </button>
      </div>
      <div
        ref={rootRef}
        className={cx(`project-tree side-body${dropTarget === '' ? ' drop-root' : ''}`)}
        role="tree"
        aria-label={label}
        tabIndex={0}
        onKeyDown={onKeyDown}
        onDragOver={(e) => onDragOverTarget(e, null)}
        onDragLeave={onDragLeaveTree}
        onDrop={onDrop}
      >
        {rows.map((row) => {
          const indent = 4 + row.depth * 14;
          if (row.type === 'note') {
            return (
              <div key={row.key} className={cx('tree-note')} style={{ paddingLeft: indent + 20 }}>
                {row.text}
              </div>
            );
          }
          const { entry, rel, dirCode } = row;
          const isDir = entry.type === 'dir';
          const isOpen = isDir && expanded.has(rel);
          const active = selected === rel;
          return (
            <div
              key={rel}
              role="treeitem"
              aria-level={row.depth + 1}
              aria-expanded={isDir ? isOpen : undefined}
              aria-selected={active}
              data-selected={active}
              className={cx(
                `side-item tree-item project-item${active ? ' active' : ''}${entry.hidden ? ' hidden-entry' : ''}${
                  isDir && dropTarget === rel ? ' drop-target' : ''
                }`,
              )}
              style={{ paddingLeft: indent }}
              title={entry.path}
              draggable
              onClick={() => activate(entry, rel)}
              onContextMenu={(e) => openRowMenu(e, entry, rel, dirCode)}
              onDragStart={(e) => onDragStart(e, entry, rel)}
              onDragEnd={endDrag}
              onDragOver={(e) => onDragOverTarget(e, { entry, rel })}
            >
              <span className={cx(`tree-twisty${isDir ? '' : ' leaf'}`)}>
                <Chevron open={isOpen} />
              </span>
              <span className={cx('side-icon')}>
                {isDir ? (isOpen ? '📂' : '📁') : fileIcon(entry)}
                <GitOverlay path={entry.path} dirCode={dirCode} />
              </span>
              <span className={cx('side-label')}>{entry.name}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}
