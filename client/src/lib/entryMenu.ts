/**
 * ファイル / フォルダと空白の右クリックメニュー (出し分けは 002.md §8)。
 * ファイル一覧 (ファイルタブ) とプロジェクトツリー (左パネル) で同じ項目・同じ並び・
 * 同じ表示設定 (contextMenu の id) を使うためにここへ集約する。
 */

import { api } from '../api/client';
import { useContextMenu, type MenuItem } from '../components/ContextMenu';
import { openCloneDialog } from '../features/git/CloneDialog';
import { openGitInitDialog } from '../features/git/GitInitDialog';
import { isMarkdownPath, openMarkdownPreview } from '../features/preview/MarkdownPreview';
import { openDualPane } from '../features/transfer/DualPaneDialog';
import { openConflictResolver } from '../stores/conflict';
import { useExplorer } from '../stores/explorer';
import { useGit } from '../stores/git';
import { useSettings } from '../stores/settings';
import { toastError } from '../stores/toast';
import { useUi } from '../stores/ui';
import type { FsEntry } from '../types';
import { wantsNewTab } from './appTabs';
import { copyPathItems } from './copyPath';
import {
  copySelection,
  createFile,
  createGitignore,
  createFolder,
  cutSelection,
  deleteSelection,
  openEntry,
  openWithDefault,
  paste,
  runExternalTool,
  showProperties,
} from './fileOps';
import { downloadArchive } from './gitArchive';
import { excludeUntracked } from './gitExclude';
import { newFileExts } from './newFileExts';
import { osMenuItems, pruneMenuItems, toolMatches, type CfgMenuItem } from './openMenu';
import { baseName } from './paths';
import { pinFolder, unpinFolder } from './quickaccessOps';

/** 絶対パス → リポジトリルート相対 (repo 外は null) */
function repoRelOf(abs: string): string | null {
  const { repoRoot } = useGit.getState();
  if (!repoRoot) return null;
  if (abs === repoRoot) return '';
  return abs.startsWith(`${repoRoot}/`) ? abs.slice(repoRoot.length + 1) : null;
}

/**
 * カスタム項目 (設定の externalTools) を group ごとに振り分ける。
 * group が既定グループ名 (開く/削除/Git) ならそのサブメニューに合流し、
 * それ以外の名前なら同名のサブメニューを新設する。group 無しはメニュー直下。
 * targets の種別/拡張子が全て一致するツールだけを表示する。
 */
export function toolItems(paths: string[], targets: { kind: 'file' | 'dir'; ext: string }[]) {
  const byGroup = new Map<string, MenuItem[]>();
  const ungrouped: MenuItem[] = [];
  useUi.getState().externalTools.forEach((t) => {
    if (!t.label || !toolMatches(t, targets)) return;
    const item: MenuItem = {
      label: t.label,
      action: () => void runExternalTool(t, paths),
    };
    if (t.group) byGroup.set(t.group, [...(byGroup.get(t.group) ?? []), item]);
    else ungrouped.push(item);
  });
  /** 既定グループに合流する項目を取り出す (取り出したグループは新設対象から外れる) */
  const take = (group: string): MenuItem[] => {
    const items = byGroup.get(group) ?? [];
    byGroup.delete(group);
    return items;
  };
  /** 既定グループに属さなかったカスタム項目 (新設サブメニュー + group 無しの項目) */
  const rest = (): CfgMenuItem[] => [
    ...[...byGroup.entries()].map(([label, submenu]) => ({ label, submenu })),
    ...ungrouped,
  ];
  return { take, rest };
}

/** Git 系のリポジトリ操作 (選択パスに対するステージ/解除/破棄) */
function gitRepoItems(sel: string[]): CfgMenuItem[] {
  const { repoRoot } = useGit.getState();
  if (!repoRoot || !sel.every((p) => p.startsWith(`${repoRoot}/`))) return [];
  const rel = sel.map((p) => p.slice(repoRoot.length + 1));
  return [
    {
      id: 'gitStage',
      label: 'ステージ',
      action: () =>
        void api
          .gitStage(repoRoot, rel)
          .then(() => useGit.getState().refreshStatus())
          .catch(toastError),
    },
    {
      id: 'gitUnstage',
      label: 'ステージ解除',
      action: () =>
        void api
          .gitUnstage(repoRoot, rel)
          .then(() => useGit.getState().refreshStatus())
          .catch(toastError),
    },
    {
      id: 'gitDiscard',
      label: '変更を破棄',
      danger: true,
      action: () =>
        void api
          .gitDiscard(repoRoot, rel)
          .then(() => Promise.all([useGit.getState().refreshStatus(), useExplorer.getState().refresh()]))
          .catch(toastError),
    },
  ];
}

