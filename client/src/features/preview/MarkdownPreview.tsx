import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { Marked } from 'marked';
import { api } from '../../api/client';
import { monaco } from '../editor/monacoSetup';
import { useEditor } from '../../stores/editor';
import { useSettings, clampPreviewZoom, PREVIEW_ZOOM_STEP } from '../../stores/settings';
import { parentPath, joinPath, baseName, fileUrlToPath } from '../../lib/paths';
import { sanitizeHtml } from '../../lib/sanitizeHtml';
import { toastError } from '../../stores/toast';
import { savePreviewScroll, loadPreviewScroll, type PreviewScrollPos } from '../../lib/previewViewMemory';
import { renderMermaid } from './mermaid';
import { codeBlockLang, colorizeCode } from './codeColorize';
import { printMarkdownBody } from './printMarkdown';
import { MermaidDialog } from './MermaidDialog';
import { openInNewTab, wantsNewTab } from '../../lib/appTabs';
import styles from './MarkdownPreview.module.scss';
import { createCssModuleClassNames } from '../../lib/cssModule';

const cx = createCssModuleClassNames(styles);

/**
 * Markdown プレビュー: エディタタブ内で、編集とプレビューを切り替えて表示する (EditorPane が使う)。
 * 描画するのはタブの編集内容 (未保存の変更も反映)。ファイルが外部で保存された場合は、
 * エディタの外部変更の読み直しを通じて再描画される。
 */

/** プレビューの対象とする拡張子 (ドット無し・小文字) */
const MARKDOWN_EXTS = new Set(['md', 'markdown', 'mdown', 'mkd']);

export function isMarkdownPath(path: string): boolean {
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  return path.includes('.') && MARKDOWN_EXTS.has(ext);
}

interface PreviewStore {
  /**
   * 全画面モード (ツールバー・タブ・サイドバー等を隠して本文だけを表示)。Esc で解除。
   * ブラウザの全画面 (Fullscreen API) も連動して切り替える
   */
  fullscreen: boolean;
  setFullscreen: (on: boolean) => void;
}

/** ブラウザの全画面を切り替える。拒否された (ユーザー操作外など) 場合はアプリ内の全画面だけで続ける */
function setBrowserFullscreen(on: boolean): void {
  if (on) {
    if (!document.fullscreenElement) document.documentElement.requestFullscreen?.().catch(() => {});
  } else if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
}

export const useMarkdownPreview = create<PreviewStore>((set) => ({
  fullscreen: false,
  setFullscreen: (fullscreen) => {
    setBrowserFullscreen(fullscreen);
    set({ fullscreen });
  },
}));

/** URL の ?ppath= (別タブでプレビューを開くときの指定) */
export function previewPathFromUrl(): string | null {
  return new URLSearchParams(location.search).get('ppath');
}

/** Markdown をエディタタブのプレビュー表示で開く。newTab でブラウザの別タブに開く */
export function openMarkdownPreview(path: string, newTab = false): void {
  if (newTab) {
    // 開いた先で (エディタのタブを開き直した後に) エディタタブを開いて履歴に積むので、view は付けない
    const params = new URLSearchParams(location.search);
    params.delete('view');
    params.set('ppath', path);
    openInNewTab(`${location.pathname}?${params}`);
    return;
  }
  void useEditor.getState().open(path, 'preview');
}

/** 見出し一覧 (目次) の表示を切り替える (設定として永続化) */
export function togglePreviewOutline(): void {
  const s = useSettings.getState();
  s.update({ previewOutline: !s.settings.previewOutline });
}

/** 表示中のプレビューの本文 (印刷の対象)。プレビューを表示していなければ null */
let shownPreview: { path: string; body: HTMLElement } | null = null;

/** 印刷できない理由 (表示中のプレビューが無い)。印刷できるなら null */
export function previewPrintBlocker(): string | null {
  return shownPreview ? null : 'Markdown のプレビューを表示中のみ使えます';
}

