import { useEffect, useRef } from 'react';
import { monaco, languageForPath } from './monacoSetup';
import { useEditor } from '../../stores/editor';
import { useSettings, PREVIEW_ZOOM_MIN, PREVIEW_ZOOM_MAX } from '../../stores/settings';
import { useUi } from '../../stores/ui';
import { confirmDialog, promptDialog } from '../../stores/dialog';
import { useContextMenu, type MenuItem } from '../../components/ContextMenu';
import { api } from '../../api/client';
import { copyPathItems } from '../../lib/copyPath';
import { openCodeMap } from '../codemap/codeMapStore';
import { parentPath, joinPath, relativeTo } from '../../lib/paths';
import { attachMonacoSelectionCopy, repoRelativePath } from '../../lib/selectionCopy';
import {
  MarkdownPreview,
  isMarkdownPath,
  useMarkdownPreview,
  setPreviewZoom,
  zoomPreviewBy,
  togglePreviewOutline,
  printMarkdownPreview,
} from '../preview/MarkdownPreview';
import { PenIcon } from '../../components/PenIcon';
import { CopyIcon, EyeIcon, FullscreenIcon, OutlineIcon, PrintIcon, ReloadIcon, SaveIcon } from './EditorIcons';
import { copyText } from '../../lib/clipboard';
import { useToast, toastError } from '../../stores/toast';
import styles from './EditorPane.module.scss';
import { createCssModuleClassNames } from '../../lib/cssModule';

const cx = createCssModuleClassNames(styles);

/**
 * タブ名の右クリックメニュー。閉じる操作と「パスをコピー」サブメニュー
 * (ファイルタブと同じく、リポジトリ内のファイルなら相対パスを先に出す)
 */
async function openTabMenu(e: React.MouseEvent, path: string): Promise<void> {
  e.preventDefault();
  const { clientX, clientY } = e;
  const copyGroup: MenuItem[] = [];
  try {
    const { isRepo, root } = await api.isRepo(parentPath(path));
    const rel = isRepo && root ? relativeTo(path, root) : null;
    if (rel) copyGroup.push(...copyPathItems('リポジトリの相対パスをコピー', rel));
  } catch {
    // リポジトリか判定できなければ「パスをコピー」のみ出す
  }
  copyGroup.push(...copyPathItems('パスをコピー', path));
  // リポジトリの判定を待つ間にタブが閉じられていたら出さない
  const { tabs, close, closeMany } = useEditor.getState();
  if (!tabs.some((t) => t.path === path)) return;
  const others = tabs.filter((t) => t.path !== path).map((t) => t.path);
  useContextMenu.getState().open(clientX, clientY, [
    { label: 'タブを閉じる', action: () => void close(path) },
    { label: '他のタブをすべて閉じる', disabled: others.length === 0, action: () => void closeMany(others) },
    { separator: true },
    { label: 'パスをコピー', submenu: copyGroup },
  ]);
}

