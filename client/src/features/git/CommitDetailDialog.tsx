import { Fragment, useEffect, useRef, useState } from 'react';
import { create } from 'zustand';
import { api } from '../../api/client';
import { toastError } from '../../stores/toast';
import type { CommitFile, CommitFilesResult } from '../../types';
import { CommitFileDiff, commitFileLabel } from './CommitFileDiff';
import {
  COMMIT_FILE_LIST_MODE_KEY,
  CommitTreeDirName,
  CommitTreeFileName,
  dirChangeTotals,
  treeCellStyle,
} from './CommitFileTree';
import {
  buildFileTree,
  filesInTreeOrder,
  flattenFileTree,
  loadFileListMode,
  saveFileListMode,
  toggleCollapsed,
  type FileListMode,
  type FileTreeDir,
} from '../../lib/fileTree';
import { FileListModeToggle } from '../../components/FileListModeToggle';
import styles from './CommitDetailDialog.module.scss';
import { createCssModuleClassNames } from '../../lib/cssModule';
import { useDialogKeys } from '../../lib/dialogKeys';

const cx = createCssModuleClassNames(styles);

/**
 * コミットの詳細ダイアログ:
 * 左に基本情報と差分ファイル一覧、右に選択行の差分を表示する。
 * ログ/ブランチタブのコミット行のダブルクリックと、Stash 一覧の行から開く。
 *
 * stash は「退避時点のコミット」なので、差分の取得はコミット用の API
 * (commit-files / commit-file-patch = 第 1 親との差分) をそのまま流用できる。
 * ※ -u で退避した未追跡ファイルは第 3 親に入るため、この一覧には出ない。
 */

/** 呼び出し元ごとの見出し・情報欄・ボタンの差分 */
export interface CommitDetailOptions {
  /** 見出し (既定: 「コミットの詳細 — <ref>」) */
  title?: string;
  /** 「メッセージ」欄に出す文字列 (既定: 取得したコミットメッセージ) */
  message?: string;
  /** 日時欄のラベル (既定: 「日時」) */
  dateLabel?: string;
  /** 取得前に出しておく日時 (一覧が持っている値。取得できたらそちらを優先する) */
  date?: string;
  /** 情報欄に追加する行 (値が空の行は出さない) */
  rows?: { label: string; value: string }[];
  /** 主ボタンのラベル。押すと Promise が結果オブジェクトで解決する (省略時は「閉じる」のみ) */
  actionLabel?: string;
  /** 主ボタンの横に出すチェックボックス (主ボタンがあるときのみ)。状態は結果の checked で返す */
  actionCheck?: { label: string; checked: boolean };
  /**
   * 主ボタンの左に出す追加の操作 (Stash の削除など)。
   * 押すと詳細を開いたまま run を実行し、true が返ったら詳細を閉じる (Promise は null で解決する)。
   * false (確認ダイアログでのキャンセルや失敗) なら詳細を開いたままにする
   */
  extraAction?: { label: string; title?: string; danger?: boolean; run: () => Promise<boolean> };
}

/** 主ボタンで閉じたときの結果 (閉じるだけなら null) */
export interface CommitDetailResult {
  /** actionCheck のチェック状態 (actionCheck 未指定なら false) */
  checked: boolean;
}

/** 差分ファイルのステータス表示 (A/M/D/T/R/C) */
const FILE_STATUS: Record<string, { label: string; cls: string }> = {
  A: { label: '追加', cls: 'st-add' },
  M: { label: '修正', cls: 'st-mod' },
  D: { label: '削除', cls: 'st-del' },
  T: { label: '種別変更', cls: 'st-mod' },
  R: { label: '名前変更', cls: 'st-mod' },
  C: { label: 'コピー', cls: 'st-add' },
};

/** 一覧の表示順 (ツリー表示ではフォルダ → ファイルの順に並び替わる) */
function displayOrder(files: CommitFile[], mode: FileListMode): CommitFile[] {
  return mode === 'tree' ? filesInTreeOrder(buildFileTree(files)) : files;
}

