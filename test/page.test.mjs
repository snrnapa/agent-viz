// ワークスペース画面の静的な確認（ブラウザは使わない）。
// この画面はトークンを持ち、端末でコマンドを実行できるので、HTML 文字列を解釈する API を使ってはいけない。
// また、稼働中のサーバーは画面を読み直すので、スクリプトが構文として壊れていないことも確かめる。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT } from './helpers.mjs';

const PUBLIC = path.join(ROOT, 'server', 'public');
const html = fs.readFileSync(path.join(PUBLIC, 'workspace.html'), 'utf8');
const inline = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
// 画面が読み込む自作のスクリプト（同梱ライブラリ /vendor は除く）
const own = [...html.matchAll(/<script src="\/([\w-]+\.js)"><\/script>/g)].map((m) => m[1]);
const read = (name) => fs.readFileSync(path.join(PUBLIC, name), 'utf8');

const FORBIDDEN = [
  /\.\s*(innerHTML|outerHTML|insertAdjacentHTML|setHTMLUnsafe|createContextualFragment|srcdoc)\b/,
  /\[\s*['"`](innerHTML|outerHTML|insertAdjacentHTML|srcdoc)['"`]\s*\]/,
  /\bDOMParser\b/, /\bparseHTMLUnsafe\b/, /document\s*\.\s*write/, /\beval\s*\(/, /\bnew\s+Function\b/,
  /set(Timeout|Interval)\s*\(\s*['"`]/,
];

describe('画面: ワークスペース', () => {
  it('インラインのスクリプトは構文として正しい', () => {
    assert.ok(inline.length >= 1);
    for (const code of inline) assert.doesNotThrow(() => new vm.Script(code));
  });

  it('読み込むスクリプトは、ファイルがあり、構文として正しい', () => {
    assert.ok(own.length >= 1);
    for (const name of own) assert.doesNotThrow(() => new vm.Script(read(name)), name);
  });

  it('HTML 文字列を解釈する API を使わない', () => {
    for (const [name, code] of [['workspace.html', html], ...own.map((n) => [n, read(n)])]) {
      for (const re of FORBIDDEN) assert.equal(re.exec(code)?.[0], undefined, `${name}: ${re}`);
    }
  });

  it('外部のスクリプトやスタイルを読み込まない', () => {
    assert.equal(/<(script|link|img|iframe)\b[^>]*\b(src|href)\s*=\s*["'](https?:)?\/\//i.test(html), false);
  });

  it('新しいタブやウィンドウを開かない（URL にトークンが残るため）', () => {
    assert.equal(/window\s*\.\s*open\s*\(|target\s*[:=]\s*['"]_blank/.test(html), false);
  });

  it('ファイルを開くリンクを作らない（このページは <a> を組み立てない）', () => {
    assert.equal(/h\(\s*['"]a['"]|createElement\(\s*['"]a['"]/.test(html), false);
  });

  it('Markdown 変換器を読み込む', () => {
    assert.ok(own.includes('markdown.js'));
  });

  it('拡大表示は <dialog> を showModal() で開く（外の端末にキー入力が届かない）。「閉じる」がある', () => {
    const dialog = /<dialog\b[^>]*>([\s\S]*?)<\/dialog>/.exec(html);
    assert.ok(dialog, '<dialog> がある');
    assert.match(dialog[1], /<button\b[^>]*type="button"[^>]*>閉じる<\/button>/);
    const code = inline.join('\n');
    assert.match(code, /\.showModal\(\)/);
    // show() や open 属性で開くと、外が操作できてしまう
    assert.equal(/\.show\(\)|setAttribute\(\s*['"]open['"]|\.open\s*=(?!=)/.test(code), false);
    assert.equal(/<dialog\b[^>]*\sopen\b/.test(html), false);
  });

  it('右欄の高さの割り当てに <details> を使わない（開閉はボタン）', () => {
    assert.equal(/<details\b/.test(html), false);
    assert.match(html, /<button\b[^>]*aria-expanded="true"[^>]*aria-controls="pvBody"/);
  });
});

describe('画面: 盤面とワークスペースの切り替え', () => {
  const pages = {
    '/': fs.readFileSync(path.join(PUBLIC, 'index.html'), 'utf8'),
    '/workspace': html,
  };
  const navOf = (page) => /<nav class="pages"[^>]*>([\s\S]*?)<\/nav>/.exec(page)?.[1];

  for (const [here, page] of Object.entries(pages)) {
    it(`${here}: ヘッダーに両方の画面へのリンクがあり、今の画面だけが aria-current="page"`, () => {
      const nav = navOf(page);
      assert.ok(nav, '<nav class="pages"> がある');
      const links = [...nav.matchAll(/<a href="([^"]+)"([^>]*)>([^<]+)<\/a>/g)]
        .map(([, href, attrs, label]) => ({ href, label, current: /aria-current="page"/.test(attrs) }));
      assert.deepEqual(links.map((l) => [l.href, l.label]), [['/workspace', 'ワークスペース'], ['/', '盤面']]);
      assert.deepEqual(links.filter((l) => l.current).map((l) => l.href), [here]);
    });

    it(`${here}: ?key= を切り替え先に引き継ぐ（新しいタブは開かない）`, () => {
      assert.match(page, /new URLSearchParams\(location\.search\)\.get\('key'\)[\s\S]{0,200}\.pages a/);
      assert.equal(/target\s*=\s*["']_blank/.test(navOf(page)), false);
    });
  }
});
