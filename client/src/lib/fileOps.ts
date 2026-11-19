import { api } from '../api/client';
import { useExplorer } from '../stores/explorer';
import { useEditor, type EditorOpenMode } from '../stores/editor';
import { useGit } from '../stores/git';
import { useUi, type ExternalTool } from '../stores/ui';
import { useToast, toastError } from '../stores/toast';
import { confirmDialog, promptDialog } from '../stores/dialog';
import { isMarkdownPath, openMarkdownPreview } from '../features/preview/MarkdownPreview';
import { joinPath, baseName, formatSize, formatDate, parentPath } from './paths';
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

/** paths を省略すると一覧の選択を削除する。削除したら true (取り消し・失敗は false) */
export async function deleteSelection(permanent: boolean, paths?: string[]): Promise<boolean> {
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
    await api.delete(selection, permanent);
    useToast
      .getState()
      .show('success', permanent ? '完全に削除しました' : 'ゴミ箱に移動しました');
    await ex.refresh();
    void useGit.getState().refreshStatus();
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

export async function renameEntry(path: string, newName: string): Promise<void> {
  const ex = useExplorer.getState();
  try {
    await api.rename(path, newName);
    await ex.refresh();
    void useGit.getState().refreshStatus();
  } catch (e) {
    toastError(e);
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
