import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Panel, PanelGroup, PanelResizeHandle } from 'react-resizable-panels';
import { api } from '../../api/client';
import { confirmDialog, promptDialog } from '../../stores/dialog';
import { useGit } from '../../stores/git';
import { isLiveReview, unresolvedByPath, useReview } from '../../stores/review';
import { reviewFileFromUrl, useUi, WORKTREE_REVIEW_ID } from '../../stores/ui';
import { toastError, useToast } from '../../stores/toast';
import { useContextMenu, type MenuItem } from '../../components/ContextMenu';
import { copyPathItems } from '../../lib/copyPath';
import { dirOpenMenuItems, fileOpenMenuItems, pruneMenuItems } from '../../lib/openMenu';
import {
  loadReviewDiffScroll,
  loadReviewView,
  saveReviewDiffScroll,
  saveReviewView,
} from '../../lib/reviewViewMemory';
import { baseName, parentPath } from '../../lib/paths';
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
import { Chevron } from '../../app/FolderTree';
import { FileListModeToggle } from '../../components/FileListModeToggle';
import { ReviewFileDiff } from './ReviewFileDiff';
import { openReviewExportDialog } from './ReviewExportDialog';
import type { CommitFile } from '../../types';
import styles from './Review.module.scss';
import { createCssModuleClassNames } from '../../lib/cssModule';

const cx = createCssModuleClassNames(styles);

const STATUS_LABEL: Record<string, string> = {
  A: '追加',
  M: '変更',
  D: '削除',
  R: '名前変更',
  C: 'コピー',
  T: '種別変更',
};

/** ツリー表示の 1 階層ぶんの字下げ (px) */
const TREE_INDENT = 16;
/** ファイル一覧の表示形式 (localStorage)。レビューをまたいで共通 */
const FILE_LIST_MODE_KEY = 'review:fileListMode';