/** Git 系の文脈依存項目 (ログを表示 / 競合を解消 / Git init… / Git Clone…) */
export function gitContextItems(targetPath: string, isFile: boolean, isDir: boolean): CfgMenuItem[] {
  const { repoRoot, mergeState } = useGit.getState();
  const rel = repoRelOf(targetPath);
  const items: CfgMenuItem[] = [];
  if (rel !== null) {
    // Git 管理下: パス絞り込みログ (002.md §1)。Ctrl+クリック (mac は ⌘) / 中クリックは別タブで開く
    items.push({
      id: 'gitLog',
      label: 'Gitログ',
      newTab: true,
      action: (e) => useGit.getState().showLogFor(rel, isFile, { newTab: wantsNewTab(e) }),
    });
    // HEAD 時点の内容を zip でダウンロード (対象がフォルダなら配下、ファイルならそのファイル)
    items.push({ id: 'gitArchive', label: 'アーカイブ', action: () => void downloadArchive(repoRoot!, rel) });
    // 配下に競合あり → 競合を解消 (002.md §2)。
    // stash の復元や cherry-pick --no-commit では進行中フラグが残らないので、競合の有無で判定する
    const conflictsUnder = mergeState.conflicted.some(
      (c) => rel === '' || c === rel || c.startsWith(`${rel}/`),
    );
    if (isDir && conflictsUnder) {
      items.push({ id: 'resolveConflict', label: '競合を解消…', action: () => openConflictResolver(rel) });
    }
  } else if (isDir) {
    // Git 管理外のフォルダ → Git init… / Git Clone… (002.md §3)
    items.push({ id: 'gitInit', label: 'Git init…', action: () => openGitInitDialog(targetPath) });
    items.push({ id: 'gitClone', label: 'Git Clone…', action: () => openCloneDialog(targetPath) });
  }
  return items;
}

/**
 * 「無視リスト (.gitignore)」: dir に .gitignore が無いとき (gitignoreMissing) だけ出す。
 * .git フォルダの中には出さない
 */
function gitignoreItems(dir: string, gitignoreMissing: boolean | undefined): CfgMenuItem[] {
  if (!gitignoreMissing || /\/\.git(\/|$)/.test(dir)) return [];
  return [{ id: 'gitIgnore', label: '無視リスト (.gitignore)', action: () => void createGitignore(dir) }];
}

/**
 * 右クリックメニューを開き、dir (null なら確認しない) に .gitignore が無いと分かったら
 * 「無視リスト (.gitignore)」を加えたメニューに差し替える。
 * 存在確認を待たずに開くので、確認が終わるまでは項目が出ない (通常はサブメニューを開く前に終わる)
 */
export function openMenuWithGitignore(
  x: number,
  y: number,
  dir: string | null,
  build: (gitignoreMissing: boolean) => MenuItem[],
): void {
  const items = build(false);
  useContextMenu.getState().open(x, y, items);
  if (!dir) return;
  void api
    .exists(`${dir.replace(/\/$/, '')}/.gitignore`)
    .then(({ exists }) => {
      const menu = useContextMenu.getState();
      // 確認中に閉じた / 別のメニューを開いた場合は何もしない
      if (exists || !menu.visible || menu.items !== items) return;
      useContextMenu.setState({ items: build(true) });
    })
    .catch(() => undefined);
}

/** 作成 / 削除が終わったら呼ぶ (作ったパス・削除できたか。取り消し・失敗でも呼ぶ) */
type CreatedFn = (created: string | null) => void;
type DeletedFn = (deleted: boolean) => void;

/** 新規ファイルの拡張子の選択肢 (作成した履歴 + 「その他…」で拡張子を名前と一緒に入力) */
export function newFileMenuItems(dir: string, onDone?: CreatedFn): MenuItem[] {
  const run = (ext?: string) => void createFile(dir, ext).then((p) => onDone?.(p));
  return [
    ...newFileExts().map((ext) => ({ label: `.${ext}`, action: () => run(ext) })),
    { separator: true },
    { label: 'その他…', action: () => run() },
  ];
}

