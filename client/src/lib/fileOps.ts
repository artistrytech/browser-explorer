import { api } from '../api/client';
import { useExplorer } from '../stores/explorer';
import { useEditor, type EditorOpenMode } from '../stores/editor';
import { useGit } from '../stores/git';
import { useUi, type ExternalTool } from '../stores/ui';
import { useToast, toastError } from '../stores/toast';
import { confirmDialog, promptDialog } from '../stores/dialog';
import { isMarkdownPath, openMarkdownPreview } from '../features/preview/MarkdownPreview';
import { joinPath, baseName, formatSize, formatDate, parentPath, relativeTo } from './paths';
import { saveEnteredChild } from './focusMemory';
import { loadNewFileExts } from './newFileExts';
import type { FsEntry } from '../types';

/** サブフォルダへ入る直前に親パスの focus を「今入る子」に更新 (002.md §6.3) */
function rememberEnteredChild(entry: FsEntry): void {
  const ex = useExplorer.getState();
  if (parentPath(entry.path) !== ex.path) return; // 検索結果など別階層は対象外
  const idx = ex.entries.findIndex((e) => e.path === entry.path);
  saveEnteredChild(ex.path, entry.name, idx);
}

/**
 * 外部ツールを起動する。confirm 指定のツールは事前に確認ダイアログを挟み、
 * 起動失敗 (実行ファイルが無い等) はサーバがエラーを返すのでトーストで通知する。
 */
export async function runExternalTool(tool: ExternalTool, paths: string[]): Promise<void> {
  if (tool.confirm) {
    const ok = await confirmDialog(`${tool.label} を実行しますか？`, paths.join('\n'));
    if (!ok) return;
  }
  try {
    await api.osRunTool(tool.id, paths);
  } catch (e) {
    toastError(e);
  }
}

/**
 * ダブルクリック / Enter でエントリを開く。ファイルで拡張子に既定ツール (extDefaults) が
 * 設定されていればそのツールで起動し、無ければ従来どおり (フォルダは移動 / ファイルはエディタ)。
 * ただし Markdown は既定でエディタタブのプレビュー表示で開く (編集はツールバーか右クリック「エディタで開く」から)。
 */
export function openWithDefault(entry: FsEntry): void {
  if (entry.type === 'file') {
    const { extDefaults, externalTools } = useUi.getState();
    const toolId = extDefaults[entry.ext];
    const tool = toolId ? externalTools.find((t) => t.id === toolId) : undefined;
    if (tool) {
      void runExternalTool(tool, [entry.path]);
      return;
    }
    if (isMarkdownPath(entry.path)) {
      openMarkdownPreview(entry.path);
      return;
    }
  }
  openEntry(entry);
}

/** エントリを開く: フォルダなら移動、ファイルならエディタ (mode: 編集 / プレビューの指定。省略時は既定) */
export function openEntry(entry: FsEntry, mode?: EditorOpenMode): void {
  if (entry.type === 'dir' || (entry.type === 'symlink' && entry.linkTarget)) {
    rememberEnteredChild(entry);
    if (entry.type === 'symlink') {
      // リンクは実体を stat して判断
      void api
        .stat(entry.path)
        .then((st) =>
          st.type === 'dir' || st.type === 'symlink'
            ? useExplorer.getState().navigate(entry.path)
            : useEditor.getState().open(entry.path, mode),
        )
        .catch(toastError);
      return;
    }
    void useExplorer.getState().navigate(entry.path);
  } else {
    void useEditor.getState().open(entry.path, mode);
  }
}

/** paths を省略すると一覧の選択をコピーする (プロジェクトツリーなど一覧の外からは対象を渡す) */
export function copySelection(paths?: string[]): void {
  const { setClipboard } = useExplorer.getState();
  const selection = paths ?? useExplorer.getState().selection;
  if (selection.length === 0) return;
  setClipboard({ op: 'copy', paths: [...selection] });
  useToast.getState().show('info', `${selection.length} 項目をコピーしました`);
}

