import { Router } from 'express';
import { simpleGit, SimpleGit } from 'simple-git';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { norm, uniqueDest } from '../services/fsService.js';
import { READ_ONLY_GIT_ENV } from '../services/gitEnv.js';
import { broadcastEvent } from '../ws/watcher.js';
import { launchChecked } from './os.js';
import {
  getGitAuth,
  setGitAuth,
  listCommitMessages,
  addCommitMessage,
  getRebaseSession,
  setRebaseSession,
  clearRebaseSession,
  type GitAuth,
  type RebaseSession,
} from '../services/stateStore.js';
import { getDiffToolById, getAppConfig } from '../services/appConfigStore.js';
import { parseNameStatusZ, parseNumstatZ } from '../services/gitParse.js';
import { focusProcessWindow } from '../services/windowFocus.js';

export const gitRouter = Router();

function badRequest(message: string): never {
  const err = new Error(message) as Error & { status?: number };
  err.status = 400;
  throw err;
}

/**
 * パス出力のクォート抑止。
 * git の既定 (core.quotepath=true) では、パス中の非 ASCII が "\350\250\255" のような
 * 8 進エスケープに変換されて出力され、マルチバイト名のファイルが文字化けして見える。
 * false にすると UTF-8 のバイト列がそのまま出力される。
 */
const QUOTE_PATH_CONFIG = 'core.quotepath=false';
/** ネイティブ git を直接起動する箇所用 (サブコマンドの前に置く) */
const QUOTE_PATH_ARGS = ['-c', QUOTE_PATH_CONFIG];

function git(repo: unknown): SimpleGit {
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  return simpleGit(repo, { config: [QUOTE_PATH_CONFIG] });
}

/**
 * 参照専用の status 用。git status は既定で index の stat 情報を書き戻すことがあり、
 * .git の監視 (ws/gitWatcher.ts) が自分の status 取得を変更として拾い続けないよう、任意のロック (=書き戻し) を止める
 */
function readOnlyStatus(g: SimpleGit) {
  return g.env(READ_ONLY_GIT_ENV()).status();
}

/**
 * git が出力するパスのクォート解除。
 * core.quotepath=false でも、パスに " や \ や制御文字を含む場合は
 * ダブルクォートで囲まれた C 言語形式でエスケープされるため、その場合だけ復元する。
 * \350 のような 8 進エスケープはバイト単位で戻してから UTF-8 として解釈する。
 */
function unquotePath(p: string): string {
  if (p.length < 2 || !p.startsWith('"') || !p.endsWith('"')) return p;
  const body = p.slice(1, -1);
  const bytes: number[] = [];
  const push = (s: string) => bytes.push(...Buffer.from(s, 'utf8'));
  const escapes: Record<string, string> = {
    a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
  };
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== '\\') {
      push(body[i]);
      continue;
    }
    const next = body[++i];
    if (next === undefined) break;
    if (/^[0-7]{3}$/.test(body.slice(i, i + 3))) {
      bytes.push(parseInt(body.slice(i, i + 3), 8));
      i += 2;
      continue;
    }
    push(escapes[next] ?? next);
  }
  return Buffer.from(bytes).toString('utf8');
}

/** リポジトリルート相対パスの検証 (ルート外への脱出を拒否, §1.3) */
function relPath(p: unknown): string {
  if (typeof p !== 'string' || p.length === 0) badRequest('path is required');
  const rel = norm(p);
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.split('/').includes('..')) {
    badRequest('path must be repo-relative');
  }
  return rel;
}

type ProgressState = 'merge' | 'rebase' | 'cherry-pick' | null;

/** マージ/リベース/cherry-pick の進行状態と競合ファイルを返す (§2.2) */
async function getMergeState(g: SimpleGit): Promise<{ inProgress: ProgressState; conflicted: string[] }> {
  // Windows では git プロセスの起動に時間がかかるため、互いに依存しない gitdir のパス取得と status 取得を並列に実行する
  const [gitDirRaw, st] = await Promise.all([g.revparse(['--absolute-git-dir']), readOnlyStatus(g)]);
  const gitDir = gitDirRaw.trim();
  const has = (name: string) => existsSync(path.join(gitDir, name));
  const inProgress: ProgressState = has('MERGE_HEAD')
    ? 'merge'
    : has('rebase-merge') || has('rebase-apply')
      ? 'rebase'
      : has('CHERRY_PICK_HEAD')
        ? 'cherry-pick'
        : null;
  return { inProgress, conflicted: st.conflicted.map(norm) };
}

/** git ls-files -u のステージ番号から競合種別を判定 (§2.2) */
function conflictKind(stages: Set<number>): string {
  if (stages.has(1) && stages.has(2) && stages.has(3)) return 'both modified';
  if (!stages.has(1) && stages.has(2) && stages.has(3)) return 'both added';
  if (stages.has(1) && stages.has(2)) return 'deleted by them';
  if (stages.has(1) && stages.has(3)) return 'deleted by us';
  return 'conflicted';
}

async function isWorkingBinary(repo: string, rel: string): Promise<boolean> {
  try {
    const buf = await fs.readFile(path.join(repo, rel));
    return buf.subarray(0, 8000).includes(0);
  } catch {
    return false;
  }
}

gitRouter.get('/is-repo', async (req, res) => {
  const p = req.query.path;
  if (typeof p !== 'string') {
    res.status(400).json({ error: 'bad_request', message: 'path is required' });
    return;
  }
  try {
    const root = await simpleGit(p, { config: [QUOTE_PATH_CONFIG] }).revparse(['--show-toplevel']);
    res.json({ isRepo: true, root: norm(root.trim()) });
  } catch {
    res.json({ isRepo: false });
  }
});

gitRouter.get('/status', async (req, res) => {
  const g = git(req.query.repo);
  const st = await readOnlyStatus(g);
  res.json({
    branch: st.current,
    tracking: st.tracking,
    ahead: st.ahead,
    behind: st.behind,
    files: st.files.map((f) => ({
      path: f.path.replace(/\\/g, '/'),
      // 名前変更 (R) の変更前パス。ステージ側の差分をリネームとして得るのに使う
      oldPath: f.from ? f.from.replace(/\\/g, '/') : null,
      index: f.index, // ステージ側の状態
      workingDir: f.working_dir, // 作業ツリー側の状態
    })),
    conflicted: st.conflicted,
  });
});

/**
 * 一覧表示用: 指定フォルダ直下エントリの「無視 (.gitignore)」「Git 管理外」判定。
 * 無視は check-ignore (stdin 一括)、管理外は ls-files の追跡ファイルから判定する。
 */
