import { monaco } from '../editor/monacoSetup';

/**
 * Markdown のコードブロック (```lang) を Monaco の colorize で色付けする処理。
 * プレビュー本文と印刷 (ライト配色で色付けし直す) で共用する。
 */

/** Markdown の言語名 → Monaco の言語 ID (colorize 用)。無ければ null (装飾なし) */
function monacoLangFor(name: string): string | null {
  const n = name.toLowerCase();
  const alias: Record<string, string> = {
    js: 'javascript',
    jsx: 'javascript',
    ts: 'typescript',
    tsx: 'typescript',
    sh: 'shell',
    bash: 'shell',
    zsh: 'shell',
    yml: 'yaml',
    py: 'python',
    rb: 'ruby',
    cs: 'csharp',
    'c++': 'cpp',
    md: 'markdown',
    ps1: 'powershell',
    text: 'plaintext',
    txt: 'plaintext',
  };
  const id = alias[n] ?? n;
  return monaco.languages.getLanguages().some((l) => l.id === id) ? id : null;
}

/** コードブロックの code 要素 (class="language-xxx") から色付けに使う Monaco の言語 ID。色付けしないなら null */
export function codeBlockLang(code: Element): string | null {
  const m = /language-([\w+#.-]+)/.exec(code.className);
  const lang = m ? monacoLangFor(m[1]) : null;
  return lang && lang !== 'plaintext' ? lang : null;
}

/**
 * 本文を色付けした HTML (現在の Monaco のテーマの配色。色は mtkN クラスで付く)。
 * 本文末尾の改行は colorize だと空行として描画され、色付け前より 1 行伸びてしまうので除く
 */
export function colorizeCode(text: string, lang: string): Promise<string> {
  return monaco.editor.colorize(text.replace(/\r?\n$/, ''), lang, { tabSize: 4 });
}
