// bookmarks.html の動作確認(ブラウザで開いて、データを壊す変更が入っていないか確かめる)。
// 使い方: npm i --no-save playwright@1.66.1 && npx playwright install chromium && node tests/smoke.mjs   (リポジトリ直下で実行。アプリ本体に依存は増えない)
import { chromium } from 'playwright';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';

const URL_ = pathToFileURL(resolve('bookmarks.html')).href;
const KEY = 'bookmarks_data';
let failed = 0;
function check(name, ok, detail) {
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : '  → ' + JSON.stringify(detail)));
  if (!ok) failed++;
}
const bm = (i, extra) => Object.assign({ id: 'i' + i, url: 'https://e' + i + '.example.com', title: 'T' + i, tags: [], loginId: null, loginPassword: null, memo: null, scheme: 'https', domain: 'e' + i + '.example.com', order: i }, extra);

const browser = await chromium.launch();
// テストは Google へ通信しない: どの保存領域でも、要求を控えてから止める
const googleReqs = [];
const launchedContext = browser.newContext.bind(browser);
browser.newContext = async (...args) => {
  const c = await launchedContext(...args);
  await c.route('https://www.google.com/**', (r) => { googleReqs.push(r.request().url()); return r.abort(); });
  return c;
};
const ctx = await browser.newContext();
const page = await ctx.newPage();
async function open(p, data) {
  await p.goto(URL_);
  await p.evaluate(([k, d]) => { if (d !== undefined) localStorage.setItem(k, typeof d === 'string' ? d : JSON.stringify(d)); }, [KEY, data]);
  await p.reload();
  await p.evaluate(() => { window.confirm = () => true; window.alert = () => {}; });
}
const titles = (p) => p.$$eval('.card--list .card-title a', (els) => els.map((e) => e.textContent));
// タグのパネルを開いて、key のタグを選ぶ
async function pickTag(p, key) {
  await p.click('#tag-filter-btn');
  await p.click('#tag-popover [data-filter-key="' + key + '"]');
}
async function add(p, title, url) {
  await p.click('#toggle-add-btn');
  await p.fill('#new-url', url || 'https://' + title + '.example.com');
  await p.fill('#new-title', title);
  await p.click('#add-form button[type=submit]');
}
// 確認のあとの反映は非同期なので、行が n 件になるまで待つ(ならなければ、後の check が落ちる)
const waitCards = (p, n) => p.waitForFunction((c) => document.querySelectorAll('.card--list').length === c, n, { timeout: 3000 }).catch(() => {});

// 3: 削除のあとに追加した行が、末尾に入る
await open(page, Array.from({ length: 10 }, (_, i) => bm(i)));
for (let i = 0; i < 8; i++) {
  await page.locator('.card--list [data-action="delete"]').first().click();
  await waitCards(page, 9 - i);
}
await add(page, 'NEWONE');
check('削除のあとに追加した行は末尾', JSON.stringify(await titles(page)) === JSON.stringify(['T8', 'T9', 'NEWONE']), await titles(page));

// 2: 壊れたデータは退避され、次の保存で上書きされても残る
const broken = '[null,{"url":"https://a.com"}]';
await open(page, broken);
await add(page, 'X');
check('壊れたデータの退避', (await page.evaluate(() => localStorage.getItem('bookmarks_data_broken'))) === broken);

// 1: 2つのタブで追加しても、両方残る
await open(page, []);
const tab2 = await ctx.newPage();
await open(tab2, undefined);
await add(page, 'tabA');
await add(tab2, 'tabB');
const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data')).map((b) => b.title).sort());
check('2つのタブの追加が両方残る', JSON.stringify(stored) === JSON.stringify(['tabA', 'tabB']), stored);
await tab2.close();

// 4: 編集中の入力は、再描画(タグの絞り込み)で消えない
await open(page, [bm(0, { tags: ['t1'] })]);
await page.click('[data-action="edit"]');
await page.fill('#edit-memo', 'unsaved memo');
await pickTag(page, 't1');
check('編集中のメモが再描画で消えない', (await page.$eval('#edit-memo', (e) => e.value)) === 'unsaved memo');

// 自動タグ付けは無い: 既存のタグ名に当たる入力でも、追加フォームのタグは空のまま
await open(page, [bm(0, { tags: ['ai'] })]);
await page.click('#toggle-add-btn');
await page.fill('#new-url', 'https://ai.example.com');
await page.fill('#new-title', 'ai');
check('追加フォームのタグは自動で選ばれない', (await page.$eval('#new-tag-chips', (e) => e.textContent.trim())) === '');
check('自動タグ付けのボタンもモーダルも無い', (await page.$('#auto-tag-btn')) === null && (await page.$('#auto-tag-overlay')) === null);

// 旧形式(v1.x: group あり・tags なし)の読み込み
const oldFormat = bm(0, { group: '仕事' });
delete oldFormat.tags; // 旧形式には tags が無い(配列があると group は使われない)
await open(page, [oldFormat, bm(1)]);
const legacy = await page.$$eval('.row-tag', (els) => els.map((e) => e.textContent));
check('旧形式の group がタグになる', legacy.includes('仕事'), legacy);

// 5: 社内向けホストは、ファビコンを Google へ取りにいかない
const reqs = [];
page.on('request', (r) => reqs.push(r.url()));
await open(page, [bm(0, { url: 'http://intranet-hr/', domain: 'intranet-hr' }), bm(1)]);
await page.waitForTimeout(300);
check('単語だけのホスト名は Google に送らない', !reqs.some((u) => u.includes('favicons') && u.includes('intranet-hr')), reqs);

// 追加フォームの URL 欄への貼り付け: 「タイトル+改行+URL」の2行だけ、タイトルも受け取る
async function paste(p, text) {
  return p.$eval('#new-url', (el, t) => {
    const dt = new DataTransfer();
    dt.setData('text/plain', t);
    const ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
    el.dispatchEvent(ev);
    return ev.defaultPrevented;
  }, text);
}
async function freshAddForm(p, data) {
  await open(p, data || []);
  await p.click('#toggle-add-btn');
}
const fields = (p) => p.evaluate(() => ({ url: document.getElementById('new-url').value, title: document.getElementById('new-title').value }));

await freshAddForm(page);
let pr = await paste(page, 'Example Domain\r\nhttps://example.com/');
let f = await fields(page);
check('2行の貼り付けで URL とタイトルが入る', pr === true && f.url === 'https://example.com/' && f.title === 'Example Domain', { pr, f });

await freshAddForm(page);
await page.fill('#new-title', 'old');
await paste(page, 'Example Domain\r\nhttps://example.com/');
check('貼り付けはタイトル欄を上書きする', (await fields(page)).title === 'Example Domain');

await freshAddForm(page);
pr = await paste(page, '\n  T  \n\n https://a.example.com \n');
f = await fields(page);
check('前後の空白・空行・LF だけでも振り分ける', pr === true && f.title === 'T' && f.url === 'https://a.example.com', { pr, f });

for (const [name, text] of [
  ['URL が2行は振り分けない', 'https://a.com\nhttps://b.com'],
  ['URL だけは標準の貼り付け', 'https://a.com'],
  ['空のタイトルは標準の貼り付け', '\nhttps://a.com'],
  ['3行は標準の貼り付け', 'a\nb\nhttps://a.com'],
  ['2行目が URL でなければ標準(bar)', 'foo\nbar'],
  ['2行目が URL でなければ標準(javascript:)', 'foo\njavascript:alert(1)'],
]) {
  await freshAddForm(page);
  pr = await paste(page, text);
  check(name, pr === false && (await fields(page)).title === '', { pr });
}

await freshAddForm(page, [bm(0, { tags: ['ai'] })]);
await paste(page, 'ai の記事\nhttps://x.example.com/');
check('貼り付けでもタグは自動で選ばれない', (await page.$eval('#new-tag-chips', (e) => e.textContent.trim())) === '');

// コピー用ブックマークレットの登録リンク
await freshAddForm(page);
const href = await page.$eval('#bookmarklet-link', (e) => e.getAttribute('href')).catch(() => '');
check('登録用リンクは javascript: で始まる', href.startsWith('javascript:'), href);
const linkPrevented = await page.$eval('#bookmarklet-link', (el) => {
  const ev = new MouseEvent('click', { bubbles: true, cancelable: true });
  el.dispatchEvent(ev);
  return ev.defaultPrevented;
}).catch(() => null);
check('登録用リンクのクリックは何も実行しない', linkPrevented === true, linkPrevented);
const shownCode = await page.$eval('#bookmarklet-code', (e) => e.value).catch(() => null);
check('表示用コードは javascript: で始まり、リンクと同じ', shownCode !== null && shownCode.startsWith('javascript:') && href === shownCode, { shownCode });

// 実際のページでコードを動かし、クリップボードの内容をアプリへ貼る(外部通信なし。ページは route で返す)
await ctx.grantPermissions(['clipboard-read', 'clipboard-write']);
await ctx.route('https://page.test/**', (r) => r.fulfill({ contentType: 'text/html', body: '<title>  Foo \n Bar </title><p>x</p>' }));
const src = await ctx.newPage();
await src.goto('https://page.test/');
await src.bringToFront();
// 表示されたコードを、そのままブックマークの URL にしたもの(手動登録)として押した場合
await src.evaluate((h) => { const a = document.createElement('a'); a.href = h; document.body.appendChild(a); a.click(); }, shownCode || '');
const clip = await src.evaluate(() => navigator.clipboard.readText()).catch((e) => String(e));
check('ブックマークレットは「タイトル+改行+URL」をコピーする', JSON.stringify(clip.split(/\r?\n/)) === JSON.stringify(['Foo Bar', 'https://page.test/']), clip);
await src.close();
await page.bringToFront();
await freshAddForm(page);
await paste(page, clip);
f = await fields(page);
check('コピーした内容を貼ると URL とタイトルが入る', f.url === 'https://page.test/' && f.title === 'Foo Bar', f);

// 保存でフォームがリセットされても、手動登録用のコード欄は空にならない
await open(page, []);
await add(page, 'SAVED');
check('保存後もコード欄が空でない', (await page.$eval('#bookmarklet-code', (e) => e.value)).length > 0);

// コード欄(手動登録用): フォームの外にあり、ラベルがあり、他の入力欄と同じ見た目
await freshAddForm(page);
await page.fill('#new-url', 'https://enter.example/');
await page.fill('#new-title', 'E');
await page.evaluate(() => { document.getElementById('bookmarklet-code').closest('details').open = true; });
await page.focus('#bookmarklet-code');
await page.keyboard.press('Enter');
const savedCount = await page.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data') || '[]').length);
check('コード欄で Enter を押しても保存されない', savedCount === 0 && (await page.$eval('#add-panel', (e) => !e.hidden)), { savedCount });
check('コード欄にラベルがある', await page.$eval('label[for="bookmarklet-code"]', (e) => e.textContent.trim().length > 0).catch(() => false));
const look = await page.evaluate(() => {
  const s = (id) => { const c = getComputedStyle(document.getElementById(id)); return [c.paddingLeft, c.borderTopColor, c.fontSize].join('|'); };
  return [s('bookmarklet-code'), s('new-url')];
});
check('コード欄の見た目が他の入力欄と同じ', look[0] === look[1], look);

// 実際の貼り付け(Ctrl+V)と、javascript: の href としての実行
async function realPaste(p, text) {
  await p.evaluate((t) => navigator.clipboard.writeText(t), text);
  await p.focus('#new-url');
  await p.keyboard.press('Control+V');
}
await freshAddForm(page);
await realPaste(page, 'Example Domain\r\nhttps://example.com/');
f = await fields(page);
check('Ctrl+V で、2行の貼り付けが URL とタイトルに入る', f.url === 'https://example.com/' && f.title === 'Example Domain', f);
await freshAddForm(page);
await realPaste(page, 'https://a.example.com/');
f = await fields(page);
check('Ctrl+V で、URL だけの貼り付けはホスト名がタイトルになる', f.url === 'https://a.example.com/' && f.title === 'a.example.com', f);

const linkHref = await page.$eval('#bookmarklet-link', (e) => e.getAttribute('href'));
const src2 = await ctx.newPage();
await src2.goto('https://page.test/');
await src2.bringToFront();
await src2.evaluate((h) => { const a = document.createElement('a'); a.href = h; document.body.appendChild(a); a.click(); }, linkHref);
await src2.waitForTimeout(300);
const clip2 = await src2.evaluate(() => navigator.clipboard.readText()).catch((e) => String(e));
check('登録用リンクの href としてコードを実行しても、タイトルと URL がコピーされる', JSON.stringify(clip2.split(/\r?\n/)) === JSON.stringify(['Foo Bar', 'https://page.test/']), clip2);
await src2.close();

// 行のボタンは、文字ではなくアイコン(名前は aria-label)
await open(page, [bm(0, { loginId: 'u', loginPassword: 'p' })]);
const idBtn = await page.$eval('.card--list [data-action="copy-login-id"]', (e) => ({ label: e.getAttribute('aria-label'), text: e.textContent.trim(), svg: !!e.querySelector('svg') }));
check('ID のボタンはアイコンで、名前が付く', idBtn.label === 'ログインIDをコピー' && idBtn.text === '' && idBtn.svg, idBtn);

// メモが無い行は、ホスト名を 2 行目に出す。メモがあればメモ
await open(page, [bm(0, { memo: null }), bm(1, { memo: 'M1' })]);
const subs = await page.$$eval('.card--list .row-memo-preview', (els) => els.map((e) => e.textContent));
check('メモが無い行はホスト名、あればメモ', JSON.stringify(subs) === JSON.stringify(['e0.example.com', 'M1']), subs);

// UNC の行(ドメインなし)は、2 行目が無くても崩れず、行が描画される
await open(page, [bm(0, { url: '\\\\srv\\share\\a', scheme: 'unc', domain: null, memo: null })]);
check('UNC の行が描画される', (await titles(page)).length === 1);
const secondLine = () => page.evaluate(() => { const e = document.querySelector('.card--list .row-memo-preview'); return e ? e.textContent : null; });
check('UNC の行は、2 行目にパスが出る', (await secondLine()) === '\\\\srv\\share\\a');
await open(page, [bm(0, { url: 'file:///C:/docs/a.txt', scheme: 'file', domain: null, memo: null })]);
check('file: の行は、2 行目にパスが出る', (await secondLine()) === 'file:///C:/docs/a.txt');

// 長いタグ 1 個でも、チップはカードの幅を使い、3 行に折れない(2 行以内)
await open(page, [bm(0, { tags: ['プロジェクト管理システム運用手順書(2026年度版)', 'a', 'b'], loginId: 'u', loginPassword: 'p' })]);
const chipH = await page.$eval('.card--list .row-tag', (e) => e.getBoundingClientRect().height);
check('長いタグのチップは 2 行以内', chipH < 50, chipH);

// 長いタグ名: 省略されず、チップが 3 行を超えるぶんだけ +N になる
const longTag = 'プロジェクト管理システム運用手順書(2026年度版)';
await open(page, [bm(0, { tags: [longTag].concat(Array.from({ length: 40 }, (_, i) => 'a' + (i + 1))) })]); // チップがカードの全幅を使うので、3 行を超えるだけの数を付ける
const chipInfo = await page.evaluate(() => {
  const card = document.querySelector('.card--list'); // 行は、付いているタグの区画ごとに出るので、最初の 1 枚だけを見る
  const hidden = card.querySelectorAll('.row-tags .row-tag[hidden]').length;
  const more = card.querySelector('.row-tags .row-tag-more');
  const first = card.querySelector('.row-tags .row-tag');
  return { hidden, more: more ? more.textContent : null, first: first.textContent, overflow: getComputedStyle(first).textOverflow };
});
check('長いタグ名は省略されない', chipInfo.first === longTag && chipInfo.overflow !== 'ellipsis', chipInfo);
check('チップは 3 行まで。残りは +N', chipInfo.hidden > 0 && chipInfo.more === '+' + chipInfo.hidden, chipInfo);
const rowInfo = await page.$$eval('#tag-popover .filter-row-name', (els, name) => els.filter((e) => e.textContent === name).map((e) => getComputedStyle(e).textOverflow), longTag);
check('タグのパネルの行は名前を省略しない', rowInfo.length === 1 && rowInfo[0] !== 'ellipsis', rowInfo);

// 編集フォームが区画の中で出て、入力中の内容が、グリッドの再描画で消えない
await open(page, [bm(0, { tags: ['t1'] }), bm(1, { tags: ['t1'] })]);
await page.click('.card--list [data-action="edit"]');
await page.fill('#edit-memo', 'draft');
await pickTag(page, 't1');
check('編集フォームが全幅の 1 枚で出て、入力が残る', (await page.$$('#edit-memo')).length === 1 && (await page.$eval('#edit-memo', (e) => e.value)) === 'draft');

// 詳細パネル: 項目が出て、パスワードは伏せ字(値は出さない)。回数が出る
await open(page, [bm(0, { loginId: 'user01', loginPassword: 'secret-pw', memo: 'M' })]);
await page.click('.card--list', { position: { x: 6, y: 6 } });
const det = await page.$eval('#detail', (e) => e.textContent);
check('詳細にパスワードの値は出ない', !det.includes('secret-pw') && det.includes('●●●●●●●●'), det);
check('詳細に回数と注記が出る', det.includes('直近28日に開いた回数') && det.includes('パスワードは平文で保存されます'), det);

// 空の画面: ブックマーク 0 件のとき、案内が出て、タグ行(#tag-section・#tag-bar)は無い
await open(page, []);
check('0 件のとき案内が出る', (await page.$eval('#bookmark-list', (e) => e.textContent)).includes('ブックマークがありません'));
check('タグ行(#tag-section・#tag-bar)は無い', (await page.$('#tag-section')) === null && (await page.$('#tag-bar')) === null);