gitRouter.post('/entries-status', async (req, res) => {
  const { repo, dir, names } = (req.body ?? {}) as { repo?: unknown; dir?: unknown; names?: unknown };
  const g = git(repo);
  const relDir = typeof dir === 'string' && dir.length > 0 ? relPath(dir) : '';
  const NUL = String.fromCharCode(0);
  const valid = Array.isArray(names)
    ? names.filter(
        (n): n is string =>
          typeof n === 'string' && n.length > 0 && !/[/\\]/.test(n) &&
          n !== '.' && n !== '..' && n !== '.git' && !n.includes(NUL),
      )
    : [];
  if (valid.length === 0) {
    res.json({ ignored: [], untracked: [] });
    return;
  }
  const rels = valid.map((n) => (relDir ? `${relDir}/${n}` : n));

  // 無視判定: エントリ数によらず 1 プロセスで済むよう stdin で流し込む
  const ignoredSet = await new Promise<Set<string>>((resolve) => {
    const child = spawn('git', [...QUOTE_PATH_ARGS, 'check-ignore', '-z', '--stdin'], {
      cwd: String(repo),
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.on('close', () =>
      resolve(new Set(Buffer.concat(chunks).toString('utf8').split(NUL).filter(Boolean))),
    );
    child.on('error', () => resolve(new Set()));
    child.stdin.on('error', () => {});
    child.stdin.end(rels.join(NUL) + NUL);
  });

  // 追跡判定: 対象フォルダ配下の追跡ファイルの「直下の子要素名」を集める
  // (フォルダは配下に追跡ファイルが 1 つでもあれば管理下とみなす)
  const lsArgs = relDir ? ['ls-files', '-z', '--', relDir] : ['ls-files', '-z'];
  const lsOut = await g.raw(lsArgs).catch(() => '');
  const prefix = relDir ? `${relDir}/` : '';
  const trackedChildren = new Set(
    lsOut
      .split(NUL)
      .filter((p) => p.length > prefix.length && p.startsWith(prefix))
      .map((p) => p.slice(prefix.length).split('/')[0]),
  );

  const ignored: string[] = [];
  const untracked: string[] = [];
  valid.forEach((name, i) => {
    if (trackedChildren.has(name)) return; // 管理下 (差分状態は /status 側で表示)
    if (ignoredSet.has(rels[i])) ignored.push(name);
    else untracked.push(name);
  });
  res.json({ ignored, untracked });
});

gitRouter.get('/log', async (req, res) => {
  const g = git(req.query.repo);
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const skip = Math.max(Number(req.query.skip) || 0, 0);
  const opts: Parameters<SimpleGit['log']>[0] & Record<string, unknown> = {
    maxCount: limit,
    format: {
      hash: '%H',
      parents: '%P',
      author: '%an',
      date: '%ad',
      message: '%s',
      refs: '%D',
    },
    '--date': 'iso',
  };
  if (skip > 0) opts['--skip'] = skip;
  // パス絞り込み (§1): repo ルート相対パスのみ受け付ける
  if (typeof req.query.path === 'string' && req.query.path.length > 0) {
    const rel = relPath(req.query.path);
    opts.file = rel;
    // --follow はリネーム追跡。単一ファイルのみ有効 (フォルダには付けない)
    if (req.query.follow === 'true') opts['--follow'] = null;
  }
  const log = await g.log(opts).catch(() => ({ all: [] as unknown[] }));
  res.json({ commits: log.all });
});

/**
 * グラフ用ログ (§5.2): %x1f 区切り・%x1e レコード区切りで安全にパース。
 * レーン割り当てはクライアント側で行う。
 */
gitRouter.get('/graph', async (req, res) => {
  const g = git(req.query.repo);
  const limit = Math.min(Number(req.query.limit) || 200, 1000);
  const skip = Math.max(Number(req.query.skip) || 0, 0);
  const args = ['log', '--topo-order', `--max-count=${limit}`, `--skip=${skip}`,
    '--pretty=format:%H%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1e'];
  const branch = typeof req.query.branch === 'string' && req.query.branch.length > 0 ? req.query.branch : '';
  // コミット指定: そのコミットと、そこから辿れる祖先のログ (git log <hash>)
  const rev = typeof req.query.rev === 'string' ? req.query.rev.trim() : '';
  if (rev) {
    if (!/^[0-9a-f]{4,64}$/i.test(rev)) badRequest('コミットのハッシュ (16 進数 4 文字以上) を入力してください');
    const full = await g.raw(['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]).catch(() => '');
    if (!full.trim()) badRequest(`コミットが見つかりません (または短縮形が一意に決まりません): ${rev}`);
    args.splice(1, 0, full.trim());
  } else if (branch) args.splice(1, 0, branch);
  else if (req.query.all === 'true') args.splice(1, 0, '--all');
  // パス絞り込み (§1): --parents で %P を簡略化後の親に書き換えさせ、レーン描画の整合性を保つ
  if (typeof req.query.path === 'string' && req.query.path.length > 0) {
    const rel = relPath(req.query.path);
    args.splice(1, 0, '--parents');
    // --follow はリネーム追跡。単一ファイルのみ有効 (フォルダには付けない)
    if (req.query.follow === 'true') args.splice(1, 0, '--follow');
    args.push('--', rel);
  }
  const out = await g.raw(args).catch(() => '');
  const commits = out
    .split('\x1e')
    .map((rec) => rec.replace(/^\s+/, ''))
    .filter((rec) => rec.length > 0)
    .map((rec) => {
      const [hash, parents, author, date, refs, subject] = rec.split('\x1f');
      return {
        hash,
        parents: parents ? parents.split(' ').filter(Boolean) : [],
        author,
        date,
        refs: refs ? refs.split(', ').filter(Boolean) : [],
        subject: subject ?? '',
      };
    });
  res.json({ commits });
});

gitRouter.get('/show', async (req, res) => {
  const g = git(req.query.repo);
  const hash = String(req.query.hash ?? '');
  const body = await g.show([hash, '--stat', '--patch', '--format=%H%n%an%n%ad%n%B%x00', '--date=iso']);
  const [meta, patch] = body.split('\0');
  const [h, author, date, ...msg] = meta.split('\n');
  res.json({ hash: h, author, date, message: msg.join('\n').trim(), patch: patch ?? '' });
});

/**
 * コミットの差分ファイル一覧: パス・ステータス (追加/修正/削除/名前変更)・追加行数・削除行数。
 * マージコミットは第 1 親との差分。-M でリネームを検出し、変更前パスを oldPath で返す。
 */
gitRouter.get('/commit-files', async (req, res) => {
  const g = git(req.query.repo);
  const hash = String(req.query.hash ?? '');
  if (!hash) badRequest('hash is required');
  const metaRaw = await g.show([hash, '--no-patch', '--format=%H%x1f%P%x1f%an%x1f%ad%x1f%B', '--date=iso']);
  const [h, parentsRaw, author, date, ...msg] = metaRaw.split('\x1f');
  const hasParent = parentsRaw.trim().length > 0;
  const base = hasParent ? ['diff', '-M'] : ['diff-tree', '-r', '--root', '-M', '--format='];
  const revs = hasParent ? [`${hash}^`, hash] : [hash];
  // -z にするとパスがクォートされず、リネームの変更前後も別フィールドで得られる
  const [numstatRaw, nameStatusRaw] = await Promise.all([
    g.raw([...base, '--numstat', '-z', ...revs]),
    g.raw([...base, '--name-status', '-z', ...revs]),
  ]);
  const status = parseNameStatusZ(nameStatusRaw);
  const files = parseNumstatZ(numstatRaw).map((f) => {
    const st = status.get(f.path);
    return {
      path: f.path,
      oldPath: st?.oldPath ?? null,
      status: st?.status ?? 'M',
      added: f.added,
      deleted: f.deleted,
      binary: f.added === null, // numstat が '-' を返すのはバイナリ
    };
  });
  // 表示上限 (設定の commitFilesLimit)。絞り込みはクライアント側で全件に対して行う
  const limit = Math.max(1, Number(getAppConfig().commitFilesLimit) || 100);
  res.json({ hash: h, author, date, message: msg.join('\x1f').trim(), files, limit });
});

/**
 * 変更前パス (リネーム時のみ指定される)。無指定・変更後と同じなら null。
 * リネームを 1 件の差分として得るには、パス絞り込みに変更前後の両方を渡す必要がある。
 */
function oldRelPath(p: unknown, rel: string): string | null {
  if (typeof p !== 'string' || p.length === 0) return null;
  const old = relPath(p);
  return old === rel ? null : old;
}

/**
 * コミット内 1 ファイルの unified 差分 (ログタブのプレビュー用)。
 * commit-files と同じく第 1 親との差分で、ルートコミットは --root で全追加として得る。
 */
gitRouter.get('/commit-file-patch', async (req, res) => {
  const g = git(req.query.repo);
  const hash = String(req.query.hash ?? '');
  if (!hash) badRequest('hash is required');
  const rel = relPath(req.query.path);
  const old = oldRelPath(req.query.oldPath, rel);
  // 変更後だけを渡すと変更前が絞り込みで消え「新規追加」に見えるため、両方渡す
  const paths = old ? [old, rel] : [rel];
  const parentsRaw = await g.show([hash, '--no-patch', '--format=%P']);
  const hasParent = parentsRaw.trim().length > 0;
  const args = hasParent
    ? ['diff', '-M', `${hash}^`, hash, '--', ...paths]
    : ['diff-tree', '-r', '--root', '-M', '--format=', '-p', hash, '--', ...paths];
  res.json({ diff: await g.raw(args) });
});

/** コミット前後のファイル内容 (2 ペイン差分表示用)。存在しない側は null */
gitRouter.get('/commit-file-diff', async (req, res) => {
  const g = git(req.query.repo);
  const hash = String(req.query.hash ?? '');
  if (!hash) badRequest('hash is required');
  const rel = relPath(req.query.path);
  // リネームされたファイルは、親コミット側は変更前のパスで取得する
  const before0 = oldRelPath(req.query.oldPath, rel) ?? rel;
  const [before, after] = await Promise.all([
    g.show([`${hash}^:${before0}`]).catch(() => null),
    g.show([`${hash}:${rel}`]).catch(() => null),
  ]);
  const nul = String.fromCharCode(0);
  const binary = (before !== null && before.includes(nul)) || (after !== null && after.includes(nul));
  res.json({ path: rel, before, after, binary });
});

/**
 * 任意のリビジョンのファイル内容。
 *
 * 差分表示のシンタックスハイライトで使う。Hunk の行だけをトークナイズすると、
 * ファイルの途中から始まる Hunk (Python の """ やブロックコメントの内側など) で
 * 言語の状態が初期状態からになり、文字列でない箇所が文字列として色付けされてしまうため、
 * ファイル全体を渡して正しい状態から数えられるようにする。
 *
 * rev: コミット (ハッシュ / HEAD / HEAD^ など) / '' でインデックス / 'worktree' で作業ツリー。
 * 取得できない場合 (そのリビジョンに存在しない・バイナリ) は content: null を返す。
 */
gitRouter.get('/file-content', async (req, res) => {
  const g = git(req.query.repo);
  const repo = String(req.query.repo);
  const rel = relPath(req.query.path);
  const rev = typeof req.query.rev === 'string' ? req.query.rev : '';
  const content =
    rev === 'worktree'
      ? await fs.readFile(path.join(repo, rel), 'utf-8').catch(() => null)
      : await g.show([`${rev}:${rel}`]).catch(() => null);
  const binary = content !== null && content.includes('\0');
  res.json({ content: binary ? null : content, binary });
});

/* ---------- 外部差分ツール (config.jsonc の diffTools) ---------- */

const DIFF_TMP_ROOT = path.join(os.tmpdir(), 'expolorer-difftool');
const DIFF_MAX_BUFFER = 64 * 1024 * 1024;

/** 比較対象の指定。commit=コミット前後 / staged=HEAD vs ステージ / worktree=ステージ vs 作業ツリー */
type DiffToolMode = 'commit' | 'staged' | 'worktree';

/** root 直下の古い一時ファイル (更新から maxAgeMs 以上経過) を掃除する (best effort) */
async function cleanupTempRoot(root: string, maxAgeMs: number): Promise<void> {
  try {
    const now = Date.now();
    for (const name of await fs.readdir(root)) {
      const dir = path.join(root, name);
      const st = await fs.stat(dir).catch(() => null);
      if (st && now - st.mtimeMs > maxAgeMs) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
      }
    }
  } catch {
    /* 未作成なら何もしない */
  }
}

/** git show <spec> の内容。バイナリを壊さないよう Buffer で扱う。存在しなければ null */
async function gitShowBuffer(repo: string, spec: string): Promise<Buffer | null> {
  try {
    const { stdout } = await execFileAsync('git', ['show', spec], {
      cwd: repo,
      encoding: 'buffer',
      maxBuffer: DIFF_MAX_BUFFER,
    });
    return stdout as unknown as Buffer;
  } catch {
    return null; // そのリビジョンに存在しない (追加/削除されたファイル) → 空として扱う
  }
}

/** 比較用の一時ファイルを書き出す (元のファイル名のまま side ごとのサブフォルダに置く) */
async function writeSide(dir: string, side: string, rel: string, content: Buffer | null): Promise<string> {
  const sub = path.join(dir, side);
  await fs.mkdir(sub, { recursive: true });
  const file = path.join(sub, path.basename(rel));
  await fs.writeFile(file, content ?? Buffer.alloc(0));
  return file;
}

interface DiffSides {
  left: Buffer | null;
  right: Buffer | null;
  /** 作業ツリー側は実ファイルを直接開く (ツール上での編集を作業ツリーに反映できる) */
  rightPath: string | null;
  leftTitle: string;
  rightTitle: string;
}

async function diffSides(
  repo: string,
  rel: string,
  mode: DiffToolMode,
  hash: string,
  oldRel: string | null,
): Promise<DiffSides> {
  if (mode === 'commit') {
    if (!hash) badRequest('hash is required');
    const short = hash.slice(0, 7);
    // リネームされたファイルは、親コミット側は変更前のパスで取得する
    const before = oldRel ?? rel;
    const [left, right] = await Promise.all([
      gitShowBuffer(repo, `${hash}^:${before}`),
      gitShowBuffer(repo, `${hash}:${rel}`),
    ]);
    return {
      left,
      right,
      rightPath: null,
      leftTitle: `${before} (${short}^)`,
      rightTitle: `${rel} (${short})`,
    };
  }
  if (mode === 'staged') {
    // ステージ済みの名前変更は、HEAD 側を変更前のパスで取得する
    const before = oldRel ?? rel;
    const [left, right] = await Promise.all([
      gitShowBuffer(repo, `HEAD:${before}`),
      gitShowBuffer(repo, `:${rel}`),
    ]);
    return { left, right, rightPath: null, leftTitle: `${before} (HEAD)`, rightTitle: `${rel} (ステージ)` };
  }
  if (mode === 'worktree') {
    // ステージ済みの内容 (未追跡なら HEAD、それも無ければ空) と作業ツリーの実ファイルを比較
    const left = (await gitShowBuffer(repo, `:${rel}`)) ?? (await gitShowBuffer(repo, `HEAD:${rel}`));
    const abs = path.join(repo, rel);
    return {
      left,
      right: null,
      rightPath: existsSync(abs) ? abs : null,
      leftTitle: `${rel} (ステージ/HEAD)`,
      rightTitle: `${rel} (作業ツリー)`,
    };
  }
  badRequest('mode must be commit|staged|worktree');
}

/**
 * 外部差分ツールで比較を開く (config.jsonc の diffTools)。
 * クライアントが送るのはツールの index と比較対象 (repo/path/mode/hash) のみで、
 * 実行するコマンドと引数の雛形はサーバ側の設定からしか参照しない → 設定外のツールは実行できない。
 * 比較内容は一時ファイルに書き出し、引数配列で spawn する (シェル補間なし)。
 */
gitRouter.post('/difftool', async (req, res) => {
  const { tool, repo, mode, hash } = (req.body ?? {}) as {
    tool?: unknown;
    repo?: unknown;
    mode?: unknown;
    hash?: unknown;
  };
  const t = getDiffToolById(tool);
  if (!t || typeof t.command !== 'string' || t.command.trim().length === 0) badRequest('unknown diff tool');
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  if (mode !== 'commit' && mode !== 'staged' && mode !== 'worktree') {
    badRequest('mode must be commit|staged|worktree');
  }
  const rel = relPath(req.body.path);
  // リネームされたファイルの比較元 (commit / staged モードのみ意味を持つ)
  const oldRel = mode === 'commit' || mode === 'staged' ? oldRelPath(req.body.oldPath, rel) : null;
  const command = t.command.trim();
  // 絶対パス指定なら実在チェック (未インストール時に無反応にならないよう 400 で返す)
  if (/[\\/]/.test(command) && !existsSync(command)) badRequest(`ツールが見つかりません: ${command}`);

  const sides = await diffSides(repo, rel, mode, String(hash ?? ''), oldRel);
  void cleanupTempRoot(DIFF_TMP_ROOT, 24 * 60 * 60 * 1000);
  const dir = path.join(DIFF_TMP_ROOT, randomUUID());
  const leftPath = await writeSide(dir, 'left', oldRel ?? rel, sides.left);
  const rightPath = sides.rightPath ?? (await writeSide(dir, 'right', rel, sides.right));

  const vars: Record<string, string> = {
    left: leftPath,
    right: rightPath,
    leftTitle: sides.leftTitle,
    rightTitle: sides.rightTitle,
  };
  const template = Array.isArray(t.args) ? t.args.filter((a): a is string => typeof a === 'string') : [];
  const args = template.map((a) => a.replace(/\$\{(left|right|leftTitle|rightTitle)\}/g, (_, k: string) => vars[k]));
  // プレースホルダが無い設定では末尾に左右のパスを渡す
  if (!template.some((a) => a.includes('${left}') || a.includes('${right}'))) args.push(leftPath, rightPath);

  await launchChecked(command, args, repo);
  res.json({ ok: true, command, left: leftPath, right: rightPath });
});

gitRouter.get('/diff', async (req, res) => {
  const g = git(req.query.repo);
  const repo = String(req.query.repo);
  const p = typeof req.query.path === 'string' ? req.query.path : undefined;
  const staged = req.query.staged === 'true';
  // 未追跡ファイルは通常の diff が空になるため、ファイル全体を追加行として表示する
  const untracked = req.query.untracked === 'true';
  if (untracked && !staged && p) {
    res.json({ diff: await untrackedDiff(repo, relPath(p)) });
    return;
  }
  const args: string[] = [];
  if (staged) args.push('--cached');
  // ステージ済みの名前変更は、変更前後の両方で絞り込まないと「新規追加」に見えるため両方渡す
  const old = staged && p ? oldRelPath(req.query.oldPath, relPath(p)) : null;
  if (old) args.push('-M');
  if (p) args.push('--', ...(old ? [old] : []), p);
  const diff = await g.diff(args);
  res.json({ diff });
});

/**
 * 未追跡ファイルの差分を「全行追加」として得る (git diff --no-index -- /dev/null <file>)。
 * --no-index は差分があると終了コード 1 を返すため、stdout を拾って正常扱いにする。
 * /dev/null は git が全プラットフォームで空ファイルとして特別扱いする。
 */
export async function untrackedDiff(repo: string, rel: string): Promise<string> {
  try {
    const args = [...QUOTE_PATH_ARGS, 'diff', '--no-index', '--', '/dev/null', rel];
    const { stdout } = await execFileAsync('git', args, {
      cwd: repo,
      maxBuffer: DIFF_MAX_BUFFER,
    });
    return stdout;
  } catch (e) {
    const err = e as { code?: number; stdout?: string };
    if (err.code === 1 && typeof err.stdout === 'string') return err.stdout; // 差分あり (正常)
    return '';
  }
}

/**
 * 部分ステージ/解除 (SourceTree のような Hunk・行単位)。
 * クライアントが組み立てた unified patch を git apply --cached に流し込む。
 * reverse=true でステージ解除 (--reverse)。--recount で行数のズレを許容する。
 */
gitRouter.post('/apply-patch', (req, res) => {
  const { repo, patch, reverse, cached } = (req.body ?? {}) as {
    repo?: unknown;
    patch?: unknown;
    reverse?: unknown;
    cached?: unknown;
  };
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  if (typeof patch !== 'string' || patch.length === 0) badRequest('patch is required');
  // cached 既定 true (index へ)。false なら作業ツリーへ適用 (Hunk の破棄などに使う)
  const args = ['apply', '--recount', '--whitespace=nowarn'];
  if (cached !== false) args.push('--cached');
  if (reverse) args.push('--reverse');
  args.push('-');
  const child = spawn('git', args, { cwd: repo, windowsHide: true });
  let err = '';
  child.stderr.on('data', (c: Buffer) => {
    err += c.toString('utf8');
  });
  let sent = false;
  const done = (fn: () => void) => {
    if (sent) return;
    sent = true;
    fn();
  };
  child.on('error', (e) => done(() => res.status(500).json({ error: 'apply_failed', message: e.message })));
  child.on('close', (code) =>
    done(() =>
      code === 0
        ? res.json({ ok: true })
        : res.status(400).json({ error: 'apply_failed', message: err.trim() || `git apply exited ${code}` }),
    ),
  );
  child.stdin.on('error', () => {});
  child.stdin.end(patch);
});

gitRouter.post('/stage', async (req, res) => {
  const g = git(req.body.repo);
  await g.add(req.body.paths as string[]);
  res.json({ ok: true });
});

gitRouter.post('/unstage', async (req, res) => {
  const g = git(req.body.repo);
  await g.raw(['restore', '--staged', '--', ...(req.body.paths as string[])]);
  res.json({ ok: true });
});

gitRouter.post('/discard', async (req, res) => {
  const g = git(req.body.repo);
  const paths = req.body.paths as string[];
  // full=true はファイル全体の変更 (ステージ済み含む) を HEAD 状態へ戻す。
  // 先に index を HEAD へ戻すと、ステージ済みの変更も未ステージ扱いになり以降の処理で破棄される。
  const full = req.body.full === true;
  if (full && paths.length > 0) await g.raw(['reset', '-q', '--', ...paths]).catch(() => {});
  const st = await readOnlyStatus(g);
  const untracked = new Set(st.not_added);
  const tracked = paths.filter((p) => !untracked.has(p));
  const toClean = paths.filter((p) => untracked.has(p));
  if (tracked.length > 0) await g.raw(['restore', '--', ...tracked]);
  if (toClean.length > 0) await g.raw(['clean', '-f', '--', ...toClean]);
  res.json({ ok: true });
});

gitRouter.post('/commit', async (req, res) => {
  const g = git(req.body.repo);
  const { message, amend } = req.body as { message: string; amend?: boolean };
  const result = await g.commit(message, undefined, amend ? { '--amend': null } : {});
  res.json({ ok: true, commit: result.commit });
});

/**
 * 現在のブランチ (HEAD から辿れる) のコミットメッセージ全文 (件名 + 本文)。
 * 新しい順・重複なし・最大 limit 件 (既定 20)。先頭が直前のコミット。
 * コミットが 1 件も無いリポジトリでは空配列を返す。
 */
gitRouter.get('/branch-messages', async (req, res) => {
  const g = git(req.query.repo);
  const limit = Math.min(Math.max(Number(req.query.limit) || 20, 1), 100);
  const out = await g.raw(['log', `--max-count=${limit}`, '--format=%B%x00', 'HEAD']).catch(() => '');
  const messages = [
    ...new Set(
      out
        .split('\0')
        .map((m) => m.trim())
        .filter(Boolean),
    ),
  ];
  res.json({ messages });
});

// --- コミットメッセージ履歴 (再利用候補) ---

/**
 * 直近のコミットメッセージ一覧 (新しい順・重複なし・最大 20 件)。
 * repo を指定するとそのリポジトリの履歴のみ、省略すると全リポジトリ分を返す。
 */
gitRouter.get('/commit-messages', (req, res) => {
  const repo = typeof req.query.repo === 'string' && req.query.repo ? req.query.repo : undefined;
  res.json({ messages: listCommitMessages(20, repo) });
});

/** コミット成功時にメッセージを記録する (同一リポジトリ内の重複は最新日時へ更新) */
gitRouter.post('/commit-messages', (req, res) => {
  const { message, repo } = (req.body ?? {}) as { message?: unknown; repo?: unknown };
  if (typeof message !== 'string') badRequest('message is required');
  addCommitMessage(message, typeof repo === 'string' ? repo : '');
  res.json({ ok: true });
});

/**
 * 除外パターンを .git/info/exclude に追加する (.gitignore と違いコミットされない)。
 * 既に同じ行があれば何もせず added:false を返す。
 * リンクされた作業ツリーでも info/exclude は共通ディレクトリ側にあるので --git-common-dir を使う。
 */
gitRouter.post('/exclude', async (req, res) => {
  const { repo, pattern } = (req.body ?? {}) as { repo?: unknown; pattern?: unknown };
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  if (typeof pattern !== 'string' || pattern.trim().length === 0) badRequest('pattern is required');
  const line = pattern.trim();
  const commonDir = (await git(repo).raw(['rev-parse', '--git-common-dir'])).trim();
  const gitDir = path.isAbsolute(commonDir) ? commonDir : path.resolve(repo, commonDir);
  const file = path.join(gitDir, 'info', 'exclude');
  await fs.mkdir(path.dirname(file), { recursive: true });
  const current = await fs.readFile(file, 'utf8').catch(() => '');
  if (current.split('\n').some((l) => l.replace(/\r$/, '').trim() === line)) {
    res.json({ ok: true, added: false });
    return;
  }
  const eol = current.includes('\r\n') ? '\r\n' : '\n';
  const prefix = current.length > 0 && !/\n$/.test(current) ? eol : ''; // 最終行に改行が無ければ足す
  await fs.appendFile(file, `${prefix}${line}${eol}`, 'utf8');
  res.json({ ok: true, added: true });
});

gitRouter.post('/push', async (req, res) => {
  const g = git(req.body.repo);
  const result = await g.push();
  res.json({ ok: true, result });
});

gitRouter.post('/pull', async (req, res) => {
  const g = git(req.body.repo);
  const result = await g.pull();
  res.json({ ok: true, result });
});

gitRouter.post('/fetch', async (req, res) => {
  const g = git(req.body.repo);
  await g.fetch();
  res.json({ ok: true });
});

/**
 * 既定ブランチの推定 (origin/HEAD → init.defaultBranch → main/master → 現在のブランチ)。
 * 一括削除の「マージ済み」判定の基準に使う。
 * originHead は `git symbolic-ref --short refs/remotes/origin/HEAD` の出力、
 * configured は `git config --get init.defaultBranch` の出力。
 * これらのコマンドは、呼び出し側でほかの git コマンドと並列に実行する
 */
function resolveDefaultBranch(
  originHead: string,
  configured: string,
  localNames: Set<string>,
  current: string,
): string | null {
  const fromRemote = originHead.trim().replace(/^[^/]+\//, '');
  if (fromRemote && localNames.has(fromRemote)) return fromRemote;
  const conf = configured.trim();
  if (conf && localNames.has(conf)) return conf;
  for (const name of ['main', 'master']) if (localNames.has(name)) return name;
  return localNames.has(current) ? current : null;
}

/**
 * %(upstream:track,nobracket) の出力 ("ahead 2, behind 3" / "ahead 2" / "behind 3" / "gone" / "") から、
 * 追跡先より進んでいるコミット数 (ahead) と遅れているコミット数 (behind) を得る。
 * 追跡先が消えた (gone) 場合は null、空文字列 (追跡先と一致) の場合は両方とも 0 とする。
 * 追跡先が未設定のブランチについては、呼び出し側でこの関数を呼ばない
 */
function parseUpstreamTrack(track: string): { ahead: number; behind: number } | null {
  const t = track.trim();
  if (t === 'gone') return null;
  const ahead = Number(/ahead (\d+)/.exec(t)?.[1] ?? 0);
  const behind = Number(/behind (\d+)/.exec(t)?.[1] ?? 0);
  return { ahead, behind };
}

/** 既定ブランチにマージ済みのローカルブランチ名 (既定ブランチ自身は含めない) */
async function mergedBranchNames(g: SimpleGit, defaultBranch: string | null): Promise<Set<string>> {
  if (!defaultBranch) return new Set();
  const out = await g
    .raw(['branch', '--merged', defaultBranch, '--format=%(refname:short)'])
    .catch(() => '');
  const names = out
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && l !== defaultBranch);
  return new Set(names);
}

gitRouter.get('/branches', async (req, res) => {
  const g = git(req.query.repo);
  // Windows では git プロセスの起動 1 回ごとに数十〜数百 ms かかるため、互いに依存しない git コマンドはまとめて並列に実行する
  // 追跡先は短縮名 (origin/main) だけでなくリモート名と向こう側のフル ref も返す。
  // 同期機能が `git fetch <remote> <remoteRef>:refs/heads/<local>` を組み立てるのに使う
  // (短縮名だけでは origin/feature/x のどこまでがリモート名か判別できないため)
  // %(worktreepath) はそのブランチをチェックアウトしているワークツリーのパス (どこにも無ければ空)
  // %(upstream:track,nobracket) を使うと、ブランチごとに git rev-list を実行せずに、
  // 追跡先より進んでいるコミット数と遅れているコミット数を取得できる
  const [b, upstreamRaw, originHead, configuredDefault, worktreeList] = await Promise.all([
    g.branch(),
    g.raw([
      'for-each-ref',
      '--format=%(refname:short)%00%(upstream:short)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(worktreepath)%00%(upstream:track,nobracket)',
      'refs/heads',
    ]),
    g.raw(['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).catch(() => ''),
    g.raw(['config', '--get', 'init.defaultBranch']).catch(() => ''),
    g.raw(['worktree', 'list', '--porcelain']).catch(() => ''),
  ]);
  const branches = Object.values(b.branches);
  const localNames = new Set(branches.filter((br) => !br.name.startsWith('remotes/')).map((br) => br.name));
  const defaultBranch = resolveDefaultBranch(originHead, configuredDefault, localNames, b.current);
  const merged = await mergedBranchNames(g, defaultBranch);
  const upstreamByBranch = new Map<string, { upstream: string; upstreamRemote: string; upstreamRef: string }>();
  const worktreeByBranch = new Map<string, string>();
  const counts = new Map<string, { ahead: number; behind: number }>();
  for (const line of upstreamRaw.split('\n')) {
    const [name, upstream, upstreamRemote, upstreamRef, worktreePath, track] = line.split('\0');
    if (name && worktreePath) worktreeByBranch.set(name, norm(worktreePath.trim()));
    if (name && upstream) {
      upstreamByBranch.set(name, {
        upstream,
        upstreamRemote: upstreamRemote ?? '',
        upstreamRef: upstreamRef ?? '',
      });
      const c = parseUpstreamTrack(track ?? '');
      if (c) counts.set(name, c);
    }
  }
  // メインのワークツリー (一覧の先頭) は git worktree remove で消せないので、クライアントで削除を無効にする
  const mainWorktreeMatch = worktreeByBranch.size > 0 ? /^worktree (.+)$/m.exec(worktreeList) : null;
  const mainWorktree = mainWorktreeMatch ? norm(mainWorktreeMatch[1].trim()) : null;
  res.json({
    current: b.current,
    defaultBranch,
    branches: branches.map((branch) => {
      // 他のワークツリーでチェックアウト中なら、そのパス (切替・削除・refspec 付き fetch を git が拒否する)
      const worktree = branch.current ? undefined : worktreeByBranch.get(branch.name);
      return {
        ...branch,
        ...counts.get(branch.name),
        ...upstreamByBranch.get(branch.name),
        ...(merged.has(branch.name) ? { merged: true } : {}),
        ...(worktree ? { worktree } : {}),
        ...(worktree && worktree === mainWorktree ? { worktreeMain: true } : {}),
      };
    }),
  });
});

gitRouter.post('/branch', async (req, res) => {
  const g = git(req.body.repo);
  const { action, name } = req.body as { action: 'create' | 'checkout' | 'delete'; name: string };
  if (action === 'create') await g.checkoutLocalBranch(name);
  else if (action === 'checkout') await g.checkout(name);
  else if (action === 'delete') await g.deleteLocalBranch(name, false);
  res.json({ ok: true });
});

gitRouter.post('/merge', async (req, res) => {
  const g = git(req.body.repo);
  const result = await g.merge([req.body.branch as string]);
  res.json({ ok: true, result });
});

// --- 競合解消 (§2) ---

gitRouter.get('/merge-state', async (req, res) => {
  const g = git(req.query.repo);
  res.json(await getMergeState(g));
});

/**
 * git が用意した次回コミットのメッセージ ($GIT_DIR/MERGE_MSG) を返す。
 * cherry-pick --no-commit の後などに、コミット入力欄へ流し込むために使う。
 */
gitRouter.get('/merge-msg', async (req, res) => {
  const g = git(req.query.repo);
  const gitDir = (await g.revparse(['--absolute-git-dir'])).trim();
  const message = await fs.readFile(path.join(gitDir, 'MERGE_MSG'), 'utf8').catch(() => '');
  res.json({ message: message.replace(/\s+$/, '') });
});

gitRouter.get('/conflicts', async (req, res) => {
  const repo = req.query.repo as string;
  const g = git(repo);
  const dir = typeof req.query.dir === 'string' && req.query.dir.length > 0 ? relPath(req.query.dir) : '';
  const out = await g.raw(['ls-files', '-u']).catch(() => '');
  // 行形式: "<mode> <sha> <stage>\t<path>"
  const stageMap = new Map<string, Set<number>>();
  for (const line of out.split('\n')) {
    const m = line.match(/^\d+ [0-9a-f]+ ([123])\t(.+)$/);
    if (!m) continue;
    const p = norm(unquotePath(m[2]));
    if (dir && p !== dir && !p.startsWith(`${dir}/`)) continue;
    if (!stageMap.has(p)) stageMap.set(p, new Set());
    stageMap.get(p)!.add(Number(m[1]));
  }
  const files = await Promise.all(
    [...stageMap.entries()].map(async ([p, stages]) => ({
      path: p,
      kind: conflictKind(stages),
      binary: await isWorkingBinary(repo, p),
    })),
  );
  res.json({ files });
});

gitRouter.get('/conflict/versions', async (req, res) => {
  const repo = req.query.repo as string;
  const g = git(repo);
  const rel = relPath(req.query.path);
  const show = (stage: number) => g.show([`:${stage}:${rel}`]).catch(() => null);
  const [base, ours, theirs] = await Promise.all([show(1), show(2), show(3)]);
  const working = await fs.readFile(path.join(repo, rel), 'utf8').catch(() => null);
  const hasNul = (s: string | null) => s !== null && s.includes(String.fromCharCode(0));
  const stages = new Set<number>();
  if (base !== null) stages.add(1);
  if (ours !== null) stages.add(2);
  if (theirs !== null) stages.add(3);
  res.json({
    path: rel,
    base,
    ours,
    theirs,
    working,
    kind: conflictKind(stages),
    binary: hasNul(base) || hasNul(ours) || hasNul(theirs) || hasNul(working),
  });
});

/**
 * 競合の「自分 (ours)」「相手 (theirs)」が具体的にどのブランチ・コミットかを返す。
 * - merge: 自分 = 現在のブランチ / 相手 = MERGE_MSG に記録された取り込み元 (無ければ MERGE_HEAD から推定)
 * - rebase: 自分 = リベース先 (onto) / 相手 = リベース中のブランチの、いま適用しているコミット (REBASE_HEAD)
 * - cherry-pick: 自分 = 現在のブランチ / 相手 = CHERRY_PICK_HEAD
 * - 進行中フラグが残らない競合 (stash 復元など) は、クライアントが theirs に参照を渡せる
 */
gitRouter.get('/conflict/sides', async (req, res) => {
  const g = git(req.query.repo);
  const gitDir = (await g.revparse(['--absolute-git-dir'])).trim();
  const readGitFile = (name: string) =>
    fs.readFile(path.join(gitDir, name), 'utf8').then((s) => s.trim(), () => '');
  const resolveRef = (ref: string) =>
    g.revparse(['--verify', '--quiet', `${ref}^{commit}`]).then((h) => h.trim() || null, () => null);
  const subjectOf = (hash: string) =>
    g.raw(['log', '-1', '--format=%s', hash]).then((s) => s.trim() || null, () => null);
  /** コミットを指すブランチ名 (ローカル優先 → リモート → name-rev の相対表記) */
  const describe = async (hash: string): Promise<string | null> => {
    const out = await g
      .raw(['for-each-ref', `--points-at=${hash}`, '--format=%(refname)', 'refs/heads', 'refs/remotes'])
      .catch(() => '');
    const refs = out.split('\n').map((l) => l.trim()).filter((l) => l && !l.endsWith('/HEAD'));
    const local = refs.find((r) => r.startsWith('refs/heads/'));
    if (local) return local.slice('refs/heads/'.length);
    if (refs[0]) return refs[0].slice('refs/remotes/'.length);
    const rev = await g
      .raw(['name-rev', '--name-only', '--no-undefined', '--exclude=refs/stash', hash])
      .then((s) => s.trim(), () => '');
    return rev.replace(/^remotes\//, '') || null;
  };
  const side = async (hash: string | null, name: string | null, note: string | null = null) => ({
    name: name ?? (hash ? await describe(hash) : null),
    hash,
    subject: hash ? await subjectOf(hash) : null,
    note,
  });
  // 現在のブランチ (detached なら null)
  const current = await g.raw(['symbolic-ref', '--short', '-q', 'HEAD']).then((s) => s.trim() || null, () => null);
  const headHash = await resolveRef('HEAD');
  const { inProgress } = await getMergeState(g);
  // オプションと解釈される値は受け付けない
  const theirsParam =
    typeof req.query.theirs === 'string' && !req.query.theirs.startsWith('-') ? req.query.theirs : '';

  if (inProgress === 'rebase') {
    const dir = existsSync(path.join(gitDir, 'rebase-merge')) ? 'rebase-merge' : 'rebase-apply';
    const headName = await readGitFile(`${dir}/head-name`);
    const ontoHash = (await readGitFile(`${dir}/onto`)) || null;
    const branch = headName.startsWith('refs/heads/') ? headName.slice('refs/heads/'.length) : null;
    const stopped = await resolveRef('REBASE_HEAD');
    res.json({
      operation: inProgress,
      ours: await side(ontoHash ?? headHash, null, 'リベース先'),
      theirs: await side(stopped, branch ?? '(detached HEAD)', 'リベース中のブランチ'),
    });
    return;
  }

  let theirs: Awaited<ReturnType<typeof side>> | null = null;
  if (inProgress === 'merge') {
    const mergeHead = await resolveRef('MERGE_HEAD');
    // 例: "Merge branch 'feature' into main" / "Merge remote-tracking branch 'origin/x'"
    //     "Merge branch 'main' of https://example.com/repo" (pull)
    const msg = (await readGitFile('MERGE_MSG')).split('\n')[0] ?? '';
    const m = msg.match(/^Merge (?:remote-tracking )?(?:branch|tag|commit) '([^']+)'(?: of (\S+))?/);
    theirs = await side(mergeHead, m ? (m[2] ? `${m[1]} (${m[2]})` : m[1]) : null);
  } else if (inProgress === 'cherry-pick') {
    theirs = await side(await resolveRef('CHERRY_PICK_HEAD'), null);
  } else if (theirsParam) {
    theirs = await side(await resolveRef(theirsParam), null);
  }
  res.json({
    operation: inProgress,
    ours: await side(headHash, current ?? '(detached HEAD)'),
    theirs,
  });
});

/**
 * 競合ファイルのログを左右 (自分 = HEAD / 相手 = MERGE_HEAD 等) で比較するためのログ。
 * 相手側の参照は進行中の操作から自動判定する。進行中フラグが残らない競合 (stash 復元など) は
 * クライアントが theirs に参照 (stash のハッシュ等) を渡せる。
 * 各コミットには、分岐点 (merge-base) 以降にその側だけで入ったものかどうか (unique) を付ける。
 */
gitRouter.get('/conflict/log', async (req, res) => {
  const g = git(req.query.repo);
  const rel = relPath(req.query.path);
  const limit = Math.min(Number(req.query.limit) || 100, 500);
  const gitDir = (await g.revparse(['--absolute-git-dir'])).trim();
  const resolveRef = (ref: string) =>
    g.revparse(['--verify', '--quiet', `${ref}^{commit}`]).then((h) => h.trim() || null, () => null);

  let theirsRef: string | null = null;
  const theirsParam = typeof req.query.theirs === 'string' ? req.query.theirs : '';
  if (theirsParam) theirsRef = theirsParam;
  else {
    // rebase 中に競合で止まっているコミットは REBASE_HEAD
    for (const name of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REBASE_HEAD']) {
      if (existsSync(path.join(gitDir, name))) {
        theirsRef = name;
        break;
      }
    }
  }
  const oursHash = await resolveRef('HEAD');
  const theirsHash = theirsRef ? await resolveRef(theirsRef) : null;
  const base =
    oursHash && theirsHash
      ? (await g.raw(['merge-base', oursHash, theirsHash]).catch(() => '')).trim() || null
      : null;

  const fmt = '--pretty=format:%H%x1f%P%x1f%an%x1f%aI%x1f%D%x1f%s%x1e';
  const sideLog = async (hash: string) => {
    const [out, uniqueOut] = await Promise.all([
      g.raw(['log', `--max-count=${limit}`, fmt, hash, '--', rel]).catch(() => ''),
      // 分岐点以降にこの側だけで入ったコミット
      base
        ? g.raw(['log', '--format=%H', `--max-count=${limit}`, `${base}..${hash}`, '--', rel]).catch(() => '')
        : Promise.resolve(''),
    ]);
    const unique = new Set(uniqueOut.split('\n').map((l) => l.trim()).filter(Boolean));
    return out
      .split('\x1e')
      .map((rec) => rec.replace(/^\s+/, ''))
      .filter((rec) => rec.length > 0)
      .map((rec) => {
        const [h, parents, author, date, refs, subject] = rec.split('\x1f');
        return {
          hash: h,
          parents: parents ? parents.split(' ').filter(Boolean) : [],
          author,
          date,
          refs: refs ? refs.split(', ').filter(Boolean) : [],
          subject: subject ?? '',
          // merge-base が取れない (無関係な履歴) 場合は全て固有扱い
          unique: base ? unique.has(h) : true,
        };
      });
  };

  const [ours, theirs] = await Promise.all([
    oursHash ? sideLog(oursHash) : Promise.resolve([]),
    theirsHash ? sideLog(theirsHash) : Promise.resolve(null),
  ]);
  res.json({
    path: rel,
    base,
    ours: { ref: 'HEAD', hash: oursHash, commits: ours },
    theirs: theirsHash && theirs ? { ref: theirsRef, hash: theirsHash, commits: theirs } : null,
  });
});

/** 統合結果を保存して git add (解決としてマーク, §2.6) */
gitRouter.post('/conflict/resolve', async (req, res) => {
  const repo = req.body.repo as string;
  const g = git(repo);
  const rel = relPath(req.body.path);
  const content = req.body.content;
  if (typeof content !== 'string') badRequest('content is required');
  await fs.writeFile(path.join(repo, rel), content, 'utf8');
  await g.add([rel]);
  res.json({ ok: true });
});

/** 片側採用 (ours/theirs)。採用側が削除している場合は git rm (§2.7 delete/modify) */
gitRouter.post('/conflict/take', async (req, res) => {
  const g = git(req.body.repo);
  const side = req.body.side as 'ours' | 'theirs';
  if (side !== 'ours' && side !== 'theirs') badRequest('side must be ours|theirs');
  const paths = (req.body.paths as string[]).map(relPath);
  for (const p of paths) {
    try {
      await g.raw(['checkout', side === 'ours' ? '--ours' : '--theirs', '--', p]);
      await g.add([p]);
    } catch {
      await g.raw(['rm', '-f', '--', p]);
    }
  }
  res.json({ ok: true });
});

const execFileAsync = promisify(execFile);

/** ssh の引数として安全に使える鍵パスか (クォート/改行等を含まないこと) */
function safeKeyPath(p: string): boolean {
  return p.length > 0 && !/["'\r\n]/.test(p);
}

/**
 * 認証設定の保存キー。ワークツリーではメインのワークツリーのルートにそろえ、同じリポジトリの
 * ワークツリー同士で設定を共有する (パスごとに保存すると、ワークツリーでは鍵が使われない)。
 * ワークツリーの .git はファイル (gitdir: <共通の .git>/worktrees/<名前>) で、その中の commondir が
 * 共通の git ディレクトリを指す。サブモジュール (commondir が無い) やワークツリーでなければ repo のまま
 */
function authRepoKey(repo: string): string {
  try {
    const dotGit = path.join(repo, '.git');
    if (!statSync(dotGit).isFile()) return repo;
    const m = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m);
    if (!m) return repo;
    const gitDir = path.resolve(repo, m[1]);
    const commonDir = path.resolve(gitDir, readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
    // ベアリポジトリのワークツリーは共通の git ディレクトリそのものをキーにする
    return norm(path.basename(commonDir) === '.git' ? path.dirname(commonDir) : commonDir);
  } catch {
    return repo;
  }
}

function repoAuth(repo: string): GitAuth {
  return getGitAuth(authRepoKey(repo));
}

/**
 * git を非対話で実行するための環境変数。
 * 認証が必要になった場合、プロンプトで待ち続けずその場で失敗させる (ロックアウト防止)。
 * - GIT_TERMINAL_PROMPT=0 : ターミナルでのユーザー名/パスワード入力を無効化
 * - GIT_ASKPASS/SSH_ASKPASS : GUI のパスワード入力ダイアログを起動させない
 * - GIT_SSH_COMMAND : SSH の対話 (パスフレーズ/ホスト鍵確認) を禁止し、接続もタイムアウトさせる
 *
 * repo を渡すと、そのリポジトリに設定された SSH 鍵を使う (A 案: 鍵のパスのみ保存)。
 * interactive=true では GCM のサインイン画面 (GUI) だけを許可する。
 * ターミナル入力は引き続き無効なので、GCM を使わない構成では従来どおりその場で失敗する。
 */
export function gitEnv(repo?: string, interactive = false): NodeJS.ProcessEnv {
  const base = 'ssh -o BatchMode=yes -o StrictHostKeyChecking=accept-new -o ConnectTimeout=15';
  let sshCommand = process.env.GIT_SSH_COMMAND ?? base;
  if (repo) {
    const { sshKey } = repoAuth(repo);
    // 指定鍵のみを使う (IdentitiesOnly=yes)。パスフレーズ付き鍵は ssh-agent 経由で解錠される
    if (safeKeyPath(sshKey)) sshCommand = `${base} -o IdentitiesOnly=yes -i "${sshKey}"`;
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_EDITOR: 'true',
    GIT_PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    SSH_ASKPASS_REQUIRE: 'never',
    GCM_INTERACTIVE: 'never', // Git Credential Manager の GUI を抑止 (保存済み資格情報は使える)
    GIT_SSH_COMMAND: sshCommand,
  };
  if (interactive) delete env.GCM_INTERACTIVE;
  return env;
}

/**
 * 認証プロンプトを出さない git 設定 (サブコマンドの前に置く)。
 * repo に資格情報ヘルパーが設定されていれば HTTPS 認証にそれを使う。
 * 出力にパスが含まれるコマンドもあるため core.quotepath=false も併せて渡す。
 * interactive=true では credential.interactive=false を外し、GCM のサインイン画面を許可する。
 */
function noninteractiveArgs(repo?: string, interactive = false): string[] {
  const args = [...QUOTE_PATH_ARGS, '-c', 'core.askPass='];
  if (!interactive) args.push('-c', 'credential.interactive=false');
  if (repo) {
    const { credentialHelper } = repoAuth(repo);
    // ヘルパー名に改行等が混じらないよう検証 (-c の値として渡す)
    if (credentialHelper && !/[\r\n]/.test(credentialHelper)) {
      args.push('-c', `credential.helper=${credentialHelper}`);
    }
  }
  return args;
}

/**
 * HTTPS の資格情報が無い / 拒否されたことを示す出力か。
 * GCM のサインイン画面を出して再試行すれば通る可能性があるものに限る。
 * (Authentication failed では git が保存済みの資格情報を破棄するので、再試行時に入力を求められる)
 */
function needsSignIn(output: string): boolean {
  return /could not read (Username|Password)|terminal prompts disabled|Cannot prompt because user interactivity has been disabled|unable to get password from user|Authentication failed for 'https?:/i.test(
    output,
  );
}

/** 出力から認証エラーを検出し、ユーザー向けの補足メッセージを返す */
function authHint(output: string): string | null {
  const re =
    /could not read (Username|Password)|terminal prompts disabled|Cannot prompt because user interactivity has been disabled|unable to get password from user|Authentication failed|Permission denied \(publickey|Host key verification failed|Repository not found|no such identity|sign_and_send_pubkey/i;
  if (!re.test(output)) return null;
  return (
    '(リモートの認証に失敗したため中断しました。' +
    'HTTPS は資格情報マネージャー、SSH は鍵/ssh-agent の設定を確認してください)'
  );
}

/** /exec で許可する git サブコマンド (読み書き系の操作コマンドのみ) */
const EXEC_ALLOWED = new Set([
  'push', 'pull', 'fetch', 'merge', 'commit', 'checkout', 'switch', 'branch',
  'tag', 'stash', 'cherry-pick', 'reset', 'rebase', 'revert', 'restore', 'clean', 'add',
  'worktree',
]);

/** worktree はサブコマンドを絞る (作成や移動はこのツールの機能に無いため、削除だけ許可する) */
const EXEC_ALLOWED_WORKTREE = new Set(['remove']);

/** サインインして再試行するときの待ち時間 (ブラウザでの認証やトークンの入力を待つ) */
const SIGN_IN_TIMEOUT_MS = 300_000;

/** クローンの待ち時間 (大きなリポジトリやサインインの操作を含む) */
const CLONE_TIMEOUT_MS = 600_000;

/**
 * タイムアウトした git を終了させる。
 * サインイン中 (GCM の画面を許可して実行中) は画面が残らないよう、子プロセスごと終了させる
 */
function killGit(child: ChildProcess, signIn: boolean): void {
  if (signIn && process.platform === 'win32' && child.pid) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {});
  } else {
    child.kill();
  }
}

/**
 * Git コマンド実行 (実行コマンドと出力をそのまま返す)。
 * 成否はダイアログでユーザーに確認させるため、非 0 終了でも HTTP 200 で
 * { ok:false, output } を返す。
 * HTTPS の認証で失敗した場合は needsSignIn:true を返す。ユーザーが再試行を選ぶと
 * interactive:true で呼ばれ、GCM のサインイン画面 (ブラウザ / コード / トークン) を許可して実行する。
 */
gitRouter.post('/exec', (req, res) => {
  const { repo, args, interactive } = req.body as { repo?: unknown; args?: unknown; interactive?: unknown };
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  if (
    !Array.isArray(args) ||
    args.length === 0 ||
    !args.every((a): a is string => typeof a === 'string' && !a.includes(String.fromCharCode(0)))
  ) {
    badRequest('args (string[]) is required');
  }
  if (!EXEC_ALLOWED.has(args[0])) badRequest(`git ${String(args[0])} は許可されていません`);
  if (args[0] === 'worktree' && !EXEC_ALLOWED_WORKTREE.has(args[1] ?? '')) {
    badRequest(`git worktree${args[1] ? ` ${args[1]}` : ''} は許可されていません`);
  }

  const signIn = interactive === true;
  const command = `git ${args.join(' ')}`;
  // 引数配列で spawn (シェル補間なし)。認証プロンプトで固まらないよう対話は無効化
  // (サインインの再試行時のみ GCM の画面を許可する)
  const child = spawn('git', [...noninteractiveArgs(repo, signIn), ...args], {
    cwd: repo,
    windowsHide: true,
    env: gitEnv(repo, signIn),
  });
  // GCM の画面はこのサーバから開くため、そのままだと前面に出ずタスクバーで点滅するだけになる
  if (signIn) focusProcessWindow('git-credential-manager', SIGN_IN_TIMEOUT_MS / 1000, child.pid);
  let output = '';
  const cap = (c: Buffer) => {
    output += c.toString('utf8');
    if (output.length > 200_000) output = output.slice(-200_000);
  };
  child.stdout.on('data', cap);
  child.stderr.on('data', cap);

  let sent = false;
  const reply = (ok: boolean, code: number, extra?: string) => {
    if (sent) return;
    sent = true;
    clearTimeout(timer);
    const hint = ok ? null : authHint(output);
    const tail = [extra, hint].filter(Boolean).join('\n');
    res.json({
      ok,
      code,
      command,
      output: tail ? `${output}${output ? '\n' : ''}${tail}` : output,
      needsSignIn: !ok && needsSignIn(output),
    });
  };
  // サインイン中はユーザーの操作を待つので長めに取る
  const timer = setTimeout(
    () => {
      killGit(child, signIn);
      reply(false, -1, '(タイムアウトのため中断しました)');
    },
    signIn ? SIGN_IN_TIMEOUT_MS : 120_000,
  );
  child.on('error', (err) => reply(false, -1, err.message));
  child.on('close', (code) => reply(code === 0, code ?? -1));
});

// --- リポジトリ単位の認証設定 (A 案: 鍵ファイルのパス等の「参照」のみ保存し、秘密情報は持たない) ---

/** ~/.ssh 配下の秘密鍵候補を列挙する (.pub / known_hosts / config 等は除外) */
async function listSshKeys(): Promise<string[]> {
  const dir = path.join(os.homedir(), '.ssh');
  const skip = new Set(['known_hosts', 'known_hosts.old', 'config', 'authorized_keys', 'agent.env']);
  try {
    const names = await fs.readdir(dir);
    const keys: string[] = [];
    for (const n of names) {
      if (n.endsWith('.pub') || skip.has(n)) continue;
      const p = path.join(dir, n);
      try {
        const st = await fs.stat(p);
        if (!st.isFile()) continue;
        // 秘密鍵ヘッダを持つファイルのみを候補にする
        const head = (await fs.readFile(p, 'utf-8').catch(() => '')).slice(0, 200);
        if (/-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(head)) keys.push(norm(p));
      } catch {
        /* 読めないファイルは無視 */
      }
    }
    return keys;
  } catch {
    return [];
  }
}

/** 認証設定 + 選択肢 (SSH 鍵候補・リモート URL) を返す */
gitRouter.get('/auth', async (req, res) => {
  const repo = req.query.repo;
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  const g = git(repo);
  const remotes = await g.getRemotes(true).catch(() => []);
  const key = authRepoKey(repo);
  res.json({
    auth: getGitAuth(key),
    // ワークツリーなら、設定を共有するメインのワークツリー (ダイアログでの案内用)
    sharedWith: key !== repo ? key : null,
    sshKeys: await listSshKeys(),
    remotes: remotes.map((r) => ({ name: r.name, url: r.refs.fetch || r.refs.push })),
  });
});

/** 認証設定の保存。鍵は実在する読み取り可能なファイルのみ受け付ける */
gitRouter.post('/auth', async (req, res) => {
  const { repo, sshKey, credentialHelper } = (req.body ?? {}) as Record<string, unknown>;
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  const key = typeof sshKey === 'string' ? sshKey.trim() : '';
  const helper = typeof credentialHelper === 'string' ? credentialHelper.trim() : '';
  if (key) {
    if (!safeKeyPath(key)) badRequest('鍵のパスに使用できない文字が含まれています');
    const st = await fs.stat(key).catch(() => null);
    if (!st?.isFile()) badRequest('鍵ファイルが見つかりません');
  }
  if (/[\r\n]/.test(helper)) badRequest('資格情報ヘルパー名が不正です');
  setGitAuth(authRepoKey(repo), { sshKey: key, credentialHelper: helper });
  res.json({ ok: true, auth: repoAuth(repo) });
});

/** 接続テスト: 設定した認証で ls-remote を実行し、成否と出力を返す */
gitRouter.post('/auth/test', (req, res) => {
  const { repo, remote } = (req.body ?? {}) as Record<string, unknown>;
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  const name = typeof remote === 'string' && remote.length > 0 ? remote : 'origin';
  if (/[\r\n]/.test(name)) badRequest('remote が不正です');
  const args = [...noninteractiveArgs(repo), 'ls-remote', '--heads', name];
  const child = spawn('git', args, { cwd: repo, windowsHide: true, env: gitEnv(repo) });
  let output = '';
  const cap = (c: Buffer) => {
    output += c.toString('utf8');
    if (output.length > 20_000) output = output.slice(-20_000);
  };
  child.stdout.on('data', cap);
  child.stderr.on('data', cap);
  let sent = false;
  const reply = (ok: boolean, extra?: string) => {
    if (sent) return;
    sent = true;
    clearTimeout(timer);
    const hint = ok ? null : authHint(output);
    const tail = [extra, hint].filter(Boolean).join('\n');
    res.json({
      ok,
      command: `git ls-remote --heads ${name}`,
      output: tail ? `${output}${output ? '\n' : ''}${tail}` : output,
    });
  };
  const timer = setTimeout(() => {
    child.kill();
    reply(false, '(タイムアウトのため中断しました)');
  }, 30_000);
  child.on('error', (err) => reply(false, err.message));
  child.on('close', (code) => reply(code === 0));
});

// --- リモートの設定 (同期ダイアログの「リモート」タブ) ---

/**
 * リモート名として受け付けるか。
 * git の参照名の規則より狭めに取り、オプションと誤認される先頭 "-" や ".." / 末尾 ".lock" は弾く
 */
function validRemoteName(name: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._\-/]*$/.test(name) &&
    !name.includes('..') &&
    !name.includes('//') &&
    !name.endsWith('/') &&
    !name.endsWith('.') &&
    !name.endsWith('.lock')
  );
}

/** URL (またはローカルパス) として受け付けるか。改行や先頭 "-" (オプション扱い) は弾く */
function validRemoteUrl(url: string): boolean {
  return url.length > 0 && !url.startsWith('-') && !/[\0\r\n]/.test(url);
}

/** リモート一覧。push 用 URL を別に設定していなければ pushUrl は fetchUrl と同じ */
gitRouter.get('/remotes', async (req, res) => {
  const remotes = await git(req.query.repo).getRemotes(true);
  res.json({
    remotes: remotes.map((r) => ({
      name: r.name,
      fetchUrl: r.refs.fetch,
      pushUrl: r.refs.push || r.refs.fetch,
    })),
  });
});

/**
 * リモートの追加 / 変更 / 削除。
 * - add:    git remote add <name> <url> (+ push URL が別なら set-url --push)
 * - update: 名前が変わっていれば rename してから URL を設定し直す
 *           (rename は追跡ブランチと各ブランチの upstream 設定も書き換える)
 * - remove: git remote remove <name> (追跡ブランチと upstream 設定も消える)
 * push URL を空にすると remote.<name>.pushurl を消し、fetch と同じ URL に戻す
 */
gitRouter.post('/remote', async (req, res) => {
  const { repo, action, name, newName, url, pushUrl } = (req.body ?? {}) as Record<string, unknown>;
  const g = git(repo);
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const cur = str(name);
  if (!validRemoteName(cur)) badRequest('リモート名が不正です');

  const existing = await g.getRemotes(true);
  const find = (n: string) => existing.find((r) => r.name === n);

  if (action === 'remove') {
    if (!find(cur)) badRequest(`リモート ${cur} がありません`);
    await g.raw(['remote', 'remove', cur]);
    res.json({ ok: true });
    return;
  }

  if (action !== 'add' && action !== 'update') badRequest('action が不正です');
  const fetchUrl = str(url);
  const push = str(pushUrl);
  if (!validRemoteUrl(fetchUrl)) badRequest('URL が不正です');
  if (push && !validRemoteUrl(push)) badRequest('Push URL が不正です');

  /**
   * push URL を設定し直す (空欄 / fetch と同じなら専用の設定を消すだけ)。
   * 複数の pushurl があると set-url --push が対象を決められないので、いったん全部消してから入れる
   */
  const applyPushUrl = async (target: string, hadPushUrl: boolean) => {
    if (hadPushUrl) await g.raw(['config', '--unset-all', `remote.${target}.pushurl`]);
    if (push && push !== fetchUrl) await g.raw(['remote', 'set-url', '--push', target, push]);
  };

  if (action === 'add') {
    if (find(cur)) badRequest(`リモート ${cur} は既にあります`);
    await g.raw(['remote', 'add', cur, fetchUrl]);
    await applyPushUrl(cur, false);
    res.json({ ok: true });
    return;
  }

  const before = find(cur);
  if (!before) badRequest(`リモート ${cur} がありません`);
  const next = str(newName) || cur;
  if (next !== cur) {
    if (!validRemoteName(next)) badRequest('新しいリモート名が不正です');
    if (find(next)) badRequest(`リモート ${next} は既にあります`);
    await g.raw(['remote', 'rename', cur, next]);
  }
  if (before.refs.fetch !== fetchUrl) await g.raw(['remote', 'set-url', next, fetchUrl]);
  // getRemotes は pushurl 未設定でも push に fetch の URL を入れて返すので、設定の有無は config で見る
  const hadPushUrl =
    (await g.raw(['config', '--get-all', `remote.${next}.pushurl`]).catch(() => '')).trim().length > 0;
  await applyPushUrl(next, hadPushUrl);
  res.json({ ok: true });
});

gitRouter.post('/merge/continue', async (req, res) => {
  const repo = req.body.repo as string;
  const g = git(repo);
  const { inProgress, conflicted } = await getMergeState(g);
  if (!inProgress) badRequest('merge/rebase/cherry-pick は進行中ではありません');
  if (conflicted.length > 0) badRequest(`未解決の競合が ${conflicted.length} 件あります`);
  // simple-git は GIT_EDITOR の指定を許さないため、続行系はネイティブ git を直接実行する
  const args =
    inProgress === 'merge'
      ? ['commit', '--no-edit']
      : inProgress === 'rebase'
        ? ['rebase', '--continue']
        : ['cherry-pick', '--continue'];
  await execFileAsync('git', args, {
    cwd: repo,
    env: { ...process.env, GIT_EDITOR: 'true' },
    windowsHide: true,
  });
  res.json({ ok: true });
});

gitRouter.post('/merge/abort', async (req, res) => {
  const g = git(req.body.repo);
  const { inProgress } = await getMergeState(g);
  if (!inProgress) badRequest('merge/rebase/cherry-pick は進行中ではありません');
  if (inProgress === 'merge') await g.raw(['merge', '--abort']);
  else if (inProgress === 'rebase') await g.raw(['rebase', '--abort']);
  else await g.raw(['cherry-pick', '--abort']);
  res.json({ ok: true });
});

// --- リベース (アプリ起点: バックアップ + DB セッションによる全画面ロック) ---

/** git を非対話で実行し、成否と出力 (stdout+stderr) を返す。エディタは起動させない */
async function runGitCapture(repo: string, args: string[]): Promise<{ ok: boolean; output: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', [...noninteractiveArgs(repo), ...args], {
      cwd: repo,
      env: gitEnv(repo),
      windowsHide: true,
      maxBuffer: DIFF_MAX_BUFFER,
    });
    return { ok: true, output: `${stdout ?? ''}${stderr ?? ''}`.trim() };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; message?: string };
    const out = `${err.stdout ?? ''}${err.stderr ?? ''}`.trim();
    return { ok: false, output: out || err.message || 'git の実行に失敗しました' };
  }
}

