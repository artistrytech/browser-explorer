import DOMPurify from 'dompurify';

/**
 * DOMPurify が既定で許可する URL の形式に、file: の URL と、Windows のドライブ文字付きの絶対パス
 * (C:/... 、 C:\...) を加えたもの。marked が \ を %5C にエンコードした形も許可する。
 * 既定の設定では、パスの先頭の C: などが URL のスキームとみなされ、href・src 属性が除去される。
 * これらのリンクは、AI チャット・プレビューともにクリック時にブラウザの既定動作を止め、参照先をアプリ内で開く。
 * プレビューの画像は、描画後に src 属性を外し、API 経由で取得した画像に差し替える。
 * javascript: の URL などは引き続き除去される
 */
const ALLOWED_URI_REGEXP =
  /^(?:(?:(?:f|ht)tps?|file|mailto|tel|callto|sms|cid|xmpp|matrix):|[a-z]:(?:[\\/]|%5c)|[^a-z]|[a-z+.-]+(?:[^a-z+.\-:]|$))/i;

/** Markdown から生成した HTML をサニタイズする */
export function sanitizeHtml(html: string): string {
  return DOMPurify.sanitize(html, { USE_PROFILES: { html: true }, ALLOWED_URI_REGEXP });
}
