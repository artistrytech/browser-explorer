import { monaco } from '../editor/monacoSetup';
import { codeBlockLang, colorizeCode } from './codeColorize';
import { renderMermaid } from './mermaid';

/**
 * Markdown プレビューの印刷。
 * 表示中の本文 (画像の差し替え・mermaid 図・コードの色付けが済んだ DOM) を複製し、隠した iframe に
 * アプリの CSS ごと写して印刷する。アプリ本体を印刷するとツールバーやスクロール領域の都合で
 * 本文が途中で切れるため、本文だけの文書を別に作る。
 * 印刷はライト配色にする。ダークテーマで表示中なら、mermaid 図とコードの色付けをライト配色で作り直す。
 * mermaid 図を描き直せなかった場合は表示中の配色を残す。
 */

/** 複製した本文に付ける目印 (印刷用 CSS の対象。本文のクラス名は CSS Modules でハッシュ化されているため) */
const PRINT_ROOT_ATTR = 'data-print-root';

/** 印刷用の上書き CSS (アプリの CSS の後に読み込む) */
const PRINT_CSS = `
@page { margin: 15mm 12mm; }
html, body {
  height: auto !important;
  overflow: visible !important;
  background: #fff !important;
}
body {
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
}
[${PRINT_ROOT_ATTR}] {
  max-width: none !important;
  margin: 0 !important;
  padding: 0 !important;
  zoom: 1 !important;
}
/* 画面では横スクロールで見せる長い行・広い表を、紙では折り返して全体を載せる */
[${PRINT_ROOT_ATTR}] pre,
[${PRINT_ROOT_ATTR}] table {
  overflow: visible !important;
}
[${PRINT_ROOT_ATTR}] pre code {
  white-space: pre-wrap !important;
  overflow-wrap: anywhere;
}
[${PRINT_ROOT_ATTR}] table {
  display: table !important;
}
/* 見出しだけがページ末に残ったり、図・画像・表の行が途中で分かれたりしないようにする */
[${PRINT_ROOT_ATTR}] h1, [${PRINT_ROOT_ATTR}] h2, [${PRINT_ROOT_ATTR}] h3,
[${PRINT_ROOT_ATTR}] h4, [${PRINT_ROOT_ATTR}] h5, [${PRINT_ROOT_ATTR}] h6 {
  break-after: avoid;
}
[${PRINT_ROOT_ATTR}] pre, [${PRINT_ROOT_ATTR}] blockquote, [${PRINT_ROOT_ATTR}] img,
[${PRINT_ROOT_ATTR}] svg, [${PRINT_ROOT_ATTR}] tr {
  break-inside: avoid;
}
[${PRINT_ROOT_ATTR}] pre.md-mermaid-rendered {
  cursor: auto;
}
`;

/** 印刷中の iframe (印刷ダイアログを閉じたら外す。連続で印刷したときは前のものを外してから作る) */
let printFrame: HTMLIFrameElement | null = null;
/** 印刷の準備中か (準備中のボタンの連打で何度もダイアログを出さない) */
let preparing = false;