// ===== グループ(データ層) =====
async function importJson(p, obj) {
  await p.evaluate(() => { window.confirm = () => true; });
  await p.setInputFiles('#import-file', { name: 'x.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(obj)) });
  await p.waitForTimeout(200);
}
const storedJson = (p, k) => p.evaluate((key) => JSON.parse(localStorage.getItem(key)), k);

// 旧データ(groups なし)は読み込め、旧キーの値はグループの並びとして読まれず、削除される
await open(page, [bm(0, { tags: ['t'] }), bm(1)]);
await page.evaluate(() => localStorage.setItem('bookmarks_group_order', JSON.stringify(['t'])));
await page.reload();
check('旧キー bookmarks_group_order は削除される', (await page.evaluate(() => localStorage.getItem('bookmarks_group_order'))) === null);
await add(page, 'G0');
const savedOld = await storedJson(page, 'bookmarks_data');
check('旧データを保存すると、groupName は空で、groups のキーは無い', JSON.stringify(savedOld.map((b) => b.groupName)) === JSON.stringify(['', '', '']) && savedOld.every((b) => !('groups' in b)), savedOld);

// v3 の複数グループは、先頭の空でないものだけが groupName になる。表記は揃う(インポートの検証を通す)
await open(page, []);
await importJson(page, { version: 3, bookmarks: [bm(0, { groups: ['Work', ' work ', 5, '', 'Home'] }), bm(1, { groups: ['WORK'] })], groupOrder: ['home', 'work'] });
const imp = await storedJson(page, 'bookmarks_data');
check('v3 の groups は先頭だけが groupName になり、表記が揃う', JSON.stringify(imp.map((b) => b.groupName)) === JSON.stringify(['Work', 'Work']) && imp.every((b) => !('groups' in b)), imp);
check('v3 の groupOrder が保存される(使われなくなった home は外れる)', JSON.stringify(await storedJson(page, 'bookmarks_groups_order')) === JSON.stringify(['work']), await storedJson(page, 'bookmarks_groups_order'));
await importJson(page, { version: 3, bookmarks: [bm(0, { groups: ['', ' ', 'B', 'C'] })] });
check('v3 の groups の先頭の空は飛ばす', (await storedJson(page, 'bookmarks_data'))[0].groupName === 'B', await storedJson(page, 'bookmarks_data'));
await importJson(page, { version: 4, bookmarks: [bm(0, { groupName: 7 }), bm(1, { groupName: null }), bm(2, { groupName: ['x'] }), bm(3, { groupName: '  ' })] });
const badG = await storedJson(page, 'bookmarks_data');
check('v4 の不正な groupName は空になり、ブックマークは残る', badG.length === 4 && badG.every((b) => b.groupName === ''), badG);

// v2 の groupOrder(旧: タグのキー)と、配列だけの旧式は、グループの並びとして読まない
await importJson(page, { version: 2, bookmarks: [bm(0, { groups: ['a'] })], groupOrder: ['a'] });
check('v2 の groupOrder は無視される', JSON.stringify(await storedJson(page, 'bookmarks_groups_order')) === JSON.stringify([]));
await importJson(page, [bm(0)]);
check('配列だけの旧式でも、groupOrder は空', JSON.stringify(await storedJson(page, 'bookmarks_groups_order')) === JSON.stringify([]));

// エクスポートは version 4 で、groupName と groupOrder を含む(groups は無い)
await open(page, [bm(0, { groupName: 'g1' })]);
const [dl] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
const exported = JSON.parse(await (await import('node:fs/promises')).readFile(await dl.path(), 'utf8'));
check('エクスポートは version 4 で groupName を含む', exported.version === 4 && exported.bookmarks[0].groupName === 'g1' && !('groups' in exported.bookmarks[0]) && Array.isArray(exported.groupOrder), exported);

// ===== グループ(区画・絞り込み・パネル) =====
const sections = () => page.$$eval('.tag-group', (els) => els.map((e) => e.getAttribute('data-group') + ':' + e.querySelectorAll('.card--list').length));

// 旧データ(groups なし)は、全件が「グループなし」の 1 区画
await open(page, [bm(0, { tags: ['t'] }), bm(1)]);
check('旧データは全件が「グループなし」の区画', JSON.stringify(await sections()) === JSON.stringify([':2']), await sections());

// 区画はグループごと。旧データの複数所属は、先頭のグループの区画だけに出る(重複しない)。グループなしは最後
await open(page, [bm(0, { groups: ['仕事', '資料室'], tags: ['t1'] }), bm(1, { groupName: '仕事', tags: ['t2'] }), bm(2, { groupName: '' }), bm(3, { groupName: '資料室' })]);
check('区画はグループごと(先頭のグループだけ。グループなしは最後)', JSON.stringify(await sections()) === JSON.stringify(['仕事:2', '資料室:1', ':1']), await sections());
const heads = await page.$$eval('.tag-group-head', (els) => els.map((e) => e.textContent));
check('区画の見出しに名前と件数', heads[0].indexOf('仕事') !== -1 && heads[0].indexOf('2') !== -1, heads);
check('グループなしの区画の見出し', heads[heads.length - 1].startsWith('グループなし'), heads);
check('行は 1 回だけ出る', (await page.$$('.card--list[data-card-id="i0"]')).length === 1);

// HTML の特殊文字を含むグループ名でも、見出しにそのまま出る
await open(page, [bm(0, { groupName: '<b>&"' })]);
const specialHead = await page.$eval('.tag-group-head', (e) => e.textContent);
check('特殊文字のグループ名が見出しにそのまま出る', specialHead.startsWith('<b>&"'), specialHead);

// ヘッダーのパネルで、グループを絞り込む。タグの絞り込みとは AND
await open(page, [bm(0, { groupName: '仕事', tags: ['t1'] }), bm(1, { groupName: '仕事', tags: ['t2'] }), bm(2, { groupName: '資料室' }), bm(3)]);
await page.click('#group-filter-btn');
check('パネルが開く', (await page.$eval('#group-popover', (e) => !e.hidden)) && (await page.$eval('#group-filter-btn', (e) => e.getAttribute('aria-expanded'))) === 'true');
await page.click('#group-popover [data-filter-key="資料室"]');
check('グループで絞ると、その区画だけ', JSON.stringify(await sections()) === JSON.stringify(['資料室:1']), await sections());
check('パネルは選んだら閉じる', await page.$eval('#group-popover', (e) => e.hidden));
await pickTag(page, 't2');
check('グループとタグは AND(該当なしなら区画が無い)', (await sections()).length === 0);
await page.click('#filter-clear-btn');
check('解除でグループとタグの両方が外れる', JSON.stringify(await sections()) === JSON.stringify(['仕事:2', '資料室:1', ':1']), await sections());

// 同名のタグとグループは、別の絞り込みとして動く
await open(page, [bm(0, { groupName: 'x', tags: ['y'] }), bm(1, { groupName: 'y', tags: ['x'] })]);
await page.click('#group-filter-btn');
await page.click('#group-popover [data-filter-key="x"]');
check('グループ x は、タグ x の行を巻き込まない', (await titles(page)).join() === 'T0', await titles(page));

// 絞り込み中のグループが無くなったら、絞り込みが外れる(画面が空にならない)
await open(page, [bm(0, { groupName: 'solo' }), bm(1, { groupName: 'other' })]);
await page.click('#group-filter-btn');
await page.click('#group-popover [data-filter-key="solo"]');
await page.click('.card--list [data-action="delete"]');
await waitCards(page, 1);
check('絞り込み中のグループが消えたら、残りが出る', (await titles(page)).length === 1, await titles(page));

// 最後の 1 件が別のグループへ移ると、並びから外れ、絞り込みも外れる
await open(page, [bm(0, { groupName: 'solo' }), bm(1, { groupName: 'other' })]);
await page.evaluate(() => localStorage.setItem('bookmarks_groups_order', JSON.stringify(['solo', 'other'])));
await page.reload();
await page.click('#group-filter-btn');
await page.click('#group-popover [data-filter-key="solo"]');
await page.click('.card--list [data-action="edit"]');
await page.fill('#edit-group-text', 'other');
await page.click('[data-edit-form] button[type=submit]');
check('移ったグループは並びから外れる', JSON.stringify(await storedJson(page, 'bookmarks_groups_order')) === JSON.stringify(['other']), await storedJson(page, 'bookmarks_groups_order'));
check('移ったあと、絞り込みが外れる', JSON.stringify(await sections()) === JSON.stringify(['other:2']), await sections());

// 検索の対象にグループ名を含める。0 件の区画は見出しごと隠す
await open(page, [bm(0, { groupName: '営業部' }), bm(1, { groupName: '開発部' })]);
await page.fill('#search-input', '営業');
check('グループ名で検索できる', JSON.stringify(await sections()) === JSON.stringify(['営業部:1']), await sections());

// Escape: パネルが開いているとき、Escape はパネルを閉じる
await open(page, [bm(0, { groupName: 'g' })]);
await page.click('#group-filter-btn');
await page.keyboard.press('Escape');
check('Escape でパネルが閉じる', await page.$eval('#group-popover', (e) => e.hidden));

// storage イベント: 別のタブが書いた旧形式(groups)も、移行を通して取り込む
await open(page, []);
await page.evaluate(() => {
  localStorage.setItem('bookmarks_data', JSON.stringify([{ id: 's0', url: 'https://s.example.com', title: 'S', tags: [], groups: ['a', 'b'], order: 0 }]));
  window.dispatchEvent(new StorageEvent('storage', { key: 'bookmarks_data' }));
});
check('storage イベントの取り込みでも、区画は先頭のグループだけ', JSON.stringify(await sections()) === JSON.stringify(['a:1']), await sections());
await add(page, 'S2');
const afterStorage = await storedJson(page, 'bookmarks_data');
check('storage イベントの取り込み後の保存に groups は無い', afterStorage.every((b) => !('groups' in b)) && afterStorage[0].groupName === 'a', afterStorage);

// ===== グループ(追加・編集フォーム、詳細パネル) =====
// 追加フォーム: グループは 1 行の入力。自動では入らない
await open(page, [bm(0, { groupName: '既存', tags: ['ai'] })]);
await page.click('#toggle-add-btn');
await page.fill('#new-url', 'https://ai.example.com');
check('追加フォームのグループは自動で入らない', (await page.$eval('#new-group-text', (e) => e.value)) === '');
check('グループのチップ・候補の欄は無い', (await page.$('#new-group-chips')) === null && (await page.$('#new-group-suggest')) === null);
const groupOptions = await page.$$eval('#group-options option', (els) => els.map((e) => e.value));
check('グループの候補(datalist)に既存のグループが出る', JSON.stringify(groupOptions) === JSON.stringify(['既存']), groupOptions);
await page.fill('#new-title', 'G1');
await page.fill('#new-group-text', '新規グループ');
await page.click('#add-form button[type=submit]');
const savedG = await page.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data')).find((b) => b.title === 'G1').groupName);
check('追加フォームで入れたグループが保存される', savedG === '新規グループ', savedG);
check('保存後、グループの入力欄は空に戻る', (await page.$eval('#new-group-text', (e) => e.value)) === '');

// 既存のグループは、入力すると表記が揃う(大文字小文字違いでも)
await open(page, [bm(0, { groupName: 'Work' })]);
await page.click('#toggle-add-btn');
await page.fill('#new-url', 'https://x.example.com');
await page.fill('#new-title', 'G2');
await page.fill('#new-group-text', 'work');
await page.click('#add-form button[type=submit]');
const savedG2 = await page.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data')).find((b) => b.title === 'G2').groupName);
check('既存のグループの表記に揃う', savedG2 === 'Work', savedG2);

// 編集フォーム: グループの入力中の内容が、再描画(検索)で消えない。保存で反映される。空にもできる
await open(page, [bm(0, { groupName: 'g1', tags: ['t1'] })]);
await page.click('.card--list [data-action="edit"]');
check('編集フォームに今のグループが入る', (await page.$eval('#edit-group-text', (e) => e.value)) === 'g1');
await page.fill('#edit-group-text', 'g2');
await page.fill('#search-input', 'T');
check('編集中のグループが再描画で消えない', (await page.$eval('#edit-group-text', (e) => e.value)) === 'g2');
await page.click('[data-edit-form] button[type=submit]');
check('編集で変えたグループが保存される', (await storedJson(page, 'bookmarks_data'))[0].groupName === 'g2');
await page.click('.card--list [data-action="edit"]');
await page.fill('#edit-group-text', '');
await page.click('[data-edit-form] button[type=submit]');
check('編集でグループを空にできる', (await storedJson(page, 'bookmarks_data'))[0].groupName === '');

// 詳細パネルに「グループ」の項目が出る(グループが無いときは出さない)
await open(page, [bm(0, { groupName: '仕事' }), bm(1)]);
await page.click('.tag-group[data-group="仕事"] .card--list', { position: { x: 6, y: 6 } });
const detG = await page.$eval('#detail', (e) => e.textContent);
check('詳細にグループが出る', detG.includes('グループ仕事'), detG);
await page.click('.tag-group[data-group=""] .card--list', { position: { x: 6, y: 6 } });
check('グループが無いブックマークの詳細には、グループの項目が出ない', !(await page.$eval('#detail', (e) => e.textContent)).includes('グループ'));

// ===== 管理モーダルのタブ順(グループ → タグ) =====
await open(page, [bm(0, { groupName: 'a', tags: ['x'] })]);
await page.click('#tag-manage-open-btn');
const tabOrder = await page.$$eval('.manage-tabs [data-manage-tab]', (els) => els.map((e) => e.dataset.manageTab));
const tabSel = await page.$$eval('.manage-tabs [data-manage-tab]', (els) => els.map((e) => e.getAttribute('aria-selected')));
check('管理モーダルは「グループ」のタブが先頭で、開くと選ばれている', JSON.stringify(tabOrder) === JSON.stringify(['group', 'tag']) && JSON.stringify(tabSel) === JSON.stringify(['true', 'false']), { tabOrder, tabSel });
check('管理モーダルのタイトルは「グループ・タグの管理」', (await page.$eval('#tag-manage-title', (e) => e.textContent.trim())) === 'グループ・タグの管理');
check('開いた直後の一覧はグループ', JSON.stringify(await page.$$eval('#tag-manage-list .tag-manage-name', (els) => els.map((e) => e.textContent))) === JSON.stringify(['a']));
await page.click('[data-manage-tab="tag"]');
await page.click('#tag-manage-close-btn');
await page.click('#tag-manage-open-btn');
check('開き直すと、また「グループ」が選ばれている', (await page.$eval('[data-manage-tab="group"]', (e) => e.getAttribute('aria-selected'))) === 'true');
await page.click('#tag-manage-close-btn');

// ===== グループ(管理: 改名・統合・削除・並べ替え) =====
const mdata = [bm(0, { groupName: 'a', tags: ['x'] }), bm(1, { groupName: 'b' }), bm(2, { groupName: 'c' })];
await open(page, mdata);
check('管理ボタンの名前', (await page.$eval('#tag-manage-open-btn', (e) => e.textContent.trim())) === '管理');
await page.click('#tag-manage-open-btn');
await page.click('[data-manage-tab="group"]');
const rowNames = () => page.$$eval('#tag-manage-list .tag-manage-name', (els) => els.map((e) => e.textContent));
check('グループのタブに、グループが並ぶ(名前順)', JSON.stringify(await rowNames()) === JSON.stringify(['a', 'b', 'c']), await rowNames());
await page.click('[data-manage-tab="tag"]');
check('タグのタブには、並べ替えの操作が無い', (await page.$$eval('#tag-manage-list [data-action="move-tag-up"]', (e) => e.length)) === 0);
check('タグのタブには、タグが並ぶ', JSON.stringify(await rowNames()) === JSON.stringify(['x']), await rowNames());
await page.click('[data-manage-tab="group"]');

// 並べ替え(▼)は groupOrder に保存され、別のタブにも届く
const tabM = await ctx.newPage();
await open(tabM, undefined);
await page.click('#tag-manage-list [data-action="move-tag-down"][data-tag="a"]');
check('▼ で並びが変わり、保存される', JSON.stringify(await rowNames()) === JSON.stringify(['b', 'a', 'c']) && JSON.stringify(await storedJson(page, 'bookmarks_groups_order')) === JSON.stringify(['b', 'a', 'c']), await rowNames());
await tabM.waitForTimeout(300);
await tabM.click('#group-filter-btn');
const orderM = await tabM.$$eval('#group-popover .filter-row-name', (els) => els.map((e) => e.textContent));
check('並びが別のタブにも届く', JSON.stringify(orderM) === JSON.stringify(['すべて', 'b', 'a', 'c']), orderM);
await tabM.close();

// 改名: 既存の名前にすると統合される(確認を経る)。同名のタグには影響しない
await page.click('#tag-manage-list [data-action="edit-tag"][data-tag="c"]');
await page.fill('.tag-rename-input', 'A');
await page.click('.tag-rename-form button[type=submit]');
const confirmText = await page.$eval('#tag-manage-list', (e) => e.textContent);
check('改名の確認に、影響するブックマークが出る', confirmText.includes('T2'), confirmText);
await page.click('[data-action="apply-rename"]');
const afterRename = await storedJson(page, 'bookmarks_data');
check('改名で統合され、表記は既存に揃う', afterRename[2].groupName === 'a', afterRename[2]);
check('同名のタグは変わらない', JSON.stringify(afterRename[0].tags) === JSON.stringify(['x']));

// 改名(統合でない): 新しい名前になる
await page.click('#tag-manage-list [data-action="edit-tag"][data-tag="b"]');
await page.fill('.tag-rename-input', 'B2');
await page.click('.tag-rename-form button[type=submit]');
await page.click('[data-action="apply-rename"]');
check('改名で新しい名前になる', (await storedJson(page, 'bookmarks_data'))[1].groupName === 'B2');

// 削除: グループだけ外れ、ブックマークは残る
await page.click('#tag-manage-list [data-action="delete-tag"][data-tag="b2"]');
await page.click('[data-action="confirm-delete-tag"]');
const afterDelete = await storedJson(page, 'bookmarks_data');
check('グループの削除はブックマークを残す', afterDelete.length === 3 && afterDelete[1].groupName === '', afterDelete);

// 絞り込み中のグループを改名すると、絞り込みが新しい名前へ引き継がれる
await open(page, [bm(0, { groupName: 'old' })]);
await page.click('#group-filter-btn');
await page.click('#group-popover [data-filter-key="old"]');
await page.click('#tag-manage-open-btn');
await page.click('[data-manage-tab="group"]');
await page.click('#tag-manage-list [data-action="edit-tag"][data-tag="old"]');
await page.fill('.tag-rename-input', 'new');
await page.click('.tag-rename-form button[type=submit]');
await page.click('[data-action="apply-rename"]');
await page.keyboard.press('Escape');
check('絞り込みが新しい名前へ引き継がれる', (await page.$$eval('.tag-group', (e) => e.map((x) => x.getAttribute('data-group')))).join() === 'new');

// 同名のタグとグループ: タグの改名は、グループの絞り込み・並びに影響しない
await open(page, [bm(0, { groupName: 'same', tags: ['same'] })]);
await page.click('#group-filter-btn');
await page.click('#group-popover [data-filter-key="same"]');
await page.click('#tag-manage-open-btn');
await page.click('[data-manage-tab="tag"]');
await page.click('#tag-manage-list [data-action="edit-tag"][data-tag="same"]');
await page.fill('.tag-rename-input', 'renamed');
await page.click('.tag-rename-form button[type=submit]');
await page.click('[data-action="apply-rename"]');
await page.keyboard.press('Escape');
const sameState = await page.evaluate(() => ({ data: JSON.parse(localStorage.getItem('bookmarks_data'))[0], sections: Array.prototype.map.call(document.querySelectorAll('.tag-group'), (e) => e.getAttribute('data-group')) }));
check('タグを改名しても、同名のグループと絞り込みは変わらない', sameState.data.groupName === 'same' && sameState.data.tags[0] === 'renamed' && sameState.sections.join() === 'same', sameState);

// ===== 最終レビューの指摘 =====
// 2 つのタブ: 片方でインポートした groupOrder が、もう片方の再描画(storage イベント)で消えない
await open(page, [bm(0, { groupName: 'c' }), bm(1, { groupName: 'a' })]);
await page.evaluate(() => localStorage.setItem('bookmarks_groups_order', JSON.stringify(['c', 'a']))); // 別のタブが、古い並びを持っている状態にする
await page.reload();
const tabB = await ctx.newPage();
await open(tabB, undefined);
await importJson(page, { version: 4, bookmarks: [bm(0, { groupName: 'z' }), bm(1, { groupName: 'b' })], groupOrder: ['z', 'b'] });
await tabB.waitForTimeout(500);
check('インポートした groupOrder が、別のタブの再描画で消えない', JSON.stringify(await storedJson(page, 'bookmarks_groups_order')) === JSON.stringify(['z', 'b']), await storedJson(page, 'bookmarks_groups_order'));
await tabB.click('#group-filter-btn');
const orderB = await tabB.$$eval('#group-popover .filter-row-name', (els) => els.map((e) => e.textContent));
check('別のタブにも、インポートした並びが出る', JSON.stringify(orderB) === JSON.stringify(['すべて', 'z', 'b']), orderB);
await tabB.close();

// グループのパネルが開いているとき、検索欄の Escape は、検索ではなくパネルを閉じる
await open(page, [bm(0, { groupName: 'g' })]);
await page.fill('#search-input', 'T0');
await page.click('#group-filter-btn');
await page.focus('#search-input');
await page.keyboard.press('Escape');
check('パネルが開いているとき、検索欄の Escape はパネルを閉じ、検索は残る', (await page.$eval('#group-popover', (e) => e.hidden)) && (await page.$eval('#search-input', (e) => e.value)) === 'T0');

// ===== タグの手動の並びは持たない(名前順) =====
const tagTiles = (p) => p.$$eval('#tag-popover [data-filter-key]', (els) => els.map((e) => e.getAttribute('data-filter-key')));
await open(page, [bm(0, { tags: ['a', 'b'] })]);
await page.evaluate(() => localStorage.setItem('bookmarks_tag_order', JSON.stringify(['b', 'a'])));
await page.reload();
check('旧キー bookmarks_tag_order は起動時に消え、タグは名前順', (await page.evaluate(() => localStorage.getItem('bookmarks_tag_order'))) === null && JSON.stringify(await tagTiles(page)) === JSON.stringify(['a', 'b']), await tagTiles(page));
await importJson(page, { version: 4, bookmarks: [bm(0, { tags: ['a', 'b'] })], tagOrder: ['b', 'a'] });
check('tagOrder 入りのファイルをインポートしても、保存されず名前順', (await page.evaluate(() => localStorage.getItem('bookmarks_tag_order'))) === null && JSON.stringify(await tagTiles(page)) === JSON.stringify(['a', 'b']), await tagTiles(page));
const [dlTag] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
const exportedTag = JSON.parse(await (await import('node:fs/promises')).readFile(await dlTag.path(), 'utf8'));
check('エクスポートに tagOrder が無い', !('tagOrder' in exportedTag), Object.keys(exportedTag));

// ===== タグの絞り込みのパネル =====
const panelRows = (p, id) => p.$$eval('#' + id + ' .filter-row', (els) => els.map((e) => e.querySelector('.filter-row-name').textContent + ':' + e.querySelector('.filter-row-count').textContent));
const tagBtn = (p) => p.$eval('#tag-filter-btn', (e) => ({ text: e.textContent, title: e.title, active: e.classList.contains('active'), expanded: e.getAttribute('aria-expanded') }));
const hiddenOf = (p, sel) => p.$eval(sel, (e) => e.hidden);
await open(page, [bm(0, { tags: ['b'], groupName: 'g1' }), bm(1, { tags: ['a', 'b'] }), bm(2, { groupName: 'g1' })]);
await page.click('#tag-filter-btn');
check('タグのボタンでパネルが開く', !(await hiddenOf(page, '#tag-popover')) && (await tagBtn(page)).expanded === 'true');
check('タグのパネルの行は「すべて」+名前順+「タグなし」で件数付き', JSON.stringify(await panelRows(page, 'tag-popover')) === JSON.stringify(['すべて:3', 'a:1', 'b:2', 'タグなし:1']), await panelRows(page, 'tag-popover'));
await page.click('#tag-popover [data-filter-key="b"]');
let tb = await tagBtn(page);
check('タグを選ぶと絞り込まれ、パネルが閉じ、ボタンが「タグ: b」', JSON.stringify(await titles(page)) === JSON.stringify(['T0', 'T1']) && (await hiddenOf(page, '#tag-popover')) && tb.text === 'タグ: b' && tb.title === 'タグ: b' && tb.active && tb.expanded === 'false', { t: await titles(page), tb });
await pickTag(page, 'b');
tb = await tagBtn(page);
check('同じタグをもう一度選ぶと外れる', (await titles(page)).length === 3 && tb.text === 'タグ' && !tb.active, tb);
await page.click('#tag-filter-btn');
await page.click('#tag-popover [data-filter-none]');
check('「タグなし」を選ぶと、タグが 0 個の行だけ', JSON.stringify(await titles(page)) === JSON.stringify(['T2']) && (await tagBtn(page)).text === 'タグ: タグなし', await titles(page));
await page.click('#tag-filter-btn');
await page.click('#tag-popover [data-filter-all]');
check('「すべて」でタグの絞り込みが外れる', (await titles(page)).length === 3 && !(await tagBtn(page)).active);
await page.click('#group-filter-btn');
await page.click('#group-popover [data-filter-key="g1"]');
await pickTag(page, 'b');
check('タグとグループの絞り込みは AND', JSON.stringify(await titles(page)) === JSON.stringify(['T0']), await titles(page));
await page.click('#tag-filter-btn');
await page.click('#group-filter-btn');
check('グループのパネルを開くと、タグのパネルは閉じる', (await hiddenOf(page, '#tag-popover')) && !(await hiddenOf(page, '#group-popover')) && (await tagBtn(page)).expanded === 'false');
await page.click('#tag-filter-btn');
check('タグのパネルを開くと、グループのパネルは閉じる', !(await hiddenOf(page, '#tag-popover')) && (await hiddenOf(page, '#group-popover')) && (await page.$eval('#group-filter-btn', (e) => e.getAttribute('aria-expanded'))) === 'false');
await page.keyboard.press('Escape');
check('Escape でタグのパネルが閉じ、ボタンにフォーカスが戻る', (await hiddenOf(page, '#tag-popover')) && (await page.evaluate(() => document.activeElement.id)) === 'tag-filter-btn');
await page.click('#tag-filter-btn');
await page.click('#result-count');
check('外のクリックでタグのパネルが閉じる', await hiddenOf(page, '#tag-popover'));
await page.click('#tag-filter-btn');
await page.focus('#search-input');
await page.keyboard.press('Escape');
check('パネルが開いているとき、空の検索欄の Escape は絞り込みを外さず、パネルだけ閉じる', (await hiddenOf(page, '#tag-popover')) && (await tagBtn(page)).text === 'タグ: b' && JSON.stringify(await titles(page)) === JSON.stringify(['T0']), await tagBtn(page));
check('ヘルプの Esc の説明が「グループ・タグのパネル」', (await page.$eval('#help-panel', (e) => e.textContent)).includes('グループ・タグのパネル'));

// パネルを開くと、フォーカスがパネルの中へ入る(選択中の行、無ければ「すべて」)
const activeRow = (p) => p.evaluate(() => { var a = document.activeElement; return a ? (a.hasAttribute('data-filter-all') ? 'all' : a.getAttribute('data-filter-key')) : null; });
await page.click('#filter-clear-btn');
for (const [kind, btn, pop, key] of [['タグ', '#tag-filter-btn', '#tag-popover', 'b'], ['グループ', '#group-filter-btn', '#group-popover', 'g1']]) {
  await page.click(btn);
  check(kind + 'のパネル(絞り込みなし): フォーカスは「すべて」の行', (await activeRow(page)) === 'all', await activeRow(page));
  await page.click(pop + ' [data-filter-key="' + key + '"]');
  await page.click(btn);
  check(kind + 'のパネル(絞り込み中): フォーカスは選択中の行', (await activeRow(page)) === key, await activeRow(page));
  await page.keyboard.press('Escape');
  check(kind + 'のパネル: フォーカス中の行から Escape で閉じ、ボタンへ戻る', (await hiddenOf(page, pop)) && (await page.evaluate(() => document.activeElement.id)) === btn.slice(1), await page.evaluate(() => document.activeElement.id));
  await page.click('#filter-clear-btn');
}

// 狭い幅(400x740)でも、パネルは画面からはみ出さない
const vpPrev = page.viewportSize();
await page.setViewportSize({ width: 400, height: 740 });
for (const [btn, pop] of [['#tag-filter-btn', '#tag-popover'], ['#group-filter-btn', '#group-popover']]) {
  await page.click(btn);
  const r = await page.$eval(pop, (e) => { var b = e.getBoundingClientRect(); return { left: b.left, right: b.right, bottom: b.bottom, vw: window.innerWidth, vh: window.innerHeight }; });
  check('400px 幅で ' + pop + ' が画面内に収まる', r.left >= 0 && r.right <= r.vw && r.bottom <= r.vh, r);
  await page.keyboard.press('Escape');
}
await page.setViewportSize(vpPrev || { width: 1280, height: 720 });

// 検索ボックスの # 候補で選んでも、ボタンの文字が替わる
await open(page, [bm(0, { tags: ['alpha'] }), bm(1)]);
await page.fill('#search-input', '#al');
await page.click('#tag-search-suggest li[data-tag="alpha"]');
check('# 候補で選ぶと、ボタンが「タグ: alpha」', (await tagBtn(page)).text === 'タグ: alpha' && JSON.stringify(await titles(page)) === JSON.stringify(['T0']), await tagBtn(page));

// 特殊文字のタグ名でも、行とボタンの title が壊れない
await open(page, [bm(0, { tags: ['<b>&"'] })]);
const specialRows = await panelRows(page, 'tag-popover');
await page.click('#tag-filter-btn');
await page.locator('#tag-popover .filter-row').nth(1).click();
tb = await tagBtn(page);
check('特殊文字のタグ名がパネルの行とボタンにそのまま出る', specialRows[1] === '<b>&":1' && tb.title === 'タグ: <b>&"' && tb.text === 'タグ: <b>&"', { specialRows, tb });

// タグが多いときは、パネルの中でスクロールする
await open(page, [bm(0, { tags: Array.from({ length: 60 }, (_, i) => 'tag' + i) })]);
await page.click('#tag-filter-btn');
const pop = await page.$eval('#tag-popover', (e) => ({ h: e.getBoundingClientRect().height, vh: window.innerHeight, sh: e.scrollHeight, ch: e.clientHeight }));
check('タグが 60 個でも、パネルは画面に収まりスクロールできる', pop.h <= pop.vh && pop.sh > pop.ch, pop);

// 「グループなし」を選ぶと、グループの無い行だけになり、ボタンが「グループ: グループなし」
await open(page, [bm(0, { groupName: 'g' }), bm(1)]);
await page.click('#group-filter-btn');
await page.click('#group-popover [data-filter-none]');
check('「グループなし」を選ぶと、グループの無い行だけ', JSON.stringify(await titles(page)) === JSON.stringify(['T1']) && (await page.$eval('#group-filter-btn', (e) => e.textContent)) === 'グループ: グループなし', await titles(page));

// ===== グループの色(タグの色とは別に持つ) =====
const styleH = (p, sel) => p.$eval(sel, (e) => e.style.getPropertyValue('--h').trim());
// colors はグループの色の保存値(省略時は消す)。タグの色は消す
async function openColors(p, data, colors) {
  await open(p, data);
  await p.evaluate((c) => {
    localStorage.removeItem('bookmarks_tag_colors');
    if (c) localStorage.setItem('bookmarks_group_colors', JSON.stringify(c)); else localStorage.removeItem('bookmarks_group_colors');
  }, colors);
  await p.reload();
}
async function openGroupManage(p) {
  await p.click('#tag-manage-open-btn');
  await p.click('[data-manage-tab="group"]');
}
const colorBtn = (key) => '#tag-manage-list .tag-manage-row[data-tag="' + key + '"] .tag-color-btn';
async function slide(p, hue) {
  await p.$eval('#tag-manage-list .tag-color-range', (e, h) => {
    e.value = String(h);
    e.dispatchEvent(new Event('input', { bubbles: true }));
    e.dispatchEvent(new Event('change', { bubbles: true }));
  }, hue);
}

// (a) グループのタブの色の丸・基本の色・「自動」・スライダー
await openColors(page, [bm(0, { groupName: 'g' }), bm(1, { groupName: 'h' })]);
await openGroupManage(page);
check('グループの行に色の丸がある', (await page.$(colorBtn('g'))) !== null);
await page.click(colorBtn('g'));
check('グループの色の丸を押すと、色の選択が開く', (await page.$$('#tag-manage-list .tag-color-swatch')).length === 12);
await page.click('#tag-manage-list .tag-color-swatch[data-hue="140"]');
const gc1 = await storedJson(page, 'bookmarks_group_colors');
check('基本の色を選ぶと、丸の色が変わり、bookmarks_group_colors に保存され、区画も同じ色', (await styleH(page, colorBtn('g'))) === '140' && JSON.stringify(gc1) === JSON.stringify({ g: 140 }) && (await styleH(page, '.tag-group[data-group="g"]')) === '140', gc1);
await page.click('#tag-manage-list [data-action="auto-tag-color"]');
check('「自動」で、キーが bookmarks_group_colors から消える', JSON.stringify(await storedJson(page, 'bookmarks_group_colors')) === JSON.stringify({}), await storedJson(page, 'bookmarks_group_colors'));
await slide(page, 77);
check('スライダーを離すと、グループの色が保存される', JSON.stringify(await storedJson(page, 'bookmarks_group_colors')) === JSON.stringify({ g: 77 }) && (await styleH(page, '.tag-group[data-group="g"]')) === '77', await storedJson(page, 'bookmarks_group_colors'));

// (g) 色の選択を開いている間は、その行の draggable が外れる。Escape は色の選択だけを閉じる
const dragOf = (key) => page.$eval('#tag-manage-list .tag-manage-row[data-tag="' + key + '"]', (e) => e.getAttribute('draggable'));
check('色の選択を開いている行は draggable が外れる(ほかの行はそのまま)', (await dragOf('g')) === null && (await dragOf('h')) === 'true');
await page.click(colorBtn('g'));
check('色の選択を閉じると draggable が戻る', (await dragOf('g')) === 'true' && (await page.$$('#tag-manage-list .tag-color-picker')).length === 0);
await page.click(colorBtn('g'));
await page.keyboard.press('Escape');
check('Escape で色の選択だけが閉じる(モーダルは開いたまま)', (await page.$$('#tag-manage-list .tag-color-picker')).length === 0 && !(await page.$eval('#tag-manage-overlay', (e) => e.hidden)) && (await dragOf('g')) === 'true');

// 管理モーダルのタブを替えると、開いていた色の選択は閉じる(タグとグループのキーが同じでも、選択の状態が混ざらない)
await openColors(page, [bm(0, { groupName: 'same', tags: ['same'] })]);
await openGroupManage(page);
await page.click(colorBtn('same'));
await page.click('[data-manage-tab="tag"]');
check('グループの色の選択を開いたままタグのタブへ替えると、色の選択は閉じている', (await page.$$('#tag-manage-list .tag-color-picker')).length === 0);
await page.click(colorBtn('same'));
await page.click('[data-manage-tab="group"]');
check('タグの色の選択を開いたままグループのタブへ替えると、色の選択は閉じている', (await page.$$('#tag-manage-list .tag-color-picker')).length === 0);

// (b) 同名のタグとグループの色は、互いに影響しない
await openColors(page, [bm(0, { groupName: 'same', tags: ['same'] })]);
await page.click('#tag-filter-btn');
const sameTagHue = await styleH(page, '#tag-popover [data-filter-key="same"]');
await page.keyboard.press('Escape');
await openGroupManage(page);
await page.click(colorBtn('same'));
await slide(page, 100);
await page.keyboard.press('Escape');
await page.keyboard.press('Escape');
await page.click('#tag-filter-btn');
check('グループの色を変えても、同名のタグの色は変わらない', (await page.evaluate(() => localStorage.getItem('bookmarks_tag_colors'))) === null && (await styleH(page, '#tag-popover [data-filter-key="same"]')) === sameTagHue, sameTagHue);
await page.keyboard.press('Escape');
await page.click('#group-filter-btn');
check('グループのパネルの色の点は、グループの色', (await styleH(page, '#group-popover [data-filter-key="same"]')) === '100');
await page.keyboard.press('Escape');
await page.click('#tag-manage-open-btn');
await page.click('[data-manage-tab="tag"]');
await page.click(colorBtn('same'));
await slide(page, 200);
check('タグの色を変えても、同名のグループの区画の色は変わらない', (await styleH(page, '.tag-group[data-group="same"]')) === '100' && JSON.stringify(await storedJson(page, 'bookmarks_tag_colors')) === JSON.stringify({ same: 200 }) && JSON.stringify(await storedJson(page, 'bookmarks_group_colors')) === JSON.stringify({ same: 100 }));

// (c) 改名で色が新しいキーへ移る。統合では既存の色が残る。削除・最後の 1 件の移動で消える
async function renameGroupTo(p, key, name) {
  await p.click('#tag-manage-list [data-action="edit-tag"][data-tag="' + key + '"]');
  await p.fill('.tag-rename-input', name);
  await p.click('.tag-rename-form button[type=submit]');
  await p.click('[data-action="apply-rename"]');
}
await openColors(page, [bm(0, { groupName: 'a' }), bm(1, { groupName: 'b' }), bm(2, { groupName: 'c' })], { a: 10, b: 20, c: 30 });
await openGroupManage(page);
await renameGroupTo(page, 'c', 'd');
check('グループの改名で、色が新しいキーへ移る', JSON.stringify(await storedJson(page, 'bookmarks_group_colors')) === JSON.stringify({ a: 10, b: 20, d: 30 }), await storedJson(page, 'bookmarks_group_colors'));
await renameGroupTo(page, 'd', 'A');
check('統合では、既存のグループの色が残る', JSON.stringify(await storedJson(page, 'bookmarks_group_colors')) === JSON.stringify({ a: 10, b: 20 }), await storedJson(page, 'bookmarks_group_colors'));
await page.click('#tag-manage-list [data-action="delete-tag"][data-tag="b"]');
await page.click('[data-action="confirm-delete-tag"]');
check('グループの削除で、色が消える', JSON.stringify(await storedJson(page, 'bookmarks_group_colors')) === JSON.stringify({ a: 10 }), await storedJson(page, 'bookmarks_group_colors'));
await openColors(page, [bm(0, { groupName: 'a' }), bm(1, { groupName: 'x' })], { a: 10, x: 5 });
await page.click('.tag-group[data-group="x"] .card--list [data-action="edit"]');
await page.fill('#edit-group-text', 'a');
await page.click('[data-edit-form] button[type=submit]');
check('最後の 1 件が別のグループへ移ると、色が消える', JSON.stringify(await storedJson(page, 'bookmarks_group_colors')) === JSON.stringify({ a: 10 }), await storedJson(page, 'bookmarks_group_colors'));

// (d) エクスポート・インポート
await openColors(page, [bm(0, { groupName: 'g' })], { g: 42 });
const [dlC] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
const exportedC = JSON.parse(await (await import('node:fs/promises')).readFile(await dlC.path(), 'utf8'));
check('エクスポートに groupColors が入る', JSON.stringify(exportedC.groupColors) === JSON.stringify({ g: 42 }), exportedC.groupColors);
await importJson(page, { version: 4, bookmarks: ['a', 'b', 'c', 'd', 'e'].map((g, i) => bm(i, { groupName: g })), groupColors: { a: 400, b: -10, c: 'x', d: null, e: 120 } });
check('インポートした groupColors は整えて保存される', JSON.stringify(await storedJson(page, 'bookmarks_group_colors')) === JSON.stringify({ a: 40, b: 350, e: 120 }), await storedJson(page, 'bookmarks_group_colors'));
await importJson(page, { version: 4, bookmarks: [bm(0, { groupName: 'a' })] });
check('groupColors の無いファイルをインポートすると、グループの色は空', JSON.stringify(await storedJson(page, 'bookmarks_group_colors')) === JSON.stringify({}), await storedJson(page, 'bookmarks_group_colors'));

// (e) storage イベントで、別のタブのグループの色を取り込む
await openColors(page, [bm(0, { groupName: 'g' })]);
await page.evaluate(() => {
  localStorage.setItem('bookmarks_group_colors', JSON.stringify({ g: 50 }));
  window.dispatchEvent(new StorageEvent('storage', { key: 'bookmarks_group_colors' }));
});
check('storage イベントで、グループの色を取り込む', (await styleH(page, '.tag-group[data-group="g"]')) === '50');

// (f) 特殊文字のグループ名でも、色の丸とパネルの行が壊れない
await openColors(page, [bm(0, { groupName: '<b>&"' })]);
await page.click('#group-filter-btn');
const specialG = await page.$eval('#group-popover [data-filter-key] .filter-row-name', (e) => e.textContent);
await page.keyboard.press('Escape');
await openGroupManage(page);
const specialLabel = await page.$eval('#tag-manage-list .tag-color-btn', (e) => e.getAttribute('aria-label'));
await page.click('#tag-manage-list .tag-color-btn');
const specialRange = await page.$eval('#tag-manage-list .tag-color-range', (e) => e.getAttribute('aria-label'));
check('特殊文字のグループ名で、色の丸・スライダー・パネルの行が壊れない', specialG === '<b>&"' && specialLabel === '<b>&"の色を選ぶ' && specialRange === '<b>&"の色相', { specialG, specialLabel, specialRange });

// ===== タイル/リストの切り替え =====
const modeOf = (p) => p.$eval('#bookmark-list', (e) => (e.classList.contains('list-mode') ? 'list' : '') + (e.classList.contains('tile-mode') ? 'tile' : ''));
const pressed = (p, id) => p.$eval(id, (e) => e.getAttribute('aria-pressed'));
await open(page, [bm(0), bm(1), bm(2)]);
check('表示は既定でタイル', (await modeOf(page)) === 'tile' && (await pressed(page, '#layout-tile-btn')) === 'true' && (await pressed(page, '#layout-list-btn')) === 'false', await modeOf(page));
const dataBefore = await page.evaluate(() => localStorage.getItem('bookmarks_data'));
await page.click('#layout-list-btn');
check('リストに切り替えると保存される', (await modeOf(page)) === 'list' && (await page.evaluate(() => localStorage.getItem('bookmarks_layout'))) === 'list');
check('切り替えでデータは変わらない', (await page.evaluate(() => localStorage.getItem('bookmarks_data'))) === dataBefore);
await page.reload();
check('再読み込みしてもリスト', (await modeOf(page)) === 'list' && (await pressed(page, '#layout-list-btn')) === 'true');
await page.click('#layout-tile-btn');
check('タイルへ戻すと保存される', (await modeOf(page)) === 'tile' && (await page.evaluate(() => localStorage.getItem('bookmarks_layout'))) === 'tile');
await page.evaluate(() => localStorage.setItem('bookmarks_layout', 'zzz'));
await page.reload();
check('保存された値が不正ならタイル', (await modeOf(page)) === 'tile');
{
  const p2 = await ctx.newPage();
  await p2.addInitScript(() => {
    const orig = Storage.prototype.getItem;
    Storage.prototype.getItem = function (k) { if (k === 'bookmarks_layout') throw new Error('blocked'); return orig.call(this, k); };
  });
  await p2.goto(URL_);
  check('localStorage が読めなくてもタイルで動く', (await modeOf(p2)) === 'tile' && (await titles(p2)).length === 3, await titles(p2));
  await p2.close();
}
await page.click('#layout-list-btn');
await page.locator('.card--list [data-action="edit"]').first().click();
await page.fill('#edit-memo', 'draft');
await page.click('#layout-tile-btn');
await page.click('#layout-list-btn');
const editW = await page.evaluate(() => { const f = document.querySelector('#edit-memo').closest('.card'); return [Math.round(f.getBoundingClientRect().width), Math.round(f.parentElement.getBoundingClientRect().width)]; });
check('編集フォームを開いたまま切り替えても入力が残り、全幅のまま', (await page.$eval('#edit-memo', (e) => e.value)) === 'draft' && Math.abs(editW[0] - editW[1]) <= 2, editW);
{
  const errs = [];
  const p3 = await ctx.newPage();
  p3.on('pageerror', (e) => errs.push(String(e)));
  await open(p3, []);
  await p3.click('#layout-list-btn');
  await p3.click('#layout-tile-btn');
  check('0 件でも切り替えられる', errs.length === 0 && (await p3.$eval('#bookmark-list', (e) => e.textContent)).includes('ブックマークがありません'), errs);
  await p3.close();
}

// ===== リスト表示の見た目・タグの「+N」・ドラッグ =====
const manyTags = Array.from({ length: 12 }, (_, i) => 'タグ名その' + i);
const listData = [
  bm(0, { groupName: 'g1', title: 'L'.repeat(80), memo: 'M'.repeat(200), tags: manyTags }),
  bm(1, { groupName: 'g1', title: 'T1' }),
  bm(2, { groupName: 'g1', title: 'T2' }),
  bm(3, { groupName: 'g2', title: 'T3' })
];
await open(page, listData);
const colCount = () => page.$eval('.tag-group', (e) => getComputedStyle(e).gridTemplateColumns.split(' ').length);
check('タイルは、区画が複数列', (await colCount()) >= 2, await colCount());
await page.click('#layout-list-btn');
check('リストは、区画が1列', (await colCount()) === 1, await colCount());
const longH = await page.$eval('.card--list', (e) => Math.round(e.getBoundingClientRect().height));
check('リストは、長いタイトル・メモ・多数のタグの行も 80px 以下', longH <= 80, longH);
const tagRows = await page.$eval('.card--list .row-tags', (box) => {
  const vis = [...box.querySelectorAll('.row-tag')].filter((t) => !t.hidden);
  const more = box.querySelector('.row-tag-more');
  const hiddenN = box.querySelectorAll('.row-tag[hidden]').length;
  return { tops: [...new Set(vis.concat(more ? [more] : []).map((e) => e.offsetTop))].length, more: more ? more.textContent : null, hiddenN };
});
check('リストのタグは1行で、溢れは +N', tagRows.tops === 1 && tagRows.hiddenN > 0 && tagRows.more === '+' + tagRows.hiddenN, tagRows);
const noOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
check('リストでもページが横にはみ出さない(1280px)', await noOverflow());
const rowH = (i) => page.$$eval('.card--list', (els, k) => Math.round(els[k].getBoundingClientRect().height), i);
const h1280 = await rowH(1);
check('リスト(幅 1280px。区画の幅 780px 以下)は、メモがタイトルの下の2段で、80px 以下', h1280 > 48 && h1280 <= 80, h1280);
check('リスト(幅 1280px)でも、メモが見える(幅がある)', await page.$eval('.card--list .row-memo-preview', (e) => e.getBoundingClientRect().width > 100));
await page.setViewportSize({ width: 600, height: 800 });
check('リストは幅 600px でも横にはみ出さない', await noOverflow());
await page.setViewportSize({ width: 400, height: 800 });
check('リストは幅 400px でも横にはみ出さず、行がさらに高くなる(3段)', (await noOverflow()) && (await rowH(1)) > h1280, { h1280, h400: await rowH(1) });
await page.setViewportSize({ width: 1900, height: 900 });
const wide = await page.$eval('.card--list', (c) => {
  const r = (sel) => c.querySelector(sel).getBoundingClientRect();
  return { h: Math.round(c.getBoundingClientRect().height), sameLine: Math.abs(r('.card-title').top - r('.row-memo-preview').top) < 8 };
});
check('リストは、広いと1行(タイトルとメモが同じ行で、48px 以下)', wide.h <= 56 && wide.sameLine, wide);
await page.setViewportSize({ width: 1280, height: 720 });
await page.click('#layout-tile-btn');
const tileTagInfo = await page.$eval('.card--list .row-tags', (box) => ({ hidden: box.querySelectorAll('.row-tag[hidden]').length }));
check('タイルに戻すと、タグは3行基準に戻る', tileTagInfo.hidden < tagRows.hiddenN, { tileTagInfo, tagRows });
await page.click('#layout-list-btn');
await page.fill('#search-input', 'T');
check('検索中のリストは、グリップが出ず、横にはみ出さない', (await page.$$('.row-grip')).length === 0 && (await noOverflow()));
await page.fill('#search-input', '');
await page.press('#search-input', 'Escape');
// ドラッグ(同じ区画 g1 の中): T1 を T2 の下半分へ → L..., T2, T1
// locator.dragTo は、同じページで続けて使うと、2回目以降に別の行を掴むことがある。マウスを直接動かす
const dragCard = async (srcTitle, dstTitle, yRatio, xRatio) => {
  const sb = await page.locator('.card--list', { hasText: srcTitle }).first().boundingBox();
  const db = await page.locator('.card--list', { hasText: dstTitle }).first().boundingBox();
  await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2);
  await page.mouse.down();
  await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2 + 5, { steps: 3 });
  await page.mouse.move(db.x + db.width * xRatio, db.y + db.height * yRatio, { steps: 10 });
  await page.mouse.up();
};
await dragCard('T1', 'T2', 0.75, 0.5);
const orderAfter = async () => (await titles(page)).map((t) => (t.length > 10 ? 'L' : t));
check('リストで、下半分に落とすと直後に入り、順が保存される', JSON.stringify(await orderAfter()) === JSON.stringify(['L', 'T2', 'T1', 'T3']) && JSON.stringify((await storedJson(page, 'bookmarks_data')).map((b) => b.title.length > 10 ? 'L' : b.title)) === JSON.stringify(['L', 'T2', 'T1', 'T3']), { ui: await orderAfter() });
await dragCard('T1', 'T2', 0.25, 0.5);
check('リストで、上半分に落とすと直前に入る', JSON.stringify(await orderAfter()) === JSON.stringify(['L', 'T1', 'T2', 'T3']), await orderAfter());
await page.click('#layout-tile-btn');
// タイルは幅 1280px で 2 列(L と T1 が 1 行目)。画面内の L と T1 で、左右の判定を確かめる
await dragCard('T1', 'LLLLL', 0.5, 0.2);
check('タイルは、左半分に落とすと直前に入る(左右で判定)', JSON.stringify(await orderAfter()) === JSON.stringify(['T1', 'L', 'T2', 'T3']), await orderAfter());
await dragCard('T1', 'LLLLL', 0.5, 0.8);
check('タイルは、右半分に落とすと直後に入る(左右で判定)', JSON.stringify(await orderAfter()) === JSON.stringify(['L', 'T1', 'T2', 'T3']), await orderAfter());

