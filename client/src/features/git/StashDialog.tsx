import { useCallback, useEffect, useState } from 'react';
import { create } from 'zustand';
import { api } from '../../api/client';
import { useGit } from '../../stores/git';
import { useToast, toastError } from '../../stores/toast';
import { confirmDialog } from '../../stores/dialog';
import { usePendingStash } from '../../stores/conflict';
import { runGitCommands } from './GitCommandDialog';
import { openCommitDetail } from './CommitDetailDialog';
import styles from './StashDialog.module.scss';
import { createCssModuleClassNames } from '../../lib/cssModule';
import { useDialogKeys } from '../../lib/dialogKeys';

const cx = createCssModuleClassNames(styles);

/**
 * Stash ダイアログ (「退避」「復元」の 2 タブ):
 * - 退避: 現在の変更の退避 (git stash push、メッセージ任意)
 * - 復元: 退避一覧から選択して復元 (復元成功後に削除するかを選択: pop / apply)。
 *   復元せずに一覧から削除 (git stash drop) することもできる
 */

type StashTab = 'push' | 'restore';

const TABS: { key: StashTab; label: string }[] = [
  { key: 'push', label: '退避' },
  { key: 'restore', label: '復元' },
];

interface StashEntry {
  ref: string; // stash@{n}
  date: string;
  message: string;
  /** ref は他の stash 操作でずれるため、対象の取り違え防止に使う */
  hash: string;
}

/** "WIP on main: 1234abc 件名" / "On main: メモ" から元ブランチ名を取り出す */
function stashBranch(message: string): string | null {
  return message.match(/^(?:WIP on|On) ([^:]+):/)?.[1] ?? null;
}

/** 退避の一覧 (新しい順) */
async function fetchStashList(repo: string): Promise<StashEntry[]> {
  const r = await api.gitExec(repo, ['stash', 'list', '--format=%gd%x1f%ci%x1f%H%x1f%gs']);
  return r.output
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const [ref, date, hash, msg] = l.split('\x1f');
      return {
        ref: ref ?? '',
        date: (date ?? '').slice(0, 16),
        hash: hash ?? '',
        message: msg ?? '',
      };
    })
    .filter((e) => e.ref.startsWith('stash@'));
}

interface StashDialogStore {
  open: boolean;
  show: () => void;
  close: () => void;
}

export const useStashDialog = create<StashDialogStore>((set) => ({
  open: false,
  show: () => set({ open: true }),
  close: () => set({ open: false }),
}));

export function openStashDialog(): void {
  useStashDialog.getState().show();
}

