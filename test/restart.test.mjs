// bin/restart.mjs（サーバーの状態確認と起動し直し）のテスト。
// 一時 HOME と空きポートを使い、止めるのはこのテストが起動したサーバーの PID だけ。
import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { ROOT, childEnv, freePort, makeTempHome, removeDir } from './helpers.mjs';

const RESTART = path.join(ROOT, 'bin', 'restart.mjs');
const hasTool = (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore' }).error === undefined;
const canInspect = hasTool('ss', ['-V']) || hasTool('lsof', ['-v']);

function restart(env, ...args) {
  const r = spawnSync(process.execPath, [RESTART, ...args], { env, encoding: 'utf8', timeout: 20_000 });
  return { code: r.status, out: r.stdout + r.stderr };
}
const startedPid = (out) => Number(out.match(/起動しました: pid (\d+)/)?.[1]);

describe('bin/restart.mjs', { skip: canInspect ? false : 'ss も lsof も無い' }, () => {
  const home = makeTempHome();
  const started = [];
  after(() => {
    for (const pid of started) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    removeDir(home);
  });

  it('サーバーが無ければ --status は「動いていません」と出し、何も起動しない', async () => {
    const port = await freePort();
    const r = restart(childEnv(home, { AGENT_VIZ_PORT: String(port) }), '--status');
    assert.equal(r.code, 0);
    assert.match(r.out, /サーバーは動いていません/);
    assert.doesNotMatch(r.out, /workspace/, '動いていなければ URL は出さない');
  });

  it('起動し、--status で最新の版と判定し、もう一度実行すると前のサーバーを止めて起動し直す', async () => {
    const port = await freePort();
    const env = childEnv(home, { AGENT_VIZ_PORT: String(port) });

    const first = restart(env);
    assert.equal(first.code, 0, first.out);
    const pid1 = startedPid(first.out);
    assert.ok(pid1 > 0, first.out);
    started.push(pid1);
    assert.match(first.out, new RegExp(`http://localhost:${port}/workspace\\?key=`));

    const status = restart(env, '--status');
    assert.match(status.out, new RegExp(`pid ${pid1}`));
    assert.match(status.out, /このフォルダの最新の版です/);
    assert.match(status.out, new RegExp(`http://localhost:${port}/workspace\\?key=`), '--status でも URL を出す');

    const second = restart(env);
    assert.equal(second.code, 0, second.out);
    assert.match(second.out, new RegExp(`止めました: pid ${pid1}`));
    const pid2 = startedPid(second.out);
    assert.ok(pid2 > 0 && pid2 !== pid1, second.out);
    started.push(pid2);
    assert.throws(() => process.kill(pid1, 0), 'pid1 は止まっている');
  });

  it('起動した後に server/ のファイルが更新されると、--status は古い版と判定する（時計ではなく更新時刻で比べる）', async () => {
    const port = await freePort();
    const env = childEnv(home, { AGENT_VIZ_PORT: String(port) });
    const r = restart(env);
    assert.equal(r.code, 0, r.out);
    const pid = startedPid(r.out);
    started.push(pid);

    // サーバーが自分の版の情報を返す
    const info = await (await fetch(`http://127.0.0.1:${port}/api/server`)).json();
    assert.equal(info.pid, pid);
    assert.equal(typeof info.filesMtime, 'number');
    assert.equal(typeof info.startedAt, 'number');

    // 本物のファイルの更新時刻を一時的に進め、必ず元に戻す（動いている本番のサーバーの判定を変えないため）
    const file = path.join(ROOT, 'server', 'files.mjs');
    const { atime, mtime } = fs.statSync(file);
    try {
      fs.utimesSync(file, atime, new Date(info.filesMtime + 60_000));
      assert.match(restart(env, '--status').out, /古い版です（起動した後に/);
    } finally {
      fs.utimesSync(file, atime, mtime);
    }
    assert.match(restart(env, '--status').out, /このフォルダの最新の版です/);
  });

  it('agent-viz 以外のプロセスがポートを使っていれば、止めずにエラーで終わる', async () => {
    const port = await freePort();
    const srv = net.createServer().listen(port, '127.0.0.1');
    await new Promise((r) => srv.once('listening', r));
    try {
      const r = restart(childEnv(home, { AGENT_VIZ_PORT: String(port) }));
      assert.equal(r.code, 1, r.out);
      assert.match(r.out, /agent-viz のサーバーではありません/);
      assert.ok(srv.listening, 'テスト側のサーバーは止まっていない');
    } finally {
      srv.close();
    }
  });
});