/**
 * 「追加」系統: dir に新規ファイル / 新規フォルダを作る。
 * 新規ファイルの拡張子は作成した履歴からサブメニューで選ぶ (「その他…」は拡張子を名前と一緒に入力する)
 */
function addGroupItems(dir: string, onDone?: CreatedFn): CfgMenuItem[] {
  return [
    { id: 'newFile', label: '📄新規ファイル', submenu: newFileMenuItems(dir, onDone) },
    {
      id: 'newFolder',
      label: '📁新規フォルダ',
      action: () => void createFolder(dir).then((p) => onDone?.(p)),
    },
  ];
}

/** 「削除」系統の既定項目 (ゴミ箱に移動 / 完全に削除)。undoable ならゴミ箱に移動を「元に戻す」で取り消せる */
function deleteGroupItems(sel: string[], onDone?: DeletedFn, undoable?: boolean): CfgMenuItem[] {
  return [
    {
      id: 'delete',
      label: 'ゴミ箱に移動',
      action: () => void deleteSelection(false, sel, { undoable }).then((ok) => onDone?.(ok)),
    },
    {
      id: 'deletePermanent',
      label: '完全に削除',
      action: () => void deleteSelection(true, sel).then((ok) => onDone?.(ok)),
      danger: true,
    },
  ];
}

export interface EntryMenuOptions {
  /** 右クリックした項目 */
  entry: FsEntry;
  /** 操作の対象 (複数選択中ならその全項目。entry を含む) */
  targets: FsEntry[];
  /** ファイルを右クリックしたときの基準フォルダ (貼り付け先・「別ウィンドウで開く」で開くフォルダ) */
  fileDir: string;
  /** entry が Git の未追跡か (「未追跡ファイルを除外する」を出すか) */
  untracked: boolean;
  /** 「別ウィンドウで開く」: dir をブラウザの別タブで開き、focusName があればその項目にフォーカスを当てる */
  openInNewWindow: (dir: string, focusName?: string) => void;
  /** 「2 画面で整理…」(ファイル) の左側のフォルダ。省略時は一覧で表示中のフォルダ */
  dualPaneLeft?: string;
  /** 「名前の変更」 */
  rename: () => void;
  /** entry (フォルダ) に .gitignore が無いか (「無視リスト (.gitignore)」を出すか。openMenuWithGitignore で判定) */
  gitignoreMissing?: boolean;
  /** 「ゴミ箱に移動」の後に「元に戻す」付きのトーストを出す (プロジェクトツリー) */
  undoableDelete?: boolean;
}