/** 表示中のプレビューを印刷する (常にライト配色。印刷ダイアログから PDF にも保存できる) */
export function printMarkdownPreview(): void {
  if (!shownPreview) return;
  const { path, body } = shownPreview;
  const dark = useSettings.getState().settings.theme === 'dark';
  printMarkdownBody(body, baseName(path), dark).catch(toastError);
}

/** プレビューの拡大率を指定値に (設定として永続化) */
export function setPreviewZoom(next: number): void {
  const z = clampPreviewZoom(next);
  if (z !== useSettings.getState().settings.previewZoom) useSettings.getState().update({ previewZoom: z });
}

/** プレビューの拡大率を STEP 単位で増減 */
export function zoomPreviewBy(dir: 1 | -1): void {
  setPreviewZoom(useSettings.getState().settings.previewZoom + dir * PREVIEW_ZOOM_STEP);
}

/** 見出しのアンカー ID (GitHub 風: 小文字化・空白は '-'・記号除去)。ページ内リンク用 */
function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s+/g, '-');
}

const HEADING_ID_PREFIX = 'md-';

/** 1 回の描画内で出現した見出しスラッグの数。同名の見出しは GitHub と同じく -1, -2 … を付けて ID を一意にする */
let slugCounts = new Map<string, number>();

function uniqueSlug(text: string): string {
  const base = slugify(text);
  const n = slugCounts.get(base) ?? 0;
  slugCounts.set(base, n + 1);
  return n === 0 ? base : `${base}-${n}`;
}

/** 見出し一覧 (目次) の 1 項目 */
interface OutlineItem {
  level: number;
  text: string;
}

/** mermaid 記法のコードブロックに付けるクラス (描画後処理の目印。CSS Modules を通さない素のクラス名) */
const MERMAID_CLASS = 'md-mermaid';
/** 描画済みの mermaid 図に重ねる「拡大表示」ボタンのクラス */
const MERMAID_ZOOM_CLASS = 'md-mermaid-zoom';

/**
 * 拡大率の変更で表示位置を保つための目印: 変更前に表示領域の上端にあった本文の要素と、その中の位置。
 * 上端が要素の中にあれば要素の高さに対する割合 (ratio)、要素の間の余白なら要素上端からの距離
 * (拡大率 100% 換算の px) で持つ。上端までスクロールしていない (scrollTop 0) なら top
 */
type ZoomAnchor = { kind: 'top' } | { kind: 'el'; el: Element; ratio: number | null; px: number };

/** 上端の要素を探すときに中へ降りていく入れ子の要素 (リスト・引用・表など) */
const ANCHOR_CONTAINER_TAGS = new Set(['UL', 'OL', 'LI', 'BLOCKQUOTE', 'TABLE', 'THEAD', 'TBODY', 'TR', 'DL', 'DETAILS', 'DIV', 'SECTION']);
/** 目印にするブロック要素 (インライン要素は行をまたぐと矩形が当てにならないので対象外) */
const ANCHOR_BLOCK_TAGS = new Set([
  ...ANCHOR_CONTAINER_TAGS,
  'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'HR', 'DT', 'DD', 'TD', 'TH', 'SUMMARY', 'FIGURE', 'IMG',
]);

/** 表示領域の上端 (top) にある本文の要素を探して目印にする。zoom は現在の拡大率 (%) */
function captureZoomAnchor(scroll: HTMLElement, body: HTMLElement, zoom: number): ZoomAnchor | null {
  if (scroll.scrollTop <= 0) return { kind: 'top' };
  const top = scroll.getBoundingClientRect().top;
  let el: Element = body;
  for (let depth = 0; depth < 10; depth++) {
    let hit: Element | null = null;
    for (const child of Array.from(el.children)) {
      if (el !== body && !ANCHOR_BLOCK_TAGS.has(child.tagName)) continue;
      if (child.getBoundingClientRect().bottom > top) {
        hit = child;
        break;
      }
    }
    if (!hit) break;
    el = hit;
    // 上端が要素の中にある入れ子の要素なら、さらに中の要素を探して精度を上げる
    if (!ANCHOR_CONTAINER_TAGS.has(hit.tagName) || hit.getBoundingClientRect().top >= top) break;
  }
  if (el === body) return null;
  const r = el.getBoundingClientRect();
  const inside = r.top <= top && top < r.bottom && r.height > 0;
  return { kind: 'el', el, ratio: inside ? (top - r.top) / r.height : null, px: ((top - r.top) * 100) / zoom };
}

