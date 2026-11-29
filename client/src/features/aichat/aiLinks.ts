import { api } from '../../api/client';
import { useEditor } from '../../stores/editor';
import { useExplorer } from '../../stores/explorer';
import { toastError } from '../../stores/toast';
import { wantsNewTab } from '../../lib/appTabs';
import { isRootPath, joinPath, parentPath } from '../../lib/paths';
import { isMarkdownPath, openMarkdownPreview } from '../preview/MarkdownPreview';

/**
 * AI の返答中のリンクを開く。
 * ローカルのパスは、ターンの作業フォルダ (Box のベースフォルダ) を基準に解決する。
 * ファイルはエディタで開き (行の指定があればその行へ移動。Markdown は行の指定が無ければプレビュー)、
 * フォルダは「ファイル」タブで開く。
 */

export interface LocalLink {
  /** 絶対パス ('/' 区切り) */
  path: string;
  line: number | null;
  column: number | null;
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** 末尾の行の指定 (#L42 / #L42-L51 / #L42C5 / :42 / :42:5 / :42-51) を取り出す */
function splitLine(ref: string): { ref: string; line: number | null; column: number | null } {
  const hash = /#L(\d+)(?:C(\d+))?(?:-L?\d+(?:C\d+)?)?$/i.exec(ref);
  if (hash) {
    return { ref: ref.slice(0, hash.index), line: Number(hash[1]), column: hash[2] ? Number(hash[2]) : null };
  }
  // ドライブ名の C: と区別するため、: の直前がドライブ名だけのものは除く
  const colon = /(?<!^[A-Za-z]):(\d+)(?::(\d+))?(?:-\d+)?$/.exec(ref);
  if (colon) {
    return { ref: ref.slice(0, colon.index), line: Number(colon[1]), column: colon[2] ? Number(colon[2]) : null };
  }
  return { ref: ref.replace(/#.*$/, ''), line: null, column: null };
}

/** base からの相対パス (.. を含んでよい) を絶対パスにする */
function resolveFrom(base: string, rel: string): string {
  let dir = base;
  const out: string[] = [];
  for (const seg of rel.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0) out.pop();
      else dir = parentPath(dir);
    } else out.push(seg);
  }
  return out.reduce((acc, seg) => joinPath(acc, seg), dir);
}

/** href をローカルのパスとして解釈する。ローカルのパスでなければ (URL・ページ内アンカー等) null */
export function parseLocalLink(href: string, cwd: string): LocalLink | null {
  let ref = safeDecode(href.trim()).replace(/\\/g, '/');
  if (!ref || ref.startsWith('#')) return null;
  if (/^file:/i.test(ref)) {
    ref = ref.replace(/^file:\/*/i, '');
    // file:///C:/... → C:/... 、 file:///home/... → /home/...
    if (!/^[A-Za-z]:\//.test(ref)) ref = `/${ref}`;
  } else if (/^\/[A-Za-z]:\//.test(ref)) {
    ref = ref.slice(1); // /C:/... の形
  } else if (/^[a-z][a-z0-9+.-]+:/i.test(ref)) {
    return null; // http: / mailto: 等 (2 文字以上のスキームなので C: とは区別できる)
  }
  const { ref: file, line, column } = splitLine(ref.replace(/\?.*$/, ''));
  if (!file) return null;
  const path = /^([A-Za-z]:\/|\/)/.test(file) ? file : resolveFrom(cwd, file);
  return { path: isRootPath(path) ? path : path.replace(/\/+$/, ''), line, column };
}

export async function openLocalLink(link: LocalLink, e: { ctrlKey: boolean; metaKey: boolean; button: number }) {
  const newTab = wantsNewTab(e);
  try {
    const st = await api.stat(link.path);
    if (st.type === 'dir') {
      await useExplorer.getState().navigate(st.path);
      return;
    }
    if (link.line !== null) {
      await useEditor.getState().openAt(st.path, link.line, link.column ?? 1);
    } else if (isMarkdownPath(st.path)) {
      openMarkdownPreview(st.path, newTab);
    } else {
      await useEditor.getState().open(st.path);
    }
  } catch (err) {
    toastError(err);
  }
}
