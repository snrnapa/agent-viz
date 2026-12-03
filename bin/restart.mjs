#!/usr/bin/env node
// agent-viz サーバーの状態を確かめ、このフォルダの版で起動し直す。
//   node bin/restart.mjs            動いているサーバーを止めて、このフォルダの server.mjs で起動し直す
//   node bin/restart.mjs --status   動いているサーバーの情報だけを出す（止めない）
// hook はサーバーが無いときにしか起動しないので、git pull などで更新しても、動いている古い版は入れ替わらない。
// 更新したら、これで起動し直す。止めるのは、ポートで待ち受けている agent-viz のサーバーだけ（他のプロセスは止めない）。
// ワークスペースの端末は tmux 側に残る。
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readToken } from '../server/auth.mjs';

const PORT = Number(process.env.AGENT_VIZ_PORT || 4777);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'server', 'server.mjs');
const LOG = path.join(os.tmpdir(), `agent-viz-${PORT}.log`);
const BASE = `http://127.0.0.1:${PORT}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const run = (cmd, args) => {
  try { return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { return null; }
};

/** ポートで待ち受けているプロセス。{ listening, pid }（他ユーザーのプロセスなど pid が分からなければ pid: null） */
function listener(port) {
  const ss = run('ss', ['-Hltnp', `sport = :${port}`]); // Linux
  if (ss !== null) {
    const m = ss.match(/pid=(\d+)/);
    return { listening: ss.trim() !== '', pid: m ? Number(m[1]) : null };
  }
  const lsof = run('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN']); // macOS など
  const pid = Number((lsof || '').trim().split('\n')[0]);
  return { listening: pid > 0, pid: pid > 0 ? pid : null };
}

/** pid のプロセスの起動時刻とコマンド行 */
function processInfo(pid) {
  const out = run('ps', ['-o', 'lstart=,args=', '-p', String(pid)]);
  if (!out || !out.trim()) return null;
  // lstart は「Thu Dec  3 10:43:50 2026」の固定 5 語
  const words = out.trim().split(/\s+/);
  return { startedAt: new Date(words.slice(0, 5).join(' ')), args: words.slice(5).join(' ') };
}

/** dir 以下（node_modules を除く）で、いちばん新しいファイルの更新時刻 */
function newestMtime(dir) {
  let newest = 0;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) newest = Math.max(newest, newestMtime(p));
    else if (e.isFile()) newest = Math.max(newest, fs.statSync(p).mtimeMs);
  }
  return newest;
}

/** 動いているサーバーを調べて表示する。戻り値は止めてよい pid（agent-viz でなければ null） */
function report() {
  const { listening, pid } = listener(PORT);
  if (!listening) {
    console.log(`ポート ${PORT}: サーバーは動いていません`);
    return { listening: false, pid: null };
  }
  if (!pid) {
    console.log(`ポート ${PORT}: 何かが待ち受けていますが、プロセスが分かりません（別のユーザーのプロセスかもしれません）`);
    return { listening: true, pid: null };
  }
  const info = processInfo(pid);
  const script = info?.args.match(/(\S*server\/server\.mjs)/)?.[1];
  console.log(`ポート ${PORT}: pid ${pid}`);
  console.log(`  コマンド: ${info?.args ?? '(不明)'}`);
  console.log(`  起動時刻: ${info ? info.startedAt.toLocaleString() : '(不明)'}`);
  if (!script) {
    console.log('  → agent-viz のサーバーではありません');
    return { listening: true, pid: null };
  }
  const serverDir = path.dirname(path.resolve(script));
  if (path.resolve(script) !== SERVER) {
    console.log(`  → 別のフォルダの版です（このフォルダは ${ROOT}）`);
  } else if (info && fs.existsSync(serverDir) && newestMtime(serverDir) > info.startedAt.getTime()) {
    console.log('  → 古い版です（起動した後に server/ のファイルが更新されています）');
  } else {
    console.log('  → このフォルダの最新の版です');
  }
  return { listening: true, pid };
}

async function waitFor(check, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    if (await check()) return true;
  }
  return false;
}

async function main() {
  const { listening, pid } = report();
  if (process.argv.includes('--status')) return;

  if (listening) {
    if (!pid) throw new Error(`ポート ${PORT} を使っているプロセスを止められません。手で止めてから実行してください`);
    process.kill(pid, 'SIGTERM');
    if (!(await waitFor(() => !listener(PORT).listening, 5000))) {
      throw new Error(`pid ${pid} が 5 秒たっても止まりません`);
    }
    console.log(`止めました: pid ${pid}`);
  }

  let fd = 'ignore';
  try { fd = fs.openSync(LOG, 'a'); } catch {}
  const child = spawn(process.execPath, [SERVER], { detached: true, stdio: ['ignore', fd, fd], env: process.env });
  child.unref();
  const ok = await waitFor(async () => {
    try { return (await fetch(`${BASE}/api/state`, { signal: AbortSignal.timeout(500) })).ok; } catch { return false; }
  }, 5000);
  if (!ok) throw new Error(`起動を確認できません。ログを見てください: ${LOG}`);
  console.log(`起動しました: pid ${child.pid}（ログ ${LOG}）`);

  const token = readToken(PORT);
  const q = token ? `?key=${token}` : '';
  console.log(`  盤面:           http://localhost:${PORT}/${q}`);
  console.log(`  ワークスペース: http://localhost:${PORT}/workspace${q}`);
}

main().catch((e) => {
  console.error(`agent-viz: ${e.message}`);
  process.exit(1);
});