export function StashDialog() {
  const { open, close } = useStashDialog();
  const repoRoot = useGit((s) => s.repoRoot);
  const status = useGit((s) => s.status);
  const [tab, setTab] = useState<StashTab>('push');
  const [list, setList] = useState<StashEntry[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [dropAfter, setDropAfter] = useState(true);
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const [dropping, setDropping] = useState(false);

  const hasChanges = (status?.files.length ?? 0) > 0;

  // 開いたときのタブ: 退避できる変更があれば「退避」、無ければ「復元」
  useEffect(() => {
    if (!open) return;
    setTab((useGit.getState().status?.files.length ?? 0) > 0 ? 'push' : 'restore');
  }, [open]);

  /**
   * 実行結果ダイアログを表示せずに一覧を取得する。
   * selectIndex を渡すと、その位置 (範囲外なら末尾) の行を選ぶ。省略時は先頭
   */
  const loadList = useCallback(async (repo: string, selectIndex = 0): Promise<void> => {
    const rows = await fetchStashList(repo);
    setList(rows);
    setSelected(rows[Math.min(selectIndex, rows.length - 1)]?.ref ?? null);
  }, []);

  // 開くたびに一覧を取得
  useEffect(() => {
    if (!open || !repoRoot) return;
    setMessage('');
    setDropAfter(true);
    setLoading(true);
    loadList(repoRoot)
      .catch(toastError)
      .finally(() => setLoading(false));
  }, [open, repoRoot, loadList]);

  const doStash = () => {
    if (!repoRoot || !hasChanges) return;
    const msg = message.trim();
    close();
    void runGitCommands(repoRoot, [msg ? ['stash', 'push', '-m', msg] : ['stash', 'push']], 'Stash');
  };

  /**
   * 復元 (pop/apply)。詳細ダイアログからは対象の ref と、
   * 詳細ダイアログ側のチェックボックスで選んだ削除有無を明示的に受け取る
   */
  const doRestore = (ref: string | null = selected, drop: boolean = dropAfter) => {
    if (!ref || !repoRoot) return;
    const entry = list.find((s) => s.ref === ref);
    close();
    // 新しい復元を始めるので、前回の「解決後に削除する退避」の控えは破棄する
    usePendingStash.getState().setPendingStash(null);
    void runGitCommands(
      repoRoot,
      [['stash', drop ? 'pop' : 'apply', ref]],
      drop ? 'Stash 復元 (復元後に削除)' : 'Stash 復元',
    ).then((ok) => {
      // pop が競合で中断した場合、退避は削除されずに残る。
      // 競合を解消し終えたあとに削除できるよう、対象を控えておく (§2)
      if (!ok && drop && entry && useGit.getState().mergeState.conflicted.length > 0) {
        usePendingStash.getState().setPendingStash({
          repo: repoRoot,
          ref,
          hash: entry.hash,
          message: entry.message,
        });
      }
    });
  };

  /**
   * 退避を復元せずに一覧から削除する (git stash drop)。
   * ダイアログは閉じずに一覧を取り直し、続けて削除できるようにする。
   * ref は別のタブなどで stash を操作すると変わる可能性があるため、ハッシュで現在の ref を特定してから削除する。
   * 対象を削除した場合、または既に存在しない場合は true、それ以外 (キャンセルや削除の失敗) は false を返す。
   * 削除後の一覧の再取得に失敗しても、削除はできているので true を返す
   */
  const doDrop = async (ref: string | null = selected): Promise<boolean> => {
    const entry = list.find((s) => s.ref === ref);
    if (!entry || !repoRoot || dropping) return false;
    const ok = await confirmDialog(
      'Stash の削除',
      `${entry.ref}: ${entry.message}\n\n` +
        'この退避を復元せずに一覧から削除します。削除後は、この一覧から変更を復元できなくなります。よろしいですか?',
      true,
    );
    if (!ok) return false;
    const index = list.indexOf(entry);
    let removed = false;
    setDropping(true);
    try {
      const current = (await fetchStashList(repoRoot)).find((s) => s.hash === entry.hash);
      if (!current) {
        useToast.getState().show('info', '対象の退避は既に削除されています');
      } else {
        const r = await api.gitExec(repoRoot, ['stash', 'drop', current.ref]);
        if (!r.ok) throw new Error(r.output || 'git stash drop に失敗しました');
        useToast.getState().show('success', `${current.ref} を削除しました`);
        // 競合で中断した pop の控えが同じ退避なら、もう削除できないので破棄する
        const pending = usePendingStash.getState().pending;
        if (pending?.repo === repoRoot && pending.hash === entry.hash) {
          usePendingStash.getState().setPendingStash(null);
        }
      }
      removed = true;
      // 削除した行の位置 (最後の行なら 1 つ上) を選び直す
      await loadList(repoRoot, index);
    } catch (e) {
      toastError(e);
    } finally {
      setDropping(false);
    }
    return removed;
  };

  // Enter = 表示中タブの実行ボタン
  const canRun = tab === 'push' ? hasChanges : !!selected && !loading && !dropping;
  const dialogRef = useDialogKeys({
    enabled: open,
    onEnter: canRun ? (tab === 'push' ? doStash : () => doRestore()) : null,
    onEscape: close,
  });

  if (!open || !repoRoot) return null;

  /**
   * 行のダブルクリック: 詳細ダイアログを開き、そこで復元を選択すると、このダイアログも閉じて復元を実行する。
   * 詳細ダイアログで削除したときは詳細だけを閉じ、このダイアログの一覧を更新する
   */
  const showDetail = (s: StashEntry) => {
    setSelected(s.ref);
    void openCommitDetail(repoRoot, s.ref, {
      title: `Stash の詳細 — ${s.ref}`,
      // 一覧の "WIP on main: ..." をそのまま見出しに使う (コミットメッセージと同じ内容)
      message: s.message,
      dateLabel: '退避日時',
      date: s.date,
      rows: [{ label: '元ブランチ', value: stashBranch(s.message) ?? '' }],
      actionLabel: '復元',
      // 削除するかは詳細ダイアログ内で決めてもらう (初期値は一覧側のチェック状態)
      actionCheck: { label: '復元に成功したら一覧から削除する (pop)', checked: dropAfter },
      extraAction: {
        label: '削除',
        title: 'この退避を復元せずに一覧から削除する (git stash drop)',
        danger: true,
        run: () => doDrop(s.ref),
      },
    }).then((r) => {
      if (r) doRestore(s.ref, r.checked);
    });
  };

  return (
    <div ref={dialogRef} className={cx("dialog-backdrop")}>
      <div className={cx("dialog push-dialog")}>
        <div className={cx("dialog-title")}>Stash</div>

        <div className={cx("stash-tabs")} role="tablist">
          {TABS.map((t) => (
            <button
              key={t.key}
              role="tab"
              aria-selected={tab === t.key}
              className={cx(`stash-tab${tab === t.key ? ' on' : ''}`)}
              onClick={() => setTab(t.key)}
            >
              {t.label}
              {t.key === 'restore' && !loading && list.length > 0 && ` (${list.length})`}
            </button>
          ))}
        </div>

        <div className={cx("clone-form stash-body")}>
          {tab === 'push' ? (
            <>
              <label className={cx("clone-row")}>
                <span className={cx("clone-label wide")}>メッセージ:</span>
                <input
                  className={cx("clone-input")}
                  value={message}
                  placeholder="(任意)"
                  autoFocus
                  onChange={(e) => setMessage(e.target.value)}
                />
              </label>
              {!hasChanges && <div className={cx("empty-hint")}>退避する変更がありません</div>}
            </>
          ) : loading ? (
            <div className={cx("empty-hint")}>読み込み中…</div>
          ) : list.length === 0 ? (
            <div className={cx("empty-hint")}>退避された変更はありません</div>
          ) : (
            <>
              <div className={cx("stash-list")}>
                {list.map((s) => (
                  <button
                    key={s.ref}
                    className={cx(`stash-row${selected === s.ref ? ' active' : ''}`)}
                    title="クリックで選択、ダブルクリックで詳細を表示、Delete で削除"
                    onClick={() => setSelected(s.ref)}
                    onDoubleClick={() => showDetail(s)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') doRestore(s.ref);
                      else if (e.key === 'Delete') {
                        e.preventDefault();
                        setSelected(s.ref);
                        void doDrop(s.ref);
                      }
                    }}
                  >
                    <span className={cx("stash-ref")}>{s.ref}</span>
                    <span className={cx("stash-msg")} title={s.message}>
                      {s.message}
                    </span>
                    <span className={cx("stash-date")}>{s.date}</span>
                  </button>
                ))}
              </div>
              <label className={cx("clone-row")}>
                <input
                  type="checkbox"
                  checked={dropAfter}
                  onChange={(e) => setDropAfter(e.target.checked)}
                />
                <span>復元に成功したら一覧から削除する (pop)</span>
              </label>
            </>
          )}
        </div>
        <div className={cx("dialog-buttons")}>
          <button className={cx("btn")} onClick={close}>
            キャンセル
          </button>
          {tab === 'push' ? (
            <button className={cx("btn primary")} disabled={!canRun} onClick={doStash}>
              退避
            </button>
          ) : (
            <>
              <button
                className={cx("btn danger")}
                disabled={!canRun}
                title="選択した退避を復元せずに一覧から削除する (git stash drop)"
                onClick={() => void doDrop()}
              >
                削除
              </button>
              <button className={cx("btn primary")} disabled={!canRun} onClick={() => doRestore()}>
                復元
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