interface Store {
  open: boolean;
  repo: string;
  /** 表示対象 (コミットハッシュ / stash@{n} などの rev) */
  target: string;
  options: CommitDetailOptions;
  resolve: ((v: CommitDetailResult | null) => void) | null;
  show: (
    repo: string,
    target: string,
    options: CommitDetailOptions,
    resolve: (v: CommitDetailResult | null) => void,
  ) => void;
  close: () => void;
}

const useStore = create<Store>((set) => ({
  open: false,
  repo: '',
  target: '',
  options: {},
  resolve: null,
  show: (repo, target, options, resolve) => set({ open: true, repo, target, options, resolve }),
  close: () => set({ open: false, target: '', resolve: null }),
}));

/** 詳細を開く。主ボタン (actionLabel) が押されたら結果オブジェクト、閉じたら null で解決する */
export function openCommitDetail(
  repo: string,
  target: string,
  options: CommitDetailOptions = {},
): Promise<CommitDetailResult | null> {
  return new Promise((resolve) => useStore.getState().show(repo, target, options, resolve));
}

export function CommitDetailDialog() {
  const { open, repo, target, options, resolve, close } = useStore();
  const [detail, setDetail] = useState<CommitFilesResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [checked, setChecked] = useState(false);
  /** 差分ファイル一覧の表示形式 (ログタブと共通。開くたびに読み直す) */
  const [listMode, setListMode] = useState<FileListMode>('list');
  /** ツリー表示で折り畳んだフォルダ (開いている間だけ) */
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const listRef = useRef<HTMLDivElement>(null);
  /** 追加の操作 (extraAction) の実行中。その間は閉じる・主ボタンを止める */
  const [extraBusy, setExtraBusy] = useState(false);

  /** action = 主ボタンで閉じたか (false なら「閉じる」扱いで null を返す) */
  const finish = (action: boolean) => {
    if (extraBusy) return;
    resolve?.(action ? { checked } : null);
    close();
  };

  const runExtraAction = async () => {
    const extra = options.extraAction;
    if (!extra || extraBusy) return;
    setExtraBusy(true);
    let done = false;
    try {
      done = await extra.run();
    } catch (e) {
      toastError(e);
    } finally {
      setExtraBusy(false);
    }
    if (done) {
      resolve?.(null);
      close();
    }
  };

  useEffect(() => {
    if (!open || !repo || !target) return;
    let stale = false;
    setLoading(true);
    setDetail(null);
    setSelectedPath(null);
    setFilter('');
    setCollapsed(new Set());
    const mode = loadFileListMode(COMMIT_FILE_LIST_MODE_KEY);
    setListMode(mode);
    api
      .gitCommitFiles(repo, target)
      .then((r) => {
        if (stale) return;
        setDetail(r);
        // 先頭行を選択して右に差分を出す
        setSelectedPath(displayOrder(r.files, mode)[0]?.path ?? null);
      })
      .catch((e) => {
        if (!stale) toastError(e);
      })
      .finally(() => {
        if (!stale) setLoading(false);
      });
    return () => {
      stale = true;
    };
  }, [open, repo, target]);

  // チェックボックスは開くたびに呼び出し元の初期値へ戻す
  useEffect(() => {
    if (open) setChecked(options.actionCheck?.checked ?? false);
  }, [open, options]);

  // 一覧が出たらフォーカスを移し、そのまま ↑↓ で行を選べるようにする
  useEffect(() => {
    if (open && detail) listRef.current?.focus();
  }, [open, detail]);

  // Enter = 主ボタン (無ければ閉じる) / Escape = 閉じる
  const dialogRef = useDialogKeys({
    enabled: open,
    onEnter: () => finish(!!options.actionLabel),
    onEscape: () => finish(false),
  });

  if (!open) return null;

  const allFiles = detail?.files ?? [];
  // パス部分一致で絞り込む (名前変更は変更前のパスでも引っかかるよう表示ラベルで判定)
  const matches = (f: (typeof allFiles)[number], text: string) =>
    commitFileLabel(f).toLowerCase().includes(text);
  const filterText = filter.trim().toLowerCase();
  const files = filterText ? allFiles.filter((f) => matches(f, filterText)) : allFiles;
  const selectedFile = files.find((f) => f.path === selectedPath) ?? null;
  /** ツリー表示の行 (折り畳んだフォルダの中身は含めない)。一覧表示では null */
  const treeRows = listMode === 'tree' ? flattenFileTree(buildFileTree(files), collapsed) : null;
  /** ↑↓ で移る先 = 表示中のファイル行 (折り畳んだフォルダの中は飛ばす) */
  const navFiles = treeRows ? treeRows.flatMap((r) => (r.kind === 'file' ? [r.file] : [])) : files;
  // 情報欄の「メッセージ」。呼び出し元の指定 (stash の一覧行など) を優先する
  const message = options.message ?? detail?.message ?? '';
  // 差分ヘッダの見出し: 生のハッシュは CommitFileDiff の既定 (先頭 7 桁) に任せ、
  // stash@{n} のような記号的な rev はそのまま出す
  const diffLabel = /^[0-9a-f]{40}$/i.test(target) ? undefined : target;

  /** ↑↓ で選択行を移動する (移動先が隠れていればスクロールして見せる) */
  const moveSelection = (delta: number) => {
    if (navFiles.length === 0) return;
    const idx = navFiles.findIndex((f) => f.path === selectedPath);
    const next = idx < 0 ? 0 : Math.min(navFiles.length - 1, Math.max(0, idx + delta));
    const path = navFiles[next].path;
    setSelectedPath(path);
    requestAnimationFrame(() => {
      listRef.current
        ?.querySelector(`[data-path="${CSS.escape(path)}"]`)
        ?.scrollIntoView({ block: 'nearest' });
    });
  };

  const changeFilter = (v: string) => {
    setFilter(v);
    // 選択行が絞り込みで消えたら先頭を選び直し、右ペインを空のままにしない
    const text = v.trim().toLowerCase();
    const next = text ? allFiles.filter((f) => matches(f, text)) : allFiles;
    if (!next.some((f) => f.path === selectedPath)) {
      setSelectedPath(displayOrder(next, listMode)[0]?.path ?? null);
    }
  };

  const changeListMode = (mode: FileListMode) => {
    setListMode(mode);
    saveFileListMode(COMMIT_FILE_LIST_MODE_KEY, mode);
  };

  /** ファイル行。ツリー表示 (depth あり) ではファイル名だけを字下げして出す */
  const fileRow = (f: CommitFile, depth: number | null) => {
    const st = FILE_STATUS[f.status] ?? { label: f.status, cls: 'st-mod' };
    const label = commitFileLabel(f);
    return (
      <tr
        key={f.path}
        data-path={f.path}
        className={cx(selectedPath === f.path ? 'selected' : '')}
        title={label}
        onClick={() => setSelectedPath(f.path)}
      >
        <td className={cx(`sd-status ${st.cls}`)}>{st.label}</td>
        {depth === null ? (
          <td className={cx("sd-path")}>{label}</td>
        ) : (
          <td className={cx("sd-path")} style={treeCellStyle(depth)}>
            <CommitTreeFileName file={f} />
          </td>
        )}
        <td className={cx("num sd-added")}>{f.binary ? '–' : `+${f.added ?? 0}`}</td>
        <td className={cx("num sd-deleted")}>{f.binary ? '–' : `−${f.deleted ?? 0}`}</td>
      </tr>
    );
  };

  /** フォルダ行。クリックで開閉し、追加 / 削除列には配下の合計を出す */
  const dirRow = (d: FileTreeDir<CommitFile>, depth: number) => {
    const total = dirChangeTotals(d);
    return (
      <tr key={`dir:${d.path}`} title={d.path} onClick={() => setCollapsed(toggleCollapsed(collapsed, d.path))}>
        <td className={cx('sd-status')} />
        <td className={cx('sd-path')} style={treeCellStyle(depth)}>
          <CommitTreeDirName dir={d} open={!collapsed.has(d.path)} />
        </td>
        <td className={cx('num sd-added sd-dir-total')}>+{total.added}</td>
        <td className={cx('num sd-deleted sd-dir-total')}>−{total.deleted}</td>
      </tr>
    );
  };

  const listKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      moveSelection(1);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      moveSelection(-1);
    }
  };

  return (
    <div ref={dialogRef} className={cx("dialog-backdrop nested")} onMouseDown={() => finish(false)}>
      <div className={cx("dialog commit-detail-dialog")} onMouseDown={(e) => e.stopPropagation()}>
        <div className={cx("dialog-title")}>{options.title ?? `コミットの詳細 — ${target}`}</div>

        <div className={cx("sd-body")}>
          <div className={cx("sd-left")}>
            <dl className={cx("sd-info")}>
              <dt>メッセージ</dt>
              <dd className={cx("sd-info-msg")}>{message || '(メッセージなし)'}</dd>
              <dt>{options.dateLabel ?? '日時'}</dt>
              <dd>{detail?.date || options.date || ''}</dd>
              {/* dl は grid なので dt/dd を直接の子に置く (Fragment で挟む) */}
              {(options.rows ?? [])
                .filter((r) => r.value)
                .map((r) => (
                  <Fragment key={r.label}>
                    <dt>{r.label}</dt>
                    <dd>{r.value}</dd>
                  </Fragment>
                ))}
              {detail && (
                <>
                  <dt>作成者</dt>
                  <dd>{detail.author}</dd>
                  <dt>コミット</dt>
                  <dd className={cx("sd-mono")}>{detail.hash.slice(0, 12)}</dd>
                </>
              )}
            </dl>

            <div className={cx("sd-list-head")}>
              <span>変更ファイル</span>
              <input
                className={cx("sd-filter")}
                type="text"
                placeholder="パスで絞り込み (部分一致)"
                value={filter}
                onChange={(e) => changeFilter(e.target.value)}
              />
              {detail && (
                <span className={cx("sd-count")}>
                  {files.length}/{allFiles.length} 件
                </span>
              )}
              <FileListModeToggle mode={listMode} onChange={changeListMode} />
            </div>
            {loading ? (
              <div className={cx("empty-hint")}>読み込み中…</div>
            ) : allFiles.length === 0 ? (
              <div className={cx("empty-hint")}>変更ファイルはありません</div>
            ) : files.length === 0 ? (
              <div className={cx("empty-hint")}>絞り込みに一致するファイルがありません</div>
            ) : (
              <div
                className={cx("sd-files")}
                ref={listRef}
                tabIndex={0}
                onKeyDown={listKeyDown}
              >
                <table className={cx("sd-file-table")}>
                  <thead>
                    <tr>
                      <th>ステータス</th>
                      <th>ファイル</th>
                      <th className={cx("num")}>追加</th>
                      <th className={cx("num")}>削除</th>
                    </tr>
                  </thead>
                  <tbody>
                    {treeRows
                      ? treeRows.map((r) => (r.kind === 'dir' ? dirRow(r.node, r.depth) : fileRow(r.file, r.depth)))
                      : files.map((f) => fileRow(f, null))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className={cx("sd-right")}>
            {selectedFile ? (
              <CommitFileDiff
                repo={repo}
                hash={target}
                path={selectedFile.path}
                oldPath={selectedFile.oldPath}
                label={diffLabel}
              />
            ) : (
              <div className={cx("empty-hint")}>ファイルを選択すると差分を表示します</div>
            )}
          </div>
        </div>

        <div className={cx("dialog-buttons")}>
          {options.actionLabel && options.actionCheck && (
            <label className={cx("sd-action-check")}>
              <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
              <span>{options.actionCheck.label}</span>
            </label>
          )}
          <button className={cx("btn")} disabled={extraBusy} onClick={() => finish(false)}>
            閉じる
          </button>
          {options.extraAction && (
            <button
              className={cx(`btn${options.extraAction.danger ? ' danger' : ''}`)}
              disabled={extraBusy}
              title={options.extraAction.title}
              onClick={() => void runExtraAction()}
            >
              {options.extraAction.label}
            </button>
          )}
          {options.actionLabel && (
            <button className={cx("btn primary")} disabled={extraBusy} onClick={() => finish(true)}>
              {options.actionLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
