import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { broadcastEvent } from '../ws/watcher.js';
import { AI_AGY_PERMISSIONS, AI_CLAUDE_PERMISSIONS, AI_CODEX_SANDBOXES, AI_MODEL_RE } from './appConfigStore.js';
import {
  recordSession,
  saveTurnProgress,
  type AiAgent,
  type AiItem,
  type AiTurn,
} from './aiStore.js';
import { errorDetail, logger } from './logger.js';
import { needsShell, which } from './commandPath.js';

const execFileAsync = promisify(execFile);

/**
 * AI チャットの実行: codex / claude / agy の CLI を非対話モードで起動し、JSONL の出力を表示用の項目 (AiItem) に変換する。
 * - codex: codex exec --json (続けるときは codex exec resume <thread_id>)
 * - claude: claude -p --output-format stream-json --verbose (続けるときは --resume <session_id>)
 * - agy: agy --output-format stream-json (続けるときは --resume <conversation_id>)
 * 依頼文は標準入力で渡す (引数にしない → 長文・改行・記号をそのまま渡せ、シェルの解釈も受けない)。
 * 途中経過は WS の ai:turn で全クライアントへ送り、DB にも保存する。
 */

export interface AiAgentInfo {
  available: boolean;
  /** 実行ファイルのフルパス (PATH から解決) */
  path: string | null;
  version: string | null;
}

/** effort の候補 (AI ごと)。空 = CLI の既定 */
export const AI_EFFORTS: Record<AiAgent, string[]> = {
  codex: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
  claude: ['low', 'medium', 'high', 'xhigh', 'max'],
  agy: ['low', 'medium', 'high', 'xhigh', 'max'],
};

/** 依頼ごとに選べる権限 (Codex はサンドボックス、Claude / Antigravity は権限モード) */
export const AI_PERMISSIONS: Record<AiAgent, readonly string[]> = {
  codex: AI_CODEX_SANDBOXES,
  claude: AI_CLAUDE_PERMISSIONS,
  agy: AI_AGY_PERMISSIONS,
};

async function detect(cmd: AiAgent): Promise<AiAgentInfo> {
  const file = await which(cmd);
  if (!file) return { available: false, path: null, version: null };
  let version: string | null = null;
  try {
    const { stdout } = await execFileAsync(file, ['--version'], {
      windowsHide: true,
      timeout: 15_000,
      shell: needsShell(file),
    });
    version = stdout.trim().split(/\r?\n/)[0] || null;
  } catch {
    /* バージョンが取れなくても実行はできる */
  }
  return { available: true, path: file, version };
}

let detected: { at: number; agents: Record<AiAgent, AiAgentInfo> } | null = null;
const DETECT_TTL_MS = 30_000;

/** codex / claude / agy の有無 (PATH が通っているか)。短時間はキャッシュする */
export async function detectAgents(force = false): Promise<Record<AiAgent, AiAgentInfo>> {
  if (!force && detected && Date.now() - detected.at < DETECT_TTL_MS) return detected.agents;
  const [codex, claude, agy] = await Promise.all([detect('codex'), detect('claude'), detect('agy')]);
  detected = { at: Date.now(), agents: { codex, claude, agy } };
  return detected.agents;
}

export interface CodexModelInfo {
  slug: string;
  displayName: string;
  /** visibility が list 以外 (CLI のモデル選択に出ないもの) */
  hidden: boolean;
  efforts: string[];
}

/** codex debug models のモデル一覧 (設定画面の入力サポート用) */
export async function listCodexModels(): Promise<CodexModelInfo[]> {
  const info = (await detectAgents()).codex;
  if (!info.path) {
    const err = new Error('codex が PATH に見つかりません') as Error & { status?: number };
    err.status = 400;
    throw err;
  }
  const { stdout } = await execFileAsync(info.path, ['debug', 'models'], {
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 64 * 1024 * 1024,
    shell: needsShell(info.path),
  });
  const json = JSON.parse(stdout) as { models?: Record<string, unknown>[] };
  return (json.models ?? [])
    .filter((m) => typeof m.slug === 'string')
    .map((m) => ({
      slug: m.slug as string,
      displayName: typeof m.display_name === 'string' ? m.display_name : (m.slug as string),
      hidden: m.visibility !== 'list',
      efforts: Array.isArray(m.supported_reasoning_levels)
        ? (m.supported_reasoning_levels as { effort?: unknown }[])
            .map((l) => l.effort)
            .filter((e): e is string => typeof e === 'string')
        : [],
    }));
}