export function EditorPane() {
  const { tabs, activePath, activate, close, updateContent, save, saveAll, saveAs, reload, setCursor, setPreview } =
    useEditor();
  const settings = useSettings((s) => s.settings);
  /** プレビューはエディタタブを表示中だけ描く (非表示の間に拡大縮小のキー等を拾わないように) */
  const visible = useUi((s) => s.view === 'editor');
  const containerRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const modelsRef = useRef(new Map<string, monaco.editor.ITextModel>());
  const syncingRef = useRef(false);

  const activeTab = tabs.find((t) => t.path === activePath);
  const isMarkdown = !!activeTab && isMarkdownPath(activeTab.path);
  /** Markdown をプレビューで表示中か (Monaco は隠すだけで、モデルや表示位置はそのまま残す) */
  const previewing = isMarkdown && !!activeTab?.preview;

  // エディタ本体は 1 つだけ生成し、タブ切替でモデルを差し替える
  useEffect(() => {
    if (!containerRef.current || editorRef.current) return;
    const editor = monaco.editor.create(containerRef.current, {
      automaticLayout: true,
      minimap: { enabled: true },
      renderWhitespace: 'selection',
      theme: settings.theme === 'dark' ? 'vs-dark' : 'vs',
      fontSize: settings.fontSize,
      wordWrap: settings.wordWrap ? 'on' : 'off',
    });
    editorRef.current = editor;

    editor.onDidChangeCursorPosition((e) => {
      setCursor(e.position.lineNumber, e.position.column);
    });

    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      void useEditor.getState().save();
    });
    editor.addCommand(
      monaco.KeyMod.CtrlCmd | monaco.KeyMod.Shift | monaco.KeyCode.KeyS,
      () => void useEditor.getState().saveAll(),
    );

    // カーソル位置のシンボルの参照元 / 参照先のマップ (VSCode の呼び出し階層と同じキー)
    editor.addAction({
      id: 'explorer.codeMap',
      label: '参照マップを表示',
      keybindings: [monaco.KeyMod.Shift | monaco.KeyMod.Alt | monaco.KeyCode.KeyH],
      contextMenuGroupId: 'navigation',
      contextMenuOrder: 1.6,
      run: (ed) => {
        const model = ed.getModel();
        const pos = ed.getPosition();
        const path = useEditor.getState().activePath;
        if (!model || !pos || !path) return;
        openCodeMap({
          path,
          position: { line: pos.lineNumber - 1, character: pos.column - 1 },
          word: model.getWordAtPosition(pos)?.word ?? '',
          content: model.getValue(),
        });
      },
    });

    // 範囲選択すると、少し待ってから「パス:行範囲＋コードブロック」のコピーボタンを出す
    const detachCopy = attachMonacoSelectionCopy(editor, 'editor', async () => {
      const path = useEditor.getState().activePath;
      return path ? { path: await repoRelativePath(path) } : null;
    });

    return () => {
      detachCopy();
      editor.dispose();
      editorRef.current = null;
      for (const m of modelsRef.current.values()) m.dispose();
      modelsRef.current.clear();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // テーマ・フォント設定の反映
  useEffect(() => {
    editorRef.current?.updateOptions({
      fontSize: settings.fontSize,
      wordWrap: settings.wordWrap ? 'on' : 'off',
    });
    monaco.editor.setTheme(settings.theme === 'dark' ? 'vs-dark' : 'vs');
  }, [settings.fontSize, settings.wordWrap, settings.theme]);

  // 閉じられたタブのモデルを破棄
  useEffect(() => {
    const alive = new Set(tabs.map((t) => t.path));
    for (const [p, m] of modelsRef.current) {
      if (!alive.has(p)) {
        m.dispose();
        modelsRef.current.delete(p);
      }
    }
  }, [tabs]);

  // アクティブタブのモデルをエディタへ
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !activeTab) return;
    let model = modelsRef.current.get(activeTab.path);
    if (!model) {
      model = monaco.editor.createModel(
        activeTab.content,
        languageForPath(activeTab.path),
        monaco.Uri.file(activeTab.path),
      );
      model.onDidChangeContent(() => {
        if (syncingRef.current) return;
        const m = modelsRef.current.get(activeTab.path);
        if (m) updateContent(activeTab.path, m.getValue());
      });
      modelsRef.current.set(activeTab.path, model);
    }
    if (editor.getModel() !== model) editor.setModel(model);
    if (!activeTab.preview) editor.focus();
  }, [activeTab?.path]); // eslint-disable-line react-hooks/exhaustive-deps

  /** 編集 / プレビューの切り替え。編集に戻ったらエディタにフォーカスする */
  const togglePreview = (on: boolean) => {
    if (!activeTab) return;
    setPreview(activeTab.path, on);
    if (!on) requestAnimationFrame(() => editorRef.current?.focus());
  };

  // 外部からの content 変更 (再読込等) をモデルへ反映
  useEffect(() => {
    if (!activeTab) return;
    const model = modelsRef.current.get(activeTab.path);
    if (model && model.getValue() !== activeTab.content) {
      syncingRef.current = true;
      model.setValue(activeTab.content);
      syncingRef.current = false;
    }
  }, [activeTab?.content, activeTab?.path]); // eslint-disable-line react-hooks/exhaustive-deps

  // コードマップ等からの「この位置を開く」: モデルを表示してからカーソルを移す
  const reveal = useEditor((s) => s.reveal);
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor || !reveal || reveal.path !== activeTab?.path) return;
    if (editor.getModel() !== modelsRef.current.get(reveal.path)) return;
    if (activeTab?.preview) setPreview(reveal.path, false);
    const pos = { lineNumber: reveal.line, column: reveal.column };
    if (reveal.endColumn && reveal.endColumn > reveal.column) {
      const range = {
        startLineNumber: reveal.line,
        startColumn: reveal.column,
        endLineNumber: reveal.line,
        endColumn: reveal.endColumn,
      };
      editor.setSelection(range);
      editor.revealRangeInCenter(range);
    } else {
      editor.setPosition(pos);
      editor.revealPositionInCenter(pos);
    }
    editor.focus();
    useEditor.getState().clearReveal();
  }, [reveal, activeTab?.path]);

  const doSaveAs = async () => {
    if (!activeTab) return;
    const name = await promptDialog('名前を付けて保存', joinPath(parentPath(activeTab.path), activeTab.name), {
      message: '保存先のフルパスを入力してください',
    });
    if (name) await saveAs(activeTab.path, name.replace(/\\/g, '/'));
  };

  // 保存の隣にあって押し間違えやすいので、編集内容を捨てるときは確認する
  // (エンコーディング・改行・BOM の切り替えだけなら、選んだエンコーディングで開き直すための操作なので確認しない)
  const doReload = async () => {
    if (!activeTab) return;
    if (
      activeTab.content !== activeTab.savedContent &&
      !(await confirmDialog('再読込', `${activeTab.name} の未保存の変更を破棄して読み込み直しますか?`, true))
    ) {
      return;
    }
    await reload(activeTab.path, activeTab.encoding);
  };

  /** 保存の ▾ メニュー。ボタンの下に開く */
  const openSaveMenu = (e: React.MouseEvent) => {
    const r = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const dirtyCount = tabs.filter((t) => t.dirty).length;
    useContextMenu.getState().open(r.left, r.bottom + 2, [
      { label: '上書き保存', detail: 'Ctrl+S', disabled: !activeTab, action: () => void save() },
      { label: '名前を付けて保存…', disabled: !activeTab, action: () => void doSaveAs() },
      { separator: true },
      {
        label: 'すべて保存',
        detail: `Ctrl+Shift+S${dirtyCount > 0 ? ` — 未保存 ${dirtyCount} 件` : ''}`,
        action: () => void saveAll(),
      },
    ]);
  };

  return (
    <div className={cx("editor-pane")}>
      <div className={cx("editor-tabs")}>
        {tabs.map((t) => (
          <div
            key={t.path}
            className={cx(`editor-tab${t.path === activePath ? ' active' : ''}`)}
            title={t.path}
            onClick={() => activate(t.path)}
            onContextMenu={(e) => void openTabMenu(e, t.path)}
            // 中クリックで閉じる。タブ列は横スクロールできるので、auxclick を待つと押した時点で
            // ブラウザの自動スクロールが始まって届かない。mousedown で既定動作を止めて閉じる
            onMouseDown={(e) => {
              if (e.button === 1) {
                e.preventDefault();
                void close(t.path);
              }
            }}
          >
            <span>
              {t.dirty ? '● ' : ''}
              {t.preview && isMarkdownPath(t.path) ? '👁 ' : ''}
              {t.name}
            </span>
            <button
              className={cx("tab-close")}
              onClick={(e) => {
                e.stopPropagation();
                void close(t.path);
              }}
            >
              ×
            </button>
          </div>
        ))}
      </div>
      {/* 操作はタブの下の段にまとめる (タブが増えてもボタンが押し出されないように) */}
      <div className={cx('editor-toolbar')}>
        {isMarkdown && (
          <span className={cx('toolbar-group')}>
            {/* Markdown: 編集 / プレビューの切り替え */}
            <span className={cx('btn-group')}>
              <button
                className={cx(`tool-btn${previewing ? '' : ' on'}`)}
                title="編集する"
                onClick={() => togglePreview(false)}
              >
                <PenIcon size={14} />
              </button>
              <button
                className={cx(`tool-btn${previewing ? ' on' : ''}`)}
                title="プレビューを表示する"
                onClick={() => togglePreview(true)}
              >
                <EyeIcon />
              </button>
            </span>
            <button
              className={cx('tool-btn')}
              title="Markdown ソースをクリップボードにコピー (未保存の変更も含む)"
              onClick={() => void copyMarkdownSource(activeTab.content)}
            >
              <CopyIcon />
            </button>
            {previewing && <PreviewControls />}
          </span>
        )}
        <span className={cx('toolbar-group end')}>
          <button
            className={cx('tool-btn')}
            title="再読込 — ファイルを開き直す (ステータスバーで選んだエンコーディングで読み込む)"
            onClick={() => void doReload()}
          >
            <ReloadIcon />
          </button>
          <span className={cx('actions-sep')} />
          {/* 保存: 本体は上書き保存、▾ で別名保存・すべて保存 */}
          <span className={cx('split-btn')}>
            <button className={cx('tool-btn')} title="上書き保存 (Ctrl+S)" onClick={() => void save()}>
              <SaveIcon />
            </button>
            <button
              className={cx('tool-btn narrow')}
              title="保存のメニュー (名前を付けて保存・すべて保存)"
              onClick={(e) => openSaveMenu(e)}
            >
              ▾
            </button>
          </span>
        </span>
      </div>
      <div className={cx('editor-body')}>
        <div ref={containerRef} className={cx(`monaco-container${previewing ? ' hidden' : ''}`)} />
        {previewing && visible && activeTab && (
          <div className={cx('preview-container')}>
            <MarkdownPreview path={activeTab.path} content={activeTab.content} />
          </div>
        )}
      </div>
    </div>
  );
}

