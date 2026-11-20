/**
 * ゴミ箱に送った項目を元の場所へ戻す (Windows のみ。削除の「元に戻す」用)。
 *
 * Windows のごみ箱は各ドライブの `<ドライブ>:\$Recycle.Bin\<SID>\` に
 * `$Ixxxxxx` (元のパス・削除日時) と `$Rxxxxxx` (中身。フォルダならフォルダ) の組で置かれる。
 * 元のパスが一致し、削除日時が since 以降の組を探して `$R` を元のパスへ rename し、`$I` を消す。
 * (同じドライブ内の rename なのでフォルダでも一瞬で戻る。ごみ箱の一覧からも消える)
 */

import fs from 'node:fs/promises';
import path from 'node:path';

/** FILETIME (1601-01-01 からの 100ns 単位) → UNIX ミリ秒 */
function fileTimeToMs(ft: bigint): number {
  return Number(ft / 10000n - 11644473600000n);
}

interface TrashRecord {
  /** 元のパス (Windows 形式) */
  original: string;
  /** 削除日時 (UNIX ミリ秒) */
  deletedAt: number;
  infoPath: string;
  dataPath: string;
}

/** `$I` ファイルを解析する (Vista〜8 は版 1、10 以降は版 2)。読めなければ null */
function parseInfo(buf: Buffer): { original: string; deletedAt: number } | null {
  if (buf.length < 24) return null;
  const version = Number(buf.readBigInt64LE(0));
  const deletedAt = fileTimeToMs(buf.readBigInt64LE(16));
  if (version === 2) {
    if (buf.length < 28) return null;
    const chars = buf.readInt32LE(24);
    const end = Math.min(buf.length, 28 + Math.max(0, chars - 1) * 2);
    return { original: buf.toString('utf16le', 28, end), deletedAt };
  }
  if (version === 1) {
    const raw = buf.toString('utf16le', 24, Math.min(buf.length, 24 + 520));
    return { original: raw.replace(/\0[\s\S]*$/, ''), deletedAt };
  }
  return null;
}

/** ドライブのごみ箱から、since (ミリ秒) 以降に削除された項目を集める。読めない (他ユーザーの) フォルダは飛ばす */
async function recentRecords(driveRoot: string, since: number): Promise<TrashRecord[]> {
  const bin = path.join(driveRoot, '$Recycle.Bin');
  const sids = await fs.readdir(bin).catch(() => [] as string[]);
  const out: TrashRecord[] = [];
  for (const sid of sids) {
    const dir = path.join(bin, sid);
    const names = await fs.readdir(dir).catch(() => [] as string[]);
    for (const name of names) {
      if (!name.startsWith('$I')) continue;
      const infoPath = path.join(dir, name);
      // 中身を読む前に更新日時で絞る ($I は削除時に作られる)
      const st = await fs.stat(infoPath).catch(() => null);
      if (!st || st.mtimeMs < since) continue;
      const info = parseInfo(await fs.readFile(infoPath).catch(() => Buffer.alloc(0)));
      if (!info || info.deletedAt < since) continue;
      out.push({ ...info, infoPath, dataPath: path.join(dir, `$R${name.slice(2)}`) });
    }
  }
  return out;
}

function httpError(status: number, code: string, message: string): Error {
  return Object.assign(new Error(message), { status, code });
}

const key = (p: string) => path.normalize(p).replace(/[\\/]+$/, '').toLowerCase();

/**
 * paths (削除した項目の元のパス) をごみ箱から戻す。since は削除を始めた時刻 (ミリ秒)。
 * 全件の所在と戻し先の空きを確かめてから戻す (1 件でも戻せなければ何もしない)
 */
export async function restoreFromTrash(paths: string[], since: number): Promise<string[]> {
  if (process.platform !== 'win32') {
    throw httpError(501, 'unsupported', 'この環境ではゴミ箱からの復元に対応していません');
  }
  // 時刻の丸め (FILETIME とファイルの更新日時の精度差) を見込んで少し前から探す
  const from = since - 2000;
  const byDrive = new Map<string, TrashRecord[]>();
  const plan: { record: TrashRecord; target: string }[] = [];
  for (const p of paths) {
    const target = path.normalize(p);
    const drive = path.parse(target).root;
    if (!byDrive.has(drive)) byDrive.set(drive, await recentRecords(drive, from));
    // 同じパスを何度も削除していれば一番新しいもの
    const record = byDrive
      .get(drive)!
      .filter((r) => key(r.original) === key(target))
      .sort((a, b) => b.deletedAt - a.deletedAt)[0];
    if (!record) throw httpError(404, 'not_in_trash', `ゴミ箱に見つかりません: ${path.basename(target)}`);
    const occupied = await fs
      .lstat(target)
      .then(() => true)
      .catch(() => false);
    if (occupied) {
      throw httpError(409, 'exists', `元の場所に同じ名前の項目があります: ${path.basename(target)}`);
    }
    plan.push({ record, target });
  }
  const restored: string[] = [];
  for (const { record, target } of plan) {
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.rename(record.dataPath, target);
    await fs.unlink(record.infoPath).catch(() => undefined);
    restored.push(target.replace(/\\/g, '/'));
  }
  return restored;
}
