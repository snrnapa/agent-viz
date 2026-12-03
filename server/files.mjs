// サーバーの版を見分けるための、ファイルの更新時刻。
// 起動時刻と時計で比べると、WSL のスリープ復帰などで時計が合わせ直されたときにずれるので、
// 「起動時に見えていたファイルの最新の更新時刻」と「今のファイルの最新の更新時刻」を比べる。
import fs from 'node:fs';
import path from 'node:path';

/** dir 以下（node_modules を除く）で、いちばん新しいファイルの更新時刻（ミリ秒）。読めなければ 0 */
export function newestMtime(dir) {
  let newest = 0;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return 0; }
  for (const e of entries) {
    if (e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) newest = Math.max(newest, newestMtime(p));
    else if (e.isFile()) {
      try { newest = Math.max(newest, fs.statSync(p).mtimeMs); } catch {}
    }
  }
  return newest;
}