/** 現在のタブの Markdown ソースをクリップボードにコピーする */
async function copyMarkdownSource(content: string): Promise<void> {
  try {
    await copyText(content);
    useToast.getState().show('success', 'Markdown ソースをコピーしました');
  } catch (e) {
    toastError(e);
  }
}

/** プレビュー表示中のツールバー:見出し一覧の表示切替、拡大率 (−/+ で STEP ずつ、% 表示クリックで 100%)、全画面と印刷 */
function PreviewControls() {
  const zoom = useSettings((s) => s.settings.previewZoom);
  const showOutline = useSettings((s) => s.settings.previewOutline);
  const setFullscreen = useMarkdownPreview((s) => s.setFullscreen);
  return (
    <>
      <span className={cx('actions-sep')} />
      <button
        className={cx(`tool-btn${showOutline ? ' on' : ''}`)}
        title={showOutline ? '見出し一覧を隠す' : '見出し一覧を表示する'}
        onClick={togglePreviewOutline}
      >
        <OutlineIcon />
      </button>
      <span className={cx('btn-group')}>
        <button
          className={cx('tool-btn')}
          title="縮小 (Ctrl+−)"
          disabled={zoom <= PREVIEW_ZOOM_MIN}
          onClick={() => zoomPreviewBy(-1)}
        >
          −
        </button>
        <button className={cx('tool-btn zoom-value')} title="拡大率をリセット (Ctrl+0)" onClick={() => setPreviewZoom(100)}>
          {zoom}%
        </button>
        <button
          className={cx('tool-btn')}
          title="拡大 (Ctrl++)"
          disabled={zoom >= PREVIEW_ZOOM_MAX}
          onClick={() => zoomPreviewBy(1)}
        >
          +
        </button>
      </span>
      <button className={cx('tool-btn')} title="全画面モード (Esc で終了)" onClick={() => setFullscreen(true)}>
        <FullscreenIcon />
      </button>
      <button className={cx('tool-btn')} title="印刷 (ライト配色。PDF にも保存できます)" onClick={printMarkdownPreview}>
        <PrintIcon />
      </button>
    </>
  );
}
