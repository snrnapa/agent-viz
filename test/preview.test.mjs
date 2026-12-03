// ワークスペース画面の右欄（プレビューと拡大表示）の動き。
// ブラウザは使わず、画面のスクリプトを、必要な DOM だけを持つ最小の document で動かす。
// 高さの割り当てや見た目、<dialog> の実際の inert・Esc は、ここでは確かめられない。
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { ROOT } from './helpers.mjs';

const read = (name) => fs.readFileSync(path.join(ROOT, 'server', 'public', name), 'utf8');
const html = read('workspace.html');
const pageScript = /<script>([\s\S]*?)<\/script>/.exec(html)[1];
const NO_FILE = 'プレビューできるファイルはまだありません';

// ===== 最小の DOM =====
class FakeText {
  constructor(text) { this.text = String(text); this.parentNode = null; }
  get textContent() { return this.text; }
}

// 画面と変換器が使う形（タグ・#id・.class・[属性]・[属性="値"] の組と、カンマ区切り）だけを解く
function matchesOne(el, selector) {
  const parts = selector.match(/^[a-z][\w-]*|#[\w-]+|\.[\w-]+|\[[\w-]+(?:="[^"]*")?\]/gi);
  assert.equal(parts?.join(''), selector, `未対応のセレクタ: ${selector}`);
  return parts.every((p) => {
    if (p[0] === '#') return el.attrs.id === p.slice(1);
    if (p[0] === '.') return el.classList.contains(p.slice(1));
    if (p[0] !== '[') return el.tag === p;
    const [, name, value] = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(p);
    return name in el.attrs && (value === undefined || el.attrs[name] === value);
  });
}

class FakeElement {
  constructor(doc, tag) {
    Object.assign(this, { doc, tag, attrs: {}, childNodes: [], parentNode: null, listeners: {}, style: { setProperty(k, v) { this[k] = String(v); } },
      scrollTop: 0, scrollLeft: 0, value: '', open: false });
  }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  get className() { return this.attrs.class || ''; }
  set className(v) { this.attrs.class = String(v); }
  get classList() {
    const list = () => this.className.split(' ').filter(Boolean);
    const toggle = (name, force = !list().includes(name)) => {
      this.className = [...list().filter((c) => c !== name), ...(force ? [name] : [])].join(' ');
    };
    return { contains: (n) => list().includes(n), add: (n) => toggle(n, true), remove: (n) => toggle(n, false), toggle };
  }
  get hidden() { return 'hidden' in this.attrs; }
  set hidden(v) { if (v) this.attrs.hidden = ''; else delete this.attrs.hidden; }
  get title() { return this.attrs.title || ''; }
  set title(v) { this.attrs.title = String(v); }
  get textContent() { return this.childNodes.map((c) => c.textContent).join(''); }
  set textContent(v) { this.replaceChildren(String(v)); }
  append(...kids) {
    for (const k of kids) {
      const node = typeof k === 'string' ? new FakeText(k) : k;
      node.parentNode = this;
      this.childNodes.push(node);
    }
  }
  // 中身の差し替えでは、ブラウザで起こり得るとおり、中のフォーカスとスクロール位置を失わせる
  replaceChildren(...kids) {
    if (this.doc.activeElement !== this && this.contains(this.doc.activeElement)) this.doc.activeElement = this.doc.body;
    for (const c of this.childNodes) c.parentNode = null;
    this.childNodes = [];
    this.scrollTop = 0;
    this.scrollLeft = 0;
    this.append(...kids);
  }
  contains(node) {
    for (; node; node = node.parentNode) if (node === this) return true;
    return false;
  }
  get isConnected() { return this.doc.body.contains(this); }
  matches(selector) { return selector.split(',').some((s) => matchesOne(this, s.trim())); }
  closest(selector) {
    for (let n = this; n; n = n.parentNode) if (n.matches(selector)) return n;
    return null;
  }
  querySelectorAll(selector) {
    const found = [];
    const walk = (n) => {
      for (const c of n.childNodes) {
        if (!(c instanceof FakeElement)) continue;
        if (c.matches(selector)) found.push(c);
        walk(c);
      }
    };
    walk(this);
    return found;
  }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  fire(type) {
    const event = { type, target: this, preventDefault() {} };
    for (let n = this; n; n = n.parentNode) for (const fn of n.listeners[type] || []) fn(event);
  }
  click() { this.fire('click'); }
  get focusable() { return ['button', 'input', 'select', 'a'].includes(this.tag) || 'tabindex' in this.attrs; }
  focus() {
    if (!this.focusable || !this.isConnected) return;
    for (let n = this; n; n = n.parentNode) if (n.hidden || (n.tag === 'dialog' && !n.open)) return;
    if (this.doc.modal && !this.doc.modal.contains(this)) return; // モーダルの外は操作できない
    this.doc.activeElement = this;
  }
  showModal() {
    if (this.open) return;
    this.open = true;
    this.doc.modal = this;
    this.querySelectorAll('button, [tabindex]')[0]?.focus();
  }
  // ブラウザによるフォーカスの復帰はまねない（画面の側で戻すことを確かめる）
  close() {
    if (!this.open) return;
    if (this.contains(this.doc.activeElement)) this.doc.activeElement = this.doc.body;
    this.open = false;
    this.doc.modal = null;
    queueMicrotask(() => this.fire('close'));
  }
}

/** 画面の <body> の静的な要素を組み立てる */
function buildDocument() {
  const doc = { modal: null, images: [] };
  doc.createElement = (tag) => {
    const el = new FakeElement(doc, tag);
    if (tag === 'img') doc.images.push(el);
    return el;
  };
  doc.createTextNode = (t) => new FakeText(t);
  doc.body = doc.createElement('body');
  doc.activeElement = doc.body;
  doc.querySelector = (s) => doc.body.querySelector(s);
  doc.addEventListener = () => {}; // 画面全体のキー操作（Ctrl+J）は、ここでは確かめない
  const source = /<body>([\s\S]*)<\/body>/.exec(html)[1].replace(/<script[\s\S]*?<\/script>/g, '');
  let top = doc.body;
  for (const [, closing, tag, attrs, text] of source.matchAll(/<(\/?)([a-z][\w-]*)([^>]*)>|([^<]+)/gi)) {
    if (text !== undefined) { if (text.trim()) top.append(text.trim()); continue; }
    if (closing) { top = top.parentNode; continue; }
    const el = doc.createElement(tag);
    for (const [, k, v] of attrs.matchAll(/([\w-]+)(?:="([^"]*)")?/g)) el.setAttribute(k, v ?? '');
    top.append(el);
    if (!['input', 'br', 'img', 'meta', 'link'].includes(tag)) top = el;
  }
  return doc;
}

const tick = () => new Promise((r) => setImmediate(r));
// 要素の比較に assert.equal を使うと、失敗したときの差分作りが終わらないので、同じかどうかと短い名前だけを出す
const label = (e) => (e ? `<${e.tag} id="${e.attrs.id ?? ''}" class="${e.className}">` : String(e));
const same = (actual, expected, message = '') => assert.ok(actual === expected, `${message} ${label(actual)} が ${label(expected)} ではない`);

/** 画面を読み込む。markdown / rows を false にすると、そのスクリプトを配らない古いサーバー */
function loadPage({ markdown = true, rows = true } = {}) {
  const doc = buildDocument();
  const page = { doc, disk: {}, requests: [], selection: '' };
  const fetch = async (url) => {
    page.requests.push(url);
    const file = new URL(url, 'http://x').searchParams.get('path');
    if (!(file in page.disk)) return { ok: false };
    const body = page.disk[file];
    return { ok: true, text: async () => body };
  };
  const ctx = vm.createContext({ document: doc, location: { search: '' }, URL, URLSearchParams, queueMicrotask, fetch,
    getSelection: () => page.selection });
  if (rows) vm.runInContext(read('rows.js'), ctx);
  if (markdown) vm.runInContext(read('markdown.js'), ctx);
  vm.runInContext(pageScript, ctx);

  page.$ = (s) => doc.querySelector(s);
  page.$('#app').hidden = false; // トークンがあるときの状態（接続は始めない）
  /** 選択中のセッションを差し替えて描き直す（読み込みの完了は待たない） */
  page.render = (sid, files = []) => {
    const row = sid === null ? null : { s: { id: sid, files } };
    vm.runInContext(`curRow = ${JSON.stringify(row)}; renderPreview();`, ctx);
  };
  page.show = async (sid, files) => { page.render(sid, files); await tick(); };
  page.zoom = async () => { page.$('#pvZoom').focus(); page.$('#pvZoom').click(); await tick(); };
  return page;
}

const file = (p, t = 1) => ({ path: p, t, tool: 'Write' });
const A = '/p/a.md';
const B = '/p/b.txt';
const IMG = '/p/c.png';
const SOURCE = '# 見出し\n\n[先](https://example.com/1) と [次](https://example.com/2)\n\n```\ncode\n```';

/** a.md を表示した画面 */
async function withMarkdown(options) {
  const page = loadPage(options);
  page.disk[A] = SOURCE;
  await page.show('s1', [file(A)]);
  return page;
}

// ---------------------------------------------------------------------------
describe('プレビュー: 表示の仕方', () => {
  it('.md は Markdown として組み立てる', async () => {
    const page = await withMarkdown();
    assert.equal(page.$('#pv').querySelector('.md').querySelector('h1').textContent, '見出し');
    assert.equal(page.$('#pvName').textContent, 'a.md');
  });

  it('markdown.js を配らない古いサーバーでは、.md も文字のまま <pre> に出し、拡大もできる', async () => {
    for (const options of [{ markdown: false }, { markdown: false, rows: false }]) {
      const page = await withMarkdown(options);
      assert.equal(page.$('#pv').querySelector('pre').textContent, SOURCE);
      same(page.$('#pv').querySelector('h1'), null);
      await page.zoom();
      assert.equal(page.$('#modal').open, true);
      assert.equal(page.$('#modalBody').querySelector('pre').textContent, SOURCE);
    }
  });

  it('.txt は文字のまま <pre> に出し、拡大の対象にしない', async () => {
    const page = loadPage();
    page.disk[B] = '# そのまま <b>';
    await page.show('s1', [file(B)]);
    assert.equal(page.$('#pv').querySelector('pre').textContent, '# そのまま <b>');
    same(page.$('#pv').querySelector('h1'), null);
    assert.equal(page.$('#pvZoom').hidden, true);
    page.$('#pv').querySelector('pre').click();
    assert.equal(page.$('#modal').open, false);
  });

  it('画像は読み込めてから表示し、拡大できる。失敗したら文字で知らせる', async () => {
    const page = loadPage();
    await page.show('s 1', [file(IMG, 5)]);
    same(page.$('#pv').querySelector('img'), null);
    assert.match(page.$('#pv').textContent, /読み込み中/);
    const img = page.doc.images.at(-1);
    assert.equal(img.getAttribute('src'), '/api/file?session=s%201&path=%2Fp%2Fc.png&key=&v=5');
    assert.equal(img.getAttribute('alt'), 'c.png');
    img.fire('load');
    await tick();
    same(page.$('#pv').querySelector('img'), img);
    assert.equal(page.$('#pvZoom').hidden, false);

    await page.show('s 1', [file(IMG, 6)]);
    page.doc.images.at(-1).fire('error');
    await tick();
    assert.equal(page.$('#pv').textContent, '画像を読み込めませんでした');
  });

  it('読めないファイルは文字で知らせる。ファイルが無ければ案内だけで、拡大は出さない', async () => {
    const page = loadPage();
    await page.show('s1', [file(A)]);
    assert.equal(page.$('#pv').textContent, 'ファイルを読み込めませんでした');
    page.$('#pv').querySelector('.pvmsg').click();
    assert.equal(page.$('#modal').open, false);
    await page.show('s1', []);
    assert.equal(page.$('#pv').textContent, NO_FILE);
    assert.equal(page.$('#pvName').textContent, '');
    assert.equal(page.$('#pvZoom').hidden, true);
  });

  it('プレビューはボタンで折りたためる', () => {
    const page = loadPage();
    const toggle = page.$('#pvToggle');
    toggle.click();
    assert.equal(page.$('#pvBody').hidden, true);
    assert.equal(toggle.getAttribute('aria-expanded'), 'false');
    toggle.click();
    assert.equal(page.$('#pvBody').hidden, false);
    assert.equal(toggle.getAttribute('aria-expanded'), 'true');
  });
});

// ---------------------------------------------------------------------------
describe('プレビュー: 拡大表示', () => {
  it('「拡大」で開き、「閉じる」で閉じて、開く前の要素にフォーカスを戻す', async () => {
    const page = await withMarkdown();
    await page.zoom();
    const modal = page.$('#modal');
    assert.equal(modal.open, true);
    assert.equal(page.$('#modalName').textContent, 'a.md');
    assert.equal(page.$('#modalBody').querySelector('h1').textContent, '見出し');
    same(page.doc.activeElement, page.$('#modalClose'));
    page.$('#modalClose').click();
    await tick();
    assert.equal(modal.open, false);
    same(page.doc.activeElement, page.$('#pvZoom'));
    same(page.$('#modalBody').querySelector('h1'), null, '閉じたら中身を残さない');
  });

  it('プレビューの中身のクリックでも開く。閉じたらプレビューに戻る', async () => {
    const page = await withMarkdown();
    page.$('#pv').focus(); // ブラウザでは、押した時点でプレビューにフォーカスが移る
    page.$('#pv').querySelector('h1').click();
    await tick();
    assert.equal(page.$('#modal').open, true);
    page.$('#modal').close(); // Esc と同じ（close イベントだけが届く）
    await tick();
    same(page.doc.activeElement, page.$('#pv'));
  });

  it('余白（とスクロールバー）・リンク・文字の選択では開かない', async () => {
    const page = await withMarkdown();
    page.$('#pv').click();
    page.$('#pv').querySelector('a').click();
    page.selection = '選択した文字';
    page.$('#pv').querySelector('h1').click();
    assert.equal(page.$('#modal').open, false);
  });

  it('背景のクリックで閉じる。中のクリックや、中から背景へのドラッグでは閉じない', async () => {
    const page = await withMarkdown();
    await page.zoom();
    const modal = page.$('#modal');
    const inside = page.$('#modalBody').querySelector('h1');
    inside.fire('pointerdown');
    inside.click();
    assert.equal(modal.open, true);
    inside.fire('pointerdown');
    modal.click(); // 中で押して背景で離すと、click は <dialog> に届く
    assert.equal(modal.open, true);
    modal.fire('pointerdown');
    modal.click();
    assert.equal(modal.open, false);
  });

  it('閉じるときに開く前の要素が隠れていたら、プレビューに戻す', async () => {
    const page = await withMarkdown();
    page.disk[B] = 'text';
    await page.zoom();
    await page.show('s1', [file(A), file(B, 2)]); // 新しい .txt で「拡大」が隠れる
    page.$('#modalClose').click();
    await tick();
    same(page.doc.activeElement, page.$('#pv'));
  });
});

// ---------------------------------------------------------------------------
describe('プレビュー: 更新への追従', () => {
  it('内容が変わらない再描画では読み直さず、位置もそのまま', async () => {
    const page = await withMarkdown();
    await page.zoom();
    page.$('#pv').scrollTop = 50;
    page.$('#modalBody').scrollTop = 70;
    const before = page.requests.length;
    await page.show('s1', [file(A)]);
    assert.equal(page.requests.length, before);
    assert.deepEqual([page.$('#pv').scrollTop, page.$('#modalBody').scrollTop], [50, 70]);
  });

  it('同じファイルの更新は、読み終えてから差し替え、プレビューと拡大表示の位置を保つ', async () => {
    const page = await withMarkdown();
    await page.zoom();
    const boxes = [page.$('#pv'), page.$('#modalBody')];
    boxes[0].scrollTop = 120;
    boxes[1].scrollTop = 300;
    for (const box of boxes) box.querySelector('pre').scrollLeft = 40;
    page.disk[A] = SOURCE.replace('見出し', '新しい見出し');
    page.render('s1', [file(A, 2)]);
    for (const box of boxes) assert.equal(box.querySelector('h1').textContent, '見出し', '読み込み中に差し替えない');
    await tick();
    for (const box of boxes) {
      assert.equal(box.querySelector('h1').textContent, '新しい見出し');
      assert.equal(box.querySelector('pre').scrollLeft, 40);
    }
    assert.deepEqual(boxes.map((b) => b.scrollTop), [120, 300]);
    assert.equal(page.$('#modal').open, true);
  });

  it('画像の更新も、読み込めてから差し替えて位置を保つ', async () => {
    const page = loadPage();
    await page.show('s1', [file(IMG, 1)]);
    page.doc.images.at(-1).fire('load');
    await tick();
    const old = page.$('#pv').querySelector('img');
    page.$('#pv').scrollTop = 80;
    page.render('s1', [file(IMG, 2)]);
    same(page.$('#pv').querySelector('img'), old);
    const next = page.doc.images.at(-1);
    next.fire('load');
    await tick();
    same(page.$('#pv').querySelector('img'), next);
    assert.equal(page.$('#pv').scrollTop, 80);
  });

  it('別のファイルに切り替わったら、先頭から表示する', async () => {
    const page = await withMarkdown();
    page.disk[B] = 'text';
    page.$('#pv').scrollTop = 90;
    await page.show('s1', [file(A), file(B, 2)]);
    assert.equal(page.$('#pv').scrollTop, 0);
    assert.equal(page.$('#pv').querySelector('pre').textContent, 'text');
  });

  it('プレビュー内のリンクのフォーカスは、更新の後も同じ位置のリンクに残る', async () => {
    const page = await withMarkdown();
    page.$('#pv').querySelectorAll('a')[1].focus();
    await page.show('s1', [file(A, 2)]);
    same(page.doc.activeElement, page.$('#pv').querySelectorAll('a')[1]);
    page.disk[A] = 'リンクなし';
    await page.show('s1', [file(A, 3)]);
    same(page.doc.activeElement, page.$('#pv'), '同じものが無ければプレビューに残す');
  });

  it('「拡大」にフォーカスがあるときに拡大できないファイルになったら、プレビューに移す', async () => {
    const page = await withMarkdown();
    page.disk[B] = 'text';
    page.$('#pvZoom').focus();
    await page.show('s1', [file(A), file(B, 2)]);
    same(page.doc.activeElement, page.$('#pv'));
  });

  it('新しいファイルが来ても、開いたファイルの拡大表示は続ける（プレビューは最新になる）', async () => {
    const page = await withMarkdown();
    page.disk[B] = 'text';
    await page.zoom();
    await page.show('s1', [file(A), file(B, 2)]);
    assert.equal(page.$('#modal').open, true);
    assert.equal(page.$('#modalName').textContent, 'a.md');
    assert.equal(page.$('#modalBody').querySelector('h1').textContent, '見出し');
    assert.equal(page.$('#pvName').textContent, 'b.txt');
  });

  it('別のセッションになる・選択が無くなる・一覧から消えると、拡大表示を閉じて中身を残さない', async () => {
    for (const [sid, files] of [['s2', [file(A)]], [null, []], ['s1', [file(B, 2)]]]) {
      const page = await withMarkdown();
      page.disk[B] = 'text';
      await page.zoom();
      await page.show(sid, files);
      assert.equal(page.$('#modal').open, false, String(sid));
      assert.equal(page.$('#modalBody').querySelector('h1'), null, String(sid));
    }
  });

  it('遅れて届いた前のファイルの内容で、上書きしない', async () => {
    const page = loadPage();
    let release;
    page.disk[A] = new Promise((r) => { release = r; });
    page.disk[B] = 'あとから選んだ内容';
    await page.show('s1', [file(A)]);
    await page.show('s2', [file(B)]);
    release('# 前の内容');
    await tick();
    assert.equal(page.$('#pv').textContent, 'あとから選んだ内容');
  });
});
