import { api } from '../api/client';
import { toastError, useToast } from '../stores/toast';
import { openLocation } from './openLocation';

/**
 * アーカイブ: 対象 (repo 相対パス。空文字ならリポジトリ全体) の HEAD 時点の内容を
 * zip でダウンロードする。作業ツリーの未コミット変更は含まれない。
 * (ファイル一覧の右クリックメニューと Git ツールバーの「ツール」メニューで共通)
 */
export async function downloadArchive(repoRoot: string, rel: string): Promise<void> {
  try {
    const { blob, filename } = await api.gitArchive(repoRoot, rel ? [rel] : []);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    URL.revokeObjectURL(url);
    useToast.getState().show('success', `${filename} をダウンロードしました`);
  } catch (e) {
    toastError(e);
  }
}

/** HEAD 時点のリポジトリ全体を一時フォルダへ展開し、展開先をアプリ内で開く */
export async function extractArchiveToTemp(repoRoot: string): Promise<void> {
  const { show } = useToast.getState();
  show('info', '一時フォルダに展開しています…');
  try {
    const { path } = await api.gitExtractArchive(repoRoot);
    openLocation(path);
    show('success', `${path} に展開しました`);
  } catch (e) {
    toastError(e);
  }
}

/**
 * HEAD 時点のリポジトリを .git ごと一時フォルダへ複製し、複製先をアプリ内で開く。
 * 未追跡ファイル・未コミットの変更の無いクリーンなリポジトリになる (origin は元リポジトリの URL)
 */
export async function cloneRepoToTemp(repoRoot: string): Promise<void> {
  const { show } = useToast.getState();
  show('info', '一時フォルダに複製しています…');
  try {
    const { path, originUrl } = await api.gitCloneToTemp(repoRoot);
    openLocation(path);
    show(
      'success',
      originUrl
        ? `${path} に複製しました`
        : `${path} に複製しました (元のリポジトリに origin が無いため、origin は元のリポジトリを指します)`,
    );
  } catch (e) {
    toastError(e);
  }
}
