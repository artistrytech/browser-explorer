import { db } from './stateStore.js';

/**
 * AI チャット (Codex / Claude / Antigravity の CLI との対話) の保存先。
 * - ai_boxes: 会話の Box。名前・ベースフォルダと、AI ごとに「続ける」対象の会話 (sessions)、
 *   送信欄の選択 (prefs: AI・AI ごとのモデル / effort / 権限。Box を開いたときに復元する) を持つ
 * - ai_turns: 依頼 1 回分 (人間の依頼 + AI の出力)。出力は表示用に整えた項目 (AiItem) の配列で持つ
 * - ai_drafts: 送信欄の書きかけの依頼 (Box ごと)。リロードやブラウザの終了の後に送信欄へ復元する
 *
 * 会話 (thread) は Box 内の通し番号。「新しい会話」で採番し、「続ける」は同じ AI の最後の会話を引き継ぐ
 * (会話番号を指定すれば、それより前の会話も続けられる。続けた会話がその AI の「続ける」対象になる)。
 * ベースフォルダを変えたら sessions を空にして、以降はすべて新しい会話にする
 * (CLI の会話の再開はフォルダ単位のため)。
 */

db.exec(`
CREATE TABLE IF NOT EXISTS ai_boxes (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  cwd TEXT NOT NULL,
  sessions TEXT NOT NULL DEFAULT '{}',  -- AiAgent → AiSession (JSON)
  prefs TEXT,                           -- AiBoxPrefs (JSON)。null = 未保存
  next_thread INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_turns (
  id INTEGER PRIMARY KEY,
  box_id INTEGER NOT NULL,
  thread INTEGER NOT NULL,
  agent TEXT NOT NULL,
  mode TEXT NOT NULL,                   -- new / continue
  model TEXT NOT NULL DEFAULT '',       -- 空 = CLI の既定
  effort TEXT NOT NULL DEFAULT '',      -- 空 = CLI の既定
  permission TEXT NOT NULL DEFAULT '',  -- Codex のサンドボックス / Claude・Antigravity の権限モード
  prompt TEXT NOT NULL,
  cwd TEXT NOT NULL,
  items TEXT NOT NULL DEFAULT '[]',     -- AiItem[] (JSON)
  status TEXT NOT NULL,                 -- running / done / error / canceled
  error TEXT,
  session_id TEXT,
  usage TEXT,
  created_at TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS ai_turns_box ON ai_turns (box_id, id);
CREATE TABLE IF NOT EXISTS ai_drafts (
  box_id INTEGER PRIMARY KEY,
  text TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
`);

// 権限 (permission) の列が無い旧スキーマに追加する
{
  const cols = db.prepare('PRAGMA table_info(ai_turns)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'permission')) {
    db.exec("ALTER TABLE ai_turns ADD COLUMN permission TEXT NOT NULL DEFAULT ''");
  }
}