// ===== 最終レビューの指摘 =====
// (1) タイルのままでも、幅 1280px でヘッダーが1行のまま(切り替えボタンで2行に折り返さない)
await open(page, [bm(0), bm(1)]);
await page.setViewportSize({ width: 1280, height: 720 });
check('幅 1280px で、ヘッダーは1行(切り替えボタンを足しても折り返さない)', (await page.$eval('.app-header', (e) => Math.round(e.getBoundingClientRect().height))) < 100, await page.$eval('.app-header', (e) => e.getBoundingClientRect().height));
check('切り替えボタンは、件数表示の行にある', (await page.$('.list-toolbar #layout-tile-btn')) !== null && (await page.$('.list-toolbar #layout-list-btn')) !== null);
// (2) リストのドラッグ中の位置表示は、上下の線(上半分で上、下半分で下)
await page.click('#layout-list-btn');
{
  const sb = await page.locator('.card--list', { hasText: 'T1' }).first().boundingBox();
  const db = await page.locator('.card--list', { hasText: 'T0' }).first().boundingBox();
  await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2);
  await page.mouse.down();
  await page.mouse.move(sb.x + sb.width / 2, sb.y + sb.height / 2 - 5, { steps: 3 });
  await page.mouse.move(db.x + db.width / 2, db.y + db.height * 0.2, { steps: 10 });
  await page.waitForTimeout(300); // box-shadow のトランジション(0.15s)が終わるのを待つ
  const shadowTop = await page.$eval('.card--list.drop-before', (e) => getComputedStyle(e).boxShadow).catch(() => null);
  await page.mouse.move(db.x + db.width / 2, db.y + db.height * 0.8, { steps: 4 });
  await page.waitForTimeout(300);
  const shadowBottom = await page.$eval('.card--list.drop-after', (e) => getComputedStyle(e).boxShadow).catch(() => null);
  await page.mouse.up();
  check('リストのドラッグ中の線は、上半分で上、下半分で下', !!shadowTop && !!shadowBottom && /0px 3px 0px 0px inset/.test(shadowTop) && /0px -3px 0px 0px inset/.test(shadowBottom), { shadowTop, shadowBottom });
}
// (3) 先頭のタグが長くても、リストの行は他の行と同じ高さ
await open(page, [bm(0, { tags: ['とてもとても長いタグの名前がここに入ります。四十文字を超える長さです。四十文字を超える長さです', 'b', 'c'] }), bm(1, { tags: ['b'] })]);
await page.click('#layout-list-btn');
const hs = await page.$$eval('.card--list', (els) => els.map((e) => Math.round(e.getBoundingClientRect().height)));
check('リストは、先頭のタグが長くても、行の高さが揃う', hs[0] === hs[1] && (await noOverflow()), hs);
// (4) 操作アイコンが5個の行でも、タイトルが 120px 以上
await open(page, [bm(0, { title: 'ログインのある行', loginId: 'u', loginPassword: 'p', scheme: 'file', url: 'file:///C:/a.txt', domain: null, tags: ['タグ'] })]);
await page.click('#layout-list-btn');
check('リストは、操作アイコンが5個でも、タイトルが 120px 以上', (await page.$eval('.card--list .card-title', (e) => Math.round(e.getBoundingClientRect().width))) >= 120, await page.$eval('.card--list .card-title', (e) => Math.round(e.getBoundingClientRect().width)));

// ===== まとめて付け外し(B: 管理モーダルのチェックリスト) =====
await page.setViewportSize({ width: 1280, height: 720 });
const openManage = async (p, tab) => { await p.click('#tag-manage-open-btn'); await p.click('[data-manage-tab="' + tab + '"]'); };
const bulkStored = (p) => p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data')));
const checkedIds = (p) => p.$$eval('#bulk-list input[type=checkbox]:checked', (els) => els.map((e) => e.dataset.id));
const bulkData = () => [bm(0, { tags: ['仕事'] }), bm(1, { tags: ['仕事'] }), bm(2), bm(3)];
const bulkOpen = (p, key) => p.click('[data-action="bulk-open"][data-tag="' + key + '"]');
const toggleId = (p, id) => p.click('#bulk-list input[data-id="' + id + '"]');
await open(page, bulkData());
await openManage(page, 'tag');
await bulkOpen(page, '仕事');
check('タグの行に「付け外し」があり、開くと付いている件だけがオン', JSON.stringify(await checkedIds(page)) === JSON.stringify(['i0', 'i1']) && (await page.$$('#bulk-list input[type=checkbox]')).length === 4 && !(await page.$eval('#bulk-picker', (e) => e.hidden)) && (await page.$eval('#tag-manage-list', (e) => e.hidden || getComputedStyle(e).display === 'none')), await checkedIds(page));
const dataOpened = JSON.stringify(await bulkStored(page));
check('チェックを変えるまで、要約は 0 で適用できない', (await page.$eval('#bulk-apply', (e) => e.disabled)) && JSON.stringify(await bulkStored(page)) === dataOpened);
await toggleId(page, 'i2'); await toggleId(page, 'i3'); await toggleId(page, 'i0');
check('要約は、実際に変わる件だけを数える', (await page.$eval('#bulk-summary', (e) => e.textContent)).includes('「仕事」を 2 件に付け、1 件から外します'), await page.$eval('#bulk-summary', (e) => e.textContent));
check('適用するまで、データは変わらない', JSON.stringify(await bulkStored(page)) === dataOpened);
await page.click('#bulk-apply');
const afterApply = await bulkStored(page);
const tagsOf = (d, id) => JSON.stringify(d.find((b) => b.id === id).tags);
check('適用すると、チェックしたとおりになり、ほかは変わらない', tagsOf(afterApply, 'i0') === '[]' && tagsOf(afterApply, 'i1') === '["仕事"]' && tagsOf(afterApply, 'i2') === '["仕事"]' && tagsOf(afterApply, 'i3') === '["仕事"]' && afterApply.every((b, i) => b.title === 'T' + i && b.order === i), afterApply);
check('適用後は一覧の画面に戻り、結果が出る', (await page.$eval('#bulk-picker', (e) => e.hidden)) && (await page.$eval('#bulk-result', (e) => e.textContent)).includes('「仕事」を 2 件に付け、1 件から外しました'));
{
  const before = JSON.parse(dataOpened), changed = afterApply.filter((b, i) => JSON.stringify(b.tags) !== JSON.stringify(before[i].tags)).length;
  check('要約の件数と、実際に変わった件数が一致する', changed === 3, changed);
}
await bulkOpen(page, '仕事');
await toggleId(page, 'i1');
await page.click('#bulk-cancel');
check('キャンセルで何も変わらない', JSON.stringify(await bulkStored(page)) === JSON.stringify(afterApply) && (await page.$eval('#bulk-picker', (e) => e.hidden)));
await bulkOpen(page, '仕事');
await page.keyboard.press('Escape');
check('Escape で、チェックリストだけが閉じる(モーダルは開いたまま)', (await page.$eval('#bulk-picker', (e) => e.hidden)) && !(await page.$eval('#tag-manage-overlay', (e) => e.hidden)));
await bulkOpen(page, '仕事');
await page.click('[data-manage-tab="group"]');
check('タブを替えると、チェックリストは閉じる', await page.$eval('#bulk-picker', (e) => e.hidden));
await page.click('[data-manage-tab="tag"]');
await bulkOpen(page, '仕事');
await page.type('#bulk-search', 'T1', { delay: 20 });
check('検索の入力中に、再描画されても、入力とフォーカスが残る', (await page.$eval('#bulk-search', (e) => e.value)) === 'T1' && (await page.evaluate(() => document.activeElement && document.activeElement.id)) === 'bulk-search');
await page.click('#bulk-none');
await page.fill('#bulk-search', '');
await page.click('#bulk-all');
check('「表示中を全選択」は、表示中だけをオンにする(検索で絞った分)', (await checkedIds(page)).length === 4);
await page.fill('#bulk-search', 'T1');
await page.click('#bulk-none');
await page.fill('#bulk-search', '');
check('「表示中を全解除」は、表示中だけをオフにする', JSON.stringify(await checkedIds(page)) === JSON.stringify(['i0', 'i2', 'i3']), await checkedIds(page));
await page.click('#bulk-cancel');
await open(page, bulkData());
await openManage(page, 'tag');
await bulkOpen(page, '仕事');
await toggleId(page, 'i0'); await toggleId(page, 'i1');
await page.click('#bulk-apply');
check('全件から外すと、タグの行が消えて一覧の画面に戻る', (await page.$$('#tag-manage-list [data-tag="仕事"]')).length === 0 && (await page.$eval('#bulk-result', (e) => e.textContent)).includes('2 件から外しました'));
await open(page, Array.from({ length: 500 }, (_, i) => bm(i, i === 0 ? { tags: ['x'] } : {})));
await openManage(page, 'tag');
await bulkOpen(page, 'x');
const t500 = Date.now();
await page.click('#bulk-all');
await page.click('#bulk-apply');
await page.waitForSelector('#bulk-picker', { state: 'hidden' });
check('500 件でも、全選択と適用が 2 秒以内', Date.now() - t500 <= 2000 && (await bulkStored(page)).every((b) => b.tags.includes('x')), Date.now() - t500);

// ----- グループ(B) -----
const groupData = () => [bm(0, { groupName: '社内' }), bm(1, { groupName: '社内' }), bm(2, { groupName: '個人' }), bm(3)];
const groupOf = (d, id) => d.find((b) => b.id === id).groupName;
await open(page, groupData());
await openManage(page, 'group');
await bulkOpen(page, '社内');
check('グループの行の「付け外し」で、そのグループの件だけがオン', JSON.stringify(await checkedIds(page)) === JSON.stringify(['i0', 'i1']), await checkedIds(page));
await toggleId(page, 'i2');
const moveNote = await page.$eval('#bulk-list .bulk-row[data-id="i2"]', (e) => e.textContent);
const sumMove = await page.$eval('#bulk-summary', (e) => e.textContent);
await toggleId(page, 'i3');
const sumMove2 = await page.$eval('#bulk-summary', (e) => e.textContent);
check('別のグループの件をオンにすると、注記と「移る」の件数が出る(グループなしは移るに数えない)', moveNote.includes('「個人」から移る') && sumMove.includes('うち 1 件は、別のグループから移ります') && sumMove2.includes('「社内」を 2 件に付けます') && sumMove2.includes('うち 1 件は、別のグループから移ります'), { moveNote, sumMove, sumMove2 });
await toggleId(page, 'i0');
const gBefore = JSON.stringify(await bulkStored(page));
await page.click('#bulk-apply');
const gAfter = await bulkStored(page);
check('適用すると、groupName が置き換わり、ほかのフィールドは変わらない', groupOf(gAfter, 'i0') === '' && groupOf(gAfter, 'i1') === '社内' && groupOf(gAfter, 'i2') === '社内' && groupOf(gAfter, 'i3') === '社内' && gAfter.every((b, i) => b.order === i && JSON.stringify(b.tags) === '[]' && b.title === 'T' + i), gAfter);
check('適用後、移った件の区画が替わる', (await page.$$('.tag-group[data-group="個人"]')).length === 0 && (await page.$$('.tag-group[data-group="社内"] .card--list')).length === 3);
await open(page, groupData());
await openManage(page, 'group');
await bulkOpen(page, '社内');
await toggleId(page, 'i0'); await toggleId(page, 'i1');
await page.click('#bulk-apply');
const gOff = await bulkStored(page);
check('オフにしても、別のグループの件には影響せず、外した件はグループなしになる', groupOf(gOff, 'i0') === '' && groupOf(gOff, 'i1') === '' && groupOf(gOff, 'i2') === '個人' && groupOf(gOff, 'i3') === '', gOff.map((b) => b.groupName));
check('グループを全件から外すと、区画が消え、管理の行も消える', (await page.$$('.tag-group[data-group="社内"]')).length === 0 && (await page.$$('#tag-manage-list [data-tag="社内"]')).length === 0);
await open(page, [bm(0, { groupName: 'Work' }), bm(1), bm(2, { groupName: 'work' })]);
await openManage(page, 'group');
await bulkOpen(page, 'work');
await toggleId(page, 'i1');
await page.click('#bulk-apply');
check('グループ名の表記は、既存に合わせる', JSON.stringify((await bulkStored(page)).map((b) => b.groupName)) === JSON.stringify(['Work', 'Work', 'Work']), (await bulkStored(page)).map((b) => b.groupName));

