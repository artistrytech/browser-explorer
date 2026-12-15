import { memo, useMemo } from 'react';
import { Marked } from 'marked';
import DOMPurify from 'dompurify';
import { copyText } from '../../lib/clipboard';
import { openLocalLink, parseLocalLink } from './aiLinks';
import { useContextMenu } from '../../components/ContextMenu';
import { useToast, toastError } from '../../stores/toast';
import type { AiBox, AiItem, AiTurn } from '../../types';
import { AI_LABELS, continuableThreads, deleteTurn, useAiChat } from './aiChatStore';
import { permissionLabel } from './aiPermissions';
import styles from './AiChat.module.scss';
import { createCssModuleClassNames } from '../../lib/cssModule';

const cx = createCssModuleClassNames(styles);

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

const md = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    // コードブロックはブロック単位でコピーできるよう、マウスを乗せると出るコピーボタンを添える。
    // ボタンのクリックは onMarkdownClick で受ける (data-copy-code で見分ける)
    code({ text, lang, escaped }) {
      const name = (lang ?? '').trim().split(/\s+/)[0];
      const body = text.replace(/\n$/, '');
      const cls = name ? ` class="language-${escapeHtml(name)}"` : '';
      return (
        `<div class="${cx('ai-code')}">` +
        `<button type="button" class="${cx('ai-code-copy')}" data-copy-code="" title="このブロックをコピー" aria-label="このブロックをコピー">⧉</button>` +
        `<pre><code${cls}>${escaped ? body : escapeHtml(body)}</code></pre>` +
        `</div>\n`
      );
    },
  },
});

/** AI の返答 (Markdown) を HTML にする。サニタイズ済み */
function renderMarkdown(text: string): string {
  return DOMPurify.sanitize(md.parse(text, { async: false }), { USE_PROFILES: { html: true } });
}

/** コピーボタンと同じブロックのコードをコピーする (textContent はエスケープが戻った元の文字列) */
async function copyCodeBlock(btn: Element) {
  const code = btn.parentElement?.querySelector('pre > code');
  if (!code) return;
  try {
    await copyText(code.textContent ?? '');
    useToast.getState().show('success', 'コードブロックをコピーしました');
  } catch (err) {
    toastError(err);
  }
}

/**
 * 返答中のリンクはアプリのタブを遷移させないよう横取りする。
 * http(s) は別ウィンドウで開き、ローカルのパスは作業フォルダ (cwd) を基準に解決してエディタ等で開く。
 * Markdown へのリンクは Ctrl+クリック (mac は ⌘) / 中クリックで別タブのプレビューに開く
 */
function onMarkdownClick(e: React.MouseEvent, cwd: string) {
  const copyBtn = (e.target as HTMLElement).closest('[data-copy-code]');
  if (copyBtn) {
    if (e.type === 'click') void copyCodeBlock(copyBtn);
    return;
  }
  const a = (e.target as HTMLElement).closest('a');
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute('href') ?? '';
  if (/^https?:\/\//i.test(href)) {
    window.open(href, '_blank', 'noopener');
    return;
  }
  const link = parseLocalLink(href, cwd);
  if (link) void openLocalLink(link, e);
}

const TextItem = memo(function TextItem({ text, cwd }: { text: string; cwd: string }) {
  const html = useMemo(() => renderMarkdown(text), [text]);
  const onLink = (e: React.MouseEvent) => !!(e.target as HTMLElement).closest('a');
  return (
    <div
      className={cx('ai-md')}
      onClick={(e) => onMarkdownClick(e, cwd)}
      // 中クリック (別タブで開く) は click ではなく auxclick。リンク上だけ既定動作 (自動スクロール・ブラウザの新規タブ) を止める
      onMouseDown={(e) => {
        if (e.button === 1 && onLink(e)) e.preventDefault();
      }}
      onAuxClick={(e) => {
        if (e.button === 1 && onLink(e)) onMarkdownClick(e, cwd);
      }}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});

const STATUS_ICON = { running: '⏳', done: '✓', error: '✗' } as const;

function ItemView({ item, cwd }: { item: AiItem; cwd: string }) {
  switch (item.kind) {
    case 'text':
      return <TextItem text={item.text} cwd={cwd} />;
    case 'reasoning':
      return (
        <details className={cx('ai-reasoning')}>
          <summary>💭 思考</summary>
          <div className={cx('ai-reasoning-text')}>{item.text}</div>
        </details>
      );
    case 'tool':
      return (
        <details className={cx(`ai-tool ${item.status}`)}>
          <summary>
            <span className={cx('ai-tool-icon')}>{STATUS_ICON[item.status]}</span>
            <span className={cx('ai-tool-title')} title={item.title}>
              {item.title}
            </span>
          </summary>
          {item.detail && <pre className={cx('ai-pre')}>{item.detail}</pre>}
          {item.output && <pre className={cx('ai-pre output')}>{item.output}</pre>}
          {!item.detail && !item.output && <div className={cx('ai-tool-empty')}>(出力なし)</div>}
        </details>
      );
    case 'error':
      return <div className={cx('ai-error')}>{item.text}</div>;
  }
}

const STATUS_LABEL: Record<AiTurn['status'], string> = {
  running: '実行中…',
  done: '完了',
  error: 'エラー',
  canceled: '停止しました',
};

function formatTime(iso: string): string {
  const d = new Date(iso);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function duration(t: AiTurn): string {
  if (!t.finishedAt) return '';
  const sec = Math.max(0, Math.round((Date.parse(t.finishedAt) - Date.parse(t.createdAt)) / 1000));
  return sec < 60 ? `${sec} 秒` : `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
}

/** 返答の本文 (テキスト項目) だけをつなげたもの。コピーと折り畳み時の要約に使う */
function answerText(t: AiTurn): string {
  return t.items
    .filter((i): i is Extract<AiItem, { kind: 'text' }> => i.kind === 'text')
    .map((i) => i.text)
    .join('\n\n');
}

/** turn の会話を送信欄から続けられるか */
function canContinueTurn(box: AiBox | undefined, turns: AiTurn[] | undefined, turn: AiTurn): boolean {
  return !!box && continuableThreads(box, turns, turn.agent).includes(turn.thread);
}

/**
 * AI の出力の末尾のフッタ。「コメント」で送信欄にこの会話の継続を選び、続けて依頼を書けるようにする
 * (会話のメニューの「この会話を継続」と同じ)
 */
function AiFooter({ turn }: { turn: AiTurn }) {
  const canContinue = useAiChat((s) =>
    canContinueTurn(
      s.boxes.find((b) => b.id === turn.boxId),
      s.turns[turn.boxId],
      turn,
    ),
  );
  return (
    <div className={cx('ai-footer')}>
      <button
        className={cx('btn small')}
        disabled={!canContinue}
        title={
          canContinue
            ? `${AI_LABELS[turn.agent]} の会話 #${turn.thread} の続きとして依頼を書く`
            : 'この会話は継続できません (ベースフォルダの変更前の会話・セッション ID を受け取れなかった会話等)'
        }
        onClick={() => useAiChat.getState().requestContinue(turn)}
      >
        💬 コメント
      </button>
    </div>
  );
}