export function cutSelection(paths?: string[]): void {
  const { setClipboard } = useExplorer.getState();
  const selection = paths ?? useExplorer.getState().selection;
  if (selection.length === 0) return;
  setClipboard({ op: 'cut', paths: [...selection] });
  useToast.getState().show('info', `${selection.length} 項目を切り取りました`);
}

export async function paste(destDir?: string): Promise<void> {
  const ex = useExplorer.getState();
  const clipboard = ex.clipboard;
  if (!clipboard || clipboard.paths.length === 0) return;
  const dest = destDir ?? ex.path;
  try {
    if (clipboard.op === 'copy') {
      await api.copy(clipboard.paths, dest);
    } else {
      await api.move(clipboard.paths, dest);
      ex.setClipboard(null); // 切り取りは 1 回で消費
    }
    await ex.refresh();
    void useGit.getState().refreshStatus();
  } catch (e) {
    toastError(e);
  }
}

/** 「元に戻す」付きのトーストの id。直近の 1 操作だけを戻せるよう、新しい操作のトーストを出すときに閉じる */
let undoToastId: number | null = null;

/** Windows のドライブパスは大文字小文字を区別しない */
function foldPath(p: string): string {
  return /^[A-Za-z]:/.test(p) ? p.toLowerCase() : p;
}

/** p が from 自身か配下なら、from を to に置き換えたパス。それ以外は null */
function relocatedPath(p: string, from: string, to: string): string | null {
  if (foldPath(p) === foldPath(from)) return to;
  const rel = relativeTo(p, from);
  return rel === null ? null : joinPath(to, rel);
}

/**
 * 一覧で表示中のフォルダを dir に切り替える。タブ (ファイル / エディタ等) は切り替えず、
 * 履歴にも積まずに URL の path だけ差し替える
 */
async function replaceExplorerPath(dir: string): Promise<void> {
  await useExplorer.getState().navigate(dir, false);
  const path = useExplorer.getState().path;
  const params = new URLSearchParams(location.search);
  if (params.get('path') === path) return;
  params.set('path', path);
  history.replaceState({ ...history.state, path }, '', `${location.pathname}?${params}`);
}

/** 移動・名前の変更・削除で一覧の表示中のフォルダが変わる場合の扱い */
type ExplorerFollow =
  /** from → to へ移った (表示中のフォルダが from 自身か配下なら、移動先の同じ位置を表示する) */
  | { moves: { from: string; to: string }[] }
  /** 削除した (表示中のフォルダが削除したフォルダ自身か配下なら、削除したフォルダの親を表示する) */
  | { deleted: string[] };

/** 表示中のフォルダが消える操作の後に、切り替え先のフォルダを返す (切り替え不要なら null) */
function followTarget(follow: ExplorerFollow | undefined): string | null {
  if (!follow) return null;
  const cur = useExplorer.getState().path;
  if ('moves' in follow) {
    for (const { from, to } of follow.moves) {
      const next = relocatedPath(cur, from, to);
      if (next !== null) return next;
    }
    return null;
  }
  const gone = follow.deleted.find((d) => relocatedPath(cur, d, d) !== null);
  return gone ? parentPath(gone) : null;
}

/**
 * 操作の後に一覧と Git の状態を取り直す (プロジェクトツリーは Git の状態の更新を契機に中身を取り直す)。
 * 一覧で表示中のフォルダ (またはその祖先) を移動・名前の変更・削除した場合は、
 * 消えたパスを取り直してエラーにならないよう、移動先 (削除なら親) のフォルダへ切り替える
 */
async function refreshAfterChange(follow?: ExplorerFollow): Promise<void> {
  const next = followTarget(follow);
  if (next !== null) await replaceExplorerPath(next);
  else await useExplorer.getState().refresh();
  void useGit.getState().refreshStatus();
}