/** 目印の要素とその中の位置が表示領域の上端に来る scrollTop。zoom は現在の拡大率 (%) */
function anchorScrollTop(scroll: HTMLElement, el: Element, ratio: number | null, px: number, zoom: number): number {
  const r = el.getBoundingClientRect();
  const pos = ratio !== null ? r.top + ratio * r.height : r.top + (px * zoom) / 100;
  return scroll.scrollTop + pos - scroll.getBoundingClientRect().top;
}

/** 本文直下から el までたどる子要素の番号の並び (保存用) */
function elementPath(body: Element, el: Element): number[] | null {
  const path: number[] = [];
  let cur: Element = el;
  while (cur !== body) {
    const parent = cur.parentElement;
    if (!parent) return null;
    path.unshift(Array.prototype.indexOf.call(parent.children, cur));
    cur = parent;
  }
  return path;
}

function elementAtPath(body: Element, path: number[]): Element | null {
  let cur: Element = body;
  for (const i of path) {
    const next = cur.children[i];
    if (!next) return null;
    cur = next;
  }
  return cur;
}

/** 現在のスクロール位置を保存用の形にする。zoom は現在の拡大率 (%) */
function captureScrollPos(scroll: HTMLElement, body: HTMLElement | null, zoom: number): PreviewScrollPos {
  const pos: PreviewScrollPos = { scrollTop: scroll.scrollTop, zoom };
  const anchor = body ? captureZoomAnchor(scroll, body, zoom) : null;
  if (body && anchor?.kind === 'el') {
    const path = elementPath(body, anchor.el);
    if (path) pos.anchor = { path, tag: anchor.el.tagName, ratio: anchor.ratio, px: anchor.px };
  }
  return pos;
}

/**
 * 保存した位置を戻すための scrollTop。目印の要素があればそこから求め、無ければ (内容が変わった等)
 * 保存時の scrollTop を拡大率の比で換算する
 */
function restoredScrollTop(scroll: HTMLElement, body: HTMLElement | null, pos: PreviewScrollPos, zoom: number): number {
  const a = pos.anchor;
  const el = a && body ? elementAtPath(body, a.path) : null;
  if (a && el && el.tagName === a.tag) return anchorScrollTop(scroll, el, a.ratio, a.px, zoom);
  return pos.zoom && pos.zoom !== zoom ? (pos.scrollTop * zoom) / pos.zoom : pos.scrollTop;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const md = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    // 見出しに ID を付けて「#見出し」形式のリンクで飛べるようにする
    heading({ tokens, depth }) {
      const inner = this.parser.parseInline(tokens);
      const plain = tokens.map((t) => ('text' in t ? String(t.text) : '')).join('');
      return `<h${depth} id="${HEADING_ID_PREFIX}${uniqueSlug(plain)}">${inner}</h${depth}>\n`;
    },
    // ```mermaid ブロックは描画後処理で SVG に置き換える (それ以外は false を返して既定のコードブロック描画へ)
    code({ text, lang }) {
      const name = (lang ?? '').trim().split(/\s+/)[0].toLowerCase();
      if (name !== 'mermaid') return false;
      return `<pre class="${MERMAID_CLASS}">${escapeHtml(text)}</pre>\n`;
    },
  },
});

/**
 * 外部 URL・データ URL・ページ内アンカーなど、ファイルパスとして解決しない参照か。
 * file: の URL と、Windows のドライブ文字付きの絶対パス (C:/... 、 C:\...) はローカルのパスとして扱う。
 * marked が \ を %5C にエンコードした形も含む
 */