export const AiTurnView = memo(function AiTurnView({
  turn,
  collapsed,
  onToggle,
}: {
  turn: AiTurn;
  collapsed: boolean;
  onToggle: (turnId: number) => void;
}) {
  const answer = answerText(turn);
  const summary = answer.split('\n').find((l) => l.trim()) ?? '';
  const copy = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      await copyText(answer);
      useToast.getState().show('success', '返答をコピーしました');
    } catch (err) {
      toastError(err);
    }
  };

  /** 会話の継続・削除のメニュー (⋯ ボタン・依頼や出力の見出しの右クリック) */
  const openMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const running = turn.status === 'running';
    const { boxes, turns } = useAiChat.getState();
    const canContinue = canContinueTurn(
      boxes.find((b) => b.id === turn.boxId),
      turns[turn.boxId],
      turn,
    );
    useContextMenu.getState().open(e.clientX, e.clientY, [
      {
        label: `この会話を継続 (#${turn.thread})`,
        disabled: !canContinue,
        action: () => useAiChat.getState().requestContinue(turn),
      },
      { separator: true },
      {
        label: 'このメッセージを削除',
        danger: true,
        disabled: running,
        action: () => void deleteTurn(turn, false),
      },
      {
        label: 'このメッセージと、これより古い会話を削除',
        danger: true,
        disabled: running,
        action: () => void deleteTurn(turn, true),
      },
    ]);
  };

  return (
    <div className={cx('turn')}>
      <div className={cx('user-msg')} onContextMenu={openMenu}>
        <div className={cx('turn-meta')}>
          <span className={cx(`agent-chip ${turn.agent}`)}>{AI_LABELS[turn.agent]}</span>
          <span>
            会話 #{turn.thread} ({turn.mode === 'new' ? '新規' : '継続'})
          </span>
          <span>{turn.model || 'モデル既定'}</span>
          <span>effort: {turn.effort || '既定'}</span>
          {turn.permission && <span title={permissionLabel(turn.agent, turn.permission)}>権限: {turn.permission}</span>}
          <span className={cx('turn-time')}>{formatTime(turn.createdAt)}</span>
          <button className={cx('ai-icon-btn')} title="継続・削除…" onClick={openMenu}>
            ⋯
          </button>
        </div>
        <div className={cx('user-text')}>{turn.prompt}</div>
      </div>

      <div className={cx(`ai-msg ${turn.status}`)}>
        <div
          className={cx('ai-head')}
          onClick={() => onToggle(turn.id)}
          onContextMenu={openMenu}
          title={collapsed ? '展開する' : '折り畳む'}
        >
          <span className={cx('ai-caret')}>{collapsed ? '▸' : '▾'}</span>
          <span className={cx('ai-name')}>{AI_LABELS[turn.agent]}</span>
          <span className={cx(`ai-status ${turn.status}`)}>{STATUS_LABEL[turn.status]}</span>
          {turn.status !== 'running' && <span className={cx('ai-dim')}>{duration(turn)}</span>}
          {collapsed && summary && <span className={cx('ai-summary')}>{summary}</span>}
          <span className={cx('ai-spacer')} />
          {answer && (
            <button className={cx('ai-icon-btn')} title="返答 (本文) をコピー" onClick={(e) => void copy(e)}>
              ⧉
            </button>
          )}
        </div>
        {!collapsed && (
          <div className={cx('ai-body')}>
            {turn.items.map((item) => (
              <ItemView key={item.key} item={item} cwd={turn.cwd} />
            ))}
            {turn.status === 'running' && turn.items.length === 0 && (
              <div className={cx('ai-dim')}>応答を待っています…</div>
            )}
            {turn.error && <div className={cx('ai-error')}>{turn.error}</div>}
            {turn.usage && <div className={cx('ai-usage')}>{turn.usage}</div>}
            {turn.status !== 'running' && <AiFooter turn={turn} />}
          </div>
        )}
      </div>
    </div>
  );
});