/** 「元に戻す」ボタン付きの成功トーストを出す。ボタンは 1 回だけ効く。戻せたら onUndone を呼ぶ */
function showUndoToast(
  message: string,
  undo: () => Promise<unknown>,
  follow?: ExplorerFollow,
  onUndone?: () => void,
): void {
  const toast = useToast.getState();
  if (undoToastId !== null) toast.dismiss(undoToastId);
  let used = false;
  const id = toast.show('success', message, null, {
    duration: 8000,
    action: {
      label: '元に戻す',
      run: () => {
        if (used) return;
        used = true;
        if (undoToastId === id) undoToastId = null;
        void undo()
          .then(() => {
            onUndone?.();
            useToast.getState().show('info', '元に戻しました');
          })
          .catch(toastError)
          .finally(() => void refreshAfterChange(follow));
      },
    },
  });
  undoToastId = id;
}

/** 操作対象の表示名 (1 件なら「名前」、複数なら件数) */
function targetLabel(paths: string[]): string {
  return paths.length === 1 ? `「${baseName(paths[0])}」` : `${paths.length} 項目`;
}

export interface UndoableOptions {
  /** 「元に戻す」付きのトーストを出す */
  undoable?: boolean;
  /**
   * 移動・名前の変更を「元に戻す」で戻せたときに呼ぶ。moves は戻した移動 (戻す前のパス → 戻した後のパス)。
   * プロジェクトツリーが展開状態・選択を元のパスへ戻すのに使う
   */
  onUndoMoves?: (moves: { from: string; to: string }[]) => void;
}

/**
 * src を destDir へ移動する (同じフォルダへの移動は何もしない。同名があれば連番)。
 * 移動元 → 移動先の対応を返す (失敗は null)
 */
export async function moveEntries(
  src: string[],
  destDir: string,
  opts?: UndoableOptions,
): Promise<{ src: string; dest: string }[] | null> {
  try {
    // items が無い (古いサーバ) 場合は「元に戻す」を出さない
    const items = (await api.move(src, destDir)).items ?? [];
    await refreshAfterChange({ moves: items.map((i) => ({ from: i.src, to: i.dest })) });
    if (opts?.undoable && items.length > 0) {
      const back = items.map((i) => ({ from: i.dest, to: i.src }));
      showUndoToast(
        `${targetLabel(items.map((i) => i.src))}を「${baseName(destDir) || destDir}」へ移動しました`,
        () => api.relocate(back),
        { moves: back },
        opts.onUndoMoves && (() => opts.onUndoMoves?.(back)),
      );
    }
    return items;
  } catch (e) {
    toastError(e);
    return null;
  }
}

/** paths を省略すると一覧の選択を削除する。削除したら true (取り消し・失敗は false) */
export async function deleteSelection(
  permanent: boolean,
  paths?: string[],
  opts?: UndoableOptions,
): Promise<boolean> {
  const ex = useExplorer.getState();
  const selection = paths ?? ex.selection;
  if (selection.length === 0) return false;
  const names = selection.map(baseName).slice(0, 5).join(', ');
  const suffix = selection.length > 5 ? ` ほか ${selection.length - 5} 項目` : '';
  if (permanent) {
    const ok = await confirmDialog(
      '完全に削除',
      `${names}${suffix} を完全に削除します。この操作は取り消せません。よろしいですか?`,
      true,
    );
    if (!ok) return false;
  }
  try {
    const { deletedAt } = await api.delete(selection, permanent);
    // ゴミ箱からの復元はサーバが Windows のときだけ対応
    if (!permanent && opts?.undoable && typeof deletedAt === 'number' && useUi.getState().platform === 'win32') {
      const targets = [...selection];
      showUndoToast(`${targetLabel(targets)}をゴミ箱に移動しました`, () => api.trashRestore(targets, deletedAt));
    } else {
      useToast.getState().show('success', permanent ? '完全に削除しました' : 'ゴミ箱に移動しました');
    }
    await refreshAfterChange({ deleted: selection });
    return true;
  } catch (e) {
    toastError(e);
    return false;
  }
}

/**
 * dir (省略時は一覧で表示中のフォルダ) に新規フォルダを作る。
 * 名前の / や \ は区切りとして扱い、多重階層のフォルダ (a/b/c) をまとめて作る。
 * 作ったフォルダ (多重階層なら一番深いフォルダ) のパスを返す (取り消し・失敗は null)
 */