export interface AgyModelInfo {
  slug: string;
  displayName: string;
}

/** agy models のモデル一覧 (設定画面の入力サポート用) */
export async function listAgyModels(): Promise<AgyModelInfo[]> {
  const info = (await detectAgents()).agy;
  if (!info.path) {
    const err = new Error('agy が PATH に見つかりません') as Error & { status?: number };
    err.status = 400;
    throw err;
  }
  const { stdout } = await execFileAsync(info.path, ['models'], {
    windowsHide: true,
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
    shell: needsShell(info.path),
  });
  const models: AgyModelInfo[] = [];
  const seen = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const slug = line.slice(0, tab).trim();
    const displayName = line.slice(tab + 1).trim() || slug;
    if (!slug || !AI_MODEL_RE.test(slug) || seen.has(slug)) continue;
    seen.add(slug);
    models.push({ slug, displayName });
  }
  return models;
}

/** ツール出力として保持する上限 (長いコマンド出力で DB と WS が膨らまないように) */
const MAX_OUTPUT = 12_000;

function clip(s: string): string {
  return s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n… (${s.length - MAX_OUTPUT} 文字省略)` : s;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : v === undefined || v === null ? '' : JSON.stringify(v, null, 2);
}

/** 実行中のターン (ターン ID → 状態) */
interface Running {
  turn: AiTurn;
  child: ChildProcess;
  /** 項目のキー → items の位置 (同じ項目の更新を差し替えるため) */
  index: Map<string, number>;
  canceled: boolean;
  stderr: string;
  flushTimer: ReturnType<typeof setTimeout> | null;
}

const running = new Map<number, Running>();

export function isBoxRunning(boxId: number): boolean {
  for (const r of running.values()) if (r.turn.boxId === boxId) return true;
  return false;
}

/** 項目を追加、または同じキーの項目を差し替える */
function upsert(r: Running, item: AiItem): void {
  const i = r.index.get(item.key);
  if (i === undefined) {
    r.index.set(item.key, r.turn.items.length);
    r.turn.items.push(item);
  } else {
    r.turn.items[i] = item;
  }
  scheduleFlush(r);
}

function addError(r: Running, text: string): void {
  upsert(r, { kind: 'error', key: `error-${r.turn.items.length}`, text });
}

/** 途中経過を保存して送る (細かい出力が続いても 200ms に 1 回にまとめる) */
function scheduleFlush(r: Running): void {
  if (r.flushTimer) return;
  r.flushTimer = setTimeout(() => {
    r.flushTimer = null;
    flush(r.turn);
  }, 200);
}

function flush(turn: AiTurn): void {
  saveTurnProgress(turn);
  broadcastEvent('ai:turn', turn);
}

function setSession(r: Running, sessionId: unknown): void {
  if (typeof sessionId !== 'string' || !sessionId || r.turn.sessionId === sessionId) return;
  r.turn.sessionId = sessionId;
  recordSession(r.turn.boxId, r.turn.agent, r.turn.thread, sessionId);
  broadcastEvent('ai:boxes', { boxId: r.turn.boxId });
}

// --- codex exec --json ---

/** シェル経由の実行 (powershell.exe -Command '…') は中身のコマンドだけ見せる */
function codexCommand(cmd: unknown): string {
  const s = str(cmd);
  const m = /-Command '([\s\S]*)'$/.exec(s) ?? /^\S*(?:bash|sh|zsh)"? -l?c '([\s\S]*)'$/.exec(s);
  return m ? m[1].replace(/''/g, "'") : s;
}

function codexItem(r: Running, item: Record<string, unknown>, completed: boolean): void {
  const key = `codex-${str(item.id)}`;
  switch (item.type) {
    case 'agent_message':
      upsert(r, { kind: 'text', key, text: str(item.text) });
      return;
    case 'reasoning':
      if (str(item.text)) upsert(r, { kind: 'reasoning', key, text: str(item.text) });
      return;
    case 'command_execution': {
      const exit = item.exit_code;
      upsert(r, {
        kind: 'tool',
        key,
        title: `$ ${codexCommand(item.command)}`,
        output: clip(str(item.aggregated_output)) || undefined,
        status: !completed && exit === null ? 'running' : exit === 0 || exit === undefined ? 'done' : 'error',
      });
      return;
    }
    case 'file_change': {
      const changes = Array.isArray(item.changes) ? (item.changes as { kind?: unknown; path?: unknown }[]) : [];
      upsert(r, {
        kind: 'tool',
        key,
        title: `ファイルの変更 (${changes.length} 件)`,
        detail: changes.map((c) => `${str(c.kind)}  ${str(c.path)}`).join('\n'),
        status: item.status === 'failed' ? 'error' : completed ? 'done' : 'running',
      });
      return;
    }
    case 'mcp_tool_call':
      upsert(r, {
        kind: 'tool',
        key,
        title: `MCP ${str(item.server)}.${str(item.tool)}`,
        detail: item.arguments === undefined ? undefined : clip(str(item.arguments)),
        output: item.result === undefined && item.error === undefined ? undefined : clip(str(item.error ?? item.result)),
        status: item.status === 'failed' ? 'error' : completed ? 'done' : 'running',
      });
      return;
    case 'web_search':
      upsert(r, { kind: 'tool', key, title: `Web 検索: ${str(item.query)}`, status: completed ? 'done' : 'running' });
      return;
    case 'todo_list': {
      const todos = Array.isArray(item.items) ? (item.items as { text?: unknown; completed?: unknown }[]) : [];
      upsert(r, {
        kind: 'tool',
        key,
        title: `TODO (${todos.filter((t) => t.completed).length}/${todos.length})`,
        detail: todos.map((t) => `${t.completed ? '☑' : '☐'} ${str(t.text)}`).join('\n'),
        status: 'done',
      });
      return;
    }
    case 'error':
      upsert(r, { kind: 'error', key, text: str(item.message) });
      return;
    default:
      upsert(r, {
        kind: 'tool',
        key,
        title: str(item.type) || '(不明な項目)',
        detail: clip(str(item)),
        status: completed ? 'done' : 'running',
      });
  }
}

function codexEvent(r: Running, ev: Record<string, unknown>): void {
  switch (ev.type) {
    case 'thread.started':
      setSession(r, ev.thread_id);
      return;
    case 'item.started':
    case 'item.updated':
    case 'item.completed':
      if (ev.item && typeof ev.item === 'object') {
        codexItem(r, ev.item as Record<string, unknown>, ev.type === 'item.completed');
      }
      return;
    case 'turn.completed': {
      const u = (ev.usage ?? {}) as Record<string, unknown>;
      r.turn.usage = `入力 ${u.input_tokens ?? '?'} (キャッシュ ${u.cached_input_tokens ?? 0}) / 出力 ${u.output_tokens ?? '?'} トークン`;
      return;
    }
    case 'turn.failed': {
      const e = (ev.error ?? {}) as Record<string, unknown>;
      addError(r, str(e.message) || 'ターンが失敗しました');
      return;
    }
    case 'error':
      addError(r, str(ev.message));
      return;
  }
}

// --- claude -p --output-format stream-json ---

/** ツール呼び出しの 1 行要約 */
function claudeToolTitle(name: string, input: Record<string, unknown>): string {
  if ((name === 'Bash' || name === 'PowerShell') && input.command) return `$ ${str(input.command)}`;
  if (input.file_path) return `${name} ${str(input.file_path)}`;
  if (input.notebook_path) return `${name} ${str(input.notebook_path)}`;
  if (input.pattern) return `${name} ${str(input.pattern)}${input.path ? ` (${str(input.path)})` : ''}`;
  if (input.url) return `${name} ${str(input.url)}`;
  if (input.query) return `${name} ${str(input.query)}`;
  if (input.description) return `${name}: ${str(input.description)}`;
  return name;
}

/** tool_result の content (文字列 or ブロック配列) を文字列にする */
function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return str(content);
  return content
    .map((b: { type?: unknown; text?: unknown }) => (b.type === 'text' ? str(b.text) : `[${str(b.type)}]`))
    .join('\n');
}

function claudeEvent(r: Running, ev: Record<string, unknown>): void {
  // サブエージェント内のやり取りは出さない (親のツール呼び出しとしてまとめて見える)
  if (ev.parent_tool_use_id) return;
  if (ev.session_id) setSession(r, ev.session_id);
  const message = (ev.message ?? {}) as { id?: unknown; content?: unknown };
  const blocks = Array.isArray(message.content) ? (message.content as Record<string, unknown>[]) : [];
  switch (ev.type) {
    case 'assistant':
      blocks.forEach((b, i) => {
        const key = `claude-${str(message.id)}-${i}`;
        if (b.type === 'text' && str(b.text)) upsert(r, { kind: 'text', key, text: str(b.text) });
        else if (b.type === 'thinking' && str(b.thinking)) upsert(r, { kind: 'reasoning', key, text: str(b.thinking) });
        else if (b.type === 'tool_use') {
          const input = (b.input ?? {}) as Record<string, unknown>;
          upsert(r, {
            kind: 'tool',
            key: `claude-tool-${str(b.id)}`,
            title: claudeToolTitle(str(b.name), input),
            detail: clip(JSON.stringify(input, null, 2)),
            status: 'running',
          });
        }
      });
      return;
    case 'user':
      for (const b of blocks) {
        if (b.type !== 'tool_result') continue;
        const key = `claude-tool-${str(b.tool_use_id)}`;
        const i = r.index.get(key);
        const prev = i === undefined ? undefined : r.turn.items[i];
        if (prev?.kind !== 'tool') continue;
        upsert(r, { ...prev, output: clip(toolResultText(b.content)), status: b.is_error ? 'error' : 'done' });
      }
      return;
    case 'result': {
      const cost = typeof ev.total_cost_usd === 'number' ? ` / $${ev.total_cost_usd.toFixed(4)}` : '';
      const u = (ev.usage ?? {}) as Record<string, unknown>;
      r.turn.usage = `入力 ${u.input_tokens ?? '?'} (キャッシュ ${u.cache_read_input_tokens ?? 0}) / 出力 ${u.output_tokens ?? '?'} トークン${cost}`;
      if (ev.is_error || (ev.subtype && ev.subtype !== 'success')) {
        addError(r, str(ev.result) || `失敗しました (${str(ev.subtype)})`);
      }
      return;
    }
  }
}

// --- agy --output-format stream-json ---

/** agy のツール呼び出しの 1 行要約 */
function agyToolTitle(name: string, params: Record<string, unknown>): string {
  if (name === 'run_command' && params.CommandLine) return `$ ${str(params.CommandLine)}`;
  const pathVal = params.Path ?? params.TargetFile ?? params.AbsolutePath ?? params.FilePath ?? params.DirectoryPath;
  if (pathVal) return `${name} ${str(pathVal)}`;
  if (params.Query) return `${name} ${str(params.Query)}${params.SearchPath ? ` (${str(params.SearchPath)})` : ''}`;
  if (params.Pattern) return `${name} ${str(params.Pattern)}${params.SearchDirectory ? ` (${str(params.SearchDirectory)})` : ''}`;
  if (params.query) return `${name} ${str(params.query)}`;
  if (params.Url ?? params.url) return `${name} ${str(params.Url ?? params.url)}`;
  return name || '(tool)';
}

/** テキスト / 思考の増分 (delta) を既存項目に追記する */
function appendDelta(r: Running, kind: 'text' | 'reasoning', key: string, delta: string): void {
  if (!delta) return;
  const i = r.index.get(key);
  const prev = i === undefined ? undefined : r.turn.items[i];
  const text = prev && prev.kind === kind ? prev.text + delta : delta;
  upsert(r, { kind, key, text });
}

function agyEvent(r: Running, ev: Record<string, unknown>): void {
  if (ev.conversation_id) setSession(r, ev.conversation_id);
  switch (ev.event) {
    case 'init':
      return;
    case 'step_update': {
      const u = (ev.step_update ?? {}) as Record<string, unknown>;
      if (u.conversation_id) setSession(r, u.conversation_id);
      const stepIdx = str(u.step_index);
      const key = `agy-${stepIdx}`;
      switch (u.step_type) {
        case 'agent_response':
          if (typeof u.thinking_delta === 'string') appendDelta(r, 'reasoning', `agy-think-${stepIdx}`, u.thinking_delta);
          if (typeof u.text_delta === 'string') appendDelta(r, 'text', key, u.text_delta);
          if (u.error) addError(r, str(u.error));
          return;
        case 'thinking':
        case 'reasoning':
        case 'thought':
          appendDelta(r, 'reasoning', key, str(u.thinking_delta ?? u.text_delta ?? u.text));
          return;
        case 'tool': {
          const info = (u.tool_info ?? {}) as Record<string, unknown>;
          const name = str(info.name ?? u.tool_name);
          const params = (info.parameters && typeof info.parameters === 'object' ? info.parameters : {}) as Record<
            string,
            unknown
          >;
          const hasError = u.state === 'ERROR' || u.state === 'FAILED' || info.error !== undefined;
          const outputRaw = info.error !== undefined ? info.error : info.output;
          upsert(r, {
            kind: 'tool',
            key,
            title: agyToolTitle(name, params),
            detail: Object.keys(params).length > 0 ? clip(JSON.stringify(params, null, 2)) : undefined,
            output: outputRaw !== undefined ? clip(str(outputRaw)) : undefined,
            status: hasError ? 'error' : u.state === 'DONE' ? 'done' : 'running',
          });
          return;
        }
        case 'error':
          addError(r, str(u.error ?? u.message ?? u.text_delta) || 'エラーが発生しました');
          return;
        case 'user_input':
        case 'system_message':
          return;
      }
      return;
    }
    case 'result': {
      const res = (ev.result ?? {}) as Record<string, unknown>;
      if (res.conversation_id) setSession(r, res.conversation_id);
      const u = (res.usage ?? {}) as Record<string, unknown>;
      if (u.input_tokens !== undefined || u.output_tokens !== undefined) {
        const thinking =
          typeof u.thinking_tokens === 'number' && u.thinking_tokens > 0 ? ` (思考 ${u.thinking_tokens})` : '';
        r.turn.usage = `入力 ${u.input_tokens ?? '?'} (キャッシュ ${u.cache_read_tokens ?? 0}) / 出力 ${u.output_tokens ?? '?'}${thinking} トークン`;
      }
      // ストリーミングの text_delta が無く response だけ返った場合の補完
      const resp = str(res.response);
      if (resp && !r.turn.items.some((i) => i.kind === 'text')) {
        upsert(r, { kind: 'text', key: 'agy-result', text: resp });
      }
      if (res.status && res.status !== 'SUCCESS') {
        addError(r, str(res.error) || `失敗しました (${str(res.status)})`);
      }
      return;
    }
  }
}

// --- 起動 ---

/** 引数に渡す値は CLI の引数として安全な文字だけ (.cmd 経由でシェルを通す場合もあるため) */
const SAFE_ARG = /^[\w.\-:/@=\[\]]+$/;

/**
 * AI チャットで CLI の既定の指示に足す指示 (Claude は --append-system-prompt、Codex は developer_instructions)。
 * 返答中のファイルへのリンクを Box のベースフォルダ (= 作業フォルダ) からの相対パスで書かせる。
 * 引数で渡すので " と % は入れない (.cmd 経由のとき cmd.exe に解釈される)。
 * Codex の -c の値は TOML として読めなければそのまま文字列になるので、TOML として読める形 (引用符で始まる等) にしない。
 */
const CHAT_INSTRUCTIONS = [
  '返答の Markdown でファイルへのリンクを書くときは、リンク先を作業フォルダ (カレントディレクトリ) からの相対パスで書くこと。',
  '絶対パスや file:// は使わず、区切りは / にする。行を示すときはリンク先の末尾に #L42 や #L42-L51 を付ける。',
  '例: [src/app.ts](src/app.ts) / [src/app.ts:42](src/app.ts#L42)。',
  '作業フォルダの外にあるファイルだけは絶対パスで書いてよい。',
].join(' ');

/** shell: true (cmd.exe 経由) で起動するとき、空白を含む引数を 1 つの引数として渡す */
function quoteForShell(arg: string, shell: boolean): string {
  return shell && /\s/.test(arg) ? `"${arg}"` : arg;
}

function buildArgs(turn: AiTurn, resumeId: string | null, shell: boolean): string[] {
  for (const v of [turn.model, turn.effort, turn.permission, resumeId ?? '']) {
    if (v && !SAFE_ARG.test(v)) throw Object.assign(new Error(`不正な値です: ${v}`), { status: 400 });
  }
  if (turn.agent === 'codex') {
    const args = ['exec', ...(resumeId ? ['resume'] : []), '--json', '--skip-git-repo-check'];
    // サンドボックスは resume にはオプションが無いので設定値 (-c) で渡す
    args.push('-c', `sandbox_mode=${turn.permission}`);
    args.push('-c', quoteForShell(`developer_instructions=${CHAT_INSTRUCTIONS}`, shell));
    if (turn.model) args.push('-m', turn.model);
    if (turn.effort) args.push('-c', `model_reasoning_effort=${turn.effort}`);
    if (resumeId) args.push(resumeId);
    args.push('-'); // 依頼文は標準入力から
    return args;
  }
  if (turn.agent === 'agy') {
    const args = ['--output-format', 'stream-json'];
    if (turn.permission === 'bypassPermissions') args.push('--dangerously-skip-permissions');
    else if (turn.permission === 'sandbox') args.push('--sandbox', '--dangerously-skip-permissions');
    else if (turn.permission) args.push('--mode', turn.permission);
    if (turn.model) args.push('--model', turn.model);
    if (turn.effort) args.push('--effort', turn.effort);
    if (resumeId) args.push('--resume', resumeId);
    return args;
  }
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', turn.permission];
  // システムプロンプトは会話に保存されないので、続けるときも毎回渡す
  args.push('--append-system-prompt', quoteForShell(CHAT_INSTRUCTIONS, shell));
  if (turn.model) args.push('--model', turn.model);
  if (turn.effort) args.push('--effort', turn.effort);
  if (resumeId) args.push('--resume', resumeId);
  return args;
}

/** 子の環境変数。このサーバ自身が Claude Code から起動されていても、入れ子の判定を受けないようにする */
function childEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.CLAUDECODE;
  delete env.CLAUDE_CODE_ENTRYPOINT;
  return env;
}

/** ターンを実行する (完了を待たずに戻る。進捗・完了は WS の ai:turn で通知) */
export async function runTurn(turn: AiTurn, resumeId: string | null): Promise<void> {
  const info = (await detectAgents())[turn.agent];
  const r: Running = {
    turn,
    child: null as unknown as ChildProcess,
    index: new Map(),
    canceled: false,
    stderr: '',
    flushTimer: null,
  };
  const fail = (message: string) => {
    turn.status = 'error';
    turn.error = message;
    turn.finishedAt = new Date().toISOString();
    flush(turn);
  };
  if (!info.path) {
    fail(`${turn.agent} が PATH に見つかりません`);
    return;
  }
  let args: string[];
  try {
    args = buildArgs(turn, resumeId, needsShell(info.path));
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e));
    return;
  }
  logger.info(`AI チャット: ${turn.agent} を実行します (box ${turn.boxId}, turn ${turn.id})`, {
    event: 'ai',
    detail: { cwd: turn.cwd, args },
  });
  const child = spawn(info.path, args, {
    cwd: turn.cwd,
    env: childEnv(),
    windowsHide: true,
    shell: needsShell(info.path),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  r.child = child;
  running.set(turn.id, r);
  flush(turn);

  child.stdin.on('error', () => {});
  child.stdin.end(turn.prompt);

  let buf = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(line);
      } catch {
        // JSON 以外 (警告の表示等) はそのまま出しておく
        upsert(r, { kind: 'tool', key: `raw-${r.turn.items.length}`, title: line.slice(0, 200), status: 'done' });
        continue;
      }
      try {
        if (turn.agent === 'codex') codexEvent(r, ev);
        else if (turn.agent === 'agy') agyEvent(r, ev);
        else claudeEvent(r, ev);
      } catch (e) {
        logger.warn(`AI チャット: 出力の解析に失敗しました: ${e instanceof Error ? e.message : String(e)}`, {
          event: 'ai',
          detail: { line: line.slice(0, 2000), ...errorDetail(e) },
        });
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    r.stderr = (r.stderr + chunk).slice(-8000);
  });

  let finished = false;
  const finish = (code: number | null, spawnError?: Error) => {
    if (finished) return;
    finished = true;
    running.delete(turn.id);
    if (r.flushTimer) clearTimeout(r.flushTimer);
    turn.finishedAt = new Date().toISOString();
    if (r.canceled) {
      turn.status = 'canceled';
    } else if (spawnError) {
      turn.status = 'error';
      turn.error = `起動に失敗しました: ${spawnError.message}`;
    } else if (code !== 0 || turn.items.some((i) => i.kind === 'error')) {
      turn.status = 'error';
      if (code !== 0) turn.error = r.stderr.trim() || `終了コード ${code}`;
    } else {
      turn.status = 'done';
    }
    // 停止・失敗で終わったときに実行中のまま残ったツール呼び出しは、完了しなかった扱いにする
    for (const item of turn.items) {
      if (item.kind === 'tool' && item.status === 'running') item.status = turn.status === 'done' ? 'done' : 'error';
    }
    logger.info(`AI チャット: ${turn.agent} が終了しました (turn ${turn.id}, ${turn.status}, code ${code})`, {
      event: 'ai',
      detail: r.stderr ? { stderr: r.stderr.slice(-2000) } : undefined,
    });
    flush(turn);
  };
  child.on('error', (e) => finish(null, e));
  child.on('close', (code) => finish(code));
}

/** 実行中のターンを止める (子プロセスごと終了させる) */
export function cancelTurn(turnId: number): boolean {
  const r = running.get(turnId);
  if (!r) return false;
  r.canceled = true;
  const pid = r.child.pid;
  killTree(r.child);
  return true;
}

/** 子プロセスをその子ごと終了させる (Windows の .cmd は cmd.exe の下で動くため taskkill /T) */
function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (process.platform === 'win32' && pid) {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }).on('error', () => {});
  } else {
    child.kill();
  }
}

/**
 * 会話に残さない 1 回きりの依頼 (コードマップの AI 生成など)。最後の応答の本文を返す。
 * 読み取り専用で動かす: Claude は Read / Grep / Glob 以外を拒否 (dontAsk)、Codex は read-only サンドボックス、Antigravity は plan モード。
 * signal で中断すると子プロセスごと終了させる。
 */
export async function runOneShot(
  agent: AiAgent,
  opts: { cwd: string; prompt: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<string> {
  const info = (await detectAgents())[agent];
  if (!info.path) throw Object.assign(new Error(`${agent} が PATH に見つかりません`), { status: 400 });
  const args =
    agent === 'codex'
      ? ['exec', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode=read-only', '-']
      : agent === 'agy'
        ? ['--output-format', 'json', '--mode', 'plan']
        : ['-p', '--output-format', 'json', '--permission-mode', 'dontAsk', '--allowedTools', 'Read,Grep,Glob'];
  const child = spawn(info.path, args, {
    cwd: opts.cwd,
    env: childEnv(),
    windowsHide: true,
    shell: needsShell(info.path),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.on('error', () => {});
  child.stdin.end(opts.prompt);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (c: string) => (stdout += c));
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (c: string) => (stderr = (stderr + c).slice(-8000)));

  const abort = () => killTree(child);
  opts.signal?.addEventListener('abort', abort);
  const timer = setTimeout(abort, opts.timeoutMs ?? 10 * 60_000);
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  }).finally(() => {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', abort);
  });
  if (opts.signal?.aborted) throw Object.assign(new Error('中断しました'), { status: 499 });

  if (agent === 'claude') {
    let result: Record<string, unknown> | null = null;
    try {
      result = JSON.parse(stdout.trim().split(/\r?\n/).pop() ?? '');
    } catch {
      /* 下で失敗として扱う */
    }
    if (!result || result.is_error || code !== 0) {
      throw new Error(str(result?.result) || stderr.trim() || `claude が失敗しました (終了コード ${code})`);
    }
    return str(result.result);
  }
  if (agent === 'agy') {
    let result: Record<string, unknown> | null = null;
    try {
      result = JSON.parse(stdout.trim().split(/\r?\n/).pop() ?? '');
    } catch {
      /* 下で失敗として扱う */
    }
    if (!result || result.status !== 'SUCCESS' || code !== 0) {
      throw new Error(str(result?.error) || stderr.trim() || `agy が失敗しました (終了コード ${code})`);
    }
    return str(result.response);
  }
  // codex: JSONL のうち最後の agent_message
  let text = '';
  let failure = '';
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const ev = JSON.parse(line) as Record<string, unknown>;
      const item = (ev.item ?? {}) as Record<string, unknown>;
      if (ev.type === 'item.completed' && item.type === 'agent_message') text = str(item.text);
      else if (ev.type === 'turn.failed') failure = str((ev.error as Record<string, unknown> | undefined)?.message);
      else if (ev.type === 'error') failure = str(ev.message);
    } catch {
      /* JSON 以外の行は無視 */
    }
  }
  if (!text) throw new Error(failure || stderr.trim() || `codex が失敗しました (終了コード ${code})`);
  return text;
}
