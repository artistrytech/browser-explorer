import { create } from 'zustand';
import { api } from '../api/client';
import { toastError, useToast } from './toast';
import { confirmDialog } from './dialog';
import { switchView, replaceView } from './ui';
import { useSettings } from './settings';
import { baseName } from '../lib/paths';
import { loadEditorTabs, saveEditorTabs } from '../lib/editorTabsMemory';
import type { Eol } from '../types';

export interface EditorTab {
  path: string;
  name: string;
  content: string; // 最新の編集内容 (Monaco と同期)
  savedContent: string;
  encoding: string;
  eol: Eol;
  bom: boolean;
  dirty: boolean;
  mtime: number;
  /** Markdown をプレビューで表示中か (false は編集。ツールバーで切り替える) */
  preview: boolean;
}

/** open で開くときの表示 (省略時: 開いていれば今の表示のまま、新しく開くなら編集) */
export type EditorOpenMode = 'edit' | 'preview';

interface EditorStore {
  tabs: EditorTab[];
  activePath: string | null;
  cursor: { line: number; col: number };
  /**
   * 開いた後にカーソルを移す位置 (1 始まり)。EditorPane が反映して消す。
   * endColumn があれば column から endColumn までを選択する (検索の一致箇所など)
   */
  reveal: { path: string; line: number; column: number; endColumn?: number } | null;
  /** 読み込み直す前に開いていたファイルを開き直している途中か (その間は view=editor のままにする) */
  restoring: boolean;

  open: (path: string, mode?: EditorOpenMode) => Promise<void>;
  /** 読み込み直す前に開いていたファイル (sessionStorage) を開き直す。起動時に 1 回呼ぶ */
  restore: () => Promise<void>;
  /** ファイルを開いて指定の位置 (1 始まり) を表示する */
  openAt: (path: string, line: number, column: number, endColumn?: number) => Promise<void>;
  clearReveal: () => void;
  close: (path: string) => Promise<void>;
  /** 複数のタブをまとめて閉じる。未保存のものがあれば 1 回だけ確認し、キャンセルしたらどれも閉じない */
  closeMany: (paths: string[]) => Promise<void>;
  activate: (path: string) => void;
  /** Markdown の編集 / プレビューを切り替える */
  setPreview: (path: string, preview: boolean) => void;
  updateContent: (path: string, content: string) => void;
  save: (path?: string) => Promise<void>;
  saveAll: () => Promise<void>;
  saveAs: (path: string, newPath: string) => Promise<void>;
  reload: (path: string, encoding?: string) => Promise<void>;
  setEncoding: (path: string, encoding: string) => void;
  setEol: (path: string, eol: Eol) => void;
  setBom: (path: string, bom: boolean) => void;
  setCursor: (line: number, col: number) => void;
  handleExternalChange: (path: string) => void;
  /** ファイル/フォルダの移動に合わせて、移動元 (またはその配下) を開いているタブを移動先へ付け替える */
  relocate: (moves: { from: string; to: string }[]) => void;
}

/** p が from 自身またはその配下なら、from の部分を to に置き換えたパスを返す (それ以外は null) */
export function relocatedPath(p: string, from: string, to: string): string | null {
  // Windows のドライブパスは大文字小文字を区別しない
  const fold = (v: string) => (/^[A-Za-z]:/.test(v) ? v.toLowerCase() : v);
  if (fold(p) === fold(from)) return to;
  const prefix = from.endsWith('/') ? from : `${from}/`;
  return fold(p).startsWith(fold(prefix)) ? `${to.replace(/\/+$/, '')}/${p.slice(prefix.length)}` : null;
}

/**
 * このアプリからの保存時刻 (path → epoch ms)。
 * 自分の書き込みで発火した fs 監視イベントを「外部変更」として扱わないための記録。
 */
const ownSaves = new Map<string, number>();
const OWN_SAVE_GRACE_MS = 2000;

/** 起動時に開き直すファイル (読み込み直す前に開いていたもの) */
const restoreRecord = loadEditorTabs();

function tabFromRead(r: Awaited<ReturnType<typeof api.read>>, preview = false): EditorTab {
  return {
    path: r.path,
    name: baseName(r.path),
    content: r.content,
    savedContent: r.content,
    encoding: r.encoding,
    eol: r.eol,
    bom: r.bom,
    dirty: false,
    mtime: r.mtime,
    preview,
  };
}