export async function createFolder(dir?: string): Promise<string | null> {
  const ex = useExplorer.getState();
  const name = await promptDialog('新規フォルダ', '新しいフォルダ', {
    message: '/ や \\ で区切ると階層をまとめて作成します (例: src/components)',
  });
  if (!name) return null;
  const segments = name
    .split(/[\\/]+/)
    .map((s) => s.trim())
    .filter((s) => s !== '');
  if (segments.length === 0) return null;
  // dir の外 (上位のフォルダ) に作らないよう . / .. は受け付けない
  if (segments.some((s) => s === '.' || s === '..')) {
    useToast.getState().show('error', 'フォルダ名に . や .. は使えません');
    return null;
  }
  try {
    const path = joinPath(dir ?? ex.path, segments.join('/'));
    await api.mkdir(path);
    await ex.refresh();
    // プロジェクトツリーは Git の状態の更新を契機に中身を取り直す
    void useGit.getState().refreshStatus();
    return path;
  } catch (e) {
    toastError(e);
    return null;
  }
}

/**
 * dir (省略時は一覧で表示中のフォルダ) に拡張子 ext (先頭の '.' 無し) の新規ファイルを作る。
 * ext を省略すると拡張子も名前と一緒に入力してもらう。
 * 作成したファイルの拡張子は「新規ファイル」の候補として記録する (名前の入力で拡張子を変えたらその拡張子)。
 * 作ったファイルのパスを返す (取り消し・失敗は null)
 */
export async function createFile(dir?: string, ext?: string): Promise<string | null> {
  const ex = useExplorer.getState();
  const name = await promptDialog('新規ファイル', ext ? `新規ファイル.${ext}` : '新規ファイル', {
    selectStem: true,
    message: ext ? undefined : '拡張子も付けて入力してください (例: memo.md)',
  });
  if (!name) return null;
  try {
    const path = joinPath(dir ?? ex.path, name);
    await api.create(path, true);
    void loadNewFileExts();
    await ex.refresh();
    void useGit.getState().refreshStatus();
    return path;
  } catch (e) {
    toastError(e);
    return null;
  }
}

/** dir に空の .gitignore を作ってエディタで開く (既にあれば作成せずエラーを表示) */
export async function createGitignore(dir: string): Promise<void> {
  const path = joinPath(dir, '.gitignore');
  try {
    await api.create(path);
    await useExplorer.getState().refresh();
    void useGit.getState().refreshStatus();
    await useEditor.getState().open(path, 'edit');
  } catch (e) {
    toastError(e);
  }
}

/** 名前を変更する。変更後のパスを返す (失敗は null) */
export async function renameEntry(path: string, newName: string, opts?: UndoableOptions): Promise<string | null> {
  try {
    const { path: dest } = await api.rename(path, newName);
    await refreshAfterChange({ moves: [{ from: path, to: dest }] });
    if (opts?.undoable) {
      showUndoToast(
        `「${baseName(path)}」の名前を「${newName}」に変更しました`,
        () => api.relocate([{ from: dest, to: path }]),
        { moves: [{ from: dest, to: path }] },
        opts.onUndoMoves && (() => opts.onUndoMoves?.([{ from: dest, to: path }])),
      );
    }
    return dest;
  } catch (e) {
    toastError(e);
    return null;
  }
}

export async function showProperties(entry: FsEntry): Promise<void> {
  try {
    const st = await api.stat(entry.path);
    const lines = [
      `パス: ${st.path}`,
      `種類: ${st.type === 'dir' ? 'フォルダ' : st.type === 'symlink' ? `リンク → ${st.linkTarget ?? '?'}` : 'ファイル'}`,
      `サイズ: ${formatSize(st.size, st.type === 'dir')}`,
      `更新日時: ${formatDate(st.mtime)}`,
      `作成日時: ${formatDate(st.ctime)}`,
      `属性: ${st.hidden ? '隠しファイル' : '通常'} / mode ${(st.mode & 0o777).toString(8)}`,
    ];
    await confirmDialog(`${st.name} のプロパティ`, lines.join('\n'));
  } catch (e) {
    toastError(e);
  }
}
