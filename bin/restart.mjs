#!/usr/bin/env node
// agent-viz サーバーの状態を確かめ、このフォルダの版で起動し直す。
//   node bin/restart.mjs            動いているサーバーを止めて、このフォルダの server.mjs で起動し直す
//   node bin/restart.mjs --status   動いているサーバーの情報と、開く URL だけを出す（止めない）
// hook はサーバーが無いときにしか起動しないので、git pull などで更新しても、動いている古い版は入れ替わらない。
// 更新したら、これで起動し直す。止めるのは、ポートで待ち受けている agent-viz のサーバーだけ（他のプロセスは止めない）。
// ワークスペースの端末は tmux 側に残る。
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readToken } from '../server/auth.mjs';
import { newestMtime } from '../server/files.mjs';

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

/** pid のプロセスのコマンド行と作業フォルダ（相対パスで起動された server.mjs を解決するため） */
function processInfo(pid) {
  const args = run('ps', ['-o', 'args=', '-p', String(pid)])?.trim();
  if (!args) return null;
  let cwd = null;
  try { cwd = fs.readlinkSync(`/proc/${pid}/cwd`); } catch {} // Linux のみ
  return { args, cwd };
}

/** サーバー自身が報告する版の情報（GET /api/server）。古いサーバーには無いので 'missing'、届かなければ null */
async function serverInfo() {
  try {
    const r = await fetch(`${BASE}/api/server`, { signal: AbortSignal.timeout(1000) });
    if (r.status === 404) return 'missing';
    return r.ok ? await r.json() : null;
  } catch { return null; }
}

/** 動いているサーバーを調べて表示する。戻り値の pid は止めてよいもの（agent-viz でなければ null） */
async function report() {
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
  const rel = info?.args.match(/(\S*server\/server\.mjs)/)?.[1];
  console.log(`ポート ${PORT}: pid ${pid}`);
  console.log(`  コマンド: ${info?.args ?? '(不明)'}`);
  if (!rel) {
    console.log('  → agent-viz のサーバーではありません');
    return { listening: true, pid: null };
  }
  const script = info.cwd ? path.resolve(info.cwd, rel) : path.resolve(rel);
  const si = await serverInfo();
  if (si && si !== 'missing' && si.startedAt) console.log(`  起動時刻: ${new Date(si.startedAt).toLocaleString()}`);

  if (script !== SERVER) {
    console.log(`  → 別のフォルダの版です（このフォルダは ${ROOT}）`);
  } else if (si === 'missing') {
    // /api/server はこの仕組みと同時に入ったので、答えないサーバーはそれより前の版
    console.log('  → 古い版です（版の情報を返さない、以前のサーバーです）');
  } else if (!si || si.pid !== pid || typeof si.filesMtime !== 'number') {
    console.log('  → 版を判定できません（サーバーが応答しません）');
  } else if (newestMtime(path.dirname(SERVER)) !== si.filesMtime) {
    console.log('  → 古い版です（起動した後に server/ のファイルが更新されています）');
  } else {
    console.log('  → このフォルダの最新の版です');
  }
  return { listening: true, pid };
}

/** 盤面とワークスペースの URL（トークンがあれば ?key= 付き）を表示する */
function printUrls() {
  const token = readToken(PORT);
  const q = token ? `?key=${token}` : '';
  console.log(`  盤面:           http://localhost:${PORT}/${q}`);
  console.log(`  ワークスペース: http://localhost:${PORT}/workspace${q}`);
}

async function waitFor(check, ms) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) {
    if (await check()) return true;
  }
  return false;
}

async function main() {
  const { listening, pid } = await report();
  if (process.argv.includes('--status')) {
    if (pid) printUrls();
    return;
  }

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
  printUrls();
}

main().catch((e) => {
  console.error(`agent-viz: ${e.message}`);
  process.exit(1);
});