function isExternalRef(src: string): boolean {
  if (fileUrlToPath(src) !== null || /^[A-Za-z]:(?:[\\/]|%5c)/i.test(src)) return false;
  return /^([a-z][a-z0-9+.-]*:|\/\/|#)/i.test(src);
}

/** 参照を絶対パスに変換する。相対パスは、Markdown ファイルがあるフォルダを基準に解決する */
function resolveRef(mdPath: string, ref: string): string {
  const path = ref.split(/[?#]/)[0];
  // file: の URL はパスを取り出し (file:///C:/... → C:/...)、パーセントエンコードのデコード後に区切り文字を / にそろえる
  let clean = decodeURIComponent(fileUrlToPath(path) ?? path).replace(/\\/g, '/');
  if (/^\/[A-Za-z]:\//.test(clean)) clean = clean.slice(1); // /C:/... の形
  if (/^([A-Za-z]:\/|\/)/.test(clean)) return clean;
  let base = parentPath(mdPath);
  const parts = clean.split('/');
  const out: string[] = [];
  for (const seg of parts) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (out.length > 0) out.pop();
      else base = parentPath(base);
    } else out.push(seg);
  }
  return out.reduce((acc, seg) => joinPath(acc, seg), base);
}

export function MarkdownPreview({ path: current, content }: { path: string; content: string }) {
  const fullscreen = useMarkdownPreview((s) => s.fullscreen);
  const setFullscreen = useMarkdownPreview((s) => s.setFullscreen);
  const theme = useSettings((s) => s.settings.theme);
  const zoom = useSettings((s) => s.settings.previewZoom);
  const showOutline = useSettings((s) => s.settings.previewOutline);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  /** 画像用に生成した object URL (差し替え/アンマウント時に解放する) */
  const blobUrls = useRef<string[]>([]);
  /**
   * 復元待ちのスクロール位置 (sessionStorage 由来)。描画直後に適用し、その後にコードの色付け・
   * 画像の読み込み・mermaid 図の描画・拡大率の反映で高さが変わった場合も、ユーザーがまだ動かしていなければ再適用する
   */
  const pendingScroll = useRef<{ pos: PreviewScrollPos; applied: number | null } | null>(null);
  /** 再適用を 1 フレームにまとめるための requestAnimationFrame の ID */
  const pendingScrollFrame = useRef(0);
  const saveTimer = useRef<ReturnType<typeof setTimeout>>();
  /**
   * 保存待ち (saveTimer の発火前) のスクロール位置。アンマウント時は DOM を測れないため、
   * 目印の要素を取る前に閉じられた場合はこの scrollTop を保存する
   */
  const unsavedScroll = useRef<PreviewScrollPos | null>(null);
  /** 見出し一覧と、それに対応する本文中の見出し要素 (同じ並び) */
  const [outline, setOutline] = useState<OutlineItem[]>([]);
  const headingEls = useRef<HTMLElement[]>([]);
  /** 本文のスクロール位置にある見出しの番号 (一覧で強調する)。見出しより上なら -1 */
  const [activeHeading, setActiveHeading] = useState(-1);
  const outlineRef = useRef<HTMLElement>(null);
  /** 拡大表示ダイアログで表示中の mermaid 図 (本文中の SVG) */
  const [zoomedDiagram, setZoomedDiagram] = useState<SVGSVGElement | null>(null);

  /**
   * 拡大率の変更時に表示領域の上端の位置を保つ (CSS zoom は scrollTop を変えないため、
   * そのままだと上端に見えていた箇所が拡大率に比例してずれていく)。
   * 変更前の DOM で目印を取る必要があるので、拡大率が変わったレンダー中に記録し、DOM 反映後に戻す
   */
  const lastZoom = useRef(zoom);
  const zoomAnchor = useRef<ZoomAnchor | null>(null);
  if (lastZoom.current !== zoom) {
    const scroll = scrollRef.current;
    const body = bodyRef.current;
    zoomAnchor.current = scroll && body ? captureZoomAnchor(scroll, body, lastZoom.current) : null;
    lastZoom.current = zoom;
  }

  const html = useMemo(() => {
    slugCounts = new Map();
    const raw = md.parse(content, { async: false });
    return sanitizeHtml(raw);
  }, [content]);

  // 印刷 (ツールバーのボタン・コマンドパレット) の対象として登録する
  useEffect(() => {
    const body = bodyRef.current;
    if (!body) return;
    const entry = { path: current, body };
    shownPreview = entry;
    return () => {
      if (shownPreview === entry) shownPreview = null;
    };
  }, [current]);

  useEffect(() => {
    const saved = loadPreviewScroll(current);
    pendingScroll.current = saved !== null && saved.scrollTop > 0 ? { pos: saved, applied: null } : null;
    return () => {
      // 別ファイルへの切替・編集への切替 (アンマウント) 時に、まだ保存していない最終位置を保存
      clearTimeout(saveTimer.current);
      if (unsavedScroll.current) savePreviewScroll(current, unsavedScroll.current);
      unsavedScroll.current = null;
      cancelPendingScroll();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [current]);

  /** 保存位置の復元をやめる (ユーザーが動かした・別ファイルに切り替えた) */
  const cancelPendingScroll = () => {
    pendingScroll.current = null;
    cancelAnimationFrame(pendingScrollFrame.current);
    scrollRef.current?.style.removeProperty('overflow-anchor');
  };

  /** 保存済みのスクロール位置を適用 (まだ動かされていない場合のみ) */
  const applyPendingScroll = () => {
    const el = scrollRef.current;
    const pending = pendingScroll.current;
    if (!el || !pending) return;
    if (pending.applied !== null && Math.abs(el.scrollTop - pending.applied) > 1) {
      // ユーザーがスクロールした → 以後は復元しない
      cancelPendingScroll();
      return;
    }
    // 復元中はブラウザのスクロールアンカー (上の要素の高さが変わったときの自動補正) を止める。
    // 補正で scrollTop が変わると、ユーザーが動かしたと誤認して復元をやめてしまうため
    el.style.overflowAnchor = 'none';
    el.scrollTop = restoredScrollTop(el, bodyRef.current, pending.pos, lastZoom.current);
    pending.applied = el.scrollTop;
  };

  /** 本文の高さが変わった後に保存位置を再適用する (同じフレーム内の複数の変化は 1 回にまとめる) */
  const schedulePendingScroll = () => {
    if (!pendingScroll.current) return;
    cancelAnimationFrame(pendingScrollFrame.current);
    pendingScrollFrame.current = requestAnimationFrame(applyPendingScroll);
  };

  // 描画直後にスクロール位置を復元 (再読込時も同じ位置を保つ)
  useEffect(() => {
    applyPendingScroll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html]);

  /** 本文の表示位置にある見出し (表示領域の上端付近より上にある最後の見出し) を求めて一覧で強調する */
  const updateActiveHeading = () => {
    const el = scrollRef.current;
    const els = headingEls.current;
    if (!el || els.length === 0) {
      setActiveHeading(-1);
      return;
    }
    // 末尾までスクロールしきったら、上端に届かない最後の方の見出しも選べるよう最後の見出しにする
    if (el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 2) {
      setActiveHeading(els.length - 1);
      return;
    }
    // 表示領域の上部 (高さの 15%、最低 40px) に入った見出しを「今の見出し」とみなす。
    // 固定 px だと拡大率に応じて本文上端の余白が広がり、先頭の見出しが選ばれなくなる
    const top = el.getBoundingClientRect().top + Math.max(40, el.clientHeight * 0.15);
    let idx = -1;
    for (let i = 0; i < els.length; i++) {
      if (els[i].getBoundingClientRect().top <= top) idx = i;
      else break;
    }
    setActiveHeading(idx);
  };

  // 描画のたびに見出し一覧を作り直す (本文の DOM から拾うので、表示される見出しと必ず一致する)
  useEffect(() => {
    const host = bodyRef.current;
    const els = host ? Array.from(host.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')) : [];
    headingEls.current = els;
    setOutline(els.map((h) => ({ level: Number(h.tagName[1]), text: (h.textContent ?? '').trim() })));
    updateActiveHeading();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html]);

  // 強調中の項目が一覧の表示範囲外に出たら見える位置までスクロール
  useEffect(() => {
    if (activeHeading < 0) return;
    outlineRef.current
      ?.querySelector<HTMLElement>(`[data-idx="${activeHeading}"]`)
      ?.scrollIntoView({ block: 'nearest' });
  }, [activeHeading, showOutline]);

  const jumpToHeading = (i: number) => {
    // ユーザー操作による移動なので、保存位置の復元は以後行わない
    cancelPendingScroll();
    headingEls.current[i]?.scrollIntoView({ block: 'start' });
  };

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    updateActiveHeading();
    // 保存は止まってからにまとめる (目印の要素を探すのは保存時だけ)
    unsavedScroll.current = { scrollTop: el.scrollTop, zoom: lastZoom.current };
    clearTimeout(saveTimer.current);
    saveTimer.current = setTimeout(() => {
      unsavedScroll.current = null;
      const scroll = scrollRef.current;
      if (scroll) savePreviewScroll(current, captureScrollPos(scroll, bodyRef.current, lastZoom.current));
    }, 150);
  };

  useLayoutEffect(() => {
    const anchor = zoomAnchor.current;
    zoomAnchor.current = null;
    const scroll = scrollRef.current;
    if (!scroll) return;
    // 保存位置の復元中 (まだ動かされていない) なら、新しい拡大率で保存位置を当て直す
    // (読み込み直した直後に設定の拡大率が後から反映される場合もここを通る)
    if (pendingScroll.current) {
      applyPendingScroll();
      if (pendingScroll.current) return;
    }
    if (!anchor) return;
    if (anchor.kind === 'top') {
      scroll.scrollTop = 0;
      return;
    }
    if (!anchor.el.isConnected) return;
    scroll.scrollTop = anchorScrollTop(scroll, anchor.el, anchor.ratio, anchor.px, zoom);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [zoom]);

  // Ctrl+ホイールで拡大縮小 (ブラウザ自体のズームは抑止)。passive にできないので addEventListener で登録
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      if (e.deltaY !== 0) zoomPreviewBy(e.deltaY < 0 ? 1 : -1);
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // Ctrl + / Ctrl - / Ctrl 0 で拡大縮小/リセット (プレビュー表示中のみ。入力欄にフォーカスがある間は対象外)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.defaultPrevented) return;
      const el = document.activeElement;
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el?.closest('.monaco-editor')) return;
      // '+' は US/JIS どちらの配列でも Shift が必要なので shiftKey は '+' のときだけ許容する
      if (e.key === '+' || (e.key === '=' && !e.shiftKey)) zoomPreviewBy(1);
      else if (e.key === '-' && !e.shiftKey) zoomPreviewBy(-1);
      else if (e.key === '0' && !e.shiftKey) setPreviewZoom(100);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 全画面モード中は Esc で解除 (ダイアログ等が手前にある場合はそちらの Esc を優先させるため、
  // 既に処理済み (defaultPrevented) のイベントは無視する)。
  // ブラウザの全画面中の Esc はブラウザが消費して keydown が届かないため、全画面の解除 (fullscreenchange) でも解除する
  useEffect(() => {
    if (!fullscreen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      setFullscreen(false);
    };
    const onBrowserFsChange = () => {
      if (!document.fullscreenElement) setFullscreen(false);
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('fullscreenchange', onBrowserFsChange);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('fullscreenchange', onBrowserFsChange);
    };
  }, [fullscreen, setFullscreen]);

  // Monaco のテーマ CSS を確実に注入する (コードブロックの colorize 結果の色付け用)
  useEffect(() => {
    monaco.editor.setTheme(theme === 'dark' ? 'vs-dark' : 'vs');
  }, [theme]);

  // 描画後の後処理: 相対パス画像を API 経由で取得して差し替え / コードブロックの色付け
  useEffect(() => {
    const host = bodyRef.current;
    if (!host) return;
    let cancelled = false;

    blobUrls.current.forEach((u) => URL.revokeObjectURL(u));
    blobUrls.current = [];

    // 同じ HTML 文字列で再描画されたときは React が innerHTML を差し替えないため、
    // 前回の後処理で書き換えた DOM が残っている。元の参照/本文は data-* に保持して使い回す。
    host.querySelectorAll<HTMLImageElement>('img').forEach((img) => {
      const src = img.dataset.src ?? img.getAttribute('src') ?? '';
      if (!src || isExternalRef(src)) return;
      img.dataset.src = src;
      const abs = resolveRef(current, src);
      img.removeAttribute('src');
      img.title ||= abs;
      api
        .readBlob(abs)
        .then((blob) => {
          if (cancelled) return;
          const url = URL.createObjectURL(blob);
          blobUrls.current.push(url);
          // 画像の高さ分だけ本文が伸びるので、復元位置がずれないよう読み込み後に再適用
          img.onload = schedulePendingScroll;
          img.src = url;
        })
        .catch(() => {
          if (!cancelled) img.alt = `(画像を読み込めません: ${src})`;
        });
    });

    // mermaid 図: ソースを data-src に保持したまま SVG に描き替える。失敗したらエラー文言とソースを表示
    host.querySelectorAll<HTMLElement>(`pre.${MERMAID_CLASS}`).forEach((block) => {
      const source = block.dataset.src ?? block.textContent ?? '';
      block.dataset.src = source;
      renderMermaid(source, theme === 'dark' ? 'dark' : 'default')
        .then(({ svg, bindFunctions }) => {
          if (cancelled) return;
          // mermaid (securityLevel: strict) がラベルをサニタイズ済みの SVG
          block.innerHTML = svg;
          bindFunctions?.(block);
          const zoomBtn = document.createElement('button');
          zoomBtn.type = 'button';
          zoomBtn.className = MERMAID_ZOOM_CLASS;
          zoomBtn.title = '拡大表示 (図のクリックでも開けます)';
          zoomBtn.textContent = '⤢ 拡大';
          block.append(zoomBtn);
          block.classList.add(`${MERMAID_CLASS}-rendered`);
          block.classList.remove(`${MERMAID_CLASS}-error`);
          // 図の高さ分だけ本文が伸びるので、復元位置がずれないよう描画後に再適用
          schedulePendingScroll();
        })
        .catch((e: unknown) => {
          if (cancelled) return;
          const msg = document.createElement('div');
          msg.textContent = `mermaid 図を描画できません: ${e instanceof Error ? e.message : String(e)}`;
          const code = document.createElement('code');
          code.textContent = source;
          block.replaceChildren(msg, code);
          block.classList.add(`${MERMAID_CLASS}-error`);
          block.classList.remove(`${MERMAID_CLASS}-rendered`);
        });
    });

    host.querySelectorAll<HTMLElement>('pre > code[class*="language-"]').forEach((code) => {
      const lang = codeBlockLang(code);
      if (!lang) return;
      // 色付け後の DOM は <br/> で改行しているため textContent から改行が消える。元本文を保持する
      const text = code.dataset.src ?? code.textContent ?? '';
      code.dataset.src = text;
      colorizeCode(text, lang)
        .then((html) => {
          if (cancelled) return;
          code.innerHTML = html;
          // 色付けで高さが変わる場合に備えて、復元位置を再適用
          schedulePendingScroll();
        })
        .catch(() => {});
    });

    return () => {
      cancelled = true;
    };
    // テーマ切替時は mermaid 図を配色に合わせて描き直す (画像・コード色付けも再実行されるが data-src から復元されるだけ)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [html, current, theme]);

  useEffect(() => {
    return () => {
      blobUrls.current.forEach((u) => URL.revokeObjectURL(u));
      blobUrls.current = [];
      // 全画面のまま別ビューへ移った (Alt+← 等) 場合、次に開いたとき通常表示に戻す
      useMarkdownPreview.getState().setFullscreen(false);
    };
  }, []);

  /**
   * リンククリック: ページ内アンカーはスクロール、相対パスの Markdown はエディタタブのプレビューで開く、
   * 外部 URL は別タブで開く (アプリ自体が遷移してしまうのを防ぐ)。
   * Markdown へのリンクは Ctrl+クリック (mac は ⌘) / 中クリックで別タブのプレビューに開く。
   * 描画済みの mermaid 図 (図中のリンク以外) のクリックは拡大表示ダイアログを開く
   */
  const onClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as Element;
    const diagram = target.closest(`pre.${MERMAID_CLASS}-rendered`);
    if (diagram && !target.closest('a')) {
      // 図のラベルをドラッグで選択した (コピーしたい) 場合は開かない
      if (e.button === 0 && !window.getSelection()?.toString()) openDiagram(diagram);
      return;
    }
    const a = target.closest('a');
    if (!a) return;
    const href = a.getAttribute('href') ?? '';
    if (!href) return;
    e.preventDefault();
    if (href.startsWith('#')) {
      const id = `${HEADING_ID_PREFIX}${slugify(decodeURIComponent(href.slice(1)))}`;
      const target = bodyRef.current?.querySelector<HTMLElement>(`[id="${CSS.escape(id)}"]`);
      target?.scrollIntoView({ block: 'start' });
      return;
    }
    if (isExternalRef(href)) {
      window.open(href, '_blank', 'noopener');
      return;
    }
    const abs = resolveRef(current, href);
    if (isMarkdownPath(abs)) openMarkdownPreview(abs, wantsNewTab(e));
    else void useEditor.getState().open(abs);
  };

  /** 描画済みの mermaid 図 (pre) を拡大表示ダイアログで開く */
  const openDiagram = (block: Element | null) => {
    const svg = block?.querySelector(':scope > svg');
    if (svg instanceof SVGSVGElement) setZoomedDiagram(svg);
  };

  return (
    <div className={cx(`md-tab${fullscreen ? ' fullscreen' : ''}`)}>
      {fullscreen && (
        <button
          className={cx('md-fs-exit')}
          title="全画面モードを終了 (Esc)"
          onClick={() => setFullscreen(false)}
        >
          ✕ 全画面を終了
        </button>
      )}
      {fullscreen && (
        <button
          className={cx(`md-fs-outline${showOutline ? ' on' : ''}`)}
          title={showOutline ? '見出し一覧を隠す' : '見出し一覧を表示する'}
          onClick={togglePreviewOutline}
        >
          ☰ 見出し
        </button>
      )}
      <div className={cx('md-tab-main')}>
        {showOutline && (
          <nav className={cx('md-outline')} ref={outlineRef} aria-label="見出し一覧">
            {outline.length === 0 ? (
              <div className={cx('md-outline-empty')}>見出しがありません</div>
            ) : (
              outline.map((h, i) => (
                <button
                  key={i}
                  data-idx={i}
                  className={cx(`md-outline-item${i === activeHeading ? ' active' : ''}`)}
                  style={{ paddingLeft: 10 + (h.level - 1) * 12 }}
                  title={h.text}
                  onClick={() => jumpToHeading(i)}
                >
                  {h.text || '(空の見出し)'}
                </button>
              ))
            )}
          </nav>
        )}
        <div className={cx('md-tab-scroll')} ref={scrollRef} onScroll={onScroll}>
          <div
            ref={bodyRef}
            className={cx('md-body')}
            style={{ zoom: zoom / 100 }}
            onClick={onClick}
            // リンクの中クリックはブラウザの既定 (ブラウザの別タブで開く) にせず、クリックと同じ処理に渡す
            onAuxClick={(e) => {
              if (e.button === 1) onClick(e);
            }}
            // marked → DOMPurify でサニタイズ済みの HTML
            dangerouslySetInnerHTML={{ __html: html }}
          />
        </div>
      </div>
      {zoomedDiagram && <MermaidDialog svg={zoomedDiagram} onClose={() => setZoomedDiagram(null)} />}
    </div>
  );
}