/** レビュー詳細: 左に変更ファイル一覧、右にその差分 (GitHub の PR と同じ構成) */
export function ReviewDetail({ id }: { id: number }) {
  const detail = useReview((s) => s.detail);
  const loading = useReview((s) => s.detailLoading);
  const [filter, setFilter] = useState(() => loadReviewView(id)?.filter ?? '');
  const [listMode, setListMode] = useState<FileListMode>(() => loadFileListMode(FILE_LIST_MODE_KEY));
  /** ツリー表示で折り畳んだフォルダ (ルートからのパス) */
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(
    () => new Set(loadReviewView(id)?.collapsedDirs ?? []),
  );
  /** 選択中ファイル。URL (&rfile=) と同期していて、戻る/進むでも変わる */
  const selected = useReview((s) => s.currentFile);
  const [summaryOpen, setSummaryOpen] = useState(false);
  const [summary, setSummary] = useState('');
  const [refreshing, setRefreshing] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const diffRef = useRef<HTMLDivElement>(null);
  /**
   * 差分ペインの復元待ちスクロール位置 (sessionStorage 由来)。
   * 差分は非同期に読み込まれるので、ReviewFileDiff の描画完了 (onRendered) を待って適用する。
   * 待っている間は内容の入れ替えで scrollTop が 0 に丸められるため、その scroll イベントは保存しない
   */
  const pendingDiffScroll = useRef<number | null>(null);
  const diffSaveTimer = useRef<ReturnType<typeof setTimeout>>();
  /** 未コミットの変更は表示中のリポジトリの作業ツリーから求めるので、リポジトリが変わったら読み直す */
  const worktreeRepo = useGit((s) => (id === WORKTREE_REVIEW_ID ? s.repoRoot : null));
  /**
   * 差分が自動で更新される種類 (HEAD が対象 / 未コミットの変更) で、詳細を読み直した回数。
   * 開いているファイルの差分も、表示を保ったまま取り直させる (ReviewFileDiff)
   */
  const [reloadKey, setReloadKey] = useState(0);
  const menuConfig = useUi((s) => s.menuConfig);
  const live = detail ? isLiveReview(detail.review) : id === WORKTREE_REVIEW_ID;

  useEffect(() => {
    void useReview.getState().loadDetail(id).catch(toastError);
  }, [id, worktreeRepo]);

  // HEAD の移動 (コミット・ブランチ切り替え) やファイルの変更は Git の状態の更新として届くので、
  // そのたびに差分を取り直す (status はファイル変更の WS 通知・フォーカス復帰・Git 操作のあとに更新される)
  useEffect(() => {
    if (!live) return;
    return useGit.subscribe((s, prev) => {
      if (!s.status || s.status === prev.status) return;
      void useReview
        .getState()
        .loadDetail(id, { silent: true })
        .then(() => setReloadKey((k) => k + 1))
        .catch(() => undefined);
    });
  }, [live, id]);

  const reload = () => {
    void useReview
      .getState()
      .loadDetail(id, { silent: true })
      .then(() => setReloadKey((k) => k + 1))
      .catch(toastError);
  };

  useEffect(() => {
    if (detail) setSummary(detail.review.summary);
  }, [detail?.review.id, detail?.review.summary]);

  const files = detail?.files ?? [];
  const filtered = useMemo(() => {
    const f = filter.trim().toLowerCase();
    if (!f) return files;
    // 名前変更は変更前のパスでもヒットさせる
    return files.filter(
      (x) => x.path.toLowerCase().includes(f) || (x.oldPath ?? '').toLowerCase().includes(f),
    );
  }, [files, filter]);

  const tree = useMemo(() => (listMode === 'tree' ? buildFileTree(filtered) : null), [listMode, filtered]);
  /** 表示順のファイル (ツリー表示ではフォルダ → ファイルの順に並び替わる。折り畳みは無視) */
  const ordered = useMemo(() => (tree ? filesInTreeOrder(tree) : filtered), [tree, filtered]);

  // 選択中のファイルが一覧から消えたら先頭を選び直す (ユーザー操作ではないので履歴には積まない)。
  // URL に選択ファイルが無い (sessionStorage から復元した直後) 場合も URL へ反映する
  useEffect(() => {
    if (ordered.length === 0) return;
    const target = selected && ordered.some((f) => f.path === selected) ? selected : ordered[0].path;
    if (target !== selected || reviewFileFromUrl() !== target) {
      useReview.getState().selectFile(target, true);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ordered, selected]);

  const changeCollapsed = (next: ReadonlySet<string>) => {
    setCollapsed(next);
    saveReviewView(id, { collapsedDirs: [...next] });
  };

  // 選択中のファイル (戻る/進むで変わった場合も) が折り畳んだフォルダの中にあれば、そのフォルダを開く
  useEffect(() => {
    if (!selected || listMode !== 'tree') return;
    const inside = [...collapsed].filter((d) => selected.startsWith(`${d}/`));
    if (inside.length === 0) return;
    const next = new Set(collapsed);
    for (const d of inside) next.delete(d);
    changeCollapsed(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selected, listMode]);

  // 別タブから戻った際のファイル一覧のスクロール位置復元 (一覧は detail から同期的に描画される)
  useEffect(() => {
    const saved = loadReviewView(id);
    if (saved && listRef.current) listRef.current.scrollTop = saved.listScrollTop;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [detail?.review.id]);

  /**
   * 差分ペインのスクロール位置: 表示するファイルが変わる (クリック・戻る/進む・別タブから戻る・
   * 「最新に更新」で差分を取り直す) たびに、保存済みの位置を復元待ちにする。
   * クリーンアップで直前のファイルの最終位置を保存する (DOM が入れ替わる前に読むため layout effect)。
   * 差分が自動で更新される種類はコミットが変わっても表示を保ったまま取り直すので、復元し直さない。
   */
  const baseCommit = live ? '' : detail?.review.baseCommit;
  const headCommit = live ? '' : detail?.review.headCommit;
  useLayoutEffect(() => {
    if (!selected) {
      pendingDiffScroll.current = null;
      return;
    }
    const path = selected;
    pendingDiffScroll.current = loadReviewDiffScroll(id, path);
    return () => {
      clearTimeout(diffSaveTimer.current);
      // 復元前に離れた場合は、丸められた scrollTop で保存済みの位置を上書きしない
      if (pendingDiffScroll.current !== null) return;
      if (diffRef.current) saveReviewDiffScroll(id, path, diffRef.current.scrollTop);
    };
  }, [id, selected, baseCommit, headCommit]);

  /** ReviewFileDiff の描画完了: 復元待ちの位置を適用する */
  const onDiffRendered = () => {
    const el = diffRef.current;
    const target = pendingDiffScroll.current;
    if (!el || target === null) return;
    el.scrollTop = target;
    pendingDiffScroll.current = null;
  };

  const onDiffScroll = (top: number) => {
    if (!selected || pendingDiffScroll.current !== null) return;
    const path = selected;
    clearTimeout(diffSaveTimer.current);
    diffSaveTimer.current = setTimeout(() => saveReviewDiffScroll(id, path, top), 150);
  };

  if (!detail) {
    return (
      <div className={cx('empty-hint')}>
        <div>{loading ? '読み込み中…' : 'レビューが見つかりません (削除された可能性があります)'}</div>
        {!loading && (
          <button className={cx('status-btn')} onClick={() => useReview.getState().backToList()}>
            ← 一覧
          </button>
        )}
      </div>
    );
  }

  const { review, comments, viewed, available, headExists, newCommits } = detail;
  // 古いサーバの応答 (項目なし) でも動くように既定値を補う
  const newBaseCommits = detail.newBaseCommits ?? 0;
  const direct = review.compare === 'direct';
  const readOnly = review.status === 'closed';
  const worktree = review.kind === 'worktree';
  const unresolved = unresolvedByPath(comments);
  const viewedSet = new Set(viewed);
  const current = files.find((f) => f.path === selected) ?? null;

  const selectFile = (f: CommitFile) => {
    if (f.path !== selected) useReview.getState().selectFile(f.path);
  };

  const changeFilter = (v: string) => {
    setFilter(v);
    saveReviewView(id, { filter: v });
  };

  const changeListMode = (mode: FileListMode) => {
    setListMode(mode);
    saveFileListMode(FILE_LIST_MODE_KEY, mode);
  };

  /**
   * ファイル / フォルダの行の右クリックメニュー。「開く」「パスをコピー」はファイルタブと同じ内容。
   * 開く対象は作業ツリーの現在の内容 (差分ペインの「開く」ボタンと同じ)。
   * 作業ツリーに無い (削除されたファイル、配下がすべて削除されたフォルダ) 場合は「開く」を出さない
   */
  const openRowMenu = (e: React.MouseEvent, relPath: string, isDir: boolean, exists: boolean) => {
    e.preventDefault();
    e.stopPropagation();
    const abs = `${review.repo}/${relPath}`;
    const items: MenuItem[] = [];
    if (exists) {
      const openItems = pruneMenuItems(isDir ? dirOpenMenuItems(abs) : fileOpenMenuItems(abs), menuConfig);
      if (openItems.length > 0) items.push({ label: '開く', submenu: openItems });
    }
    const copyPathMenu = pruneMenuItems(
      [
        {
          id: 'groupCopyPath',
          label: 'パスをコピー',
          submenu: [
            ...copyPathItems('リポジトリの相対パスをコピー', relPath),
            ...copyPathItems('パスをコピー', abs),
          ],
        },
      ],
      menuConfig,
    );
    if (copyPathMenu.length > 0) {
      if (items.length > 0) items.push({ separator: true });
      items.push(...copyPathMenu);
    }
    if (items.length === 0) return;
    useContextMenu.getState().open(e.clientX, e.clientY, items);
  };

  /** ファイルの行。ツリー表示 (depth あり) では字下げし、フォルダのパスは出さない */
  const renderFile = (f: CommitFile, depth: number | null) => {
    const n = unresolved.get(f.path) ?? 0;
    const dir = depth === null ? parentPath(f.path) : '';
    return (
      <div
        key={f.path}
        className={cx(
          `rv-file${f.path === selected ? ' selected' : ''}${viewedSet.has(f.path) ? ' viewed' : ''}`,
        )}
        style={depth === null ? undefined : { paddingLeft: 8 + depth * TREE_INDENT }}
        onClick={() => selectFile(f)}
        onContextMenu={(e) => openRowMenu(e, f.path, false, f.status !== 'D')}
        title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
      >
        <input
          type="checkbox"
          className={cx('rv-viewed')}
          checked={viewedSet.has(f.path)}
          title="確認済み"
          onClick={(e) => e.stopPropagation()}
          onChange={(e) => void toggleViewed(f, e.target.checked)}
        />
        <span className={cx(`rv-st st-${f.status}`)} title={STATUS_LABEL[f.status] ?? f.status}>
          {f.status}
        </span>
        <span className={cx('rv-file-name')}>
          {baseName(f.path)}
          {dir && dir !== f.path && <span className={cx('rv-file-dir')}>{dir}</span>}
        </span>
        {n > 0 && <span className={cx('rv-file-comments')}>{n}</span>}
      </div>
    );
  };

  /** フォルダの行。クリックで開閉する。折り畳み中は配下の未解決コメント数を出す */
  const renderDir = (d: FileTreeDir<CommitFile>, depth: number) => {
    const open = !collapsed.has(d.path);
    const under = filesUnder(d);
    const allViewed = under.every((f) => viewedSet.has(f.path));
    const n = open ? 0 : under.reduce((sum, f) => sum + (unresolved.get(f.path) ?? 0), 0);
    return (
      <div
        key={`dir:${d.path}`}
        className={cx(`rv-file rv-dir${allViewed ? ' viewed' : ''}`)}
        style={{ paddingLeft: 8 + depth * TREE_INDENT }}
        onClick={() => changeCollapsed(toggleCollapsed(collapsed, d.path))}
        onContextMenu={(e) => openRowMenu(e, d.path, true, under.some((f) => f.status !== 'D'))}
        title={d.path}
      >
        <Chevron open={open} />
        <span className={cx('rv-file-name')}>{d.name}</span>
        {n > 0 && <span className={cx('rv-file-comments')}>{n}</span>}
      </div>
    );
  };

  const toggleViewed = async (f: CommitFile, next: boolean) => {
    useReview.getState().setViewedLocal(f.path, next);
    // 差分が自動で更新される種類は DB に持たず、タブ内でだけ覚える (読み直しても消えないように)
    if (live) {
      saveReviewView(id, { viewed: useReview.getState().detail?.viewed ?? [] });
      return;
    }
    try {
      await api.reviewSetViewed(id, f.path, next);
    } catch (e) {
      useReview.getState().setViewedLocal(f.path, !next);
      toastError(e);
    }
  };

  const rename = async () => {
    const title = await promptDialog('レビュー名', review.title);
    if (title === null) return;
    try {
      const r = await api.reviewUpdate(id, { title });
      useReview.getState().applyReview(r.review);
    } catch (e) {
      toastError(e);
    }
  };

  const saveSummary = async () => {
    if (summary === review.summary) return;
    try {
      const r = await api.reviewUpdate(id, { summary });
      useReview.getState().applyReview(r.review);
    } catch (e) {
      toastError(e);
    }
  };

  const refresh = async () => {
    setRefreshing(true);
    try {
      const r = await api.reviewRefresh(id);
      useReview.getState().applyReview(r.review);
      await useReview.getState().loadDetail(id, { silent: true });
      useToast
        .getState()
        .show(
          'success',
          r.changed.length === 0
            ? '最新の状態です'
            : `${r.changed.length} ファイルの差分を更新しました (位置ずれの可能性があるコメント: ${r.outdated} 件)`,
        );
    } catch (e) {
      toastError(e);
    } finally {
      setRefreshing(false);
    }
  };

  const setStatus = async (status: 'open' | 'closed') => {
    try {
      const r = await api.reviewSetStatus(id, status);
      useReview.getState().applyReview(r.review);
    } catch (e) {
      toastError(e);
    }
  };

  const remove = async () => {
    const ok = await confirmDialog(
      'レビューを削除しますか?',
      `「${review.title}」とコメント ${review.comments} 件を削除します (元に戻せません)`,
      true,
    );
    if (!ok) return;
    try {
      await api.reviewDelete(id);
      useReview.getState().removeReview(id);
    } catch (e) {
      toastError(e);
    }
  };

  return (
    <div className={cx('rv-detail')}>
      <div className={cx('rv-head')}>
        <button className={cx('status-btn')} onClick={() => useReview.getState().backToList()}>
          ← 一覧
        </button>
        {worktree ? (
          <span className={cx('rv-status worktree')}>未コミット</span>
        ) : (
          <span className={cx(`rv-status ${review.status}`)}>
            {review.status === 'open' ? 'レビュー中' : 'クローズ'}
          </span>
        )}
        <span
          className={cx('rv-title')}
          title={review.title}
          onDoubleClick={worktree ? undefined : () => void rename()}
        >
          {review.title}
        </span>
        <span className={cx('rv-branches')}>
          {worktree ? (
            <>
              <code className={cx('rv-code-live')}>作業ツリー</code> → <code>HEAD</code>
              {review.baseBranch !== 'HEAD' && <span>({review.baseBranch})</span>}
              {headExists && <span className={cx('rv-hashes')}>{review.baseCommit.slice(0, 7)}</span>}
            </>
          ) : (
            <>
              {/* 名前が既定 (head → base) のままならタイトルと重複するのでブランチ名は省く */}
              {review.title !== `${review.headBranch} → ${review.baseBranch}` && (
                <>
                  <code className={cx(live ? 'rv-code-live' : '')}>{review.headBranch}</code> →{' '}
                  <code>{review.baseBranch}</code>
                </>
              )}
              {available && (
                <span className={cx('rv-hashes')}>
                  {review.baseCommit.slice(0, 7)} … {review.headCommit.slice(0, 7)}
                </span>
              )}
              <span
                className={cx('rv-compare-tag')}
                title={
                  direct
                    ? `${review.baseBranch} の先端と対象を直接比較 (git diff base..head)`
                    : `${review.baseBranch} から分岐したあとの変更 (git diff base...head)`
                }
              >
                {direct ? '2 点比較' : '3 点比較'}
              </span>
            </>
          )}
        </span>
        <span className={cx('rv-head-spacer')} />
        {live && (
          <button className={cx('status-btn')} title="差分を取り直す" onClick={reload}>
            再読込
          </button>
        )}
        {/* コメントを保存しない種類は、概要 (Markdown 出力の冒頭) と出力も使わない */}
        {!live && (
          <>
            <button className={cx('status-btn')} onClick={() => setSummaryOpen((v) => !v)}>
              概要
            </button>
            <button className={cx('status-btn')} onClick={() => openReviewExportDialog(id)}>
              Markdown 出力
            </button>
          </>
        )}
        {/* 未コミットの変更は一覧に固定の項目なので、名前変更・クローズ・削除はできない */}
        {!worktree && (
          <>
            <button className={cx('status-btn')} onClick={() => void rename()}>
              名前変更
            </button>
            <button
              className={cx('status-btn')}
              onClick={() => void setStatus(review.status === 'open' ? 'closed' : 'open')}
            >
              {review.status === 'open' ? 'クローズ' : '再オープン'}
            </button>
            <button className={cx('status-btn danger')} onClick={() => void remove()}>
              削除
            </button>
          </>
        )}
      </div>

      {live && !readOnly && (
        <div className={cx('rv-banner info')}>
          {worktree
            ? '作業ツリーの未コミットの変更 (ステージ済み・未ステージ・未追跡) を HEAD と比較しています。ファイルを保存すると差分も自動で更新されます。'
            : `${
                direct
                  ? `${review.baseBranch} の先端と HEAD を直接比較しています。`
                  : `${review.baseBranch} から分岐したあとの HEAD の変更を表示しています。`
              }コミットやブランチの切り替えで HEAD が動くと差分も自動で更新されます。`}
          {' '}行番号をクリック / ドラッグすると、ファイルのパスと行番号が入ったコメント欄が開きます (保存はされません。「コピー」でクリップボードへ)。
        </div>
      )}

      {summaryOpen && (
        <div className={cx('rv-summary')}>
          <textarea
            className={cx('rv-textarea')}
            value={summary}
            placeholder="レビュー全体のメモ (Markdown 出力の冒頭に入ります)"
            onChange={(e) => setSummary(e.target.value)}
            onBlur={() => void saveSummary()}
          />
        </div>
      )}

      {!available && (
        <div className={cx('rv-banner warn')}>
          {worktree
            ? '差分を表示できません (リポジトリを参照できません)。'
            : live
              ? direct
                ? `差分を表示できません (取り込み先 ${review.baseBranch} が見つかりません)。`
                : `差分を表示できません (取り込み先 ${review.baseBranch} が見つからないか、HEAD と共通の祖先がありません)。`
              : '差分を表示できません (リポジトリまたは対象コミットが失われています)。コメントは閲覧・出力できます。'}
        </div>
      )}
      {!headExists && review.closedReason === 'branch-deleted' && (
        <div className={cx('rv-banner')}>
          対象ブランチ <code>{review.headBranch}</code> が削除されたため、このレビューはクローズされました。
        </div>
      )}
      {(newCommits > 0 || newBaseCommits > 0) && (
        <div className={cx('rv-banner')}>
          <span>
            {newCommits > 0 && (
              <>
                <code>{review.headBranch}</code> に新しいコミットが {newCommits} 件あります。
              </>
            )}
            {newBaseCommits > 0 && (
              <>
                取り込み先 <code>{review.baseBranch}</code> に新しいコミットが {newBaseCommits} 件あります (2 点比較のため差分が変わります)。
              </>
            )}
            更新すると、差分が変わったファイルのコメントは「位置ずれの可能性」として扱われます。
          </span>
          <button className={cx('status-btn on')} disabled={refreshing} onClick={() => void refresh()}>
            {refreshing ? '更新中…' : '最新に更新'}
          </button>
        </div>
      )}

      <PanelGroup direction="horizontal" className={cx('rv-split')} autoSaveId="review-detail">
        <Panel defaultSize={24} minSize={14}>
          <div className={cx('rv-files')}>
            <div className={cx('rv-files-head')}>
              <input
                className={cx('rv-filter')}
                value={filter}
                placeholder="パスで絞り込み"
                onChange={(e) => changeFilter(e.target.value)}
              />
              <span className={cx('rv-count')}>
                {filtered.length}/{files.length}
              </span>
              <FileListModeToggle mode={listMode} onChange={changeListMode} />
            </div>
            <div
              className={cx('rv-file-list')}
              ref={listRef}
              onScroll={(e) => saveReviewView(id, { listScrollTop: e.currentTarget.scrollTop })}
            >
              {filtered.length === 0 ? (
                <div className={cx('empty-hint')}>
                  {files.length === 0
                    ? worktree
                      ? '未コミットの変更はありません'
                      : '変更されたファイルはありません'
                    : '一致するファイルはありません'}
                </div>
              ) : tree ? (
                flattenFileTree(tree, collapsed).map((r) =>
                  r.kind === 'dir' ? renderDir(r.node, r.depth) : renderFile(r.file, r.depth),
                )
              ) : (
                filtered.map((f) => renderFile(f, null))
              )}
            </div>
          </div>
        </Panel>
        <PanelResizeHandle className={cx('rv-resize')} />
        <Panel>
          <div
            className={cx('rv-diff-host')}
            ref={diffRef}
            onScroll={(e) => onDiffScroll(e.currentTarget.scrollTop)}
          >
            {!available ? (
              <div className={cx('empty-hint')}>差分を表示できません</div>
            ) : current ? (
              <ReviewFileDiff
                reviewId={id}
                kind={review.kind}
                reloadKey={reloadKey}
                file={current}
                comments={comments.filter((c) => c.path === current.path)}
                readOnly={readOnly}
                baseCommit={review.baseCommit}
                headCommit={review.headCommit}
                onRendered={onDiffRendered}
              />
            ) : (
              <div className={cx('empty-hint')}>ファイルを選択してください</div>
            )}
          </div>
        </Panel>
      </PanelGroup>
    </div>
  );
}