/** ファイル / フォルダの右クリックメニュー。contextMenu 設定で間引いた結果を返す */
export function entryMenuItems(opts: EntryMenuOptions): MenuItem[] {
  const { entry, targets, fileDir } = opts;
  const sel = targets.map((t) => t.path);
  const single = sel.length === 1;
  const isDir = entry.type === 'dir';
  const { repoRoot } = useGit.getState();
  const pinned = useSettings.getState().isPinned(entry.path);
  const { clipboard } = useExplorer.getState();
  const { platform, menuConfig } = useUi.getState();
  // 外部ツール: 選択中のパス群 (複数可) を引数に起動。group 指定のものは各グループへ合流。
  // 表示条件用に選択エントリの種別/拡張子を渡す
  const tools = toolItems(
    sel,
    targets.map((d) => ({ kind: d.type === 'dir' ? 'dir' : 'file', ext: d.ext })),
  );

  // 「開く」系統をサブメニューにまとめる
  const openGroup: CfgMenuItem[] = [
    { id: 'open', label: '開く', action: () => targets.forEach(openWithDefault) },
    ...(isDir
      ? [
          // フォルダ: 対象フォルダ自体を別ウィンドウ (ブラウザの別タブ) で開く
          { id: 'openNewWindow', label: '別ウィンドウで開く', newTab: true, action: () => opts.openInNewWindow(entry.path) },
          // 表示中のフォルダ (左) とこのフォルダ (右) を並べて整理する
          { id: 'openDualPane', label: '2 画面で整理…', action: () => openDualPane({ right: entry.path }) },
          { separator: true },
          ...osMenuItems(entry.path, platform),
        ]
      : [
          { id: 'openEditor', label: 'エディタで開く', action: () => openEntry(entry, 'edit') },
          // Markdown はダブルクリックの既定がプレビュー表示なので、明示的に選べる項目も出す
          ...(isMarkdownPath(entry.path)
            ? [{ id: 'openPreview', label: 'プレビューで開く', action: () => openMarkdownPreview(entry.path) }]
            : []),
          // ファイル: 同じフォルダを別ウィンドウで開いて対象にフォーカス
          {
            id: 'openNewWindow',
            label: '別ウィンドウで開く',
            newTab: true,
            action: () => opts.openInNewWindow(fileDir, entry.name),
          },
          { id: 'openDualPane', label: '2 画面で整理…', action: () => openDualPane({ left: opts.dualPaneLeft }) },
          { separator: true },
          // ファイルも OS 側で開ける (親フォルダを開き、そのファイルを選択した状態にする)
          ...osMenuItems(entry.path, platform),
        ]),
    ...tools.take('開く'),
  ];

  // 「パスをコピー」系統 (リポジトリ内なら相対パスを先に出す)
  const rels = sel.map(repoRelOf);
  const copyPathGroup: CfgMenuItem[] = [
    ...(rels.every((r) => r) ? copyPathItems('リポジトリの相対パスをコピー', rels as string[]) : []),
    ...copyPathItems('パスをコピー', sel),
  ];

  // 「削除」系統
  const deleteGroup: CfgMenuItem[] = [
    ...deleteGroupItems(sel, undefined, opts.undoableDelete),
    ...tools.take('削除'),
  ];

  // 「Git」系統 (文脈依存項目 + リポジトリ操作)
  const rel = repoRelOf(entry.path);
  const ignoreItems: CfgMenuItem[] = [
    // .gitignore の無いフォルダ (1 件選択時) に .gitignore を作る
    ...(isDir && single ? gitignoreItems(entry.path, opts.gitignoreMissing) : []),
    // 未追跡のエントリ (1 件選択時) を .git/info/exclude に追加する。追跡済み / 無視済みや複数選択では出さない
    ...(repoRoot && single && rel && opts.untracked
      ? [
          {
            id: 'gitExclude',
            label: '未追跡ファイルを除外する',
            action: () => void excludeUntracked(repoRoot, rel, isDir),
          },
        ]
      : []),
  ];
  const gitGroup: CfgMenuItem[] = [
    ...gitContextItems(entry.path, !isDir, isDir),
    ...gitRepoItems(sel),
    ...(ignoreItems.length > 0 ? [{ separator: true }, ...ignoreItems] : []),
    ...tools.take('Git'),
  ];

  const items: CfgMenuItem[] = [
    { id: 'groupOpen', label: '開く', submenu: openGroup },
    ...(isDir ? [{ id: 'groupAdd', label: '追加', submenu: addGroupItems(entry.path) }] : []),
    // ピン止め / 解除のトグル (002.md §7.2)。解除は確認フローへ
    ...(isDir
      ? [
          pinned
            ? { id: 'pin', label: 'ピン止めを解除', action: () => void unpinFolder(entry.path, entry.name) }
            : {
                id: 'pin',
                label: 'クイックアクセスにピン止め',
                action: () => void pinFolder(entry.path, entry.name),
              },
        ]
      : []),
    { separator: true },
    { id: 'copy', label: 'コピー', action: () => copySelection(sel) },
    { id: 'cut', label: '切り取り', action: () => cutSelection(sel) },
    {
      id: 'paste',
      label: '貼り付け',
      action: () => void paste(isDir ? entry.path : fileDir),
      disabled: !clipboard,
    },
    { id: 'groupCopyPath', label: 'パスをコピー', submenu: copyPathGroup },
    { separator: true },
    { id: 'rename', label: '名前の変更 (F2)', action: opts.rename, disabled: !single },
    { id: 'groupDelete', label: '削除', submenu: deleteGroup },
    { separator: true },
    { id: 'groupGit', label: 'Git', submenu: gitGroup },
    { separator: true },
    // 既定グループに属さないカスタム項目 (独自グループ / group 無し)
    ...tools.rest(),
    { separator: true },
    { id: 'properties', label: 'プロパティ', action: () => void showProperties(entry), disabled: !single },
  ];
  return pruneMenuItems(items, menuConfig);
}