// ----- 新しく作って付ける・区切り文字の検査・編集下書きの同期 -----
const newName = async (p, name) => { await p.fill('#bulk-new-input', name); await p.click('#bulk-new-btn'); };
await open(page, bulkData());
await openManage(page, 'tag');
await newName(page, '新規タグ');
check('新しく作って付ける(タグ): 見出しに(新規)、オンの件は0', (await page.$eval('#bulk-title', (e) => e.textContent)).includes('(新規)') && (await checkedIds(page)).length === 0);
await toggleId(page, 'i2'); await toggleId(page, 'i3');
check('新規の要約は「(新規) 「…」を N 件に付けます」', (await page.$eval('#bulk-summary', (e) => e.textContent)) === '(新規) 「新規タグ」を 2 件に付けます', await page.$eval('#bulk-summary', (e) => e.textContent));
await page.click('#bulk-apply');
{
  const d = await bulkStored(page);
  check('新規のタグが、選んだ件に付き、色は自動のまま、管理に行が出る', tagsOf(d, 'i2') === '["新規タグ"]' && tagsOf(d, 'i3') === '["新規タグ"]' && tagsOf(d, 'i0') === '["仕事"]' && ['null', '{}'].includes(JSON.stringify(await page.evaluate(() => localStorage.getItem('bookmarks_tag_colors')) === null ? null : await page.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_tag_colors'))))) && (await page.$$('#tag-manage-list li.tag-manage-row[data-tag="新規タグ"]')).length === 1, d);
}
await open(page, [bm(0, { tags: ['Work'] }), bm(1)]);
await openManage(page, 'tag');
await newName(page, 'work');
check('既存と比較で同じ名前は、既存の付け外しを開く(新規でない)', (await page.$eval('#bulk-title', (e) => e.textContent)).includes('Work') && !(await page.$eval('#bulk-title', (e) => e.textContent)).includes('(新規)') && JSON.stringify(await checkedIds(page)) === JSON.stringify(['i0']), await page.$eval('#bulk-title', (e) => e.textContent));
await page.click('#bulk-cancel');
for (const bad of ['a,b', 'a，b', 'a、b', '', '   ']) {
  await newName(page, bad);
  check('新しいタグ名の拒否: ' + JSON.stringify(bad), (await page.$eval('#bulk-picker', (e) => e.hidden)) && (await page.$eval('#bulk-new-error', (e) => e.textContent.trim().length > 0)), bad);
}
await newName(page, 'ok');
check('正しい名前を入れ直すと、エラーが消えて開く', !(await page.$eval('#bulk-picker', (e) => e.hidden)) && (await page.$eval('#bulk-new-error', (e) => e.textContent.trim())) === '');
await page.click('#bulk-cancel');
await open(page, [bm(0, { tags: ['x,y'] }), bm(1)]);
await openManage(page, 'tag');
await bulkOpen(page, 'x,y');
await toggleId(page, 'i1');
await page.click('#bulk-apply');
check('区切り文字を含む既存のタグは、付け外しできる', tagsOf(await bulkStored(page), 'i1') === '["x,y"]', await bulkStored(page));
await open(page, groupData());
await openManage(page, 'group');
await newName(page, 'a,b');
await toggleId(page, 'i0');
await page.click('#bulk-apply');
check('カンマを含む新しいグループ名は受け付ける', groupOf(await bulkStored(page), 'i0') === 'a,b', (await bulkStored(page)).map((b) => b.groupName));
// 編集中の下書き
await open(page, bulkData());
await page.locator('.card--list[data-card-id="i0"] [data-action="edit"]').click();
await page.fill('#edit-memo', 'draft');
await openManage(page, 'tag');
await newName(page, '新規タグ');
await toggleId(page, 'i0');
await page.click('#bulk-apply');
await page.click('#tag-manage-close-btn');
check('編集中の件を変更すると、フォームのタグが新しくなり、入力中のメモは残る', (await page.$eval('#edit-tag-chips', (e) => e.textContent)).includes('新規タグ') && (await page.$eval('#edit-memo', (e) => e.value)) === 'draft', await page.$eval('#edit-tag-chips', (e) => e.textContent));
await page.click('[data-edit-form] button[type=submit]');
{
  const d = await bulkStored(page);
  check('あとで保存しても、まとめての変更は消えず、メモも保存される', tagsOf(d, 'i0').includes('新規タグ') && tagsOf(d, 'i0').includes('仕事') && d.find((b) => b.id === 'i0').memo === 'draft', d.find((b) => b.id === 'i0'));
}
await open(page, groupData());
await page.locator('.card--list[data-card-id="i0"] [data-action="edit"]').click();
await page.fill('#edit-memo', 'draft2');
await openManage(page, 'group');
await newName(page, '新規グループ');
await toggleId(page, 'i0');
await page.click('#bulk-apply');
await page.click('#tag-manage-close-btn');
check('グループも、編集フォームの下書きに反映され、メモは残る', (await page.$eval('[data-edit-form] [name="group"]', (e) => e.value)) === '新規グループ' && (await page.$eval('#edit-memo', (e) => e.value)) === 'draft2');
await page.click('[data-edit-form] button[type=submit]');
check('保存後も、グループの変更が残る', groupOf(await bulkStored(page), 'i0') === '新規グループ');
await open(page, bulkData());
await page.locator('.card--list[data-card-id="i0"] [data-action="edit"]').click();
await openManage(page, 'tag');
await newName(page, '新規タグ');
await toggleId(page, 'i0');
await page.click('#bulk-apply');
await page.click('#tag-manage-close-btn');
check('下書きが無い(開いただけ)でも、フォームが新しい値で描かれる', (await page.$eval('#edit-tag-chips', (e) => e.textContent)).includes('新規タグ'));

// ===== 選択モード(A) =====
await page.setViewportSize({ width: 1280, height: 720 });
const selData = () => [bm(0, { groupName: 'g1' }), bm(1, { groupName: 'g1' }), bm(2, { groupName: 'g1' }), bm(3, { groupName: 'g2' })];
const selCount = (p) => p.$eval('#select-count', (e) => e.textContent.trim());
const rowCheck = (p, t) => p.locator('.card--list', { hasText: t }).first().locator('.row-check');
const selectedTitles = (p) => p.$$eval('.row-check:checked', (els) => els.map((e) => e.closest('.card').querySelector('.card-title').textContent));
await open(page, selData());
check('選択モードでないとき、通常の行は変わらない(チェックなし・グリップあり)', (await page.$$('.row-check')).length === 0 && (await page.$$('.row-grip')).length === 4 && (await page.$eval('#select-bar', (e) => e.hidden)));
await page.click('#select-toggle-btn');
check('「選択」を押すと、行にチェックボックスとバーが出る', (await page.$$('.row-check')).length === 4 && !(await page.$eval('#select-bar', (e) => e.hidden)) && (await page.$eval('#select-toggle-btn', (e) => e.getAttribute('aria-pressed'))) === 'true');
check('選択モード中は、ドラッグが止まる(グリップなし・draggable なし)', (await page.$$('.row-grip')).length === 0 && (await page.$$('.card--list[draggable="true"]')).length === 0);
await rowCheck(page, 'T0').check(); await rowCheck(page, 'T1').check();
check('チェックで選ぶと、件数が合う', (await selCount(page)) === '2 件を選択中', await selCount(page));
await rowCheck(page, 'T1').uncheck();
check('チェックを外すと、件数が減る', (await selCount(page)) === '1 件を選択中');
{
  const det = await page.$eval('#detail', (e) => e.textContent);
  await page.locator('.card--list', { hasText: 'T2' }).first().click({ position: { x: 6, y: 6 } });
  check('行の余白のクリックで選択が切り替わり、詳細は変わらない', (await selectedTitles(page)).includes('T2') && (await page.$eval('#detail', (e) => e.textContent)) === det && (await selCount(page)) === '2 件を選択中', await selectedTitles(page));
  await page.locator('.card--list', { hasText: 'T2' }).first().click({ position: { x: 6, y: 6 } });
  check('もう一度クリックすると外れる', !(await selectedTitles(page)).includes('T2'));
}
await rowCheck(page, 'T3').check();
await page.fill('#search-input', 'T3');
check('選択は、検索で絞っても残り、表示外の件数が出る', (await selCount(page)) === '2 件を選択中(うち表示外 1 件)', await selCount(page));
await page.fill('#search-input', '');
check('検索を空に戻すと、表示外の表記が消える', (await selCount(page)) === '2 件を選択中');
await page.click('#select-clear-btn');
await page.fill('#search-input', 'T3');
await page.fill('#search-input', '');
await rowCheck(page, 'T0').check();
await page.fill('#search-input', 'T3');
await page.click('#select-visible-btn');
await page.fill('#search-input', '');
check('「表示中を全選択」は、表示中だけを足し、表示外の選択は残す', JSON.stringify((await selectedTitles(page)).sort()) === JSON.stringify(['T0', 'T3']) && (await selCount(page)) === '2 件を選択中', await selectedTitles(page));
await page.click('#select-clear-btn');
check('「選択を解除」で全部外れる', (await selCount(page)) === '0 件を選択中' && (await page.$$('.row-check:checked')).length === 0);
await rowCheck(page, 'T0').check();
await page.locator('.card--list', { hasText: 'T0' }).first().locator('[data-action="delete"]').click();
await waitCards(page, 3);
check('選んだ行を削除すると、選択からも外れ、件数が減る', (await selCount(page)) === '0 件を選択中' && (await page.$$('.card--list')).length === 3);
await page.keyboard.press('Escape');
check('Escape で、選択モードは終わらない', !(await page.$eval('#select-bar', (e) => e.hidden)));
await rowCheck(page, 'T1').check();
await page.click('#select-end-btn');
check('「終える」で、チェックとバーが消え、選択も消える', (await page.$$('.row-check')).length === 0 && (await page.$eval('#select-bar', (e) => e.hidden)));
await page.click('#select-toggle-btn');
check('もう一度入ると、選択は空', (await selCount(page)) === '0 件を選択中' && (await page.$$('.row-grip')).length === 0);
await open(page, []);
check('0 件のときは「選択」が押せない', await page.$eval('#select-toggle-btn', (e) => e.disabled));
await open(page, [bm(0)]);
await page.click('#select-toggle-btn');
await page.locator('.card--list [data-action="delete"]').click();
await waitCards(page, 0);
check('選択モード中に全件を削除すると、選択モードが終わる', (await page.$eval('#select-bar', (e) => e.hidden)) && (await page.$eval('#select-toggle-btn', (e) => e.disabled)));
await open(page, selData());
await page.click('#select-toggle-btn');
for (const mode of ['tile', 'list']) {
  await page.click('#layout-' + mode + '-btn');
  for (const w of [1280, 400]) {
    await page.setViewportSize({ width: w, height: 800 });
    const ok = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
    const vis = await page.$eval('.row-check', (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    check('選択モードで、' + mode + ' の幅 ' + w + 'px でも崩れない', ok && vis, { ok, vis });
  }
}
await page.setViewportSize({ width: 1280, height: 720 });
await page.click('#layout-tile-btn');

// ----- 選択バーから、タグ・グループを付け外し -----
const opData = () => [bm(0, { tags: ['仕事'], groupName: '社内' }), bm(1, { tags: ['仕事'], groupName: '社内' }), bm(2, { groupName: '個人' }), bm(3)];
const startSelect = async (p, data, titles) => {
  await open(p, data);
  await p.click('#select-toggle-btn');
  for (const t of titles) await p.locator('.card--list[data-card-id="i' + t.slice(1) + '"] .row-check').check();
};
const popOp = async (p, which, name, op) => {
  await p.click(which === 'tag' ? '#select-tag-btn' : '#select-group-btn');
  if (name !== null) await p.fill('#select-name', name);
  await p.click('[data-select-op="' + op + '"]');
};
const selConfirm = (p) => p.$eval('#select-confirm', (e) => e.textContent);
const diffCount = (a, b, f) => a.filter((x, i) => f(x) !== f(b[i])).length;
await startSelect(page, opData(), ['T1', 'T2', 'T3']);
{
  const before = await bulkStored(page);
  await popOp(page, 'tag', '仕事', 'add');
  check('タグを付ける: 確認に、実際に変わる件だけが出る(すでに付いている件は数えない)', (await selConfirm(page)).includes('「仕事」を 2 件に付けます'), await selConfirm(page));
  check('適用の前は、データが変わらない', JSON.stringify(await bulkStored(page)) === JSON.stringify(before));
  await page.click('#select-apply');
  const after = await bulkStored(page);
  check('適用すると、変わる件だけが変わり、選択と結果が残る', tagsOf(after, 'i2') === '["仕事"]' && tagsOf(after, 'i3') === '["仕事"]' && tagsOf(after, 'i0') === '["仕事"]' && (await selCount(page)) === '3 件を選択中' && (await page.$eval('#select-result', (e) => e.textContent)).includes('2 件に付けました') && (await page.$eval('#select-pop', (e) => e.hidden)), after);
  check('確認の件数と、実際に変わった件数が一致する(タグを付ける)', diffCount(before, after, (b) => JSON.stringify(b.tags)) === 2);
}
await startSelect(page, opData(), ['T0', 'T1', 'T3']);
await popOp(page, 'tag', '仕事', 'remove');
check('タグを外す: 付いていない件は数えない', (await selConfirm(page)).includes('「仕事」を 2 件から外します'), await selConfirm(page));
await page.click('#select-apply');
check('外すと、付いていた件から外れる', tagsOf(await bulkStored(page), 'i0') === '[]' && tagsOf(await bulkStored(page), 'i1') === '[]');
await startSelect(page, opData(), ['T2']);
await popOp(page, 'tag', '仕事', 'remove');
check('外すとき、付いている件が無いと、適用は出ない', (await selConfirm(page)).includes('付いている件がありません') && (await page.$$('#select-apply:visible')).length === 0, await selConfirm(page));
await page.fill('#select-name', '存在しない');
await page.click('[data-select-op="remove"]');
check('存在しない名前の「外す」も、適用は出ない', (await selConfirm(page)).includes('付いている件がありません') && (await page.$$('#select-apply:visible')).length === 0);
await startSelect(page, opData(), ['T0', 'T2']);
await popOp(page, 'tag', '新規タグ', 'add');
check('新しい名前を打てる(確認に(新規))', (await selConfirm(page)).includes('(新規)'), await selConfirm(page));
await page.click('#select-apply');
check('新規のタグが、選んだ件に付き、色は自動のまま', tagsOf(await bulkStored(page), 'i2') === '["新規タグ"]' && tagsOf(await bulkStored(page), 'i0').includes('新規タグ') && (await page.evaluate(() => localStorage.getItem('bookmarks_tag_colors'))) === null);
await startSelect(page, opData(), ['T2']);
for (const bad of ['a,b', 'a，b', 'a、b', '']) {
  await popOp(page, 'tag', bad, 'add');
  check('新しいタグ名の拒否(選択バー): ' + JSON.stringify(bad), (await page.$eval('#select-error', (e) => e.textContent.trim().length > 0)) && (await page.$$('#select-apply:visible')).length === 0, bad);
}
await open(page, [bm(0, { tags: ['Work'] }), bm(1)]);
await page.click('#select-toggle-btn');
await page.locator('.card--list[data-card-id="i1"] .row-check').check();
await popOp(page, 'tag', 'work', 'add');
check('既存と比較で同じ名前は、検査せず、既存の表記で付く', (await page.$eval('#select-error', (e) => e.textContent.trim())) === '' && (await selConfirm(page)).includes('「Work」を 1 件に付けます'), await selConfirm(page));
await startSelect(page, opData(), ['T0', 'T2', 'T3']);
{
  const before = await bulkStored(page);
  await popOp(page, 'group', '社内', 'set');
  check('グループを設定: 別のグループから移る件数が出る(元からグループなしは数えない)', (await selConfirm(page)).includes('「社内」を 2 件に付けます') && (await selConfirm(page)).includes('うち 1 件は、別のグループから移ります'), await selConfirm(page));
  await page.click('#select-apply');
  const after = await bulkStored(page);
  check('適用すると、移る・設定される。ほかは変わらない', groupOf(after, 'i2') === '社内' && groupOf(after, 'i3') === '社内' && groupOf(after, 'i0') === '社内' && groupOf(after, 'i1') === '社内' && diffCount(before, after, (b) => b.groupName || '') === 2);
}
await startSelect(page, opData(), ['T0', 'T3']);
{
  const before = await bulkStored(page);
  await popOp(page, 'group', null, 'ungroup');
  check('グループなしにする: 名前が要らず、実際に変わる件だけを数える', (await selConfirm(page)).includes('1 件を、グループなしにします'), await selConfirm(page));
  await page.click('#select-apply');
  const after = await bulkStored(page);
  check('グループなしにすると、選んだ件だけが空になる', groupOf(after, 'i0') === '' && groupOf(after, 'i3') === '' && groupOf(after, 'i1') === '社内' && groupOf(after, 'i2') === '個人' && diffCount(before, after, (b) => b.groupName || '') === 1, { g: after.map((b) => b.groupName), before: before.map((b) => b.groupName) });
}
await startSelect(page, opData(), ['T0', 'T2']);
await page.fill('#search-input', 'T2');
await popOp(page, 'tag', 'x', 'add');
check('表示外の選択も、適用の対象(確認の件数に含まれる)', (await selConfirm(page)).includes('「x」を 2 件に付けます') && (await selConfirm(page)).includes('表示外'), await selConfirm(page));
await page.click('#select-apply');
check('表示外の選択にも付く', tagsOf(await bulkStored(page), 'i0').includes('x') && tagsOf(await bulkStored(page), 'i2').includes('x'));
await startSelect(page, opData(), ['T0']);
await page.click('#select-tag-btn');
await page.keyboard.press('Escape');
check('Escape で、入力と確認だけが閉じ、選択は残る', (await page.$eval('#select-pop', (e) => e.hidden)) && (await selCount(page)) === '1 件を選択中' && !(await page.$eval('#select-bar', (e) => e.hidden)));
await startSelect(page, opData(), []);
await page.locator('.card--list[data-card-id="i2"] [data-action="edit"]').click();
await page.fill('#edit-memo', 'draft');
await page.click('#select-visible-btn');
await popOp(page, 'tag', 'x', 'add');
await page.click('#select-apply');
check('編集中の件を変更しても、フォームのタグが新しくなり、入力中のメモは残る', (await page.$eval('#edit-tag-chips', (e) => e.textContent)).includes('x') && (await page.$eval('#edit-memo', (e) => e.value)) === 'draft');
await startSelect(page, opData(), ['T0']);
await page.locator('.card--list[data-card-id="i1"] [data-action="edit"]').click();
check('選択モード中も、編集は使える', await page.$eval('#edit-memo', (e) => e.offsetParent !== null));
await page.click('[data-action="cancel-edit"]');
check('編集をやめても、選択は残る', (await selCount(page)) === '1 件を選択中');

// ===== 最終レビューの指摘 =====
// (1) 編集フォームの、未保存のタグ・グループの入力は、まとめての変更で消えない(同じ変更だけを下書きに入れる)
await open(page, [bm(0, { tags: ['a'] }), bm(1)]);
await page.locator('.card--list[data-card-id="i0"] [data-action="edit"]').click();
await page.fill('#edit-tag-text', 'x');
await page.press('#edit-tag-text', 'Enter');
await page.fill('[data-edit-form] [name="group"]', 'Work');
await openManage(page, 'tag');
await newName(page, 'y');
await toggleId(page, 'i0');
await page.click('#bulk-apply');
await page.click('#tag-manage-close-btn');
{
  const chips = await page.$eval('#edit-tag-chips', (e) => e.textContent);
  check('まとめてタグを付けても、編集中の未保存のタグ・グループは消えない', chips.includes('a') && chips.includes('x') && chips.includes('y') && (await page.$eval('[data-edit-form] [name="group"]', (e) => e.value)) === 'Work', { chips });
}
await open(page, [bm(0, { tags: ['a'] }), bm(1)]);
await page.locator('.card--list[data-card-id="i0"] [data-action="edit"]').click();
await page.fill('#edit-tag-text', 'x');
await page.press('#edit-tag-text', 'Enter');
await openManage(page, 'group');
await newName(page, '社内');
await toggleId(page, 'i0');
await page.click('#bulk-apply');
await page.click('#tag-manage-close-btn');
check('まとめてグループを付けても、編集中の未保存のタグは消えず、グループは新しくなる', (await page.$eval('#edit-tag-chips', (e) => e.textContent)).includes('x') && (await page.$eval('[data-edit-form] [name="group"]', (e) => e.value)) === '社内');
// (2) チェックリストを開いている間に、別のタブが保存しても、触っていない件は変わらない
await open(page, [bm(0, { tags: ['a'] }), bm(1), bm(2)]);
await openManage(page, 'tag');
await bulkOpen(page, 'a');
await toggleId(page, 'i1');
await page.evaluate(() => {
  const d = JSON.parse(localStorage.getItem('bookmarks_data'));
  d[2].tags = ['a'];
  localStorage.setItem('bookmarks_data', JSON.stringify(d));
  window.dispatchEvent(new StorageEvent('storage', { key: 'bookmarks_data' }));
});
await page.click('#bulk-apply');
{
  const d = await bulkStored(page);
  check('別のタブの保存があっても、触っていない件は変わらず、結果は確認のとおり', tagsOf(d, 'i2') === '["a"]' && tagsOf(d, 'i1') === '["a"]' && tagsOf(d, 'i0') === '["a"]' && (await page.$eval('#bulk-result', (e) => e.textContent)) === '「a」を 1 件に付けました', { d, r: await page.$eval('#bulk-result', (e) => e.textContent) });
}

// ===== 同じ URL の確認 =====
// confirm の答えを answer にして、聞かれた文を控える
const answer = (p, yes) => p.evaluate((y) => { window.asked = []; window.confirm = (m) => { window.asked.push(m); return y; }; }, yes);
const asked = (p) => p.evaluate(() => window.asked);
const urls = (p) => p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data')).map((b) => b.url));
await open(page, [bm(0, { url: 'https://dup.example.com/' })]);
await answer(page, false);
await add(page, 'D1', 'https://dup.example.com');
check('追加: 同じ URL(末尾の / の違いは同じ)は確認が出て、キャンセルなら保存しない', (await urls(page)).length === 1 && (await asked(page)).length === 1 && (await asked(page))[0].includes('T0') && (await page.inputValue('#new-title')) === 'D1', { u: await urls(page), a: await asked(page) });
await answer(page, true);
await page.click('#add-form button[type=submit]');
await waitCards(page, 2);
check('追加: 確認で OK なら保存する', (await urls(page)).length === 2, await urls(page));
await open(page, [bm(0), bm(1)]);
await answer(page, false);
await add(page, 'N', 'https://new.example.com');
check('追加: 違う URL は確認が出ない', (await urls(page)).length === 3 && (await asked(page)).length === 0, await asked(page));
await page.click('.card--list[data-card-id="i1"] [data-action="edit"]');
await page.fill('#edit-url', 'https://e0.example.com');
await page.click('[data-edit-form] button[type=submit]');
check('編集: 他の行と同じ URL へ変えると確認が出て、キャンセルなら保存しない', (await urls(page))[1] === 'https://e1.example.com' && (await asked(page)).length === 1, { u: await urls(page), a: await asked(page) });
await open(page, [bm(0), bm(1, { url: 'https://e0.example.com' })]);
await answer(page, false);
await page.click('.card--list[data-card-id="i1"] [data-action="edit"]');
await page.fill('#edit-memo', 'm');
await page.click('[data-edit-form] button[type=submit]');
check('編集: URL を変えなければ、重複していても確認は出ない', (await asked(page)).length === 0, await asked(page));

// ===== 左列 =====
await page.setViewportSize({ width: 1400, height: 900 });
await open(page, [bm(0, { opens: [Date.now()] })]);
const side = await page.evaluate(() => ({ recent: !!document.getElementById('recent-sites'), width: Math.round(document.querySelector('.side-col').getBoundingClientRect().width) }));
check('左列は 300px で、「最近開いたサイト」は無い', !side.recent && side.width === 300, side);
await page.setViewportSize({ width: 1001, height: 900 });
await open(page, [bm(0, { loginId: 'u', loginPassword: 'p' })]);
await page.click('#layout-list-btn');
const narrow = await page.evaluate(() => ({ side: Math.round(document.querySelector('.side-col').getBoundingClientRect().width), title: Math.round(document.querySelector('.card--list .card-title').getBoundingClientRect().width) }));
check('幅 1001px は左列が 220px で、リストのタイトルが消えない', narrow.side === 220 && narrow.title >= 60, narrow);

// ===== 保存の失敗 =====
// 保存領域を、残り1文字まで埋める
const fillStorage = (p) => p.evaluate(() => {
  for (let n = 1024 * 1024, i = 0; n >= 1; ) { try { localStorage.setItem('fill' + i++, 'x'.repeat(n)); } catch (e) { n = Math.floor(n / 2); } }
});
const qctx = await browser.newContext();
const q = await qctx.newPage();
// 保存領域を空にしてから開き直し、alert と confirm を記録する
async function openFull(data, extra) {
  await q.goto(URL_);
  await q.evaluate((x) => { localStorage.clear(); for (const k in x) localStorage.setItem(k, JSON.stringify(x[k])); }, extra || {});
  await open(q, data);
  await q.evaluate(() => { window.alerts = []; window.alert = (m) => window.alerts.push(m); window.asked = []; window.confirm = (m) => { window.asked.push(m); return true; }; });
}
const snap = () => q.evaluate(() => ({ alerts: window.alerts, data: JSON.parse(localStorage.getItem('bookmarks_data')),
  tagColors: localStorage.getItem('bookmarks_tag_colors'), groupColors: localStorage.getItem('bookmarks_group_colors'), order: localStorage.getItem('bookmarks_groups_order') }));

await openFull([bm(0)]);
await fillStorage(q);
await add(q, 'NEW');
await q.click('#add-form button[type=submit]'); // もう一度押す
const qr = await q.evaluate(() => ({ alerts: window.alerts, asked: window.asked, cards: document.querySelectorAll('.card--list').length }));
check('保存の失敗: 毎回知らせ、自分を登録済みと言わず、入力が残る', qr.alerts.length === 2 && qr.alerts[0].includes('保存できませんでした') && qr.alerts[0].endsWith('「エクスポート」で、保存済みの内容を退避してください。') && qr.asked.length === 0 && qr.cards === 1 && (await q.inputValue('#new-title')) === 'NEW', qr);

await openFull([bm(0)]);
await fillStorage(q);
await q.click('#select-toggle-btn');
await q.check('.card--list .row-check');
await q.click('#select-tag-btn');
await q.fill('#select-name', 'longtagname');
await q.click('[data-select-op="add"][data-kind="tag"]');
await q.click('#select-apply');
let r = await snap();
const sel = { result: await q.textContent('#select-result'), pop: await q.isVisible('#select-pop'), apply: await q.isVisible('#select-apply'), tags: r.data[0].tags };
check('保存の失敗: 選択バーは開いたままで、成功の文言を出さない', sel.result === '' && sel.pop && sel.apply && sel.tags.length === 0, sel);

await openFull([bm(0)]);
await fillStorage(q);
await q.click('#tag-manage-open-btn');
await q.click('[data-manage-tab="tag"]');
await q.fill('#bulk-new-input', 'longtagname');
await q.click('#bulk-new-btn');
await q.check('#bulk-list input[type=checkbox]');
await q.click('#bulk-apply');
r = await snap();
const bulk = { open: await q.isVisible('#bulk-apply'), checked: await q.isChecked('#bulk-list input[type=checkbox]'), result: await q.textContent('#bulk-result'), tags: r.data[0].tags };
check('保存の失敗: 付け外しの画面は開いたままで、成功の文言を出さない', bulk.open && bulk.checked && bulk.result === '' && bulk.tags.length === 0, bulk);

// 改名: ブックマークが保存できなければ、色と並びは変えない
for (const [tab, extra] of [['tag', { bookmarks_tag_colors: { t1: 10 } }], ['group', { bookmarks_group_colors: { g1: 10 }, bookmarks_groups_order: ['g1'] }]]) {
  await openFull([bm(0, { tags: ['t1'], groupName: 'g1' })], extra);
  await fillStorage(q);
  const before = await snap();
  await q.click('#tag-manage-open-btn');
  await q.click('[data-manage-tab="' + tab + '"]');
  await q.click('[data-action="edit-tag"]');
  await q.fill('.tag-rename-input', 'longlonglongname');
  await q.press('.tag-rename-input', 'Enter');
  await q.click('[data-action="apply-rename"]');
  r = await snap();
  check('保存の失敗: ' + tab + ' の改名で、色と並びが変わらない', r.alerts.length === 1 && r.tagColors === before.tagColors && r.groupColors === before.groupColors && r.order === before.order && JSON.stringify(r.data) === JSON.stringify(before.data), r);
  const step = { apply: await q.isVisible('[data-action="apply-rename"]') };
  if (step.apply) {
    step.text = await q.textContent('.tag-manage-confirm');
    await q.click('[data-action="cancel-rename"]');
    step.typed = await q.inputValue('.tag-rename-input');
  }
  check('保存の失敗: ' + tab + ' の改名で、確認の段階と入力した名前が残る', step.apply && step.text.includes('longlonglongname') && step.typed === 'longlonglongname', step);
}

await openFull([bm(0, { tags: ['t1'] })]);
await fillStorage(q);
await q.click('#tag-manage-open-btn');
await q.click('[data-manage-tab="tag"]');
await q.click('[data-action="toggle-tag-color"]');
await q.click('[data-action="set-tag-color"][data-hue="140"]');
r = await snap();
const swatch = await q.getAttribute('[data-action="set-tag-color"][data-hue="140"]', 'aria-pressed');
check('保存の失敗: 色を知らせて、保存済みの表示に戻す', r.alerts.length === 1 && swatch === 'false' && r.tagColors === null, { r, swatch });

await openFull([bm(0, { url: 'about:blank#x' })]);
await fillStorage(q);
await q.evaluate(() => document.addEventListener('click', (e) => e.preventDefault()));
await q.click('.card--list .card-title a');
r = await snap();
check('保存の失敗: サイトを開くときは知らせない', r.alerts.length === 0 && !r.data[0].opens, r);

await openFull([bm(0)]);
await fillStorage(q);
await q.click('.card--list [data-action="edit"]');
await q.fill('#edit-memo', 'long memo');
await q.click('[data-edit-form] button[type=submit]');
const editKept = (await q.isVisible('[data-edit-form]')) && (await q.inputValue('#edit-memo')) === 'long memo';
await q.evaluate(() => { Object.keys(localStorage).filter((k) => k.startsWith('fill')).forEach((k) => localStorage.removeItem(k)); });
await q.click('[data-edit-form] button[type=submit]');
r = await snap();
check('保存の失敗: 編集フォームが残り、空きができれば保存し直せる', editKept && r.alerts.length === 1 && r.data[0].memo === 'long memo', { editKept, r });

await openFull([bm(0, { tags: ['t1'], groupName: 'g1' })], { bookmarks_tag_colors: { t1: 10 }, bookmarks_group_colors: { g1: 10 }, bookmarks_groups_order: ['g1'] });
await fillStorage(q);
const beforeImport = await snap();
await q.setInputFiles('#import-file', { name: 'x.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ version: 4, bookmarks: [bm(1), bm(2), bm(3)], groupOrder: [], tagColors: {}, groupColors: {} })) });
await q.waitForFunction(() => window.alerts.length > 0, null, { timeout: 3000 }).catch(() => {});
r = await snap();
check('保存の失敗: インポートは何も置き換えない', r.alerts.length === 1 && JSON.stringify(r.data) === JSON.stringify(beforeImport.data) && r.tagColors === beforeImport.tagColors && r.groupColors === beforeImport.groupColors && r.order === beforeImport.order && (await titles(q)).join() === 'T0', r);
await qctx.close();

// 壊れたデータ: 4つのキーをすべて退避する。退避できなければ保存を止める
const RAW_KEYS = [KEY, 'bookmarks_groups_order', 'bookmarks_tag_colors', 'bookmarks_group_colors'];
const LOCKED = '保存データを読めず、控えも作れなかったため、保存を止めています。「エクスポート」で元のデータを取り出してください。';
// 4つのキーに値を入れた別の保存領域を開く。開くときに出た alert は loadAlerts に残る
async function openBroken(values) {
  const c = await browser.newContext();
  const p = await c.newPage();
  const loadAlerts = [];
  p.on('dialog', (d) => { loadAlerts.push(d.message()); d.dismiss(); });
  await p.goto(URL_);
  await p.evaluate((v) => Object.keys(v).forEach((k) => localStorage.setItem(k, v[k])), values);
  const reload = async () => {
    await p.reload();
    await p.evaluate(() => { window.asked = []; window.answer = true; window.confirm = (m) => { window.asked.push(m); return window.answer; }; window.alerts = []; window.alert = (m) => window.alerts.push(m); });
  };
  await reload();
  return { c, p, reload, loadAlerts };
}
const readKeys = (p, suffix) => p.evaluate(([keys, s]) => Object.fromEntries(keys.map((k) => [k, localStorage.getItem(k + s)])), [RAW_KEYS, suffix || '']);
const listText = (p) => p.textContent('#bookmark-list');
// エクスポートして、n 回目の取り出しの確認が出るまで待つ
async function exportAndAsk(p, n) {
  const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#export-btn')]);
  await p.waitForFunction((count) => window.asked.length >= count, n || 1, { timeout: 3000 }).catch(() => {});
  return dl;
}

{
  const values = { [KEY]: '[null]', bookmarks_groups_order: '["g"]', bookmarks_tag_colors: '{"t":50}', bookmarks_group_colors: '{"g":60}' };
  const { c, p, reload } = await openBroken(values);
  await reload();
  await reload();
  const copies = await readKeys(p, '_broken');
  const text = await listText(p);
  check('退避: 色と並びも退避され、開き直しても上書きされない', JSON.stringify(copies) === JSON.stringify(values) && text.includes('保存データを読めませんでした'), { copies, text });
  await c.close();
}

const huge = JSON.stringify([bm(0, { memo: 'x'.repeat(3000000) }), null]);
const hugeValues = { [KEY]: huge, bookmarks_groups_order: '["g"]', bookmarks_tag_colors: '{"t":50}', bookmarks_group_colors: '{"g":60}' };
const same = (now) => Object.keys(hugeValues).every((k) => now[k] === hugeValues[k]);
{
  const { c, p, reload, loadAlerts } = await openBroken(hugeValues);
  await reload(); // 1回目で色と並びの控えだけが残っても、退避できたことにはしない
  const opened = { same: same(await readKeys(p)), alerts: loadAlerts.length, locked: (await listText(p)).includes(LOCKED) };
  await add(p, 'NEW');
  const alerts = await p.evaluate(() => window.alerts);
  const kept = same(await readKeys(p));
  check('退避できない: 保存を止め、原本が残る', opened.same && opened.alerts === 0 && opened.locked && kept && alerts.length === 1 && alerts[0] === LOCKED, { opened, kept, alerts });

  const dl = await exportAndAsk(p);
  const rescued = JSON.parse(readFileSync(await dl.path(), 'utf-8'));
  const after = await listText(p);
  await p.click('#add-form button[type=submit]', { timeout: 3000 }).catch(() => {}); // 保存に失敗した追加フォームが開いたままなので、もう一度押す
  const titlesStored = await p.evaluate((k) => { try { return JSON.parse(localStorage.getItem(k)).map((b) => b.title); } catch (e) { return String(e); } }, KEY);
  check('退避できない: エクスポートで原本を取り出すと、保存できるようになる', /^bookmarks-broken-\d{4}-\d{2}-\d{2}\.json$/.test(dl.suggestedFilename()) && same(rescued) && !after.includes(LOCKED) && JSON.stringify(titlesStored) === '["NEW"]', { name: dl.suggestedFilename(), same: same(rescued), titlesStored });
  await c.close();
}
{
  const { c, p } = await openBroken(hugeValues);
  await exportAndAsk(p);
  await p.setInputFiles('#import-file', { name: 'x.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ version: 4, bookmarks: [bm(1)] })) });
  await p.waitForFunction(() => document.querySelectorAll('.card--list').length === 1, null, { timeout: 3000 }).catch(() => {});
  const stored = await p.evaluate((k) => localStorage.getItem(k), KEY);
  check('退避できない: 取り出したあとなら、インポートで復旧できる', stored.length < 1000 && JSON.parse(stored).map((b) => b.title).join() === 'T1', stored.slice(0, 100));
  await c.close();
}

{
  const { c, p } = await openBroken(hugeValues);
  await p.evaluate(() => { window.answer = false; });
  await exportAndAsk(p);
  await add(p, 'NEW');
  const kept = same(await readKeys(p));
  await exportAndAsk(p, 2);
  const r = await p.evaluate(() => ({ asked: window.asked, alerts: window.alerts }));
  const ask = '元のデータのファイルを保存できましたか? OK を押すと、ブックマークの保存を再開します。';
  check('取り出しの確認でキャンセルなら、保存は止まったままで原本が残る', kept && r.asked.length === 2 && r.asked[0] === ask && r.alerts.length === 1 && r.alerts[0] === LOCKED && (await listText(p)).includes(LOCKED), { kept, r });
  await c.close();
}
{
  const { c, p } = await openBroken({ [KEY]: '[null]' });
  await add(p, 'X');
  await p.click('.card--list [data-action="delete"]');
  await waitCards(p, 0);
  const text = await listText(p);
  check('退避したあとに保存できたら、全件を消しても「読めませんでした」は出ない', text.includes('ブックマークがありません') && !text.includes('読めませんでした'), text);
  await c.close();
}

// ===== 確認の表示中の、別タブの保存 =====
// p の confirm は本物を使う。other は、確認を出さずに操作できる別のタブ
async function openTwo(data) {
  const c = await browser.newContext();
  const p = await c.newPage();
  await open(p, data);
  await p.reload();
  const other = await c.newPage();
  await open(other);
  const errs = [];
  p.on('pageerror', (e) => errs.push(String(e)));
  return { c, p, other, errs };
}
const storedTitles = (p) => p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data')).map((b) => b.title));
// p のダイアログが出ている間に meanwhile を済ませ、OK を押す
async function raceOnConfirm(p, meanwhile, act) {
  const done = new Promise((r) => {
    p.once('dialog', async (d) => { await meanwhile(); await d.accept(); r(true); });
    setTimeout(() => r(false), 10000); // ダイアログが出なければ、待ち続けずに check を落とす
  });
  await act();
  if (!(await done)) return 'ダイアログが出ない';
  await p.waitForTimeout(200);
  return storedTitles(p);
}
const delT0 = (p) => p.click('.card--list[data-card-id="i0"] [data-action="delete"]');

{
  const { c, p, other } = await openTwo([bm(0), bm(1)]);
  const t = await raceOnConfirm(p, () => add(other, 'B'), () => delT0(p));
  check('確認の表示中: 削除しても、別タブが追加した件は残る', JSON.stringify(t) === '["T1","B"]', t);
  await c.close();
}
{
  const { c, p, other } = await openTwo([bm(0)]);
  const t = await raceOnConfirm(p, () => add(other, 'B'), () => add(p, 'A', 'https://e0.example.com'));
  const orders = await p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data')).map((b) => b.order));
  check('確認の表示中: 同じ URL を追加しても、別タブが追加した件は残り、末尾に入る', JSON.stringify(t) === '["T0","B","A"]' && JSON.stringify(orders) === '[0,1,2]', { t, orders });
  await c.close();
}
{
  const { c, p, other } = await openTwo([bm(0), bm(1)]);
  await p.click('.card--list[data-card-id="i1"] [data-action="edit"]');
  await p.fill('#edit-url', 'https://e0.example.com');
  await p.fill('#edit-memo', 'm');
  await p.fill('#edit-tag-text', 'typed'); // 未確定のまま
  const t = await raceOnConfirm(p, () => add(other, 'B'), () => p.click('[data-edit-form] button[type=submit]'));
  const t1 = await p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data')).find((b) => b.id === 'i1'));
  check('確認の表示中: 同じ URL へ編集しても、別タブが追加した件は残る', t.length === 3 && t1.url === 'https://e0.example.com' && t1.memo === 'm' && t1.tags.join() === 'typed' && (await p.$('[data-edit-form]')) === null, { t, t1 });
  await c.close();
}
{
  const { c, p, other, errs } = await openTwo([bm(0), bm(1)]);
  const t = await raceOnConfirm(p, async () => { await delT0(other); await other.waitForFunction(() => document.querySelectorAll('.card--list').length === 1); }, () => delT0(p));
  check('確認の表示中: 別タブが同じ件を削除していても、ほかの件は消えない', JSON.stringify(t) === '["T1"]' && errs.length === 0, { t, errs });
  await c.close();
}
{
  const { c, p, other, errs } = await openTwo([bm(0), bm(1)]);
  await p.click('.card--list[data-card-id="i1"] [data-action="edit"]');
  await p.fill('#edit-url', 'https://e0.example.com');
  const msgs = [];
  p.on('dialog', async (d) => {
    msgs.push(d.message());
    if (msgs.length === 1) { await other.click('.card--list[data-card-id="i1"] [data-action="delete"]'); await other.waitForFunction(() => document.querySelectorAll('.card--list').length === 1); }
    await d.accept();
  });
  await p.click('[data-edit-form] button[type=submit]');
  await p.waitForTimeout(500);
  const t = await storedTitles(p);
  check('確認の表示中: 編集する件を別タブが削除したら、知らせて保存しない', JSON.stringify(t) === '["T0"]' && msgs.length === 2 && msgs[1].includes('追加フォームへ移しました') && (await p.$('[data-edit-form]')) === null && errs.length === 0, { t, msgs, errs });
  await c.close();
}
{
  const { c, p, other } = await openTwo([bm(0)]);
  const msgs = [];
  p.on('dialog', async (d) => {
    msgs.push(d.message());
    if (msgs.length === 1) { await add(other, 'B'); await d.accept(); } else await d.dismiss();
  });
  await p.setInputFiles('#import-file', { name: 'x.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ version: 4, bookmarks: [bm(5)] })) });
  await p.waitForTimeout(500);
  const t = await storedTitles(p);
  check('確認の表示中: インポートは新しい件数で聞き直し、キャンセルなら何も変えない', msgs.length === 2 && msgs[0].startsWith('現在のブックマーク') && msgs[1].startsWith('別のタブで内容が変わったため、もう一度確認します。現在のブックマーク') && msgs[1].includes('(2 件)') && JSON.stringify(t) === '["T0","B"]', { msgs, t });
  await c.close();
}

{
  const { c, p, other } = await openTwo([bm(0), bm(1, { tags: ['old'], groupName: 'a' }), bm(2, { groupName: 'b' })]);
  // このタブにも、変更前の色と並びを持たせる(無いと、古い値の書き戻しが起きない)
  await p.evaluate(() => {
    localStorage.setItem('bookmarks_tag_colors', '{"old":10}');
    localStorage.setItem('bookmarks_group_colors', '{"a":20,"b":30}');
    localStorage.setItem('bookmarks_groups_order', '["a","b"]');
  });
  await p.reload();
  // 別のタブで、タグとグループの改名・色・並びの変更を保存した状態にする
  const changed = { bookmarks_tag_colors: { new: 100 }, bookmarks_group_colors: { c: 200, b: 300 }, bookmarks_groups_order: ['b', 'c'] };
  await raceOnConfirm(p, () => other.evaluate((x) => {
    const data = JSON.parse(localStorage.getItem('bookmarks_data'));
    data[1].tags = ['new'];
    data[1].groupName = 'c';
    localStorage.setItem('bookmarks_data', JSON.stringify(data));
    for (const k in x) localStorage.setItem(k, JSON.stringify(x[k]));
  }, changed), () => delT0(p));
  const now = await p.evaluate((keys) => Object.fromEntries(keys.map((k) => [k, JSON.parse(localStorage.getItem(k))])), Object.keys(changed));
  const data = await p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data')).map((b) => [b.title, b.tags.join(), b.groupName]));
  check('確認の表示中: 別タブが変えた名前・色・並びが残る', JSON.stringify(now) === JSON.stringify(changed) && JSON.stringify(data) === '[["T1","new","c"],["T2","","b"]]', { now, data });
  await c.close();
}

// ===== 編集は、変えた項目だけ保存する =====
const storedOne = (p, id) => p.evaluate((i) => JSON.parse(localStorage.getItem('bookmarks_data')).find((b) => b.id === i), id);
const editRow = (p, id) => p.click('.card--list[data-card-id="' + id + '"] [data-action="edit"]');
const submitEdit = (p) => p.click('[data-edit-form] button[type=submit]');
const saveField = async (p, id, sel, value) => { await editRow(p, id); await p.fill(sel, value); await submitEdit(p); };
const manageTag = async (p, tab, act) => {
  await openManage(p, tab);
  if (act === 'rename') await renameGroupTo(p, 'old', 'new');
  else {
    await p.click('#tag-manage-list [data-action="delete-tag"][data-tag="old"]');
    await p.click('[data-action="confirm-delete-tag"]');
  }
  await p.click('#tag-manage-close-btn');
};

{
  const { c, p, other } = await openTwo([bm(0)]);
  await editRow(p, 'i0');
  await p.fill('#edit-title', 'A');
  await saveField(other, 'i0', '#edit-login-password', 'dummy');
  await p.waitForTimeout(200);
  await submitEdit(p);
  const b = await storedOne(p, 'i0');
  check('2つのタブの編集: 別の項目なら両方残る', b.title === 'A' && b.loginPassword === 'dummy', b);
  await c.close();
}
{
  const { c, p, other } = await openTwo([bm(0), bm(1)]);
  await editRow(p, 'i1');
  await p.fill('#edit-url', 'https://e0.example.com');
  await raceOnConfirm(p, () => saveField(other, 'i1', '#edit-login-password', 'dummy'), () => submitEdit(p));
  const b = await storedOne(p, 'i1');
  check('2つのタブの編集: 確認の表示中に別の項目が保存されても、両方残る', b.url === 'https://e0.example.com' && b.domain === 'e0.example.com' && b.loginPassword === 'dummy', b);
  await c.close();
}
{
  const { c, p, other } = await openTwo([bm(0), bm(1)]);
  await editRow(p, 'i1');
  await p.fill('#edit-memo', 'm');
  await saveField(other, 'i1', '#edit-url', 'https://e0.example.com');
  await p.waitForTimeout(200);
  const msgs = [];
  p.on('dialog', async (d) => { msgs.push(d.message()); await d.accept(); });
  await submitEdit(p);
  await p.waitForTimeout(200);
  const b = await storedOne(p, 'i1');
  check('URL を変えていない編集は、別タブが変えた URL を戻さず、重複の確認も出さない', b.url === 'https://e0.example.com' && b.domain === 'e0.example.com' && b.memo === 'm' && msgs.length === 0, { b, msgs });
  await c.close();
}
for (const [tab, act] of [['tag', 'rename'], ['tag', 'delete'], ['group', 'rename'], ['group', 'delete']]) {
  await open(page, [bm(0, { tags: ['old'], groupName: 'old' })]);
  await editRow(page, 'i0');
  await page.fill('#edit-memo', 'm');
  await manageTag(page, tab, act);
  await submitEdit(page);
  const b = await storedOne(page, 'i0');
  const got = tab === 'tag' ? b.tags.join() : b.groupName;
  check('編集中の改名・削除が、編集の保存で戻らない(' + tab + ' ' + act + ')', got === (act === 'rename' ? 'new' : '') && b.memo === 'm', b);
}
{
  const { c, p, other } = await openTwo([bm(0, { tags: ['old'] })]);
  await editRow(p, 'i0');
  await p.fill('#edit-memo', 'm');
  await saveField(other, 'i0', '#edit-login-id', 'bob');
  await p.waitForTimeout(200);
  await manageTag(p, 'tag', 'rename');
  await submitEdit(p);
  const b = await storedOne(p, 'i0');
  check('編集中に別タブが変え、改名もする', b.loginId === 'bob' && b.tags.join() === 'new' && b.memo === 'm', b);
  await c.close();
}
for (const [tab, act] of [['group', 'rename'], ['group', 'delete']]) {
  await open(page, [bm(0, { groupName: 'old' })]);
  await page.click('#toggle-add-btn');
  await page.fill('#new-group-text', ' OLD ');
  await manageTag(page, tab, act);
  const v = await page.$eval('#new-group-text', (e) => e.value);
  check('追加フォームのグループ欄も、改名・削除に追従する(' + act + ')', v === (act === 'rename' ? 'new' : ''), v);
}

// 5: URL を 1 文字ずつ打っても、タイトルの自動入力が最後の URL に追従する
async function typeUrl(url, title) {
  await open(page, []);
  await page.click('#toggle-add-btn');
  if (title) await page.fill('#new-title', title);
  await page.locator('#new-url').pressSequentially(url);
  return page.inputValue('#new-title');
}
for (const [url, title, want] of [
  ['https://example.com/a', '', 'example.com'],
  ['\\\\srv\\share\\docs', '', 'docs'],
  ['https://example.com/a', '自分で入れた', '自分で入れた'],
]) {
  const v = await typeUrl(url, title);
  check('URL の手入力のタイトル(' + url + (title ? '、入力済み' : '') + ')', v === want, v);
}
{
  await typeUrl('https://example.com');
  await page.fill('#new-url', 'https://');
  const v = await page.inputValue('#new-title');
  check('URL が一時的に不正な間は、タイトルを変えない', v === 'example.com', v);
  // 送信してリセットしたあとも自動入力が働く
  await page.fill('#new-url', 'https://example.com');
  await page.click('#add-form button[type=submit]');
  await page.click('#toggle-add-btn');
  await page.locator('#new-url').pressSequentially('https://next.example.com');
  const v2 = await page.inputValue('#new-title');
  check('追加のあとの次の入力でも、タイトルが自動で入る', v2 === 'next.example.com', v2);
  // 自動値と同じ題名を貼っても、そのあとの URL の直しで上書きしない
  await page.$eval('#new-url', (e) => {
    const d = new DataTransfer();
    d.setData('text', 'next.example.com\nhttps://p.example.com');
    e.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
  });
  await page.locator('#new-url').pressSequentially('/x');
  const v3 = await page.inputValue('#new-title');
  check('貼り付けで入ったタイトルは、URL を直しても変わらない', v3 === 'next.example.com', v3);
}

// 6: 一覧のブックマークは、キーボードで開く・コピー・編集・削除できる
{
  const c = await browser.newContext();
  const p = await c.newPage();
  await open(p, [bm(0, { loginId: 'u', loginPassword: 'p' })]);
  await p.focus('#layout-list-btn');
  const seen = [];
  for (let i = 0; i < 5; i++) {
    await p.keyboard.press('Tab');
    seen.push(await p.evaluate(() => {
      const e = document.activeElement;
      return e.matches('.card--list .card-title a') ? 'title' : e.closest('.card--list') ? e.getAttribute('data-action') : e.id || e.tagName;
    }));
  }
  check('Tab で、カードのタイトルと操作ボタンに届く', seen.join() === 'title,copy-login-id,copy-login-password,edit,delete', seen);
  await p.focus('.card--list [data-action="edit"]');
  await p.keyboard.press('Enter');
  const id = await p.evaluate(() => document.activeElement.id);
  check('Enter で編集を開くと、URL 欄にフォーカスが移る', id === 'edit-url', id);
  await c.close();
}

// ===== 削除・インポート・パスワード・外部送信 =====
const rawAll = (p) => p.evaluate((keys) => keys.map((k) => localStorage.getItem(k)), RAW_KEYS);
// 確認が出たあと、反映が走るとすれば走り終わるまで待つ(反映は setTimeout(50) のあと。それより十分長く待つ)
const settle = async (p) => {
  await p.waitForFunction(() => window.asked.length > 0, null, { timeout: 3000 }).catch(() => {});
  await p.evaluate(() => new Promise((r) => setTimeout(r, 300)));
};
const pickFile = (p, obj) => p.setInputFiles('#import-file', { name: 'x.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(obj)) });

await open(page, [bm(0), bm(1)]);
await answer(page, false);
{
  const before = await rawAll(page);
  await page.click('.card--list[data-card-id="i0"] [data-action="delete"]');
  await settle(page);
  check('削除: キャンセルなら消えない', (await asked(page)).length === 1 && JSON.stringify(await rawAll(page)) === JSON.stringify(before) && (await titles(page)).join() === 'T0,T1', { a: await asked(page), t: await titles(page) });
  await answer(page, false);
  await pickFile(page, { version: 4, bookmarks: [bm(5, { groupName: 'n' })], groupOrder: ['n'], tagColors: { n: 1 }, groupColors: { n: 2 } });
  await settle(page);
  check('インポート: キャンセルなら変わらない', (await asked(page)).length === 1 && JSON.stringify(await rawAll(page)) === JSON.stringify(before) && (await titles(page)).join() === 'T0,T1', { a: await asked(page), t: await titles(page) });
}

await open(page, [bm(0)]);
await answer(page, true);
await pickFile(page, { version: 4, bookmarks: [bm(1, { url: 'javascript:alert(1)' }), bm(2), bm(3, { url: 'data:text/html,x' })] });
await page.waitForFunction(() => document.querySelector('#bookmark-list').textContent.includes('T2'), null, { timeout: 3000 }).catch(() => {});
{
  const a = await asked(page);
  const u = await urls(page);
  check('インポート: javascript: と data: を除外し、件数を確認に出す', a.length === 1 && a[0].includes('2 件は除外') && JSON.stringify(u) === '["https://e2.example.com"]', { a, u });
}

{
  const X = '<img src=x onerror="window.xss=1">';
  const data = [0, 1].map((i) => bm(i, {
    title: X + i, tags: [X, 'plain' + i], groupName: i ? 'other' : X, memo: X + ' memo' + i,
    loginId: 'user' + i, loginPassword: 'pass' + i, opens: [Date.now() - 1000 * (i + 1)],
  }));
  const extra = { bookmarks_tag_colors: { plain0: 10, plain1: 20 }, bookmarks_group_colors: { other: 30 }, bookmarks_groups_order: ['other', X.toLowerCase()] };
  // id と order を除き、キーの順をそろえて比べる
  const shape = async () => ({
    data: (await storedJson(page, KEY) || []).map((b) => Object.fromEntries(Object.keys(b).filter((k) => k !== 'id' && k !== 'order').sort().map((k) => [k, b[k]]))),
    extra: await Promise.all(Object.keys(extra).map((k) => storedJson(page, k))),
  });
  const shownMemos = []; // 詳細パネルに出たメモ(出ていなければ、下の実行の有無は確かめたことにならない)
  const xssAfterViewing = async () => {
    for (const card of await page.locator('.card--list').all()) {
      await card.click({ position: { x: 6, y: 6 } });
      const det = await page.$eval('#detail', (e) => e.textContent);
      shownMemos.push([0, 1].find((i) => det.includes(X + ' memo' + i)));
    }
    await page.waitForTimeout(300); // img の読み込み失敗(onerror)が起きる時間
    return page.evaluate(() => window.xss);
  };
  await open(page, data);
  await page.evaluate((x) => { for (const k in x) localStorage.setItem(k, JSON.stringify(x[k])); }, extra);
  await page.reload();
  const x1 = await xssAfterViewing();
  const before = await shape();
  const [file] = await Promise.all([page.waitForEvent('download'), page.click('#export-btn')]);
  const json = JSON.parse(readFileSync(await file.path(), 'utf8'));
  await page.evaluate(() => localStorage.clear());
  await open(page);
  await pickFile(page, json);
  await waitCards(page, 2);
  const after = await shape();
  const x2 = await xssAfterViewing();
  check('入出力の往復: id と order 以外が一致する', before.data.length === 2 && JSON.stringify(after) === JSON.stringify(before), { before, after });
  check('入出力の往復: HTML を含む文字は実行されない', x1 === undefined && x2 === undefined && shownMemos.slice().sort().join() === '0,0,1,1', { x1, x2, shownMemos });
  await page.evaluate(() => localStorage.clear());
}

// ボタンを押して、クリップボードが want になるまで少し待ち、中身を返す
const clipAfterClick = async (selector, want) => {
  await page.evaluate(() => navigator.clipboard.writeText('-'));
  await page.click(selector, { timeout: 3000 }).catch(() => {}); // ボタンが無ければ、後の check が落ちる
  let v;
  for (let i = 0; i < 30; i++) {
    v = await page.evaluate(() => navigator.clipboard.readText());
    if (v === want) break;
    await page.waitForTimeout(50);
  }
  return v;
};
await page.bringToFront();
await open(page, [bm(0, { loginId: 'the-id', loginPassword: 'the-password' })]);
await page.click('.card--list [data-action="edit"]');
await page.fill('#edit-memo', 'm');
await page.click('[data-edit-form] button[type=submit]');
{
  const b = (await storedJson(page, KEY))[0];
  const id = await clipAfterClick('.card--list [data-action="copy-login-id"]', 'the-id');
  const pw = await clipAfterClick('.card--list [data-action="copy-login-password"]', 'the-password');
  check('編集の保存でパスワードが残り、コピーの内容も正しい', b.memo === 'm' && b.loginPassword === 'the-password' && id === 'the-id' && pw === 'the-password', { b, id, pw });
}

await open(page, [bm(0, { tags: ['old', 'keep'] })]);
await manageTag(page, 'tag', 'delete');
await page.reload();
{
  const tags = (await storedJson(page, KEY))[0].tags;
  const shown = await page.$$eval('.card--list .row-tag:not(.row-tag-more)', (els) => els.map((e) => e.textContent));
  check('タグの削除が、開き直しても残る', tags.join() === 'keep' && shown.join() === 'keep', { tags, shown });
}

await open(page, [bm(0)]);
await page.evaluate(() => document.addEventListener('click', (e) => e.preventDefault())); // 実際には開かない
await page.click('.card--list .card-title a');
{
  const opens = (await storedJson(page, KEY))[0].opens;
  check('開いた記録が保存される', Array.isArray(opens) && opens.length === 1, opens);
}

await open(page, [bm(0, { memo: '1行目\n2行目\n3行目' })]);
await page.evaluate(() => document.addEventListener('auxclick', (e) => e.preventDefault())); // 実際には開かない
{
  const count = async () => ((await storedJson(page, KEY))[0].opens || []).length;
  await page.click('.card--list .card-title a', { button: 'right' });
  check('右クリックは、開いた回数に数えない', (await count()) === 0, await count());
  await page.click('.card--list .card-title a', { button: 'middle' });
  check('中クリックで開いた分も、開いた回数に数える', (await count()) === 1, await count());
  await page.evaluate(() => document.querySelector('.card--list').click()); // 余白のクリックで詳細を出す
  const lines = await page.evaluate(() => {
    const dt = [...document.querySelectorAll('#detail dt')].find((e) => e.textContent === 'メモ');
    return dt.nextElementSibling.innerText.split('\n');
  });
  check('詳細のメモに、改行がそのまま出る', lines.join('|') === '1行目|2行目|3行目', lines);
}

{
  const c = await browser.newContext();
  const p = await c.newPage();
  const from = googleReqs.length;
  const hosts = ['a.internal', 'a.local', '192.168.0.1', 'nas'];
  await open(p, hosts.map((h, i) => bm(i, { url: 'http://' + h + '/', scheme: 'http', domain: h })));
  await p.click('.card--list', { position: { x: 6, y: 6 } });
  await p.waitForTimeout(300);
  const internal = googleReqs.slice(from);
  await add(p, 'Ex', 'https://example.com');
  for (let i = 0; i < 60 && googleReqs.length === from; i++) await p.waitForTimeout(50);
  await p.waitForTimeout(200);
  const domains = [...new Set(googleReqs.slice(from).map((u) => new URL(u).searchParams.get('domain')))];
  check('ファビコン: 社内向けのホストは送らない', internal.length === 0 && domains.join() === 'example.com', { internal, domains });
  await c.close();
}

{
  const { c, p, other } = await openTwo([bm(0, { tags: ['old'], groupName: 'old' }), bm(1)]);
  await editRow(p, 'i0');
  await p.fill('#edit-memo', 'm');
  await other.evaluate(() => {
    const data = JSON.parse(localStorage.getItem('bookmarks_data'));
    data[0].tags = ['new'];
    data[0].groupName = 'new';
    data[1].title = 'seen';
    localStorage.setItem('bookmarks_data', JSON.stringify(data));
  });
  // このタブが取り込んで描き直したのを確かめてから、保存する
  const arrived = await p.waitForFunction(() => document.querySelector('#bookmark-list').textContent.includes('seen'), null, { timeout: 3000 }).then(() => true, () => false);
  await submitEdit(p);
  const b = await storedOne(p, 'i0');
  check('別タブが変えたタグとグループは、メモだけの編集で戻らない', arrived && b.memo === 'm' && b.tags.join() === 'new' && b.groupName === 'new', { arrived, b });
  await c.close();
}

// 別タブが続けて保存すると、変更は 1 件ずつ届く。最初の 1 件だけを読んで上書きしない
{
  const { c, p, other } = await openTwo([bm(0), bm(1)]);
  const t = await raceOnConfirm(p, async () => { await add(other, 'B'); await add(other, 'C'); }, () => delT0(p));
  check('確認の表示中: 別タブが 2 回追加しても、両方残る', JSON.stringify(t) === '["T1","B","C"]', t);
  await c.close();
}
{
  const { c, p, other } = await openTwo([bm(0), bm(1, { tags: ['old'] })]);
  await p.evaluate(() => localStorage.setItem('bookmarks_tag_colors', '{"old":10}'));
  await p.reload();
  await open(other);
  // タグの改名は、本体と色の 2 回書く
  await raceOnConfirm(p, () => manageTag(other, 'tag', 'rename'), () => delT0(p));
  const tags = (await storedOne(p, 'i1')).tags;
  const colors = await storedJson(p, 'bookmarks_tag_colors');
  check('確認の表示中: 別タブが色つきタグを改名しても、新しい名前と色が残る', tags.join() === 'new' && JSON.stringify(colors) === '{"new":10}', { tags, colors });
  await c.close();
}

// 遅れて届いた storage イベントの古い値で、色を戻さない
{
  const { c, p, other } = await openTwo([bm(0, { tags: ['n'] }), bm(1, { tags: ['t'] })]);
  await p.evaluate(() => localStorage.setItem('bookmarks_tag_colors', '{"n":1,"t":2}'));
  await p.reload();
  await open(other);
  let stale;
  await raceOnConfirm(p, async () => {
    await openManage(other, 'tag');
    await other.click(colorBtn('t'));
    await slide(other, 200);
    stale = await other.evaluate(() => localStorage.getItem('bookmarks_tag_colors'));
  }, () => pickFile(p, { version: 4, bookmarks: [bm(0, { tags: ['n'] }), bm(1, { tags: ['t'] })], tagColors: { n: 10, t: 20 } }));
  // 別タブの保存の知らせが、インポートのあとに届いた形にする
  await p.evaluate((v) => window.dispatchEvent(new StorageEvent('storage', { key: 'bookmarks_tag_colors', newValue: v })), stale);
  await openManage(p, 'tag');
  const shown = [await styleH(p, colorBtn('n')), await styleH(p, colorBtn('t'))];
  await p.click(colorBtn('t'));
  await slide(p, 30);
  const saved = await storedJson(p, 'bookmarks_tag_colors');
  check('インポート後に遅れて届いた古い色で、画面も保存も戻らない', JSON.parse(stale).t === 200 && shown.join() === '10,20' && JSON.stringify(saved) === '{"n":10,"t":30}', { stale, shown, saved });
  await c.close();
}

// 数字キー: 1〜9 で「よく開くサイト」の 1〜9 番目、0 で 10 番目を開く
{
  const c = await browser.newContext();
  const p = await c.newPage();
  await c.route('https://*.example.com/**', (r) => r.fulfill({ body: 'ok' }));
  const now = Date.now();
  // i0 が 12 回、i1 が 11 回 … の順。11 件目(i10)は一覧に出ない
  await open(p, Array.from({ length: 11 }, (_, i) => bm(i, { opens: Array.from({ length: 12 - i }, () => now - 1000) })));
  const [popup] = await Promise.all([c.waitForEvent('page', { timeout: 3000 }).catch(() => null), p.keyboard.press('1')]);
  const opens = (await storedJson(p, KEY))[0].opens.length;
  check('数字キー 1 で、1 番目のサイトが新しいタブで開き、記録される', !!popup && popup.url() === 'https://e0.example.com/' && opens === 13, { url: popup && popup.url(), opens });
  if (popup) await popup.close();

  await p.evaluate(() => {
    window.hits = [];
    document.addEventListener('click', (e) => { const a = e.target.closest('.top-site'); if (a) { e.preventDefault(); window.hits.push(a.dataset.cardId); } });
  });
  const hits = async (fn) => { await p.evaluate(() => { window.hits = []; }); await fn(); return (await p.evaluate(() => window.hits)).join(); };
  const all = await hits(async () => { for (const k of '1234567890') await p.keyboard.press(k); });
  check('数字キー 1〜9 と 0 が、1〜10 番目に対応する', all === 'i0,i1,i2,i3,i4,i5,i6,i7,i8,i9', all);
  const held = await hits(async () => { await p.keyboard.down('2'); await p.keyboard.down('2'); await p.keyboard.up('2'); });
  check('数字キーを押し続けても、開くのは 1 回', held === 'i1', held);
  const quiet = await hits(async () => {
    await p.keyboard.press('Control+1');
    await p.click('#search-input');
    await p.keyboard.press('3');
    await p.fill('#search-input', '');
    await p.evaluate(() => document.activeElement.blur());
    await openManage(p, 'tag');
    await p.evaluate(() => document.activeElement.blur());
    await p.keyboard.press('4');
  });
  check('入力中・管理の表示中・Ctrl と同時の数字キーでは開かない', quiet === '', quiet);

  await open(p, [bm(0, { opens: [now - 1000] })]);
  const before = c.pages().length;
  await p.keyboard.press('2');
  await p.waitForTimeout(300);
  check('対応するサイトが無い数字キーでは、何も起きない', c.pages().length === before);
  await c.close();
}

// 「付け外し」を開いている間に別のタブが変えた、触っていない件は、適用しても元に戻さない
for (const [name, tab, key, before, change, want] of [
  ['タグを外す', 'tag', 't', [{ tags: ['t'] }, { tags: ['t'] }, {}, {}], (d) => { d[0].tags = []; }, [[], ['t'], ['t'], []]],
  ['タグを付ける', 'tag', 't', [{}, { tags: ['t'] }, {}, {}], (d) => { d[0].tags = ['t']; }, [['t'], ['t'], ['t'], []]],
  ['タグを改名する', 'tag', 'old', [{ tags: ['old'] }, { tags: ['old'] }, {}, {}], (d) => { d[0].tags = ['new']; d[1].tags = ['new']; }, [['new'], ['new'], ['old'], []]],
  ['別のグループへ移す', 'group', 'g', [{ groupName: 'g' }, { groupName: 'g' }, {}, { groupName: 'h' }], (d) => { d[0].groupName = 'h'; }, ['h', 'g', 'g', 'h']],
]) {
  const { c, p, other } = await openTwo(before.map((x, i) => bm(i, x)));
  await openManage(p, tab);
  await bulkOpen(p, key);
  await toggleId(p, 'i2');
  const data = await bulkStored(other);
  change(data);
  await other.evaluate(([k, d]) => localStorage.setItem(k, JSON.stringify(d)), [KEY, data]);
  // 触っていない件のチェックが、別のタブの変更に合う
  const field = tab === 'tag' ? (b) => b.tags.includes(key) : (b) => b.groupName === key;
  const expected = data.filter((b) => b.id === 'i2' || field(b)).map((b) => b.id).join();
  await p.waitForFunction((e) => [...document.querySelectorAll('#bulk-list input:checked')].map((x) => x.dataset.id).join() === e, expected, { timeout: 2000 }).catch(() => {});
  const shown = (await checkedIds(p)).join();
  await p.click('#bulk-apply');
  const got = (await bulkStored(p)).map((b) => (tab === 'tag' ? b.tags : b.groupName));
  check('付け外しの間に別タブが' + name + '変更は、適用しても戻らない', shown === expected && JSON.stringify(got) === JSON.stringify(want), { shown, expected, got });
  await c.close();
}

// 取り込める件が 0 件の JSON では、確認も出さずに中断し、データを変えない
for (const [name, json, note] of [
  ['無関係な配列', [1, 'a', { name: 'x' }], '3 件を除外'],
  ['bookmarks が空', { version: 4, bookmarks: [], groupOrder: [], tagColors: {}, groupColors: {} }, ''],
]) {
  const c = await browser.newContext();
  const p = await c.newPage();
  await open(p, [bm(0, { tags: ['t'] }), bm(1)]);
  await p.evaluate(() => { window.said = []; window.alert = (m) => window.said.push('alert:' + m); window.confirm = (m) => { window.said.push('confirm:' + m); return true; }; });
  const before = JSON.stringify(await rawAll(p));
  await pickFile(p, json);
  await p.waitForFunction(() => window.said.length > 0, null, { timeout: 3000 }).catch(() => {});
  await p.waitForTimeout(300);
  const said = await p.evaluate(() => window.said);
  check('インポート: ' + name + 'なら、中断してデータを変えない', said.length === 1 && said[0].startsWith('alert:インポートできるブックマークがありません') && said[0].includes(note) && JSON.stringify(await rawAll(p)) === before && (await titles(p)).join() === 'T0,T1', { said, titles: await titles(p) });
  await c.close();
}

// エクスポートのファイル名は、端末の日付にする(世界標準時の日付ではない)
for (const [zone, time, want] of [
  ['Asia/Tokyo', '2026-01-02T08:30:00+09:00', '2026-01-02'],
  ['America/New_York', '2026-01-02T20:30:00-05:00', '2026-01-02'],
]) {
  const c = await browser.newContext({ timezoneId: zone });
  const p = await c.newPage();
  await p.clock.setFixedTime(new Date(time));
  await open(p, [bm(0)]);
  const [dl] = await Promise.all([p.waitForEvent('download'), p.click('#export-btn')]);
  check('エクスポートの日付は端末の日付: ' + zone, dl.suggestedFilename() === 'bookmarks-export-' + want + '.json', dl.suggestedFilename());
  await c.close();
}

// 編集中の入力を、検索・Esc・別の行の編集で、黙って捨てない
{
  const c = await browser.newContext();
  const p = await c.newPage();
  await open(p, [bm(0), bm(1)]);
  await p.evaluate(() => { window.said = []; window.ok = false; window.confirm = (m) => { window.said.push(m); return window.ok; }; });
  const memo = () => p.evaluate(() => { const e = document.querySelector('#edit-memo'); return e && e.closest('[data-card-id]').dataset.cardId + ':' + e.value; });
  const said = () => p.evaluate(() => window.said.splice(0));
  const wait = () => p.waitForTimeout(200);

  await editRow(p, 'i0');
  await p.fill('#edit-memo', '書きかけ');
  await p.fill('#search-input', 'T1');
  const hidden = (await memo()) === null;
  await p.fill('#search-input', '');
  const back = await memo();
  check('編集中: 検索で隠れても、入力が残る', hidden && back === 'i0:書きかけ' && (await said()).length === 0, { hidden, back });

  if (back === null) { await editRow(p, 'i0'); await p.fill('#edit-memo', '書きかけ'); }
  await p.focus('#edit-memo');
  await p.keyboard.press('Escape');
  await wait();
  const esc = { memo: await memo(), said: await said() };
  check('編集中: Esc は確認し、キャンセルなら入力が残る', esc.memo === 'i0:書きかけ' && esc.said.length === 1 && esc.said[0].includes('「T0」'), esc);

  if (esc.memo === null) { await editRow(p, 'i0'); await p.fill('#edit-memo', '書きかけ'); }
  await editRow(p, 'i1');
  await wait();
  const other = { memo: await memo(), said: await said() };
  check('編集中: 別の行の編集は確認し、キャンセルなら入力が残る', other.memo === 'i0:書きかけ' && other.said.length === 1, other);

  await p.evaluate(() => { window.ok = true; });
  if (other.memo === 'i0:書きかけ') await editRow(p, 'i1');
  await wait();
  const moved = { memo: await memo(), said: await said() };
  check('編集中: 破棄してよければ、別の行の編集に移る', moved.memo === 'i1:' && moved.said.length === 1, moved);

  await p.keyboard.press('Escape');
  await wait();
  check('編集中: 変更がなければ、Esc は確認なしで閉じる', (await memo()) === null && (await said()).length === 0);
  const stored = await storedJson(p, KEY);
  check('編集中: 破棄した入力は保存されない', stored.every((b) => !b.memo), stored);

  // 隠れていた編集の続きを保存できる
  await editRow(p, 'i0');
  await p.fill('#edit-memo', '続き');
  await p.fill('#search-input', 'T1');
  await p.fill('#search-input', '');
  if (await memo()) await p.click('.edit-form button[type=submit]');
  check('編集中: 隠れたあとに戻って保存できる', (await storedJson(p, KEY))[0].memo === '続き', await storedJson(p, KEY));
  await c.close();
}

// UNC パスの # と % は、リンクでもそのままの文字として扱う
{
  const c = await browser.newContext();
  const p = await c.newPage();
  const url = '\\\\srv\\share\\C# 100%25\\a#1';
  await open(p, [bm(0, { url, scheme: 'unc', domain: null })]);
  const got = await p.$eval('.card--list .card-title a', (a) => ({ host: a.host, path: decodeURIComponent(a.pathname), hash: a.hash }));
  check('UNC パスの # と % が、別の場所を指さない', got.host === 'srv' && got.path === '/share/C# 100%25/a#1' && got.hash === '', got);
  check('UNC パスの保存値は変わらない', (await storedJson(p, KEY))[0].url === url);
  await c.close();
}

// キーボードの位置(フォーカス)が、操作のあとに失われない
{
  const c = await browser.newContext();
  const p = await c.newPage();
  await open(p, [bm(0, { groupName: 'g', tags: ['t'] }), bm(1, { groupName: 'h', tags: ['t'] }), bm(2, { groupName: 'h' })]);
  const where = () => p.evaluate(() => {
    const a = document.activeElement;
    const box = a.closest('[data-card-id], .tag-manage-row');
    return (box ? (box.dataset.cardId || box.dataset.tag) + ' ' : '') + (a.dataset.action || a.id || a.className || a.tagName);
  });
  const at = async (name, want) => { await p.waitForTimeout(120); const got = await where(); check('フォーカス: ' + name, got === want, { got, want }); };
  const press = async (sel, key = 'Enter') => { await p.focus(sel); await p.keyboard.press(key); };
  const card = (id, act) => '.card[data-card-id="' + id + '"] [data-action="' + act + '"]';
  const row = (key, act) => '.tag-manage-row[data-tag="' + key + '"] [data-action="' + act + '"]';

  // 一覧
  await press(card('i1', 'edit'));
  await at('編集を開くと URL 欄', 'i1 edit-url');
  await p.fill('#edit-memo', 'abcd');
  await p.evaluate(() => document.querySelector('#edit-memo').setSelectionRange(2, 2));
  await p.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'bookmarks_data' })));
  await at('入力中に描き直されても、同じ欄', 'i1 edit-memo');
  await p.keyboard.type('X');
  check('フォーカス: 描き直されても、入力の位置が変わらない', (await p.inputValue('#edit-memo')) === 'abXcd', await p.inputValue('#edit-memo'));
  await press('.edit-form button[type=submit]');
  await at('編集を保存すると、その行の「編集」', 'i1 edit');
  await press(card('i1', 'edit'));
  await press('[data-action="cancel-edit"]');
  await at('編集をキャンセルすると、その行の「編集」', 'i1 edit');
  await press(card('i1', 'delete'));
  await waitCards(p, 2);
  await at('削除すると、同じ位置の行のタイトル', 'i2 A');
  await press('#toggle-add-btn');
  await p.fill('#new-url', 'https://new.example.com');
  await p.keyboard.press('Enter');
  await waitCards(p, 3);
  await at('追加を保存すると「+ 追加」', 'toggle-add-btn');
  await press('#toggle-add-btn');
  await p.keyboard.press('Escape');
  await at('追加を Esc で閉じると「+ 追加」', 'toggle-add-btn');
  await press('#select-toggle-btn');
  await press('#select-end-btn');
  await at('選択を終えると「選択」', 'select-toggle-btn');
  await pickTag(p, 't');
  await press('#filter-clear-btn');
  await at('絞り込みを解除すると検索欄', 'search-input');

  // 管理
  await press('#tag-manage-open-btn');
  await press(row('g', 'edit-tag'));
  await at('改名を開くと入力欄', 'g tag-rename-input');
  await p.keyboard.press('Escape');
  await at('改名を Esc で閉じると、その行の「改名」', 'g edit-tag');
  await press(row('g', 'edit-tag'));
  await p.fill('.tag-rename-input', 'g2');
  await p.keyboard.press('Enter');
  await at('改名の確認では「適用」', 'g apply-rename');
  await p.keyboard.press('Enter');
  await at('改名すると、新しい名前の行の「改名」', 'g2 edit-tag');
  await press(row('g2', 'bulk-open'));
  await at('付け外しを開くと検索欄', 'bulk-search');
  await press('#bulk-cancel');
  await at('付け外しをキャンセルすると、その行の「付け外し」', 'g2 bulk-open');
  await press(row('g2', 'toggle-tag-color'));
  await at('色を開いても、その行の色のボタン', 'g2 toggle-tag-color');
  await p.keyboard.press('Enter'); // 色の選択を閉じる
  await press(row('g2', 'delete-tag'));
  await at('削除の確認では「キャンセル」', 'g2 cancel-tag-edit');
  await p.keyboard.press('Enter');
  await at('削除をキャンセルすると、その行の「削除」', 'g2 delete-tag');
  await press(row('g2', 'delete-tag'));
  await press(row('g2', 'confirm-delete-tag'));
  await at('削除すると、残った行', 'h toggle-tag-color');
  await press(row('h', 'delete-tag'));
  await press(row('h', 'confirm-delete-tag'));
  await at('最後の1件を削除すると、新しい名前の欄', 'bulk-new-input');
  await p.keyboard.type('n');
  await p.keyboard.press('Enter');
  await at('新しく作って付けると検索欄', 'bulk-search');
  await p.keyboard.press('Escape');
  await at('新しく作って付けるを閉じると、新しい名前の欄', 'bulk-new-input');
  const out = [];
  for (let i = 0; i < 12; i++) {
    await p.keyboard.press('Tab');
    const o = await p.evaluate(() => { const a = document.activeElement; return a === document.body || a.closest('#tag-manage-overlay') ? '' : a.id || a.tagName; });
    if (o) out.push(o);
  }
  check('フォーカス: 管理を開いている間、Tab で背後へ抜けない', out.length === 0, out);
  await p.keyboard.press('Escape');
  await at('管理を閉じると「管理」', 'tag-manage-open-btn');
  await p.keyboard.press('Tab');
  check('フォーカス: 管理を閉じたあとは、背後を操作できる', (await where()) !== 'BODY' && (await p.evaluate(() => !document.querySelector('[inert]'))), await where());
  await c.close();
}

// パスワードの表示・コピーの表示・長い名前のタグ
{
  const c = await browser.newContext();
  await c.grantPermissions(['clipboard-read', 'clipboard-write']);
  const p = await c.newPage();
  await open(p, [bm(0, { loginId: 'u', loginPassword: 'p', tags: Array.from({ length: 12 }, (_, i) => 'とても長い名前を付けたタグのれい' + i) })]);
  const pw = () => p.evaluate(() => [document.getElementById('new-login-password').type, document.querySelector('[data-target="new-login-password"]').textContent].join());
  const show = '[data-target="new-login-password"]';
  await p.click('#toggle-add-btn');
  await p.fill('#new-url', 'https://new.example.com');
  await p.fill('#new-login-password', 'secret');
  await p.click(show);
  check('パスワード: 「表示」で見える', (await pw()) === 'text,隠す', await pw());
  await p.click('#add-form button[type=submit], button[form=add-form][type=submit]');
  await waitCards(p, 2);
  await p.click('#toggle-add-btn');
  check('パスワード: 追加のあと、次の追加では隠れている', (await pw()) === 'password,表示', await pw());
  await p.click(show);
  await p.keyboard.press('Escape');
  await p.click('#toggle-add-btn');
  check('パスワード: 閉じて開き直しても隠れている', (await pw()) === 'password,表示', await pw());
  await p.click('#toggle-add-btn');

  await p.evaluate(() => document.querySelector('.card--list[data-card-id="i0"]').click());
  const label = () => p.textContent('#detail [data-action="copy-login-id"]');
  const title = () => p.getAttribute('.card[data-card-id="i0"] [data-action="copy-login-id"]', 'title');
  const before = [await label(), await title()];
  for (const sel of ['#detail [data-action="copy-login-id"]', '.card[data-card-id="i0"] [data-action="copy-login-id"]']) {
    await p.click(sel);
    await p.waitForTimeout(300);
    await p.click(sel);
  }
  await p.waitForTimeout(100);
  check('コピー: 押した直後は「コピーしました」', (await label()) === 'コピーしました' && (await title()) === 'コピーしました', [await label(), await title()]);
  await p.waitForTimeout(1900);
  const after = [await label(), await title()];
  check('コピー: 続けて2回押しても、元の表示に戻る', after.join() === before.join(), { before, after });

  await p.click('#layout-list-btn');
  for (const width of [1280, 1001]) {
    await p.setViewportSize({ width, height: 900 });
    await p.reload(); // 幅に合わせて数え直す
    const r = await p.$eval('.card[data-card-id="i0"] .row-tags', (box) => {
      const vis = [...box.querySelectorAll('.row-tag, .row-tag-more')].filter((e) => !e.hidden);
      return { rows: new Set(vis.map((e) => e.offsetTop)).size, text: vis[vis.length - 1].textContent, over: vis[vis.length - 1].getBoundingClientRect().right - box.getBoundingClientRect().right, first: vis[0].getBoundingClientRect().width };
    });
    check('長い名前のタグでも、リストのタグは1段(幅 ' + width + 'px)', r.rows === 1 && r.text === '+11' && r.over <= 1 && r.first > 40, r);
  }
  await c.close();
}

// 守り: 危険な URL の拒否、noopener、HTML を含む文字の非実行、タグの統合
{
  const c = await browser.newContext();
  const p = await c.newPage();
  p.setDefaultTimeout(5000);
  const data = () => p.evaluate((k) => JSON.parse(localStorage.getItem(k)), KEY);

  await open(p, [bm(0)]);
  await add(p, 'x', 'javascript:alert(1)');
  check('追加: javascript: の URL は保存しない', (await data()).length === 1, await data());
  await p.click('#toggle-add-btn');
  await p.locator('[data-action="edit"]').first().click();
  await p.fill('#edit-url', 'javascript:alert(1)');
  await p.click('.edit-form button[type=submit]');
  await p.waitForTimeout(100);
  check('編集: javascript: の URL は保存しない', (await data())[0].url === 'https://e0.example.com', await data());

  await open(p, [bm(0, { opens: [Date.now() - 1000] })]);
  await p.locator('.card--list').click({ position: { x: 6, y: 6 } });
  const rels = await p.$$eval('.top-site, .card-title a, .detail-open', (els) => els.map((e) => e.target + ' ' + e.rel));
  check('開くリンクは、すべて noopener が付く', rels.length === 3 && rels.every((r) => r === '_blank noopener noreferrer'), rels);

  const X = '"><img src=x onerror="window.xss=1">';
  await open(p, [bm(0, { title: 'q' + X, tags: ['q' + X], groupName: 'q' + X, memo: 'q' + X, loginId: X, opens: [Date.now()] }), bm(1, { tags: ['q2'], url: '\\\\srv\\share\\' + X, scheme: 'unc', domain: null })]);
  const ran = []; // 実行された画面の名前
  const at = async (screen) => {
    await p.waitForTimeout(100);
    if (await p.evaluate(() => { const x = window.xss; delete window.xss; return x !== undefined; })) ran.push(screen);
  };
  await at('一覧');
  await p.locator('.card--list').first().click({ position: { x: 6, y: 6 } });
  await at('詳細');
  await p.locator('.card--list').nth(1).click({ position: { x: 6, y: 6 } });
  await at('詳細 UNC');
  await p.fill('#search-input', '#q');
  await p.waitForSelector('#tag-search-suggest li');
  await at('タグ候補');
  await p.fill('#search-input', 'q');
  await at('検索');
  await p.fill('#search-input', '');
  await p.locator('[data-action="edit"]').first().click();
  await p.waitForSelector('#edit-tag-chips .tag-chip');
  await at('編集');
  await p.fill('#edit-tag-text', 'q' + X);
  await p.fill('#search-input', 'q'); // 描き直して、未確定のタグをフォームに入れ直す
  await at('編集 未確定のタグ');
  await p.fill('#search-input', '');
  await p.click('[data-action="cancel-edit"]');
  await p.locator('[data-action="edit"]').nth(1).click();
  await at('編集 UNC');
  await p.click('[data-action="cancel-edit"]');
  await p.click('#tag-manage-open-btn');
  for (const kind of ['group', 'tag']) {
    await p.click(`[data-manage-tab="${kind}"]`);
    await at('管理 ' + kind);
    await p.locator('[data-action="toggle-tag-color"]').first().click();
    await at('色 ' + kind);
    await p.locator('[data-action="bulk-open"]').first().click();
    await at('付け外し ' + kind);
    await p.click('#bulk-cancel');
    await p.locator('[data-action="edit-tag"]').first().click();
    await p.fill('.tag-rename-input', 'z' + X);
    await p.press('.tag-rename-input', 'Enter');
    await p.waitForSelector('[data-action="apply-rename"]');
    await at('改名の確認 ' + kind);
    await p.click('[data-action="cancel-rename"]');
    await p.click('[data-action="cancel-tag-edit"]');
  }
  await p.waitForTimeout(300);
  await at('最後');
  check('HTML を含む文字は、候補・編集・管理・改名・付け外し・検索でも実行されない', !ran.length, ran);

  await open(p, [bm(0, { tags: ['a', 'B'] }), bm(1, { tags: ['a'] })]);
  // 色は、そのタグを持つ件を入れたあとに指定して読み直す(使われていない色は消される)
  await p.evaluate(() => localStorage.setItem('bookmarks_tag_colors', JSON.stringify({ a: 10, b: 200 })));
  await open(p);
  await p.click('#tag-manage-open-btn');
  await p.click('[data-manage-tab="tag"]');
  await p.click('[data-action="edit-tag"][data-tag="a"]');
  await p.fill('.tag-rename-input', 'b');
  await p.press('.tag-rename-input', 'Enter');
  await p.click('[data-action="apply-rename"]');
  const merged = { t: (await data()).map((b) => b.tags), c: await p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_tag_colors'))) };
  check('タグの統合: 重複せず、既存の表記と色を残す', JSON.stringify(merged) === '{"t":[["B"],["B"]],"c":{"b":200}}', merged);
  await c.close();
}

// ===== 別のタブの保存で描き直しても、確定前の文字が残る =====
// p で操作中に、other がカードを開く(開いた記録が保存されて、p が描き直される)
async function openWithOther(data) {
  const c = await browser.newContext();
  await c.route(/^https?:\/\/[^\/]*example\.com/, (r) => r.fulfill({ body: 'x' }));
  const p = await c.newPage();
  await open(p, data);
  const other = await c.newPage();
  await open(other);
  const redraw = () => other.locator('.card-title a').last().click().then(() => p.waitForTimeout(300));
  return { c, p, redraw };
}
{
  const { c, p, redraw } = await openWithOther([bm(0, { tags: ['work'] }), bm(1)]);
  await p.evaluate(() => { window.asked = 0; window.confirm = () => { window.asked++; return false; }; });
  await p.locator('[data-action="edit"]').first().click();
  await p.locator('#edit-tag-text').pressSequentially('wor');
  await redraw();
  await p.keyboard.type('X');
  const value = await p.locator('#edit-tag-text').inputValue();
  await p.keyboard.press('Escape');
  const asked = await p.evaluate(() => window.asked);
  // すでに付いているタグを確定しても、「変更あり」にならない
  if (await p.locator('.edit-form').count()) {
    await p.fill('#edit-tag-text', 'work');
    await p.press('#edit-tag-text', 'Enter');
    await p.keyboard.press('Escape');
  }
  const after = await p.evaluate(() => window.asked);
  const forms = await p.locator('.edit-form').count();
  check('編集: 別のタブの変更で描き直しても、確定前のタグが残る', value === 'worX' && asked === 1 && after === 1 && forms === 0, { value, asked, after, forms });
  await c.close();
}
{
  const { c, p, redraw } = await openWithOther([bm(0, { tags: ['a'] }), bm(1)]);
  await p.click('#tag-manage-open-btn');
  await p.click('[data-manage-tab="tag"]');
  await p.click('[data-action="edit-tag"]');
  await p.fill('.tag-rename-input', 'newname');
  await redraw();
  await p.keyboard.type('Z');
  const value = await p.locator('.tag-rename-input').inputValue();
  check('管理: 描き直しても、改名の入力が残る', value === 'newnameZ', value);
  await c.close();
}

// ===== 編集中の入力を、黙って捨てない =====
async function openEditing(memo) {
  const t = await openTwo([bm(0), bm(1)]);
  const msgs = [];
  t.p.on('dialog', async (d) => { msgs.push(d.type() + ':' + d.message()); await (d.message().includes('で置き換えます。') ? d.dismiss() : d.accept()); });
  await t.p.click('.card--list[data-card-id="i0"] [data-action="edit"]');
  await t.p.fill('#edit-memo', memo);
  return Object.assign(t, { msgs });
}
{
  const { c, p, msgs } = await openEditing('LONG');
  await p.setInputFiles('#import-file', { name: 'x.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ version: 4, bookmarks: [bm(5)] })) });
  await p.waitForTimeout(300);
  const kept = await p.locator('#edit-memo').inputValue();
  check('編集中: インポートの確認は、保存していない変更が失われると知らせ、キャンセルなら入力が残る', msgs.length === 1 && msgs[0].includes('保存していない変更も失われます') && kept === 'LONG', { msgs, kept });
  await c.close();
}
{
  const { c, p, other, msgs, errs } = await openEditing('LONG');
  await delT0(other);
  await p.waitForTimeout(300);
  const memo = await p.locator('#new-memo').inputValue(), shown = await p.locator('#new-memo').isVisible(), forms = await p.locator('.edit-form').count();
  check('編集中: 別タブが件を削除したら、入力を追加フォームへ移して知らせる', memo === 'LONG' && shown && forms === 0 && msgs.length === 1 && msgs[0].startsWith('alert:') && msgs[0].includes('追加フォームへ移しました') && errs.length === 0, { memo, shown, forms, msgs, errs });
  await c.close();
}
{
  const { c, p, other, msgs, errs } = await openEditing('LONG');
  await p.click('#toggle-add-btn');
  await p.fill('#new-url', 'https://typing.example.com');
  await delT0(other);
  await p.waitForTimeout(300);
  const url = await p.locator('#new-url').inputValue(), memo = await p.locator('#new-memo').inputValue();
  check('編集中: 追加フォームが入力中なら、置き換えるか聞き、OK なら全部の欄を置き換える', url === 'https://e0.example.com' && memo === 'LONG' && msgs.length === 1 && msgs[0].startsWith('confirm:') && msgs[0].includes('別のタブで削除された') && msgs[0].includes('書きかけ') && !msgs[0].includes('LONG') && errs.length === 0, { url, memo, msgs, errs });
  await c.close();
}
// 別のタブで消えた件の編集の内容を、追加フォームへ移す
const ADD_IDS = ['new-url', 'new-title', 'new-tag-text', 'new-group-text', 'new-login-id', 'new-login-password', 'new-memo'];
const addFields = (p) => p.evaluate((ids) => ids.map((id) => document.getElementById(id).value).concat([...document.querySelectorAll('#new-tag-chips .tag-chip')].map((e) => e.dataset.name)), ADD_IDS);
const MOVED = ['https://e0.example.com', 'T0', 'half', 'grp', 'uid', 'SECRETPW', 'LONG', 'tag1'];
const EMPTY = ['', '', '', '', '', '', ''];
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const DISCARD = '追加フォームへ移した内容は、まだ保存していません。破棄しますか?';
// p で i0 を編集する。answer.ok で、確認への答えを変える
async function openMoving() {
  const t = await openTwo([bm(0, { tags: ['tag1'], groupName: 'grp', loginId: 'uid', loginPassword: 'SECRETPW' }), bm(1), bm(2)]);
  const msgs = [], answer = { ok: true };
  t.p.on('dialog', async (d) => { msgs.push(d.type() + ':' + d.message()); await (answer.ok ? d.accept() : d.dismiss()); });
  await t.p.click('.card--list[data-card-id="i0"] [data-action="edit"]');
  await t.p.fill('#edit-memo', 'LONG');
  await t.p.fill('#edit-tag-text', 'half');
  const lose = async () => { await delT0(t.other); await t.p.waitForTimeout(300); };
  const shown = () => t.p.locator('#add-panel').isVisible();
  return Object.assign(t, { msgs, answer, lose, shown });
}
{
  const { c, p, msgs, lose, errs } = await openMoving();
  await p.evaluate(() => { document.body.style.minHeight = '5000px'; window.scrollTo(0, 2000); });
  await lose();
  const got = await addFields(p);
  const at = await p.evaluate(() => { const r = document.getElementById('new-url').getBoundingClientRect(); return { focus: document.activeElement.id, top: r.top, bottom: r.bottom, header: document.querySelector('.app-header').getBoundingClientRect().bottom, height: innerHeight }; });
  check('移した内容: 全部の欄が移り、知らせの文に値が出ない', sameJson(got, MOVED) && msgs.length === 1 && msgs[0].startsWith('alert:') && !['SECRETPW', 'uid', 'LONG', 'half', 'tag1', 'grp'].some((v) => msgs[0].includes(v)) && errs.length === 0, { got, msgs, errs });
  check('移した内容: 追加フォームが見える位置へ動き、URL 欄にフォーカスする', at.focus === 'new-url' && at.top >= at.header && at.bottom <= at.height, at);
  await c.close();
}
for (const [name, close] of [['Esc', (p) => p.keyboard.press('Escape')], ['+ 追加', (p) => p.click('#toggle-add-btn')]]) {
  const { c, p, msgs, answer, lose, shown, errs } = await openMoving();
  await lose();
  msgs.length = 0;
  answer.ok = false;
  await close(p);
  await p.waitForTimeout(150);
  const kept = { shown: await shown(), fields: await addFields(p), msgs: msgs.slice() };
  check('移した内容: ' + name + ' で閉じる前に聞き、キャンセルなら何も変えない', kept.shown && sameJson(kept.fields, MOVED) && sameJson(kept.msgs, ['confirm:' + DISCARD]), kept);
  answer.ok = true;
  await close(p);
  await p.waitForTimeout(150);
  const closed = { shown: await shown(), fields: await addFields(p) };
  check('移した内容: ' + name + ' の確認で OK なら、空にして閉じる', !closed.shown && sameJson(closed.fields, EMPTY), closed);
  if (!(await shown())) await p.click('#toggle-add-btn');
  await paste(p, 'Other\nhttps://other.example.org/');
  await p.click('#add-form button[type=submit]');
  await p.waitForTimeout(150);
  const last = await p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data')).pop());
  check('移した内容: ' + name + ' で破棄したあと、別のサイトの件に混ざらない', last.title === 'Other' && !last.tags.length && !last.groupName && last.loginId === null && last.loginPassword === null && last.memo === null && errs.length === 0, { last, errs });
  // 印が下りたので、普通の書きかけは、今までどおり聞かずに閉じて残す
  msgs.length = 0;
  await p.click('#toggle-add-btn');
  await p.fill('#new-memo', 'draft');
  await close(p);
  await p.waitForTimeout(150);
  const plain = { shown: await shown(), memo: await p.inputValue('#new-memo'), msgs };
  check('移した内容: ' + name + ' で普通の書きかけは、聞かずに閉じて残す', !plain.shown && plain.memo === 'draft' && !msgs.length, plain);
  await c.close();
}
{
  const { c, p, msgs, lose } = await openMoving();
  await lose();
  msgs.length = 0;
  await p.click('#new-memo');
  await p.reload();
  const before = msgs.slice();
  check('移した内容: 再読み込みの前に確認が出る', before.length === 1 && before[0].startsWith('beforeunload:'), before);
  await c.close();
}
{
  const { c, p, msgs, lose, shown } = await openMoving();
  await lose();
  await p.click('#add-form button[type=submit]');
  await p.waitForTimeout(150);
  msgs.length = 0;
  const last = await p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data')).pop());
  await p.reload();
  check('移した内容: 保存したら、もう聞かない', last.loginPassword === 'SECRETPW' && sameJson(last.tags, ['tag1', 'half']) && !(await shown()) && !msgs.length, { last, msgs });
  await c.close();
}
// 書きかけの判定は、どの欄に1つだけ入れても働く。キャンセルなら書きかけが残り、編集の内容は捨てる
for (const id of [...ADD_IDS, 'chip']) {
  const { c, p, msgs, answer, lose, errs } = await openMoving();
  await p.click('#toggle-add-btn');
  await p.fill(id === 'chip' ? '#new-tag-text' : '#' + id, 'typing');
  if (id === 'chip') await p.press('#new-tag-text', 'Enter');
  const before = await addFields(p); // URL を打つと、題が自動で入ることがある
  answer.ok = false;
  await lose();
  const got = { fields: await addFields(p), forms: await p.locator('.edit-form').count(), msgs: msgs.slice() };
  msgs.length = 0;
  await p.click('#toggle-add-btn');
  check('書きかけ(' + id + ')があれば、置き換えるか聞き、キャンセルなら書きかけを残す', sameJson(got.fields, before) && got.forms === 0 && got.msgs.length === 1 && got.msgs[0].startsWith('confirm:') && !msgs.length && errs.length === 0, { got, before, msgs, errs });
  await c.close();
}
{
  const { c, p, msgs, answer, lose, shown, errs } = await openMoving();
  await p.click('#toggle-add-btn');
  await p.fill('#new-login-id', 'typing');
  await p.fill('#new-tag-text', 'typed');
  await p.press('#new-tag-text', 'Enter');
  await lose();
  const got = await addFields(p), focus = await p.evaluate(() => document.activeElement.id), first = msgs.slice();
  answer.ok = false;
  await p.keyboard.press('Escape');
  await p.waitForTimeout(150);
  check('書きかけ: OK なら全部の欄を置き換え、閉じる前に聞く', sameJson(got, MOVED) && focus === 'new-url' && first.length === 1 && !['SECRETPW', 'uid', 'LONG', 'half', 'typing'].some((v) => first[0].includes(v)) && msgs[1] === 'confirm:' + DISCARD && (await shown()) && errs.length === 0, { got, focus, msgs, errs });
  await c.close();
}
{
  const { c, p, other, msgs, answer, errs } = await openMoving();
  await p.click('#toggle-add-btn');
  await p.fill('#new-memo', 'typing');
  answer.ok = false;
  await other.evaluate(() => localStorage.setItem('bookmarks_data', '{broken'));
  await p.waitForTimeout(300);
  check('書きかけ: 保存データが読めなくなったときも、削除と言わずに聞く', msgs.length === 1 && msgs[0].startsWith('confirm:') && msgs[0].includes('保存データを読めなくなりました') && !msgs[0].includes('削除') && (await p.inputValue('#new-memo')) === 'typing' && errs.length === 0, { msgs, errs });
  await c.close();
}
// 追加の重複の確認中に、編集中の件が消えても、移した内容を追加の後片付けで消さない
{
  const { c, p, other, errs } = await openTwo([bm(0), bm(1)]);
  await p.click('.card--list[data-card-id="i0"] [data-action="edit"]');
  await p.fill('#edit-memo', 'LONG');
  await p.click('#toggle-add-btn');
  await p.fill('#new-url', 'https://e1.example.com');
  await p.fill('#new-title', 'dup');
  const msgs = [];
  p.on('dialog', async (d) => {
    msgs.push(d.message());
    if (msgs.length === 1) await other.evaluate(() => localStorage.setItem('bookmarks_data', JSON.stringify(JSON.parse(localStorage.getItem('bookmarks_data')).slice(1))));
    await d.accept();
  });
  await p.click('#add-form button[type=submit]');
  await p.waitForTimeout(500);
  const got = { titles: await storedTitles(p), memo: await p.inputValue('#new-memo'), shown: await p.locator('#add-panel').isVisible(), msgs };
  check('移した内容: 追加の確認中に移っても、消さずに開いたまま残す', sameJson(got.titles, ['T1', 'dup']) && got.memo === 'LONG' && got.shown && msgs.length === 2 && errs.length === 0, { got, errs });
  await c.close();
}
{
  const { c, p, msgs } = await openEditing('LONG');
  await p.reload();
  const changed = msgs.slice();
  await p.locator('.card--list[data-card-id="i0"] [data-action="edit"]').click();
  await p.reload();
  check('編集中: 保存していない変更があるときだけ、再読み込みの前に確認が出る', changed.length === 1 && changed[0].startsWith('beforeunload:') && msgs.length === 1, { changed, msgs });
  await c.close();
}

{
  const { c, p, other, msgs, errs } = await openEditing('LONG');
  await p.fill('#edit-title', '');
  await other.evaluate(() => localStorage.setItem('bookmarks_data', '{broken'));
  await p.waitForTimeout(300);
  const memo = await p.locator('#new-memo').inputValue();
  check('編集中: 保存データが読めなくなったら、削除と言わずに知らせて、入力を移す', memo === 'LONG' && msgs.length === 1 && msgs[0].includes('編集中の「T0」の保存データを読めなくなりました') && !msgs[0].includes('削除') && msgs[0].includes('追加フォームへ移しました') && errs.length === 0, { memo, msgs, errs });
  await c.close();
}
{
  const { c, p, other, errs } = await openTwo([bm(0, { loginPassword: 'secret' }), bm(1)]);
  p.on('dialog', (d) => d.accept());
  await p.click('#toggle-add-btn');
  await p.click('[data-target="new-login-password"]');
  await p.keyboard.press('Escape');
  await p.click('.card--list[data-card-id="i0"] [data-action="edit"]');
  await p.fill('#edit-memo', 'LONG');
  await delT0(other);
  await p.waitForTimeout(300);
  const pw = await p.locator('#new-login-password').evaluate((e) => [e.value, e.type]);
  const label = await p.textContent('[data-target="new-login-password"]');
  check('編集中: 追加フォームへ移したパスワードは、伏せて出す', pw[0] === 'secret' && pw[1] === 'password' && label === '表示' && errs.length === 0, { pw, label, errs });
  await c.close();
}

// ===== 2つのタブの編集: 別のタブの保存を、聞かずに上書きしない =====
// p と other が同じ件の編集を開き、other が先にパスワードとタグを保存する。p の保存は、ok() の答えで確認に応じる
async function openConflict() {
  const t = await openTwo([bm(0, { tags: ['a'], loginPassword: 'old', memo: '\r\n\r\nm' }), bm(1, { tags: ['a'] })]);
  const { p, other } = t;
  const answer = { ok: false }, msgs = [];
  p.on('dialog', async (d) => { msgs.push(d.message()); await (answer.ok ? d.accept() : d.dismiss()); });
  const edit = (q) => q.click('.card--list[data-card-id="i0"] [data-action="edit"]');
  const tag = async (q, v) => { await q.fill('#edit-tag-text', v); await q.press('#edit-tag-text', 'Enter'); };
  await edit(p);
  await edit(other);
  await p.fill('#edit-login-password', 'fromA');
  await p.fill('#edit-memo', 'mine'); // 保存値の改行は \r\n、フォームは \n。これだけの違いは、衝突にしない
  await tag(p, 'x');
  await other.fill('#edit-login-password', 'fromB');
  await tag(other, 'y');
  await other.click('[data-edit-form] button[type=submit]');
  await p.waitForTimeout(200);
  const submit = async () => { await p.click('[data-edit-form] button[type=submit]'); await p.waitForTimeout(250); };
  const stored = () => p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data'))[0]);
  return Object.assign(t, { answer, msgs, submit, stored });
}
{
  const { c, p, msgs, submit, stored, errs } = await openConflict();
  await submit();
  const s = await stored();
  const form = (await p.$('[data-edit-form]')) ? [await p.locator('#edit-login-password').inputValue(), await p.locator('#edit-memo').inputValue()] : null;
  check('衝突: 上書きの確認をキャンセルすると、別タブの値が残り、入力もフォームに残る', s.loginPassword === 'fromB' && JSON.stringify(form) === '["fromA","mine"]' && msgs.length === 1 && errs.length === 0, { pw: s.loginPassword, form, msgs, errs });
  await c.close();
}
{
  const { c, p, answer, msgs, submit, stored, errs } = await openConflict();
  answer.ok = true;
  await submit();
  const s = await stored();
  const m = msgs[0] || '';
  check('衝突: OK なら上書きし、タグは両方残る。確認の文は項目名だけ', s.loginPassword === 'fromA' && s.memo === 'mine' && JSON.stringify(s.tags) === '["a","y","x"]' && msgs.length === 1 && m.includes('パスワード') && !['メモ', 'fromA', 'fromB'].some((w) => m.includes(w)) && (await p.$('[data-edit-form]')) === null && errs.length === 0, { s, msgs, errs });
  await c.close();
}
{
  const { c, p, other, errs } = await openTwo([bm(0, { tags: ['old'] })]);
  const msgs = [];
  p.on('dialog', async (d) => { msgs.push(d.message()); await d.accept(); });
  await p.click('[data-action="edit"]');
  await p.fill('#edit-tag-text', 'x');
  await p.press('#edit-tag-text', 'Enter');
  await other.click('#tag-manage-open-btn');
  await other.click('[data-manage-tab="tag"]');
  await other.click('[data-action="edit-tag"]');
  await other.fill('.tag-rename-input', 'new');
  await other.press('.tag-rename-input', 'Enter');
  await other.click('[data-action="apply-rename"]');
  await p.waitForTimeout(200);
  await p.click('[data-edit-form] button[type=submit]');
  await p.waitForTimeout(250);
  const tags = await p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data'))[0].tags);
  check('衝突: 別タブで改名したタグは、古い名前に戻らない(確認も出ない)', JSON.stringify(tags) === '["new","x"]' && msgs.length === 0 && errs.length === 0, { tags, msgs, errs });
  await c.close();
}

// p と other が同じ件の編集を開き、p が mine を入れたあと、other が theirs を保存する
async function openBoth(data, sel, theirs, mine) {
  const t = await openTwo(data);
  const edit = (q) => q.click('.card--list[data-card-id="i0"] [data-action="edit"]');
  const save = async (q) => { await q.click('[data-edit-form] button[type=submit]'); await t.p.waitForTimeout(250); };
  await edit(t.p);
  await edit(t.other);
  await t.p.fill(sel, mine); // 先に入力して、下書きを作る(入力前だと、フォームは別タブの値で取り直される)
  await t.other.fill(sel, theirs);
  await save(t.other);
  const stored = () => t.p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data'))[0]);
  return Object.assign(t, { edit, save, stored });
}
{
  const { c, p, save, stored, errs } = await openBoth([bm(0, { memo: '10\n20' }), bm(1)], '#edit-memo', '1020', 'x');
  const msgs = [];
  p.on('dialog', async (d) => { msgs.push(d.message()); await d.dismiss(); });
  await save(p);
  const memo = (await stored()).memo;
  check('衝突: 別タブがメモの改行だけを変えても、上書きの前に聞く', memo === '1020' && msgs.length === 1 && msgs[0].includes('メモ') && errs.length === 0, { memo, msgs, errs });
  await c.close();
}
{
  const { c, p, other, edit, save, stored, errs } = await openBoth([bm(0), bm(1)], '#edit-memo', 'B1', 'mine');
  const msgs = [];
  p.on('dialog', async (d) => {
    msgs.push(d.message());
    if (msgs.length > 1) return d.dismiss();
    await edit(other); // 確認を出している間に、同じ項目をさらに変える
    await other.fill('#edit-memo', 'B2');
    await save(other);
    await d.accept();
  });
  await save(p);
  await p.waitForTimeout(500);
  const memo = (await stored()).memo;
  check('衝突: 確認の間にさらに変わったら、もう一度聞き、キャンセルなら別タブの値が残る', memo === 'B2' && msgs.length === 2 && errs.length === 0, { memo, msgs, errs });
  await c.close();
}

// 衝突の確認は、URL・タイトル・グループ・ログインID でも出る。両方が同じ値なら聞かない
for (const [sel, key, label, theirs, mine] of [
  ['#edit-url', 'url', 'URL', 'https://theirs.example.com', 'https://mine.example.com'],
  ['#edit-title', 'title', 'タイトル', 'theirs', 'mine'],
  ['#edit-group-text', 'groupName', 'グループ', 'theirs', 'mine'],
  ['#edit-login-id', 'loginId', 'ログインID', 'theirs', 'mine'],
]) {
  const got = {};
  for (const [name, value] of [['違う値', mine], ['同じ値', theirs]]) {
    const { c, p, save, stored, errs } = await openBoth([bm(0, { groupName: 'g', loginId: 'id' }), bm(1)], sel, theirs, value);
    const msgs = [];
    p.on('dialog', async (d) => { msgs.push(d.message()); await d.dismiss(); });
    await save(p);
    got[name] = { value: (await stored())[key], msgs, forms: await p.locator('.edit-form').count(), errs };
    await c.close();
  }
  const a = got['違う値'], b = got['同じ値'];
  check('衝突(' + label + '): 聞いて、キャンセルなら別タブの値と入力が残る。同じ値なら聞かない',
    a.value === theirs && a.forms === 1 && sameJson(a.msgs, ['別のタブで、' + label + 'が変更されています。入力した内容で上書きしますか?キャンセルすると、保存せずに入力を残します。']) && !a.errs.length &&
    b.value === theirs && b.forms === 0 && !b.msgs.length && !b.errs.length, got);
}
{
  const { c, p, other, errs } = await openTwo([bm(0, { tags: ['a', 'b'] }), bm(1)]);
  const msgs = [];
  p.on('dialog', async (d) => { msgs.push(d.message()); await d.accept(); });
  for (const q of [p, other]) await q.click('.card--list[data-card-id="i0"] [data-action="edit"]');
  await p.click('#edit-tag-chips [data-name="a"]');
  await other.fill('#edit-tag-text', 'y');
  await other.click('[data-edit-form] button[type=submit]');
  await p.waitForTimeout(250);
  await p.click('[data-edit-form] button[type=submit]');
  await p.waitForTimeout(250);
  const tags = await p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data'))[0].tags);
  check('衝突: タグは、外した分も当たり、別タブが足した分は残る', sameJson(tags, ['b', 'y']) && !msgs.length && !errs.length, { tags, msgs, errs });
  await c.close();
}

// URL の題は URL と分ける(同じ URL の2行、URL で始まる題)
for (const [name, text, url, title] of [
  ['貼り付け: 題が URL と同じでも分ける', 'https://a.example.com/x\nhttps://a.example.com/x', 'https://a.example.com/x', 'https://a.example.com/x'],
  ['貼り付け: URL で始まる題は分ける', 'https://a.example.com の話\nhttps://b.example.com', 'https://b.example.com', 'https://a.example.com の話'],
  ['貼り付け: 違いが末尾の / だけでも分ける', 'https://a.example.com/docs\nhttps://a.example.com/docs/', 'https://a.example.com/docs/', 'https://a.example.com/docs'],
  ['貼り付け: 違いが # 以降だけでも分ける', 'https://a.example.com/docs\nhttps://a.example.com/docs/#top', 'https://a.example.com/docs/#top', 'https://a.example.com/docs'],
]) {
  await freshAddForm(page);
  await paste(page, text);
  const got = await fields(page);
  check(name, got.url === url && got.title === title, got);
}

for (const text of ['https://a.example.com/x\nhttps://a.example.com/y', '\\\\srv\\a#1\n\\\\srv\\a#2']) { // パスの # は、ただの文字
  await freshAddForm(page);
  check('貼り付け: 別々の URL の2行は分けない ' + JSON.stringify(text), (await paste(page, text)) === false, await fields(page));
}

// 社内向けのホスト名は、末尾のドットや localhost・home.arpa でも Google に送らない
{
  const c = await browser.newContext();
  const p = await c.newPage();
  const from = googleReqs.length;
  const hosts = ['nas.local.', 'intranet.', 'nas.home.arpa', 'app.localhost', 'nas.local', '10.0.0.1', 'ok.example.com'];
  await open(p, hosts.map((h, i) => bm(i, { url: 'http://' + h, scheme: 'http', domain: h })));
  for (let i = 0; i < 60 && googleReqs.length === from; i++) await p.waitForTimeout(50);
  await p.waitForTimeout(300);
  const domains = [...new Set(googleReqs.slice(from).map((u) => new URL(u).searchParams.get('domain')))];
  check('ファビコン: 末尾のドット・localhost・home.arpa も送らない', JSON.stringify(domains) === '["ok.example.com"]', domains);
  await c.close();
}

// 開けない URL は保存しない。以前の版で保存した件は、URL を変えなければ編集できる
{
  const c = await browser.newContext();
  const p = await c.newPage();
  await open(p, [bm(0, { url: 'https://' })]);
  const stored = () => p.evaluate((k) => JSON.parse(localStorage.getItem(k)), KEY);
  const added = {};
  for (const u of ['https://', 'https://a b', 'http://%zz', 'https://ok.example.com/My Page']) {
    const n = (await stored()).length;
    await add(p, ' ', u);
    await p.waitForTimeout(150); // 重複の確認は非同期なので、保存を待ってから数える
    added[u] = (await stored()).length - n;
    if (await p.locator('#add-panel').isVisible()) await p.click('#toggle-add-btn');
  }
  await p.click('.card--list[data-card-id="i0"] [data-action="edit"]');
  await p.fill('#edit-memo', 'z');
  await p.click('[data-edit-form] button[type=submit]');
  await p.waitForTimeout(200);
  const all = await stored();
  check('開けない URL は保存せず、パスの空白は通す', Object.values(added).join() === '0,0,0,1' && all.every((b) => b.title), { added, titles: all.map((b) => b.title) });
  check('以前の版で保存した https:// の件は、メモだけを直せる', all.find((b) => b.id === 'i0').memo === 'z', all[0]);
  await p.click('.card--list[data-card-id="i0"] [data-action="edit"]');
  await p.fill('#edit-title', ' ');
  await p.click('[data-edit-form] button[type=submit]');
  await p.waitForTimeout(200);
  const old = (await stored()).find((b) => b.id === 'i0');
  check('以前の版で保存した https:// の件は、題を空白にすると URL が題になる', old.title === 'https://', old);
  await add(p, ' ', 'https://ex.com\\My Page');
  await p.waitForTimeout(150);
  check('ホスト名の後ろが \\ の URL は、パスの空白があっても追加できる', (await stored()).some((b) => b.url === 'https://ex.com\\My Page'), await stored());
  await c.close();
}

// URL を断る文は、追加と編集で同じで、理由と合う
{
  const c = await browser.newContext();
  const p = await c.newPage();
  await open(p, [bm(0)]);
  await p.evaluate(() => { window.alerts = []; window.alert = (m) => window.alerts.push(m); });
  await add(p, 'x', 'https://a b');
  await p.click('[data-action="edit"]');
  await p.fill('#edit-url', 'https://a b');
  await p.click('[data-edit-form] button[type=submit]');
  const alerts = await p.evaluate(() => window.alerts);
  const want = 'このURLは使えません。http:// / https:// / file:/// / UNC パス(\\\\server\\share)のいずれかで始まり、ホスト名が正しいか(空白がないか)を確かめてください。';
  check('開けない URL を断る文は、追加と編集で同じ', sameJson(alerts, [want, want]), alerts);
  await open(p, []);
  await add(p, ' ', 'file:///');
  await p.waitForTimeout(150);
  const root = await p.evaluate((k) => JSON.parse(localStorage.getItem(k)), KEY);
  check('題なしの file:/// を追加しても、題は空にならない', root.length === 1 && !!root[0].title.trim(), root);
  await c.close();
}

// 別のタブが URL を直しても、URL を触っていない編集は保存できる。題を消したときは、直した URL から題を付ける
{
  const { c, p, other, errs } = await openTwo([bm(0, { url: 'https://', domain: null }), bm(1)]);
  const msgs = [];
  p.on('dialog', async (d) => { msgs.push(d.message()); await d.accept(); });
  for (const q of [p, other]) await q.click('.card--list[data-card-id="i0"] [data-action="edit"]');
  await p.fill('#edit-memo', 'mine');
  await p.fill('#edit-title', ' ');
  await other.fill('#edit-url', '\\\\srv\\share\\fixed.txt');
  await other.click('[data-edit-form] button[type=submit]');
  await p.waitForTimeout(250);
  await p.click('[data-edit-form] button[type=submit]');
  await p.waitForTimeout(250);
  const b = await p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data'))[0]);
  check('編集: URL を触っていなければ、URL は検査せず、別のタブが直した値を残す', b.url === '\\\\srv\\share\\fixed.txt' && b.scheme === 'unc' && b.memo === 'mine' && b.title === 'fixed.txt' && !msgs.length && !errs.length, { b, msgs, errs });
  await c.close();
}

// インポートは、以前の版で保存した http(s):// の件を落とさない(パスワードごと失われるため)
{
  const { c, p, errs } = await openTwo([bm(0)]);
  const msgs = [];
  p.on('dialog', async (d) => { msgs.push(d.message()); await d.accept(); });
  const list = [bm(1, { url: 'https://', title: '', loginPassword: 'P1' }), bm(2, { url: 'HTTP://my router/', title: 'Router', loginPassword: 'P2' }), bm(3, { url: 'javascript:alert(1)' }), bm(4, { url: 'https:/x' })];
  await p.setInputFiles('#import-file', { name: 'x.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ version: 4, bookmarks: list })) });
  await p.waitForTimeout(400);
  const got = (await p.evaluate(() => JSON.parse(localStorage.getItem('bookmarks_data')))).map((b) => [b.url, b.title, b.scheme, b.loginPassword]);
  check('インポート: http(s):// の件は受け入れ、javascript: などは除く', sameJson(got, [['https://', 'https://', 'https', 'P1'], ['HTTP://my router/', 'Router', 'http', 'P2']]) && msgs.length === 1 && msgs[0].includes('2 件は除外') && !errs.length, { got, msgs, errs });
  await c.close();
}

// 開いた記録がとても多い件を取り込んでも、一覧が出る
{
  const c = await browser.newContext();
  const p = await c.newPage();
  const errs = [];
  p.on('pageerror', (e) => errs.push(e.message));
  await open(p, [bm(0)]);
  const json = JSON.stringify([bm(0, { opens: Array(130000).fill(Date.now() - 1000) })]);
  await p.setInputFiles('#import-file', { name: 'opens.json', mimeType: 'application/json', buffer: Buffer.from(json) });
  await p.waitForTimeout(1000);
  await p.reload();
  await p.waitForTimeout(200);
  const cards = await p.locator('.card--list').count();
  const opens = await p.evaluate((k) => (JSON.parse(localStorage.getItem(k))[0].opens || []).length, KEY);
  check('開いた記録が13万件でも一覧が出る', cards === 1 && opens === 130000 && errs.length === 0, { cards, opens, errs });
  await c.close();
}

// 共有フォルダ・file: の件は、メモがあってもパスを出す
{
  const c = await browser.newContext();
  const p = await c.newPage();
  const path = '\\\\srv\\share\\a.html';
  await open(p, [bm(0, { title: 'Google', memo: '検索', url: path, scheme: 'unc', domain: null })]);
  const sub = await p.textContent('.row-memo-preview');
  check('共有フォルダの件は、パスとメモの両方を出す', sub === '検索 — ' + path, sub);
  await c.close();
}

// リスト表示は1行で切るので、共有パスが長くてもメモが欄の中に見える
{
  const c = await browser.newContext({ viewport: { width: 960, height: 900 } });
  const p = await c.newPage();
  const path = '\\\\srv\\share\\' + 'very-long-folder-name\\'.repeat(10) + 'a.html';
  await open(p, [bm(0, { memo: '検索', url: path, scheme: 'unc', domain: null })]);
  await p.evaluate(() => localStorage.setItem('bookmarks_layout', 'list'));
  await p.reload();
  const at = await p.$eval('.row-memo-preview', (el) => {
    const node = el.firstChild, start = node.textContent.indexOf('検索'), range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + 2);
    const m = range.getBoundingClientRect(), box = el.getBoundingClientRect();
    return { left: m.left, right: m.right, boxLeft: box.left, boxRight: box.right, cut: el.scrollWidth > el.clientWidth };
  });
  check('リスト表示: 長い共有パスでも、メモが欄の中に見える', at.cut && at.left >= at.boxLeft && at.right <= at.boxRight, at);
  await c.close();
}

// 幅が狭いときは、選んだ件の詳細を見える位置へ動かす。広いときは動かさない
{
  const at = {};
  for (const width of [960, 1440]) {
    const c = await browser.newContext({ viewport: { width, height: 900 } });
    const p = await c.newPage();
    await open(p, Array.from({ length: 40 }, (_, i) => bm(i, i ? {} : { memo: Array(60).fill('行').join('\n') })));
    await p.locator('.card--list').first().click({ position: { x: 3, y: 60 } });
    await p.waitForTimeout(100);
    at[width] = await p.evaluate(() => ({
      title: Math.round(document.querySelector('.detail-title').getBoundingClientRect().top),
      header: Math.round(document.querySelector('.app-header').getBoundingClientRect().bottom),
      scroll: Math.round(scrollY),
    }));
    await c.close();
  }
  check('幅960pxでは詳細の題がヘッダーの下の画面内に来て、1440pxではスクロールしない', at[960].title >= at[960].header && at[960].title < 900 && at[1440].scroll === 0, at);
}

// アイコンは、画面の近くのぶんだけ取りに行く
{
  const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  let reqs = 0;
  await c.route('https://www.google.com/**', (r) => { reqs++; return r.abort(); });
  const p = await c.newPage();
  await open(p, Array.from({ length: 300 }, (_, i) => bm(i)));
  await p.waitForTimeout(600);
  check('ファビコン: 300件を一度に取りに行かない', reqs > 0 && reqs < 200, reqs);
  await c.close();
}

// リスト表示の検索は、件数が多くても1文字ごとに固まらない(「+N」の計算をまとめて行う)
{
  const c = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  const p = await c.newPage();
  await open(p, Array.from({ length: 1000 }, (_, i) => bm(i, { tags: ['長いタグ名その' + i % 7, 'もう一つのタグ' + i % 5, 'さらに長い名前のタグ' + i % 3] })));
  await p.click('#layout-list-btn');
  const ms = await p.evaluate(() => {
    const input = document.getElementById('search-input');
    return ['t', '', 't'].map((v) => {
      input.value = v;
      const start = performance.now();
      input.dispatchEvent(new Event('input', { bubbles: true }));
      document.body.offsetHeight; // 配置の計算まで含めて測る
      return Math.round(performance.now() - start);
    });
  });
  check('リスト: 1000件で検索しても固まらない', Math.max(...ms) < 1500, ms);
  await c.close();
}

// 改名でも、区切り文字を含む名前は作れない(断っても、入力は残る。既存の名前の表記直しは通る)
{
  const c = await browser.newContext();
  const p = await c.newPage();
  await open(p, [bm(0, { tags: ['a', 'p,q'] })]);
  await p.evaluate(() => { window.alerts = 0; window.alert = () => { window.alerts++; }; });
  await p.click('#tag-manage-open-btn');
  await p.click('[data-manage-tab="tag"]');
  const tags = () => p.evaluate((k) => JSON.parse(localStorage.getItem(k))[0].tags, KEY);
  const rename = async (key, name) => {
    await p.click('[data-action="edit-tag"][data-tag="' + key + '"]');
    await p.fill('.tag-rename-input', name);
    await p.press('.tag-rename-input', 'Enter');
    const apply = p.locator('[data-action="apply-rename"]');
    if (await apply.count()) await apply.click();
  };
  await rename('a', 'x,y');
  const kept = await p.locator('.tag-rename-input').evaluateAll((els) => els.map((e) => e.value));
  const refused = { tags: await tags(), alerts: await p.evaluate(() => window.alerts), kept };
  check('改名: 区切り文字を含む名前は断り、入力を残す', JSON.stringify(refused) === JSON.stringify({ tags: ['a', 'p,q'], alerts: 1, kept: ['x,y'] }), refused);
  if (kept.length) await p.click('[data-action="cancel-tag-edit"]');
  await rename('p,q', 'P,Q');
  check('改名: 区切り文字を含む既存の名前の、表記直しは通る', (await tags()).includes('P,Q'), await tags());
  await rename('a', 'p,q');
  check('改名: 別のタグから、区切り文字を含む既存の名前への統合は通る', JSON.stringify(await tags()) === '["P,Q"]', await tags());
  await c.close();
}

// 絞り込み中に追加した件が、一覧に出る(検索語に合う件なら、検索は残る)
{
  const c = await browser.newContext();
  const p = await c.newPage();
  await open(p, [bm(0, { tags: ['a'] })]);
  await pickTag(p, 'a');
  await add(p, 'new');
  const shown = await titles(p);
  check('追加: 絞り込み中でも、追加した件が出る', shown.includes('new'), shown);
  await p.fill('#search-input', 'new');
  await add(p, 'new2');
  const after = { search: await p.inputValue('#search-input'), titles: await titles(p) };
  check('追加: 検索語に合う件なら、検索が残る', after.search === 'new' && after.titles.includes('new2'), after);
  await pickTag(p, 'a');
  await p.fill('#search-input', 'new');
  await add(p, 'new3');
  const both = { search: await p.inputValue('#search-input'), titles: await titles(p) };
  check('追加: 絞り込みで隠れても、合っている検索語は消さない', both.search === 'new' && both.titles.includes('new3'), both);
  await c.close();
}

// 追加した件が見えないとき、合わない絞り込み・検索だけを外す
{
  const c = await browser.newContext();
  const p = await c.newPage();
  for (const [name, title, tag, group, want] of [
    ['検索語だけが合わない', 'zebra', 'a', 'g', ['a', 'g', '']],
    ['タグだけが合わない', 'apple2', 'b', 'g', [null, 'g', 'apple']],
    ['グループだけが合わない', 'apple2', 'a', 'h', ['a', null, 'apple']],
    ['すべて合う', 'apple2', 'a', 'g', ['a', 'g', 'apple']],
  ]) {
    await open(p, [bm(0, { title: 'apple', tags: ['a'], groupName: 'g' }), bm(1)]);
    await pickTag(p, 'a');
    await p.click('#group-filter-btn');
    await p.click('#group-popover [data-filter-key="g"]');
    await p.keyboard.press('Escape');
    await p.fill('#search-input', 'apple');
    await p.click('#toggle-add-btn');
    await p.fill('#new-url', 'https://new.example.com');
    await p.fill('#new-title', title);
    await p.fill('#new-tag-text', tag);
    await p.fill('#new-group-text', group);
    await p.click('#add-form button[type=submit]');
    const status = await p.$eval('#filter-status', (e) => e.hidden ? '' : e.textContent);
    const got = { status, search: await p.inputValue('#search-input'), titles: await titles(p) };
    check('追加: ' + name + 'とき、ほかの絞り込みと検索は残る', status.includes('タグ: a') === (want[0] !== null) && status.includes('グループ: g') === (want[1] !== null) && got.search === want[2] && got.titles.includes(title), got);
  }
  await c.close();
}

// チェックを押したあとも、/ で検索欄へ移る
{
  const c = await browser.newContext();
  const p = await c.newPage();
  await open(p, [bm(0)]);
  await p.click('#select-toggle-btn');
  await p.click('.row-check');
  await p.keyboard.press('/');
  const active = await p.evaluate(() => document.activeElement.id);
  check('ショートカット: チェックのあとの / で、検索欄へ移る', active === 'search-input', active);
  await c.close();
}

// タグ欄に空白だけを打って Enter しても、「保存していない変更」にはならない
{
  const c = await browser.newContext();
  const p = await c.newPage();
  await open(p, [bm(0)]);
  await p.evaluate(() => { window.asked = 0; window.confirm = () => { window.asked++; return false; }; });
  await p.click('[data-action="edit"]');
  await p.fill('#edit-tag-text', '  ');
  await p.press('#edit-tag-text', 'Enter');
  await p.keyboard.press('Escape');
  const after = { asked: await p.evaluate(() => window.asked), forms: await p.locator('.edit-form').count() };
  check('タグ欄の空白だけの Enter は、変更にしない', after.asked === 0 && after.forms === 0, after);
  await c.close();
}

// 破棄の確認中に、別のタブがその件を削除しても、破棄した内容は追加フォームへ移さない
{
  const c = await browser.newContext();
  const p = await c.newPage();
  await open(p, [bm(0)]);
  await p.reload(); // open() が差し替えた confirm・alert を戻す
  const q = await c.newPage();
  await open(q, undefined);
  const dialogs = [];
  p.on('dialog', async (d) => {
    dialogs.push(d.type());
    if (d.type() === 'confirm') await q.evaluate((k) => localStorage.setItem(k, '[]'), KEY);
    await d.accept();
  });
  await p.click('[data-action="edit"]');
  await p.fill('#edit-memo', 'secret memo');
  await p.fill('#edit-login-password', 'secret');
  await p.keyboard.press('Escape');
  await p.waitForTimeout(300);
  const left = { dialogs, memo: await p.inputValue('#new-memo'), password: await p.inputValue('#new-login-password'), url: await p.inputValue('#new-url') };
  check('破棄に同意した内容は、追加フォームへ移さない', JSON.stringify(left) === JSON.stringify({ dialogs: ['confirm'], memo: '', password: '', url: '' }), left);
  await c.close();
}

await browser.close();
console.log(failed ? failed + ' 件失敗' : 'すべて成功');
process.exit(failed ? 1 : 0);
