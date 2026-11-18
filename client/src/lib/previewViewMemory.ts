/**
 * Markdown プレビューのスクロール位置を sessionStorage に保持する (ファイルパスごと)。
 * プレビュータブは非表示時にアンマウントされるため、別タブから戻った際や
 * 同じファイルを再度開いた際にここから復元する。リロード・ブラウザバックでも維持、タブを閉じると破棄。
 * キーはタブ内で最大 MAX_KEYS 件、ts の古い順に間引く。
 */

import { tabSession } from './appTabs';

const PREFIX = 'preview:scroll:';
const MAX_KEYS = 200;

/**
 * 保存するスクロール位置。scrollTop は拡大率や描画後の後処理 (コードの色付け・画像) で本文の高さが
 * 変わると別の箇所を指してしまうため、表示領域の上端にあった本文の要素 (anchor) を主に使い、
 * scrollTop は要素が見つからないとき (内容が変わった等) の代わりにする
 */
export interface PreviewScrollPos {
  scrollTop: number;
  /** 保存時の拡大率 (%)。旧形式の記録には無い */
  zoom?: number;
  anchor?: {
    /** 本文直下からたどる子要素の番号の並び */
    path: number[];
    /** 要素のタグ名 (内容が変わって別の要素を指していないかの確認用) */
    tag: string;
    /** 上端が要素の中にあれば要素の高さに対する割合、要素の間の余白なら null */
    ratio: number | null;
    /** 要素上端から表示領域の上端までの距離 (拡大率 100% 換算の px) */
    px: number;
  };
}

interface ScrollRecord extends PreviewScrollPos {
  ts: number;
}

export function savePreviewScroll(path: string, pos: PreviewScrollPos): void {
  try {
    const rec: ScrollRecord = { ...pos, ts: Date.now() };
    tabSession.setItem(PREFIX + path, JSON.stringify(rec));
    prune();
  } catch {
    /* storage full 等は無視 */
  }
}

export function loadPreviewScroll(path: string): PreviewScrollPos | null {
  try {
    const raw = tabSession.getItem(PREFIX + path);
    if (!raw) return null;
    const rec = JSON.parse(raw) as ScrollRecord;
    if (typeof rec.scrollTop !== 'number') return null;
    return { scrollTop: rec.scrollTop, zoom: rec.zoom, anchor: rec.anchor };
  } catch {
    return null;
  }
}

function prune(): void {
  const keys: { key: string; ts: number }[] = [];
  for (const key of tabSession.keys()) {
    if (!key.startsWith(PREFIX)) continue;
    try {
      const rec = JSON.parse(tabSession.getItem(key) ?? '{}') as ScrollRecord;
      keys.push({ key, ts: rec.ts ?? 0 });
    } catch {
      keys.push({ key, ts: 0 });
    }
  }
  if (keys.length <= MAX_KEYS) return;
  keys.sort((a, b) => a.ts - b.ts);
  for (const { key } of keys.slice(0, keys.length - MAX_KEYS)) {
    tabSession.removeItem(key);
  }
}