function removePrintFrame(): void {
  printFrame?.remove();
  printFrame = null;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** mermaid 図をライト配色 (default テーマ) で描き直す。描けなかった図は表示中のまま残す */
async function rerenderMermaidLight(root: HTMLElement): Promise<void> {
  const blocks = Array.from(root.querySelectorAll<HTMLElement>('pre.md-mermaid-rendered'));
  await Promise.all(
    blocks.map(async (block) => {
      const source = block.dataset.src;
      if (!source) return;
      try {
        const { svg } = await renderMermaid(source, 'default');
        // mermaid (securityLevel: strict) がラベルをサニタイズ済みの SVG
        block.innerHTML = svg;
      } catch {
        // 表示中に描けている図なので通常は起きない。起きたらダーク配色の図のまま印刷する
      }
    }),
  );
}

/**
 * コードブロックをライト配色 (vs テーマ) で色付けし直し、その配色の CSS を返す。
 * Monaco の色付けは色を mtkN クラスで付け、番号と色の対応はその時点のテーマで決まる。
 * テーマは全体で 1 つなので一時的に vs へ切り替えて色付けし、すぐ元に戻す。
 * 切り替えから戻すまでをマイクロタスクの間に収め、画面が一瞬ライト配色になるのを防ぐ
 * (色付けの言語定義は事前に読み込んでおき、切り替え中に待ちが入らないようにする)
 */
async function recolorizeCodeLight(root: HTMLElement): Promise<string> {
  const blocks = Array.from(root.querySelectorAll<HTMLElement>('pre > code[data-src]'))
    .map((code) => ({ code, lang: codeBlockLang(code), text: code.dataset.src ?? '' }))
    .filter((b): b is { code: HTMLElement; lang: string; text: string } => b.lang !== null);
  // 言語定義の読み込みを済ませる (表示中の配色のまま色付けして捨てる)
  await Promise.all(blocks.map((b) => colorizeCode(b.text, b.lang).catch(() => '')));
  monaco.editor.setTheme('vs');
  try {
    const htmls = await Promise.all(blocks.map((b) => colorizeCode(b.text, b.lang).catch(() => null)));
    blocks.forEach((b, i) => {
      const html = htmls[i];
      if (html !== null) b.code.innerHTML = html;
    });
    return monacoThemeCss();
  } finally {
    monaco.editor.setTheme('vs-dark');
  }
}

/** Monaco がテーマに合わせて生成している CSS (mtkN の色など) */
function monacoThemeCss(): string {
  return Array.from(document.querySelectorAll('style.monaco-colors'), (s) => s.textContent ?? '').join('\n');
}

/** アプリの CSS (Monaco のテーマ CSS は除く。配色を差し替えるため別に入れる) */
function appStyleTags(): string {
  return Array.from(document.head.querySelectorAll('style, link[rel="stylesheet"]'))
    .filter((el) => !el.classList.contains('monaco-colors'))
    .map((el) => el.outerHTML)
    .join('\n');
}

/** iframe 内の画像の読み込みを待つ (読み込めなかった画像はそのまま) */
function waitImages(doc: Document): Promise<void> {
  const pending = Array.from(doc.images).filter((img) => !img.complete);
  return Promise.all(
    pending.map(
      (img) =>
        new Promise<void>((resolve) => {
          img.addEventListener('load', () => resolve(), { once: true });
          img.addEventListener('error', () => resolve(), { once: true });
        }),
    ),
  ).then(() => {});
}

/**
 * 表示中の Markdown 本文 (body) を印刷する。title は印刷の見出し・PDF の既定のファイル名に使われる。
 * dark はアプリがダークテーマで表示中か (ライト配色で作り直すかどうか)
 */
export async function printMarkdownBody(body: HTMLElement, title: string, dark: boolean): Promise<void> {
  if (preparing) return;
  preparing = true;
  try {
    const root = body.cloneNode(true) as HTMLElement;
    root.setAttribute(PRINT_ROOT_ATTR, '');
    root.style.removeProperty('zoom');
    // 図の「拡大」ボタンは画面用
    root.querySelectorAll('.md-mermaid-zoom').forEach((el) => el.remove());

    let monacoCss: string;
    if (dark) {
      await rerenderMermaidLight(root);
      monacoCss = await recolorizeCodeLight(root);
    } else {
      monacoCss = monacoThemeCss();
    }

    removePrintFrame();
    const frame = document.createElement('iframe');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    // 見えない大きさで置く (display: none だと中の文書がレイアウトされず印刷できない)
    frame.style.cssText = 'position:fixed;right:0;bottom:0;width:0;height:0;border:0;';
    const loaded = new Promise<void>((resolve) => frame.addEventListener('load', () => resolve(), { once: true }));
    // srcdoc は親と同じオリジン・基準 URL になるので、本文中の blob: の画像や /fonts もそのまま読める
    frame.srcdoc = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
${appStyleTags()}
<style>${monacoCss}</style>
<style>${PRINT_CSS}</style>
</head><body data-theme="light">${root.outerHTML}</body></html>`;
    document.body.append(frame);
    printFrame = frame;
    await loaded;

    const win = frame.contentWindow;
    const doc = frame.contentDocument;
    if (!win || !doc) throw new Error('印刷用の文書を作れませんでした');
    await Promise.all([waitImages(doc), doc.fonts.ready]);
    win.addEventListener('afterprint', () => {
      if (printFrame === frame) removePrintFrame();
    });
    win.focus();
    win.print();
  } finally {
    preparing = false;
  }
}