/** ローカルブランチが存在するか */
async function branchExists(repo: string, name: string): Promise<boolean> {
  return (await runGitCapture(repo, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`])).ok;
}

/**
 * 旧方式のリベース用バックアップの接頭辞 (backup/rebase/<ts>-<name>)。
 * 今はブランチタブの「バックアップ」と同じ名前パターンで作るが、既存のものもツールメニューで削除できるよう残す
 */
const LEGACY_REBASE_BACKUP_PREFIX = 'backup/rebase/';

/** 既存のローカルブランチと重ならない名前にする (同名があれば -2, -3 … を付ける) */
async function uniqueBranchName(repo: string, name: string): Promise<string> {
  if (!(await branchExists(repo, name))) return name;
  for (let n = 2; ; n++) {
    const candidate = `${name}-${n}`;
    if (!(await branchExists(repo, candidate))) return candidate;
  }
}

/**
 * バックアップブランチの判定。旧方式の接頭辞か、クライアントから渡された名前パターン
 * (設定の backupBranchPattern を日付込みで正規表現にしたもの) に一致するか
 */
function isBackupBranchName(name: string, pattern: unknown): boolean {
  if (name.startsWith(LEGACY_REBASE_BACKUP_PREFIX)) return true;
  if (typeof pattern !== 'string' || pattern.length === 0) return false;
  try {
    return new RegExp(pattern).test(name);
  } catch {
    return false;
  }
}

/** 成功時の後始末: セッションを消し、任意でバックアップを削除する */
async function finalizeRebaseSuccess(repo: string, session: RebaseSession): Promise<string[]> {
  // await を挟む前にセッションを消す (途中で /rebase/session を読まれても古いセッションを返さない)
  clearRebaseSession(repo);
  const notes: string[] = [];
  if (session.deleteBackupOnSuccess) {
    if (await branchExists(repo, session.backupBranch)) {
      const del = await runGitCapture(repo, ['branch', '-D', session.backupBranch]);
      if (del.ok) notes.push(`バックアップブランチ ${session.backupBranch} を削除しました`);
      else notes.push(`バックアップブランチの削除に失敗しました: ${del.output}`);
    }
  } else {
    notes.push(`バックアップブランチ: ${session.backupBranch}`);
  }
  return notes;
}

/** セッション + 現在の進行状態を返す (別タブ・リロードからの復元、ロック判定に使う) */
gitRouter.get('/rebase/session', async (req, res) => {
  const g = git(req.query.repo);
  const repo = String(req.query.repo);
  res.json({ session: getRebaseSession(repo), mergeState: await getMergeState(g) });
});

/**
 * リベース開始: バックアップ作成 → セッション記録 → git rebase <onto>。
 * バックアップ名はクライアントが設定の名前パターンから組み立てて渡す (同名があれば -2 などを付ける)
 */
gitRouter.post('/rebase/start', async (req, res) => {
  const { repo, onto, deleteBackupOnSuccess, backupBranch: requestedBackup } = (req.body ?? {}) as Record<
    string,
    unknown
  >;
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  if (typeof onto !== 'string' || onto.length === 0 || /[\r\n\0]/.test(onto)) badRequest('onto is required');
  if (typeof requestedBackup !== 'string' || requestedBackup.trim().length === 0 || /[\r\n\0]/.test(requestedBackup)) {
    badRequest('backupBranch is required');
  }
  if (getRebaseSession(repo)) badRequest('このリポジトリではリベースが既に進行中です');

  const g = git(repo);
  const { inProgress } = await getMergeState(g);
  if (inProgress) badRequest(`${inProgress} が進行中のためリベースを開始できません`);
  const st = await readOnlyStatus(g);
  if (!st.current) badRequest('現在のブランチを特定できません (detached HEAD)');
  // 追跡ファイルの変更/ステージがあると git rebase が拒否するため事前に案内する
  // (未追跡ファイル '??' はリベースを妨げないので除外する)
  const dirty = st.files.filter((f) => !(f.index === '?' && f.working_dir === '?'));
  if (dirty.length > 0) {
    badRequest('作業ツリーに未コミットの変更があります。コミットまたは退避してからリベースしてください');
  }

  const baseBranch = st.current;
  const backupBranch = await uniqueBranchName(repo, requestedBackup.trim());

  const backup = await runGitCapture(repo, ['branch', backupBranch, baseBranch]);
  if (!backup.ok) {
    res.json({ ok: false, phase: 'backup', output: backup.output });
    return;
  }

  const session: RebaseSession = {
    repo,
    onto,
    baseBranch,
    backupBranch,
    deleteBackupOnSuccess: deleteBackupOnSuccess === true,
    createdAt: new Date().toISOString(),
  };
  setRebaseSession(session);

  const result = await runGitCapture(repo, ['rebase', onto]);
  const mergeState = await getMergeState(g);

  // git:rebase の通知は後始末 (セッション削除) の後に送る。先に送ると、受け手の
  // /rebase/session 再取得が後始末中に割り込み、消える前のセッションでロックが復活する
  if (mergeState.inProgress) {
    // 競合等で一時停止 → セッションは保持し、競合解消 UI へ誘導する
    broadcastEvent('git:rebase', { repo });
    res.json({ ok: result.ok, phase: 'conflict', output: result.output, session, mergeState });
    return;
  }

  if (result.ok) {
    // 競合なく完走 (up-to-date 含む) → 成功として後始末
    const notes = await finalizeRebaseSuccess(repo, session);
    broadcastEvent('git:rebase', { repo });
    res.json({ ok: true, phase: 'done', output: result.output, notes, mergeState });
    return;
  }

  // 進行中でもなく失敗 (onto 不正等、リベースが始まらなかった) → 作ったバックアップを片付ける
  clearRebaseSession(repo);
  if (await branchExists(repo, backupBranch)) await runGitCapture(repo, ['branch', '-D', backupBranch]);
  broadcastEvent('git:rebase', { repo });
  res.json({ ok: false, phase: 'failed', output: result.output, mergeState });
});

/** リベース続行 (競合解消後): git rebase --continue */
gitRouter.post('/rebase/continue', async (req, res) => {
  const { repo } = (req.body ?? {}) as Record<string, unknown>;
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  const session = getRebaseSession(repo);
  if (!session) badRequest('リベースセッションがありません');

  const g = git(repo);
  const before = await getMergeState(g);
  if (!before.inProgress) {
    // git 側は既にリベース中でない (アプリ外で完了/中止された) → セッション終了で復帰させる
    res.json({ ok: false, phase: 'desynced', output: '', session, mergeState: before });
    return;
  }
  if (before.conflicted.length > 0) badRequest(`未解決の競合が ${before.conflicted.length} 件あります`);

  const result = await runGitCapture(repo, ['rebase', '--continue']);
  const mergeState = await getMergeState(g);

  // 通知は後始末の後 (/rebase/start と同じ理由)
  if (mergeState.inProgress) {
    broadcastEvent('git:rebase', { repo });
    res.json({ ok: result.ok, phase: 'conflict', output: result.output, session, mergeState });
    return;
  }
  if (result.ok) {
    const notes = await finalizeRebaseSuccess(repo, session);
    broadcastEvent('git:rebase', { repo });
    res.json({ ok: true, phase: 'done', output: result.output, notes, mergeState });
    return;
  }
  broadcastEvent('git:rebase', { repo });
  res.json({ ok: false, phase: 'conflict', output: result.output, session, mergeState });
});

/** リベース中止: 途中経過を wip バックアップへ退避 → abort → 元バックアップで厳密復元 → セッション終了 */
gitRouter.post('/rebase/abort', async (req, res) => {
  const { repo } = (req.body ?? {}) as Record<string, unknown>;
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  const session = getRebaseSession(repo);
  if (!session) badRequest('リベースセッションがありません');

  const g = git(repo);
  const warnings: string[] = [];
  let wipBranch: string | null = null;

  const { inProgress } = await getMergeState(g);
  if (inProgress) {
    // 途中経過 (適用済みコミット) を新しいバックアップへ退避 (ベストエフォート)
    // 元のバックアップ名に -wip を付ける (同じ名前パターンに収まり、ブランチタブでも並んで見える)
    wipBranch = await uniqueBranchName(repo, `${session.backupBranch}-wip`);
    const wip = await runGitCapture(repo, ['branch', wipBranch, 'HEAD']);
    if (!wip.ok) {
      wipBranch = null;
      warnings.push('途中経過の退避に失敗しました (続行して中止します)');
    }
    const abort = await runGitCapture(repo, ['rebase', '--abort']);
    if (!abort.ok) warnings.push(`rebase --abort に失敗しました: ${abort.output}`);
  }

  // 元のバックアップで厳密に復元 (ユーザーが削除済みならエラー扱いだがロックは解除する)
  if (await branchExists(repo, session.backupBranch)) {
    const reset = await runGitCapture(repo, ['reset', '--hard', session.backupBranch]);
    if (!reset.ok) warnings.push(`バックアップからの復元に失敗しました: ${reset.output}`);
  } else {
    warnings.push(
      `元のバックアップブランチ ${session.backupBranch} が見つかりません。復元をスキップしてリベースを終了します`,
    );
  }

  clearRebaseSession(repo);
  broadcastEvent('git:rebase', { repo });
  res.json({ ok: true, phase: 'aborted', warnings, wipBranch, mergeState: await getMergeState(g) });
});

/** セッションのみ終了しロック解除 (git 実状態とズレた場合の復帰用。バックアップは残す) */
gitRouter.post('/rebase/session/clear', async (req, res) => {
  const { repo } = (req.body ?? {}) as Record<string, unknown>;
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  clearRebaseSession(repo);
  broadcastEvent('git:rebase', { repo });
  res.json({ ok: true });
});

/**
 * バックアップブランチの一覧 (ツールメニューでの削除対象)。
 * pattern (正規表現) に一致するローカルブランチと、旧方式の backup/rebase/* を返す
 */
gitRouter.get('/rebase/backups', async (req, res) => {
  const repo = String(req.query.repo ?? '');
  if (!repo) badRequest('repo is required');
  const pattern = req.query.pattern;
  const out = await runGitCapture(repo, [
    'for-each-ref',
    '--sort=-committerdate',
    `--format=%(refname:short)%00%(objectname:short)%00%(committerdate:short)%00%(contents:subject)`,
    'refs/heads/',
  ]);
  const backups = out.ok
    ? out.output
        .split('\n')
        .map((line) => line.split('\0'))
        .filter((f) => f[0] && isBackupBranchName(f[0], pattern))
        .map(([name, hash, date, subject]) => ({ name, hash, date, subject: subject ?? '' }))
    : [];
  res.json({ backups });
});

/** バックアップブランチの削除 (一覧と同じ判定でバックアップとみなせるものだけ) */
gitRouter.post('/rebase/backups/delete', async (req, res) => {
  const { repo, name, pattern } = (req.body ?? {}) as Record<string, unknown>;
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  if (typeof name !== 'string' || !isBackupBranchName(name, pattern) || /[\r\n\0]/.test(name)) {
    badRequest('削除できるのはバックアップブランチのみです');
  }
  const del = await runGitCapture(repo, ['branch', '-D', name]);
  if (!del.ok) badRequest(del.output || 'ブランチの削除に失敗しました');
  res.json({ ok: true, output: del.output });
});

// --- グラフ上のコミット操作 (§5.5) ---

gitRouter.post('/checkout-commit', async (req, res) => {
  const g = git(req.body.repo);
  await g.checkout([req.body.hash as string]);
  res.json({ ok: true });
});

gitRouter.post('/reset', async (req, res) => {
  const g = git(req.body.repo);
  const mode = req.body.mode as string;
  if (!['soft', 'mixed', 'hard'].includes(mode)) badRequest('mode must be soft|mixed|hard');
  await g.raw(['reset', `--${mode}`, req.body.hash as string]);
  res.json({ ok: true });
});

/**
 * 「直前のコミットを取り消す」ダイアログ用: 現在のブランチと HEAD のコミット、戻り先 (第 1 親)、
 * HEAD を含むリモート追跡ブランチ (push 済みかの判定) を返す。
 * コミットが無ければ head:null、detached HEAD なら branch:null
 */
gitRouter.get('/undo-commit-info', async (req, res) => {
  const repo = req.query.repo;
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  const sym = await runGitCapture(repo, ['symbolic-ref', '-q', '--short', 'HEAD']);
  const branch = sym.ok && sym.output ? sym.output : null;
  const head = await runGitCapture(repo, [
    'log', '-1', '--date=iso', '--format=%H%x1f%h%x1f%P%x1f%an%x1f%ad%x1f%B', 'HEAD',
  ]);
  if (!head.ok || !head.output) {
    res.json({ branch, head: null, parent: null, remotes: [] });
    return;
  }
  const [hash, shortHash, parents, author, date, ...rest] = head.output.split('\x1f');
  const message = rest.join('\x1f').trim();
  const parentList = parents.split(' ').filter(Boolean);
  let parent: { hash: string; shortHash: string; subject: string } | null = null;
  if (parentList.length > 0) {
    const p = await runGitCapture(repo, ['log', '-1', '--format=%H%x1f%h%x1f%s', `${hash}^1`]);
    if (p.ok && p.output) {
      const [ph, psh, ...ps] = p.output.split('\x1f');
      parent = { hash: ph, shortHash: psh, subject: ps.join('\x1f') };
    }
  }
  const contains = await runGitCapture(repo, [
    'for-each-ref', '--contains', hash, '--format=%(refname:short)', 'refs/remotes',
  ]);
  const remotes = contains.ok
    ? contains.output.split(/\r?\n/).filter((r) => r && !r.endsWith('/HEAD'))
    : [];
  res.json({
    branch,
    head: {
      hash,
      shortHash,
      subject: message.split(/\r?\n/)[0] ?? '',
      message,
      author,
      date,
      parentCount: parentList.length,
    },
    parent,
    remotes,
  });
});

gitRouter.post('/cherry-pick', async (req, res) => {
  const g = git(req.body.repo);
  await g.raw(['cherry-pick', req.body.hash as string]);
  res.json({ ok: true });
});

gitRouter.post('/tag', async (req, res) => {
  const g = git(req.body.repo);
  const name = req.body.name as string;
  if (!name) badRequest('name is required');
  await g.raw(['tag', name, req.body.hash as string]);
  res.json({ ok: true });
});

gitRouter.post('/stash', async (req, res) => {
  const g = git(req.body.repo);
  const action = req.body.action as 'save' | 'pop' | 'list';
  if (action === 'save') {
    await g.stash();
    res.json({ ok: true });
  } else if (action === 'pop') {
    await g.stash(['pop']);
    res.json({ ok: true });
  } else {
    const list = await g.stashList().catch(() => ({ all: [] as unknown[] }));
    res.json({ ok: true, list: list.all });
  }
});

gitRouter.get('/blame', async (req, res) => {
  const g = git(req.query.repo);
  const p = String(req.query.path ?? '');
  const blame = await g.raw(['blame', '--date=short', '--', p]);
  res.json({ blame });
});

/** git config の値 (未設定・失敗は空文字) */
async function configValue(g: SimpleGit, key: string): Promise<string> {
  return (await g.raw(['config', '--get', key]).catch(() => '')).trim();
}

/**
 * git init ダイアログの初期値。親の設定 (global / system。対象フォルダから見えるもの) の
 * user.name / user.email / init.defaultBranch と、登録済みの他のリポジトリで使っている
 * user.name / user.email の組 (重複と、親の設定と同じものは除く) を返す。
 */
gitRouter.post('/init-options', async (req, res) => {
  const g = git(req.body.path);
  const [name, email, defaultBranch] = await Promise.all([
    configValue(g, 'user.name'),
    configValue(g, 'user.email'),
    configValue(g, 'init.defaultBranch'),
  ]);
  const repos: string[] = Array.isArray(req.body.repos)
    ? req.body.repos.filter((r: unknown): r is string => typeof r === 'string' && r.length > 0).slice(0, 200)
    : [];
  const found = await Promise.all(
    repos.map(async (repo) => {
      try {
        const rg = simpleGit(repo);
        const [n, e] = await Promise.all([configValue(rg, 'user.name'), configValue(rg, 'user.email')]);
        return n || e ? { name: n, email: e, repo } : null;
      } catch {
        return null; // 消えたフォルダ等は飛ばす
      }
    }),
  );
  // 親の設定と同じ組は上書きする意味が無いので出さない
  const seen = new Set<string>([`${name}\n${email}`]);
  const candidates = found.filter((c): c is { name: string; email: string; repo: string } => {
    if (!c) return false;
    const key = `${c.name}\n${c.email}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  res.json({ parent: { name, email, defaultBranch }, candidates });
});

/**
 * git init。オプション: defaultBranch (最初のブランチ名)、userName / userEmail (このリポジトリだけの
 * user.name / user.email を設定する。省略時は親の設定のまま)
 */
gitRouter.post('/init', async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
  const branch = str(body.defaultBranch);
  const userName = str(body.userName);
  const userEmail = str(body.userEmail);
  const g = git(body.path);
  if (branch) {
    // ブランチ名として使えるか先に確かめる (init した後で失敗しないように)
    await g.raw(['check-ref-format', '--branch', branch]).catch(() => badRequest(`ブランチ名に使えません: ${branch}`));
  }
  await g.init();
  // git init -b は古い git (2.28 未満) に無いので、作った直後の HEAD を付け替える (まだコミットが無いので安全)
  if (branch) await g.raw(['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
  if (userName) await g.addConfig('user.name', userName, false, 'local');
  if (userEmail) await g.addConfig('user.email', userEmail, false, 'local');
  res.json({ ok: true });
});

/**
 * クローン (§3.4): 長時間になり得るため即座に id を返し、
 * 進捗 (git clone --progress の stderr) を WS `git:clone-progress` で中継する。
 * 認証はシステム git (credential helper / SSH agent) に委譲。
 * interactive:true では GCM のサインイン画面を許可する。新しいリポジトリは資格情報が未保存のことが多い
 * (credential.useHttpPath=true ではリポジトリごとに別の資格情報になる) ため、クライアントは常に true で呼ぶ。
 * HTTPS の認証で失敗した場合は完了イベントに needsSignIn:true を付ける。
 */
gitRouter.post('/clone', (req, res) => {
  const { url, dir, branch, depth, recursive, interactive } = req.body as {
    url: string;
    dir: string;
    branch?: string;
    depth?: number;
    recursive?: boolean;
    interactive?: boolean;
  };
  if (typeof url !== 'string' || url.length === 0) badRequest('url is required');
  if (typeof dir !== 'string' || dir.length === 0) badRequest('dir is required');

  const id = randomUUID();
  // 外部プロセスは引数配列で spawn (シェル補間なし)
  const args = ['clone', '--progress'];
  if (branch) args.push('--branch', String(branch));
  if (depth && Number(depth) > 0) args.push('--depth', String(Number(depth)));
  if (recursive) args.push('--recurse-submodules');
  args.push(url, dir);

  // 認証が必要な場合はプロンプトで待たずに失敗させる (ロックアウト防止)。
  // interactive 時は GCM の画面のみ許可する (ターミナル入力は無効のまま)
  const signIn = interactive === true;
  const child = spawn('git', [...noninteractiveArgs(undefined, signIn), ...args], {
    windowsHide: true,
    env: gitEnv(undefined, signIn),
  });
  // GCM の画面はこのサーバから開くため、そのままだと前面に出ずタスクバーで点滅するだけになる
  if (signIn) focusProcessWindow('git-credential-manager', CLONE_TIMEOUT_MS / 1000, child.pid);
  let all = '';
  const emit = (line: string) => {
    if (line.trim()) broadcastEvent('git:clone-progress', { id, line: line.trim() });
  };
  let buf = '';
  const onData = (chunk: Buffer) => {
    const s = chunk.toString('utf8');
    all += s;
    if (all.length > 200_000) all = all.slice(-200_000);
    buf += s;
    // \r (進捗の上書き行) と \n の両方を行区切りとして扱う
    const parts = buf.split(/[\r\n]/);
    buf = parts.pop() ?? '';
    parts.forEach(emit);
  };
  child.stderr.on('data', onData);
  child.stdout.on('data', onData);

  let done = false;
  const finish = (ok: boolean, error?: string) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    broadcastEvent('git:clone-progress', { id, done: true, ok, error, needsSignIn: !ok && needsSignIn(all) });
  };
  const timer = setTimeout(() => {
    killGit(child, signIn);
    finish(false, 'タイムアウトのため中断しました');
  }, CLONE_TIMEOUT_MS);

  child.on('error', (err) => finish(false, err.message));
  child.on('close', (code) => {
    emit(buf);
    if (code === 0) finish(true);
    else finish(false, authHint(all) ?? `git clone exited with code ${code}`);
  });

  res.json({ ok: true, id });
});

/** ファイル名 / フォルダ名に使えない文字を落とす (Windows で保存できなくなるため) */
function safeArchiveName(s: string): string {
  return s.replace(/[\/:*?"<>|]/g, '_').trim() || 'archive';
}

/**
 * アーカイブ (zip ダウンロード)。
 * 対象パス (repo 相対。省略時はリポジトリ全体) の HEAD 時点の内容を git archive で zip 化し、
 * 添付ファイルとしてそのままレスポンスへ流す (作業ツリーの未コミット変更は含まれない)。
 * 展開時にフォルダが 1 つできるよう --prefix を付ける。
 */
gitRouter.get('/archive', async (req, res) => {
  const repo = req.query.repo;
  if (typeof repo !== 'string' || repo.length === 0) badRequest('repo is required');
  const raw = req.query.path;
  const rels = (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw])
    .map((p) => relPath(p))
    .filter((p) => p.length > 0);
  const single = rels.length === 1 ? rels[0] : null;

  const run = (args: string[]) =>
    execFileAsync('git', args, { cwd: repo, windowsHide: true })
      .then(({ stdout }) => stdout.trim())
      .catch(() => '');

  // 単一フォルダは HEAD:<rel> を起点にして、その中身が zip 直下に来るようにする。
  // ファイル / 複数指定 / リポジトリ全体は HEAD + pathspec (repo 相対パスを保ったまま格納)
  const isDir = single !== null && (await run(['cat-file', '-t', `HEAD:${single}`])) === 'tree';
  const shortSha = await run(['rev-parse', '--short', 'HEAD']);

  const prefix = safeArchiveName(path.basename(isDir && single !== null ? single : repo));
  const nameBase = safeArchiveName(
    single === null
      ? path.basename(repo)
      : isDir
        ? path.basename(single)
        : path.basename(single, path.extname(single)),
  );
  const filename = `${nameBase}${shortSha ? `-${shortSha}` : ''}.zip`;

  const args = ['archive', '--format=zip', `--prefix=${prefix}/`];
  args.push(isDir && single !== null ? `HEAD:${single}` : 'HEAD');
  if (!isDir && rels.length > 0) args.push('--', ...rels);

  const child = spawn('git', args, { cwd: repo, windowsHide: true });
  let err = '';
  let started = false;
  child.stderr.on('data', (c: Buffer) => {
    err += c.toString('utf8');
  });
  // ヘッダは最初のデータが届いてから送る (それまでに失敗したら JSON エラーを返せるようにする)
  child.stdout.once('data', (chunk: Buffer) => {
    started = true;
    res.setHeader('Content-Type', 'application/zip');
    // 非 ASCII (日本語フォルダ名など) 用に RFC 5987 形式も併記する
    const ascii = filename.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
    );
    res.write(chunk);
    child.stdout.pipe(res);
  });
  // ダウンロード中断時は git を止める
  res.on('close', () => {
    if (!child.killed) child.kill();
  });
  child.on('error', (e) => {
    if (!started) res.status(500).json({ error: 'archive_failed', message: e.message });
    else res.destroy();
  });
  child.on('close', (code) => {
    if (started) return; // pipe 側で end される (途中終了なら破損 zip となる)
    if (code === 0) res.status(400).json({ error: 'archive_failed', message: 'アーカイブ対象がありません' });
    else res.status(400).json({ error: 'archive_failed', message: err.trim() || `git archive exited ${code}` });
  });
});

const ARCHIVE_TMP_ROOT = path.join(os.tmpdir(), 'expolorer-archive');
/** 展開したフォルダの保持期間。作業中に消えないよう、差分ツールの一時ファイルより長くする */
const ARCHIVE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * HEAD 時点のリポジトリ全体を一時フォルダへ展開し、展開先のパスを返す。
 * git archive + tar は Windows で日本語名の文字化けやシンボリックリンクでの失敗が起きるため、
 * 一時インデックスに読み込んだ HEAD を git checkout-index で書き出す
 * (repo の index と作業ツリーには触れない。git archive と違い export-ignore は効かない)。
 */
gitRouter.post('/archive/extract', async (req, res) => {
  const repo = req.body?.repo;
  const g = git(repo);
  const shortSha = await g.revparse(['--short', 'HEAD']).catch(() => '');
  if (!shortSha) badRequest('展開できるコミットがありません');

  void cleanupTempRoot(ARCHIVE_TMP_ROOT, ARCHIVE_KEEP_MS);
  await fs.mkdir(ARCHIVE_TMP_ROOT, { recursive: true });
  const dest = await uniqueDest(ARCHIVE_TMP_ROOT, `${safeArchiveName(path.basename(repo))}-${shortSha}`);
  await fs.mkdir(dest);

  const index = path.join(ARCHIVE_TMP_ROOT, `${randomUUID()}.index`);
  const run = (args: string[]) =>
    execFileAsync('git', args, {
      cwd: repo,
      windowsHide: true,
      env: { ...process.env, GIT_INDEX_FILE: index },
    });
  try {
    await run(['read-tree', 'HEAD']);
    // 一時フォルダの分だけパスが長くなるので、Windows の 260 文字制限を外しておく
    await run(['-c', 'core.longpaths=true', 'checkout-index', '-a', '-f', `--prefix=${norm(dest)}/`]);
  } catch (e) {
    await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
    const err = e as Error & { stderr?: string };
    badRequest(err.stderr?.trim() || err.message);
  } finally {
    await fs.rm(index, { force: true }).catch(() => {});
  }
  res.json({ path: norm(dest) });
});

/** git を stdin 付きで実行する (update-ref --stdin 等。大量の ref を 1 プロセスで処理する) */
function runGitWithStdin(cwd: string, args: string[], input: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, { cwd, windowsHide: true });
    let err = '';
    child.stderr.on('data', (c: Buffer) => {
      err += c.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(err.trim() || `git ${args[0]} exited ${code}`)),
    );
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/**
 * HEAD 時点のリポジトリを .git ごと一時フォルダへ複製し、展開先のパスを返す。
 * git clone --local で objects をハードリンク (別ドライブならコピー) するので速く、元のリポジトリとは独立している。
 * 未追跡ファイル・未コミットの変更 (ステージ済み含む) は含まない。
 * - 元と同じブランチ (detached なら同じコミット) をチェックアウトする
 * - origin は元リポジトリの origin の URL に付け替え、origin/* も元の origin/* にそろえる
 *   (clone 直後の origin/* は元のローカルブランチを指しているため)。元に origin が無ければ元のパスのまま
 * - 上流ブランチは元の設定が origin を指していれば引き継ぐ
 */
gitRouter.post('/archive/clone', async (req, res) => {
  const repo = req.body?.repo;
  const g = git(repo);
  const sha = await g.revparse(['HEAD']).catch(() => '');
  if (!sha) badRequest('複製できるコミットがありません');
  const shortSha = await g.revparse(['--short', 'HEAD']);
  const branch = (await g.raw(['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '')).trim() || null;
  const originUrl = (await g.raw(['remote', 'get-url', 'origin']).catch(() => '')).trim() || null;
  const upstreamRemote = branch
    ? (await g.raw(['config', '--get', `branch.${branch}.remote`]).catch(() => '')).trim()
    : '';
  const upstreamMerge = branch
    ? (await g.raw(['config', '--get', `branch.${branch}.merge`]).catch(() => '')).trim()
    : '';

  void cleanupTempRoot(ARCHIVE_TMP_ROOT, ARCHIVE_KEEP_MS);
  await fs.mkdir(ARCHIVE_TMP_ROOT, { recursive: true });
  const dest = await uniqueDest(ARCHIVE_TMP_ROOT, `${safeArchiveName(path.basename(repo))}-${shortSha.trim()}-git`);

  const opts = (cwd: string) => ({ cwd, windowsHide: true, env: gitEnv(), maxBuffer: DIFF_MAX_BUFFER });
  const inDest = (args: string[]) => execFileAsync('git', args, opts(dest));
  const inSrc = (args: string[]) => execFileAsync('git', args, opts(repo));
  try {
    // 一時フォルダの分だけパスが長くなるので、Windows の 260 文字制限を外しておく (複製先の設定にも残す)
    await execFileAsync(
      'git',
      ['-c', 'core.longpaths=true', 'clone', '--local', '--no-checkout', '--config', 'core.longpaths=true', '--', repo, dest],
      opts(ARCHIVE_TMP_ROOT),
    );
    // clone が作ったブランチ (元の HEAD のブランチ) を、元と同じブランチ / コミットのチェックアウトに置き換える
    const initial = (await inDest(['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => ({ stdout: '' }))).stdout.trim();
    // origin がまだ元のパスを指している間に行う (Git LFS の実体を元のリポジトリから取得できるように)
    await inDest(branch ? ['checkout', '-q', '-B', branch, sha] : ['checkout', '-q', '--detach', sha]);
    if (initial && initial !== branch) await inDest(['branch', '-D', initial]).catch(() => {});
    if (branch) await inDest(['config', '--remove-section', `branch.${branch}`]).catch(() => {});

    if (originUrl) {
      await inDest(['remote', 'set-url', 'origin', originUrl]);
      // origin/* を元の origin/* にそろえる (objects はすべて複製済みなので ref の書き換えだけで済む)
      await inDest(['remote', 'set-head', 'origin', '-d']).catch(() => {});
      const listRefs = async (run: typeof inSrc) =>
        (await run(['for-each-ref', '--format=%(objectname) %(refname)', 'refs/remotes/origin/'])).stdout
          .split('\n')
          .map((l) => l.trim())
          .filter((l) => l && !l.endsWith(' refs/remotes/origin/HEAD'))
          .map((l) => {
            const i = l.indexOf(' ');
            return { sha: l.slice(0, i), ref: l.slice(i + 1) };
          });
      // 同じ ref の delete と create は 1 トランザクションにできないため分けて流す
      const deletes = (await listRefs(inDest)).map((r) => `delete ${r.ref}\n`).join('');
      const creates = (await listRefs(inSrc)).map((r) => `create ${r.ref} ${r.sha}\n`).join('');
      if (deletes) await runGitWithStdin(dest, ['update-ref', '--stdin'], deletes);
      if (creates) await runGitWithStdin(dest, ['update-ref', '--stdin'], creates);
      const head = (await inSrc(['symbolic-ref', '-q', 'refs/remotes/origin/HEAD']).catch(() => ({ stdout: '' }))).stdout.trim();
      if (head) await inDest(['symbolic-ref', 'refs/remotes/origin/HEAD', head]).catch(() => {});
      if (branch && upstreamRemote === 'origin' && upstreamMerge) {
        await inDest(['config', `branch.${branch}.remote`, 'origin']);
        await inDest(['config', `branch.${branch}.merge`, upstreamMerge]);
      }
    } else if (branch) {
      // origin は元のリポジトリのまま。上流は元の同名ブランチにする (clone の既定と同じ)
      await inDest(['config', `branch.${branch}.remote`, 'origin']);
      await inDest(['config', `branch.${branch}.merge`, `refs/heads/${branch}`]);
    }
  } catch (e) {
    await fs.rm(dest, { recursive: true, force: true }).catch(() => {});
    const err = e as Error & { stderr?: string };
    badRequest(err.stderr?.trim() || err.message);
  }
  res.json({ path: norm(dest), branch, originUrl });
});