export interface FolderMenuOptions {
  /** 対象のフォルダ (ファイル一覧では表示中のフォルダ、プロジェクトツリーではリポジトリのルート) */
  dir: string;
  /** 「別ウィンドウで開く」: dir をブラウザの別タブで開く */
  openInNewWindow: (dir: string) => void;
  /** 「最新の情報に更新」 */
  refresh: () => void;
  /** dir に .gitignore が無いか (「無視リスト (.gitignore)」を出すか。openMenuWithGitignore で判定) */
  gitignoreMissing?: boolean;
}

/** 空白の右クリックメニュー (対象はフォルダ dir。002.md §4.1 / §8)。contextMenu 設定で間引いた結果を返す */
export function folderMenuItems({ dir, openInNewWindow, refresh, gitignoreMissing }: FolderMenuOptions): MenuItem[] {
  const pinned = useSettings.getState().isPinned(dir);
  const { clipboard } = useExplorer.getState();
  const { platform, menuConfig } = useUi.getState();
  // 外部ツールは対象フォルダを引数に起動 (対象はフォルダ 1 件)
  const tools = toolItems([dir], [{ kind: 'dir', ext: '' }]);

  const openGroup: CfgMenuItem[] = [
    { id: 'openNewWindow', label: '別ウィンドウで開く', newTab: true, action: () => openInNewWindow(dir) },
    { id: 'openDualPane', label: '2 画面で整理…', action: () => openDualPane({ left: dir }) },
    { separator: true },
    ...osMenuItems(dir, platform),
    ...tools.take('開く'),
  ];
  const gitGroup: CfgMenuItem[] = [
    ...gitContextItems(dir, false, true),
    ...(gitignoreMissing ? [{ separator: true }, ...gitignoreItems(dir, gitignoreMissing)] : []),
    ...tools.take('Git'),
  ];

  const items: CfgMenuItem[] = [
    { id: 'groupAdd', label: '追加', submenu: addGroupItems(dir) },
    { separator: true },
    { id: 'groupOpen', label: '開く', submenu: openGroup },
    { separator: true },
    { id: 'paste', label: '貼り付け', action: () => void paste(dir), disabled: !clipboard },
    { separator: true },
    pinned
      ? { id: 'pin', label: 'ピン止めを解除', action: () => void unpinFolder(dir, baseName(dir)) }
      : { id: 'pin', label: 'クイックアクセスにピン止め', action: () => void pinFolder(dir, baseName(dir)) },
    { separator: true },
    { id: 'groupGit', label: 'Git', submenu: gitGroup },
    { separator: true },
    ...tools.rest(),
    { separator: true },
    { id: 'refresh', label: '最新の情報に更新', action: refresh },
  ];
  return pruneMenuItems(items, menuConfig);
}

export interface PaneMenuOptions {
  /** 「追加」で新規ファイル / フォルダを作るフォルダ (null なら「追加」を出さない) */
  addDir: string | null;
  /** 「削除」の対象 (空なら「削除」を出さない) */
  targets: string[];
  /** 作成が終わったら呼ぶ */
  onCreated: CreatedFn;
  /** 削除が終わったら呼ぶ */
  onDeleted: DeletedFn;
  /** 「最新の情報に更新」 */
  refresh: () => void;
}

/**
 * 「2 画面で整理」のペイン内の右クリックメニュー (追加 / 削除 / 更新)。
 * 項目の id はファイル一覧と同じなので、contextMenu 設定で隠した項目はここでも隠れる
 */
export function paneMenuItems({ addDir, targets, onCreated, onDeleted, refresh }: PaneMenuOptions): MenuItem[] {
  const items: CfgMenuItem[] = [
    ...(addDir ? [{ id: 'groupAdd', label: '追加', submenu: addGroupItems(addDir, onCreated) }] : []),
    ...(targets.length > 0
      ? [{ id: 'groupDelete', label: '削除', submenu: deleteGroupItems(targets, onDeleted) }]
      : []),
    { separator: true },
    { id: 'refresh', label: '最新の情報に更新', action: refresh },
  ];
  return pruneMenuItems(items, useUi.getState().menuConfig);
}