// 送信欄の選択 (prefs) の列が無い旧スキーマに追加する
{
  const cols = db.prepare('PRAGMA table_info(ai_boxes)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'prefs')) db.exec('ALTER TABLE ai_boxes ADD COLUMN prefs TEXT');
}

// 実行中のままサーバが終了したターンは中断扱いにする (子プロセスは残っていない)
db.prepare(
  `UPDATE ai_turns SET status = 'error', error = 'サーバの再起動により中断しました', finished_at = ?
   WHERE status = 'running'`,
).run(new Date().toISOString());

export type AiAgent = 'codex' | 'claude' | 'agy';
export const AI_AGENTS: AiAgent[] = ['codex', 'claude', 'agy'];

export function isAiAgent(v: unknown): v is AiAgent {
  return v === 'codex' || v === 'claude' || v === 'agy';
}

/** 「続ける」の対象 (AI ごとに最後の会話)。sessionId は CLI から受け取るまで null */
export interface AiSession {
  thread: number;
  sessionId: string | null;
}

/** 送信欄の選択 (AI・AI ごとのモデル / effort / 権限)。空文字 = 既定 */
export interface AiBoxPrefs {
  agent: AiAgent;
  model: Record<AiAgent, string>;
  effort: Record<AiAgent, string>;
  permission: Record<AiAgent, string>;
}

export interface AiBox {
  id: number;
  name: string;
  cwd: string;
  sessions: Partial<Record<AiAgent, AiSession>>;
  /** 送信欄の選択。まだ保存していなければ null */
  prefs: AiBoxPrefs | null;
  createdAt: string;
  updatedAt: string;
  /** 最後に使った日時 (最新の依頼の日時。依頼が無ければ作成日時) */
  lastActiveAt: string;
}

/** AI の出力を表示用に整えた項目 */
export type AiItem =
  | { kind: 'text'; key: string; text: string }
  | { kind: 'reasoning'; key: string; text: string }
  | {
      kind: 'tool';
      key: string;
      /** 1 行の要約 (コマンド・対象ファイル等) */
      title: string;
      /** 入力の詳細 (変更ファイルの一覧・ツールの引数等) */
      detail?: string;
      output?: string;
      status: 'running' | 'done' | 'error';
    }
  | { kind: 'error'; key: string; text: string };

export type AiTurnStatus = 'running' | 'done' | 'error' | 'canceled';

export interface AiTurn {
  id: number;
  boxId: number;
  thread: number;
  agent: AiAgent;
  mode: 'new' | 'continue';
  model: string;
  effort: string;
  /** Codex のサンドボックス / Claude・Antigravity の権限モード (実行時の値) */
  permission: string;
  prompt: string;
  cwd: string;
  items: AiItem[];
  status: AiTurnStatus;
  error: string | null;
  sessionId: string | null;
  /** トークン数・費用などの要約 (表示用の文字列) */
  usage: string | null;
  createdAt: string;
  finishedAt: string | null;
}

interface BoxRow {
  id: number;
  name: string;
  cwd: string;
  sessions: string;
  prefs: string | null;
  next_thread: number;
  created_at: string;
  updated_at: string;
  last_active_at: string;
}

interface TurnRow {
  id: number;
  box_id: number;
  thread: number;
  agent: string;
  mode: string;
  model: string;
  effort: string;
  permission: string;
  prompt: string;
  cwd: string;
  items: string;
  status: string;
  error: string | null;
  session_id: string | null;
  usage: string | null;
  created_at: string;
  finished_at: string | null;
}

function parseJson<T>(s: string, fallback: T): T {
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}

function normalizePrefs(raw: AiBoxPrefs | null): AiBoxPrefs | null {
  if (!raw || typeof raw !== 'object') return null;
  const perAgent = (x: unknown): Record<AiAgent, string> => {
    const o = (x && typeof x === 'object' ? x : {}) as Record<string, unknown>;
    const r = {} as Record<AiAgent, string>;
    for (const a of AI_AGENTS) r[a] = typeof o[a] === 'string' ? o[a] : '';
    return r;
  };
  return {
    agent: isAiAgent(raw.agent) ? raw.agent : 'codex',
    model: perAgent(raw.model),
    effort: perAgent(raw.effort),
    permission: perAgent(raw.permission),
  };
}

function toBox(r: BoxRow): AiBox {
  return {
    id: r.id,
    name: r.name,
    cwd: r.cwd,
    sessions: parseJson(r.sessions, {}),
    prefs: r.prefs ? normalizePrefs(parseJson(r.prefs, null)) : null,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastActiveAt: r.last_active_at,
  };
}

function toTurn(r: TurnRow): AiTurn {
  return {
    id: r.id,
    boxId: r.box_id,
    thread: r.thread,
    agent: isAiAgent(r.agent) ? r.agent : 'codex',
    mode: r.mode === 'continue' ? 'continue' : 'new',
    model: r.model,
    effort: r.effort,
    permission: r.permission,
    prompt: r.prompt,
    cwd: r.cwd,
    items: parseJson(r.items, []),
    status: r.status as AiTurnStatus,
    error: r.error,
    sessionId: r.session_id,
    usage: r.usage,
    createdAt: r.created_at,
    finishedAt: r.finished_at,
  };
}

/** Box の列と、最後に使った日時 (最新の依頼の日時。依頼が無ければ作成日時) */
const BOX_COLUMNS = `b.*, COALESCE(
  (SELECT t.created_at FROM ai_turns t WHERE t.box_id = b.id ORDER BY t.id DESC LIMIT 1),
  b.created_at
) AS last_active_at`;

/** Box の一覧 (新しい順) */
export function listBoxes(): AiBox[] {
  return (db.prepare(`SELECT ${BOX_COLUMNS} FROM ai_boxes b ORDER BY b.id DESC`).all() as BoxRow[]).map(toBox);
}

export function getBox(id: number): AiBox | null {
  const row = db.prepare(`SELECT ${BOX_COLUMNS} FROM ai_boxes b WHERE b.id = ?`).get(id) as BoxRow | undefined;
  return row ? toBox(row) : null;
}

export function createBox(name: string, cwd: string): AiBox {
  const now = new Date().toISOString();
  const r = db
    .prepare('INSERT INTO ai_boxes (name, cwd, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(name, cwd, now, now);
  return getBox(Number(r.lastInsertRowid))!;
}

/**
 * 名前・ベースフォルダ・送信欄の選択の変更。フォルダを変えたら「続ける」対象を消し、次からは新しい会話にする
 */
export function updateBox(
  id: number,
  patch: { name?: string; cwd?: string; prefs?: AiBoxPrefs },
): AiBox | null {
  const box = getBox(id);
  if (!box) return null;
  const name = patch.name ?? box.name;
  const cwdChanged = patch.cwd !== undefined && patch.cwd !== box.cwd;
  const prefs = patch.prefs ?? box.prefs;
  db.prepare('UPDATE ai_boxes SET name = ?, cwd = ?, sessions = ?, prefs = ?, updated_at = ? WHERE id = ?').run(
    name,
    patch.cwd ?? box.cwd,
    JSON.stringify(cwdChanged ? {} : box.sessions),
    prefs ? JSON.stringify(prefs) : null,
    new Date().toISOString(),
    id,
  );
  return getBox(id);
}

export function deleteBox(id: number): void {
  const tx = db.transaction(() => {
    db.prepare('DELETE FROM ai_turns WHERE box_id = ?').run(id);
    db.prepare('DELETE FROM ai_drafts WHERE box_id = ?').run(id);
    db.prepare('DELETE FROM ai_boxes WHERE id = ?').run(id);
  });
  tx();
}

/** 送信欄の書きかけの依頼 (無ければ空文字) */
export function getDraft(boxId: number): string {
  const row = db.prepare('SELECT text FROM ai_drafts WHERE box_id = ?').get(boxId) as { text: string } | undefined;
  return row?.text ?? '';
}

/** 送信欄の書きかけの依頼を保存する (空文字なら消す) */
export function saveDraft(boxId: number, text: string): void {
  if (!text) {
    db.prepare('DELETE FROM ai_drafts WHERE box_id = ?').run(boxId);
    return;
  }
  db.prepare(
    `INSERT INTO ai_drafts (box_id, text, updated_at) VALUES (?, ?, ?)
     ON CONFLICT (box_id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at`,
  ).run(boxId, text, new Date().toISOString());
}

/**
 * Box の会話を新しい方から limit 件 (古い順に並べて) 返す。before を渡すとそれより古いものから数える
 * (「さらに読み込む」で遡る)。hasMore はさらに古いものが残っているか
 */
export function listTurns(
  boxId: number,
  opts: { limit: number; before?: number },
): { turns: AiTurn[]; hasMore: boolean } {
  const rows = db
    .prepare(
      `SELECT * FROM ai_turns WHERE box_id = ? AND (? IS NULL OR id < ?)
       ORDER BY id DESC LIMIT ?`,
    )
    .all(boxId, opts.before ?? null, opts.before ?? null, opts.limit + 1) as TurnRow[];
  const hasMore = rows.length > opts.limit;
  return { turns: rows.slice(0, opts.limit).reverse().map(toTurn), hasMore };
}

/**
 * 会話を削除する。older=true なら指定のものと、それより古い同じ Box の会話もまとめて削除する。
 * 実行中のものが含まれる場合は削除しない (null を返す)。削除したターンの ID を返す。
 * 削除で会話 (thread) のターンが無くなったら、その会話を「続ける」対象 (sessions) からも外し、
 * 続けられないようにする (sessionsChanged = 外したか)
 */
export function deleteTurns(
  boxId: number,
  turnId: number,
  older: boolean,
): { ids: number[]; sessionsChanged: boolean } | null {
  const rows = (
    older
      ? db.prepare('SELECT id, status FROM ai_turns WHERE box_id = ? AND id <= ?').all(boxId, turnId)
      : db.prepare('SELECT id, status FROM ai_turns WHERE box_id = ? AND id = ?').all(boxId, turnId)
  ) as { id: number; status: string }[];
  if (rows.some((r) => r.status === 'running')) return null;
  const ids = rows.map((r) => r.id);
  let sessionsChanged = false;
  const tx = db.transaction(() => {
    const stmt = db.prepare('DELETE FROM ai_turns WHERE id = ?');
    for (const id of ids) stmt.run(id);
    const box = getBox(boxId);
    if (!box) return;
    const sessions = { ...box.sessions };
    const remains = db.prepare('SELECT 1 FROM ai_turns WHERE box_id = ? AND thread = ? AND agent = ? LIMIT 1');
    for (const agent of AI_AGENTS) {
      const s = sessions[agent];
      if (s && !remains.get(boxId, s.thread, agent)) {
        delete sessions[agent];
        sessionsChanged = true;
      }
    }
    if (sessionsChanged) {
      db.prepare('UPDATE ai_boxes SET sessions = ? WHERE id = ?').run(JSON.stringify(sessions), boxId);
    }
  });
  tx();
  return { ids, sessionsChanged };
}

export function getTurn(id: number): AiTurn | null {
  const row = db.prepare('SELECT * FROM ai_turns WHERE id = ?').get(id) as TurnRow | undefined;
  return row ? toTurn(row) : null;
}

/**
 * 会話 (thread) を続けるときに引き継ぐ CLI のセッション ID。
 * その会話の最新のターンのセッション ID (今のベースフォルダで実行したもの) を使う。
 * まだターンにセッション ID が無くても「続ける」対象 (sessions) の会話なら、そこに記録したセッション ID を使う
 * (会話のターンをすべて削除したら sessions からも外すので、削除した会話は続けられない)。
 * 続けられなければ null
 */
export function threadSessionId(box: AiBox, agent: AiAgent, thread: number): string | null {
  const row = db
    .prepare(
      `SELECT session_id FROM ai_turns
       WHERE box_id = ? AND thread = ? AND agent = ? AND cwd = ? AND session_id IS NOT NULL
       ORDER BY id DESC LIMIT 1`,
    )
    .get(box.id, thread, agent, box.cwd) as { session_id: string } | undefined;
  if (row) return row.session_id;
  const s = box.sessions[agent];
  return s && s.thread === thread ? s.sessionId : null;
}

/**
 * ターンを開始する (実行中の行を作る)。
 * 新しい会話なら会話番号を採番し、その AI の「続ける」対象をこの会話に差し替える。
 * 続ける場合は continueFrom (会話番号と引き継ぐセッション ID) を渡す。
 * 続けた会話をその AI の「続ける」対象にし、引き継ぐセッション ID を返す。
 */
export function startTurn(input: {
  box: AiBox;
  agent: AiAgent;
  mode: 'new' | 'continue';
  model: string;
  effort: string;
  permission: string;
  prompt: string;
  continueFrom?: { thread: number; sessionId: string };
}): { turn: AiTurn; resumeId: string | null } {
  const { box, agent, mode } = input;
  const now = new Date().toISOString();
  let thread: number;
  let resumeId: string | null = null;
  const tx = db.transaction(() => {
    if (mode === 'continue') {
      const from = input.continueFrom!;
      thread = from.thread;
      resumeId = from.sessionId;
      const cur = box.sessions[agent];
      if (cur?.thread !== thread || cur.sessionId !== resumeId) {
        const sessions = { ...box.sessions, [agent]: { thread, sessionId: resumeId } };
        db.prepare('UPDATE ai_boxes SET sessions = ?, updated_at = ? WHERE id = ?').run(
          JSON.stringify(sessions),
          now,
          box.id,
        );
      }
    } else {
      const row = db.prepare('SELECT next_thread FROM ai_boxes WHERE id = ?').get(box.id) as { next_thread: number };
      thread = row.next_thread;
      const sessions = { ...box.sessions, [agent]: { thread, sessionId: null } };
      db.prepare('UPDATE ai_boxes SET next_thread = ?, sessions = ?, updated_at = ? WHERE id = ?').run(
        thread + 1,
        JSON.stringify(sessions),
        now,
        box.id,
      );
    }
    const r = db
      .prepare(
        `INSERT INTO ai_turns (box_id, thread, agent, mode, model, effort, permission, prompt, cwd, status, session_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?)`,
      )
      .run(box.id, thread, agent, mode, input.model, input.effort, input.permission, input.prompt, box.cwd, resumeId, now);
    return Number(r.lastInsertRowid);
  });
  const id = tx();
  return { turn: getTurn(id)!, resumeId };
}

/** 実行中の出力を書き込む (途中経過も保存し、画面の再読み込みで消えないようにする) */
export function saveTurnProgress(turn: AiTurn): void {
  db.prepare(
    'UPDATE ai_turns SET items = ?, status = ?, error = ?, session_id = ?, usage = ?, finished_at = ? WHERE id = ?',
  ).run(
    JSON.stringify(turn.items),
    turn.status,
    turn.error,
    turn.sessionId,
    turn.usage,
    turn.finishedAt,
    turn.id,
  );
}

/**
 * CLI から受け取ったセッション ID を Box の「続ける」対象に記録する。
 * 実行中に別の新しい会話が始まっていたら (会話番号が違えば) 上書きしない
 */
export function recordSession(boxId: number, agent: AiAgent, thread: number, sessionId: string): void {
  const box = getBox(boxId);
  const s = box?.sessions[agent];
  if (!box || !s || s.thread !== thread || s.sessionId === sessionId) return;
  const sessions = { ...box.sessions, [agent]: { thread, sessionId } };
  db.prepare('UPDATE ai_boxes SET sessions = ? WHERE id = ?').run(JSON.stringify(sessions), boxId);
}