export const useEditor = create<EditorStore>((set, get) => ({
  tabs: [],
  activePath: null,
  cursor: { line: 1, col: 1 },
  reveal: null,
  restoring: restoreRecord !== null,

  open: async (path, mode) => {
    const existing = get().tabs.find((t) => t.path === path);
    if (existing) {
      set((s) => ({
        activePath: path,
        tabs: mode ? s.tabs.map((t) => (t.path === path ? { ...t, preview: mode === 'preview' } : t)) : s.tabs,
      }));
      switchView('editor');
      return;
    }
    try {
      const r = await api.read(path);
      const tab = tabFromRead(r, mode === 'preview');
      set((s) => ({ tabs: [...s.tabs, tab], activePath: r.path }));
      // ファイル編集開始も履歴に積み、ブラウザバックで「ファイル」タブへ戻れるようにする
      switchView('editor');
      useSettings.getState().addRecent(r.path, 'file');
    } catch (e) {
      toastError(e);
    }
  },

  restore: async () => {
    if (!restoreRecord || !get().restoring) return;
    // 消えた・読めなくなったファイルは黙って外す
    const results = await Promise.allSettled(restoreRecord.paths.map((p) => api.read(p)));
    const previews = new Set(restoreRecord.previews);
    const restored = results.flatMap((r) =>
      r.status === 'fulfilled' ? [tabFromRead(r.value, previews.has(r.value.path))] : [],
    );
    set((s) => {
      // 開き直している間にユーザーが開いたファイルはそのまま残し、後ろに並べる
      const tabs = [...restored.filter((t) => !s.tabs.some((x) => x.path === t.path)), ...s.tabs];
      const active =
        s.activePath ?? tabs.find((t) => t.path === restoreRecord.active)?.path ?? tabs[0]?.path ?? null;
      return { tabs, activePath: active, restoring: false };
    });
  },

  openAt: async (path, line, column, endColumn) => {
    await get().open(path);
    const activePath = get().activePath;
    // 開けなかった (エラーは open がトーストで出す) ときは何もしない
    if (activePath && activePath.toLowerCase() === path.toLowerCase()) set({ reveal: { path: activePath, line, column, endColumn } });
  },

  clearReveal: () => set({ reveal: null }),

  close: (path) => get().closeMany([path]),

  closeMany: async (paths) => {
    const targets = get().tabs.filter((t) => paths.includes(t.path));
    if (targets.length === 0) return;
    const unsaved = targets.filter((t) => t.dirty);
    if (unsaved.length > 0) {
      const ok = await confirmDialog(
        '未保存の変更',
        unsaved.length === 1
          ? `${unsaved[0].name} には未保存の変更があります。保存せずに閉じますか?`
          : `次のファイルには未保存の変更があります。保存せずに閉じますか?\n${unsaved
              .map((t) => `・${t.name}`)
              .join('\n')}`,
        true,
      );
      if (!ok) return;
    }
    // 確認している間に閉じられた・開かれたタブも考慮して、今のタブから外す
    const cur = get().tabs;
    const closing = new Set(targets.map((t) => t.path));
    const tabs = cur.filter((t) => !closing.has(t.path));
    let activePath = get().activePath;
    if (activePath && closing.has(activePath)) {
      // 右隣 (無ければ左隣) の残るタブを表示する
      const i = cur.findIndex((t) => t.path === activePath);
      const right = cur.slice(i + 1).find((t) => !closing.has(t.path));
      const left = cur.slice(0, Math.max(i, 0)).reverse().find((t) => !closing.has(t.path));
      activePath = (right ?? left)?.path ?? null;
    }
    set({ tabs, activePath });
    if (tabs.length === 0) replaceView('files');
  },

  activate: (path) => {
    set({ activePath: path });
    switchView('editor');
  },

  setPreview: (path, preview) => {
    set((s) => ({ tabs: s.tabs.map((t) => (t.path === path ? { ...t, preview } : t)) }));
  },

  updateContent: (path, content) => {
    set((s) => ({
      tabs: s.tabs.map((t) =>
        t.path === path ? { ...t, content, dirty: content !== t.savedContent } : t,
      ),
    }));
  },

  save: async (path) => {
    const target = path ?? get().activePath;
    const tab = get().tabs.find((t) => t.path === target);
    if (!tab) return;
    try {
      const r = await api.write({
        path: tab.path,
        content: tab.content,
        encoding: tab.encoding,
        eol: tab.eol,
        bom: tab.bom,
      });
      ownSaves.set(tab.path, Date.now());
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.path === tab.path
            ? { ...t, savedContent: t.content, dirty: false, mtime: r.mtime }
            : t,
        ),
      }));
      // 成功時のトーストは出さない (失敗時のみ通知する)
    } catch (e) {
      toastError(e);
    }
  },

  saveAll: async () => {
    for (const t of get().tabs.filter((t) => t.dirty)) {
      await get().save(t.path);
    }
  },

  saveAs: async (path, newPath) => {
    const tab = get().tabs.find((t) => t.path === path);
    if (!tab) return;
    try {
      await api.write({
        path: newPath,
        content: tab.content,
        encoding: tab.encoding,
        eol: tab.eol,
        bom: tab.bom,
      });
      ownSaves.set(newPath, Date.now());
      // タブを新パスに付け替え
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.path === path
            ? { ...t, path: newPath, name: baseName(newPath), savedContent: t.content, dirty: false }
            : t,
        ),
        activePath: s.activePath === path ? newPath : s.activePath,
      }));
      useToast.getState().show('success', `${baseName(newPath)} として保存しました`);
    } catch (e) {
      toastError(e);
    }
  },

  reload: async (path, encoding) => {
    const tab = get().tabs.find((t) => t.path === path);
    if (!tab) return;
    try {
      const r = await api.read(path, encoding);
      set((s) => ({
        tabs: s.tabs.map((t) =>
          t.path === path
            ? {
                ...t,
                content: r.content,
                savedContent: r.content,
                encoding: r.encoding,
                eol: r.eol,
                bom: r.bom,
                dirty: false,
                mtime: r.mtime,
              }
            : t,
        ),
      }));
    } catch (e) {
      toastError(e);
    }
  },

  setEncoding: (path, encoding) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.path === path ? { ...t, encoding, dirty: true } : t)),
    })),
  setEol: (path, eol) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.path === path ? { ...t, eol, dirty: true } : t)),
    })),
  setBom: (path, bom) =>
    set((s) => ({
      tabs: s.tabs.map((t) => (t.path === path ? { ...t, bom, dirty: true } : t)),
    })),
  setCursor: (line, col) => set({ cursor: { line, col } }),

  handleExternalChange: (path) => {
    const tab = get().tabs.find((t) => t.path === path);
    if (!tab) return;
    // このアプリからの保存で発火したイベントは外部変更として扱わない
    const savedAt = ownSaves.get(path);
    if (savedAt && Date.now() - savedAt < OWN_SAVE_GRACE_MS) return;
    // mtime が保存/読込時と同じなら実際には変わっていない (自分の保存イベントの遅延到達等)
    void api
      .stat(path)
      .then((st) => {
        const cur = get().tabs.find((t) => t.path === path);
        if (!cur || st.mtime === cur.mtime) return;
        if (!cur.dirty) {
          void get().reload(path);
        } else {
          useToast
            .getState()
            .show('info', `${cur.name} が外部で変更されました (未保存の編集があるため再読込していません)`);
        }
      })
      .catch(() => {});
  },

  relocate: (moves) => {
    const move = (p: string): string => {
      for (const m of moves) {
        const next = relocatedPath(p, m.from, m.to);
        if (next) return next;
      }
      return p;
    };
    const { tabs, activePath } = get();
    if (!tabs.some((t) => move(t.path) !== t.path)) return;
    set({
      tabs: tabs.map((t) => {
        const next = move(t.path);
        return next === t.path ? t : { ...t, path: next, name: baseName(next) };
      }),
      activePath: activePath ? move(activePath) : activePath,
    });
  },
}));

// 開いているファイルの並び・表示中のファイル・プレビュー表示が変わったら sessionStorage へ控える (編集内容の変化では書かない)。
// 開き直している途中は控えず、読み込み直す前の記録を残しておく
let savedTabsKey = '';
useEditor.subscribe((s) => {
  if (s.restoring) return;
  const paths = s.tabs.map((t) => t.path);
  const previews = s.tabs.filter((t) => t.preview).map((t) => t.path);
  const key = JSON.stringify([paths, s.activePath, previews]);
  if (key === savedTabsKey) return;
  savedTabsKey = key;
  saveEditorTabs({ paths, active: s.activePath, previews });
});
