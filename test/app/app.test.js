// The Files app itself (ui/app.js) in this page, against an in-memory backend (fakesol.js):
// selection by pointer, marquee and keyboard, the context, overflow, long-press and keyboard
// menus, and what happens to the selection when some items of an action fail.
import { test, assert } from '/ui/kit/testing.js';
import { backend } from '/sol.js';

const NAMES = ['Docs/', 'Photos/', 'a.txt', 'b.txt', 'c.txt', 'd.txt'];
backend.reset([...NAMES, ...Array.from({ length: 60 }, (_, i) => `Many/f${String(i).padStart(2, '0')}.txt`)]);
localStorage.clear();
location.hash = '#/';
// The shell fills the window, over the result list, as it does in the real page.
const shell = document.getElementById('shell');
shell.style.position = 'fixed';
shell.style.inset = '0';
shell.style.zIndex = '1';
await import('../../ui/app.js');

const $main = document.getElementById('main');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const rows = () => [...$main.querySelectorAll('[data-item][data-path]')];
const row = (p) => $main.querySelector(`[data-item][data-path="${CSS.escape(p)}"]`);
const sel = () => rows().filter((r) => r.getAttribute('aria-selected') === 'true').map((r) => r.dataset.path);
const click = (el, o = {}) => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ...o }));
const key = (el, k, o = {}) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...o }));
const menu = () => document.querySelector('body > .menu');
const menuLabels = () => [...(menu()?.querySelectorAll('[role="menuitem"]') || [])].map((b) => b.textContent.trim());
const menuItem = (label) => [...menu().querySelectorAll('[role="menuitem"]')].find((b) => b.textContent.trim() === label);
const rightClick = (el) => {
  const r = el.getBoundingClientRect();
  el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: r.left + 10, clientY: r.top + 5 }));
};
const ptr = (el, type, x, y, o = {}) => el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'mouse', button: 0, buttons: 1, clientX: x, clientY: y, isPrimary: true, ...o }));
const deletes = () => backend.calls.filter((c) => c.action === 'files.delete').map((c) => c.args.paths.join('+'));
const lastToast = () => [...document.querySelectorAll('sol-toast .toast')].pop()?.textContent || '';
async function reset(hash = '#/') {
  document.querySelector('body > .menu') && key(document.activeElement || document.body, 'Escape');
  backend.reset([...NAMES, ...Array.from({ length: 60 }, (_, i) => `Many/f${String(i).padStart(2, '0')}.txt`)]);
  if (location.hash !== hash) location.hash = hash; else dispatchEvent(new HashChangeEvent('hashchange'));
  await wait(60);
  key(document.body, 'Escape'); // clears any selection left over
  await wait(20);
}
async function settle() { await wait(200); }

test('Ctrl/Cmd toggles, Shift selects a range, a plain click opens', async () => {
  await reset();
  assert.deepEqual(rows().map((r) => r.dataset.path), ['Docs', 'Many', 'Photos', 'a.txt', 'b.txt', 'c.txt', 'd.txt']);
  click(row('a.txt'), { ctrlKey: true });
  click(row('c.txt'), { metaKey: true });
  assert.deepEqual(sel(), ['a.txt', 'c.txt']);
  assert.ok($main.querySelector('.selbar'), 'a selection shows the bar');
  assert.ok($main.querySelector('.selbar .selcount').textContent.includes('2 selected'));
  click(row('c.txt'), { ctrlKey: true });
  assert.deepEqual(sel(), ['a.txt'], 'Ctrl-click again deselects');
  click(row('d.txt'), { shiftKey: true });
  assert.deepEqual(sel(), ['c.txt', 'd.txt'], 'Shift ranges from the anchor (the last Ctrl-clicked row)');
  click(row('a.txt'), { shiftKey: true });
  assert.deepEqual(sel(), ['a.txt', 'b.txt', 'c.txt'], 'a new Shift range from the same anchor replaces the old one');
  click(row('Photos'), { ctrlKey: true });
  click(row('Docs'), { shiftKey: true, ctrlKey: true });
  assert.deepEqual(sel(), ['Docs', 'Many', 'Photos', 'a.txt', 'b.txt', 'c.txt'], 'Ctrl+Shift adds a range');
  click(row('d.txt'));
  assert.ok(document.querySelector('.viewer'), 'a plain click on a file opens the viewer');
  key(document.body, 'Escape');
  assert.ok(!document.querySelector('.viewer'));
});

test('a share response arriving after its timeout never opens the chooser', async () => {
  await reset();
  let finish, deadline, opened = 0;
  backend.shareDelay = new Promise((resolve) => { finish = resolve; });
  const realTimeout = window.setTimeout;
  window.SolAndroid = { shareFile: () => { opened++; return true; } };
  try {
    rightClick(row('a.txt'));
    await wait(40);
    window.setTimeout = (fn, ms, ...args) => {
      if (ms === 600000) deadline = fn;
      return realTimeout(fn, ms, ...args);
    };
    menuItem('Share to another app…').click();
    window.setTimeout = realTimeout;
    assert.ok(deadline, 'share deadline was armed');
    deadline();
    finish();
    await wait(50);
    assert.equal(opened, 0);
  } finally {
    window.setTimeout = realTimeout;
    delete window.SolAndroid;
  }
});

test('Share to another app… shows only on Android for one file, vets it, then hands it to the shell', async () => {
  await reset();
  // Desktop: no bridge, no entry (Download stays).
  click(row('a.txt'));
  rightClick(row('a.txt'));
  await wait(40);
  assert.ok(menuLabels().includes('Download') && !menuLabels().some((l) => l.startsWith('Share to another app')), 'desktop: ' + menuLabels());
  key(document.body, 'Escape');
  const shared = [];
  window.SolAndroid = { shareFile: (url, mime, name) => { shared.push({ url, mime, name }); return true; } };
  try {
    await reset();
    rightClick(row('a.txt'));
    await wait(40);
    assert.ok(menuLabels().includes('Download') && menuLabels().includes('Share to another app…') && menuLabels().includes('Send a copy…'), 'android: ' + menuLabels());
    menuItem('Share to another app…').click();
    await wait(80);
    assert.equal(backend.calls.filter((c) => c.action === 'files.share_app').map((c) => c.args.path).join(), 'a.txt');
    assert.equal(shared.length, 1, 'the shell is asked once');
    assert.equal(shared[0].url, '/raw?path=a.txt&v=h&download=1');
    assert.ok(lastToast().startsWith('Preparing a.txt'), 'progress toast: ' + lastToast());
    window.dispatchEvent(new CustomEvent('sol-share-app', { detail: { state: 'fetching', done: 50, total: 200 } }));
    assert.ok(lastToast().includes('25%'), 'progress: ' + lastToast());
    window.dispatchEvent(new CustomEvent('sol-share-app', { detail: { state: 'ready' } }));
    await wait(300);
    assert.ok(![...document.querySelectorAll('sol-toast .toast')].some((t) => t.textContent.startsWith('Preparing')), 'progress toast gone');
    // A folder and a multi-selection do not offer it.
    await reset();
    rightClick(row('Docs'));
    await wait(40);
    assert.ok(!menuLabels().includes('Share to another app…'), 'folder: ' + menuLabels());
    key(document.body, 'Escape');
    click(row('a.txt'), { ctrlKey: true });
    click(row('b.txt'), { ctrlKey: true });
    rightClick(row('b.txt'));
    await wait(40);
    assert.ok(!menuLabels().includes('Share to another app…'), 'two files: ' + menuLabels());
    key(document.body, 'Escape');
    // An unreachable source: a clear error, the shell is never asked (no chooser).
    await reset();
    backend.offline = true;
    shared.length = 0;
    rightClick(row('b.txt'));
    await wait(40);
    menuItem('Share to another app…').click();
    await wait(120);
    assert.equal(shared.length, 0, 'no chooser when the file cannot be fetched');
    assert.ok(lastToast().includes('offline'), 'clear error: ' + lastToast());
  } finally { delete window.SolAndroid; }
});

test('right-click inside the selection keeps it and acts on all of it', async () => {
  await reset();
  click(row('a.txt'), { ctrlKey: true });
  click(row('b.txt'), { ctrlKey: true });
  rightClick(row('b.txt'));
  assert.ok(menu(), 'menu open');
  assert.deepEqual(sel(), ['a.txt', 'b.txt'], 'the selection survives the right-click');
  assert.ok(!menuLabels().includes('Rename'), 'two items: no Rename');
  menuItem('Delete').click();
  await settle();
  assert.deepEqual(deletes(), ['a.txt', 'b.txt'], 'both selected files were deleted');
  assert.deepEqual(rows().map((r) => r.dataset.path), ['Docs', 'Many', 'Photos', 'c.txt', 'd.txt']);
  assert.deepEqual(sel(), [], 'a fully successful action clears the selection');
});

test('right-click outside the selection targets only that row', async () => {
  await reset();
  click(row('a.txt'), { ctrlKey: true });
  click(row('b.txt'), { ctrlKey: true });
  rightClick(row('d.txt'));
  assert.ok(row('d.txt').classList.contains('ctx'), 'the target row is marked');
  assert.deepEqual(sel(), ['a.txt', 'b.txt'], 'the selection is left alone');
  assert.ok(menuLabels().includes('Rename'), 'one item: Rename is offered');
  menuItem('Delete').click();
  await settle();
  assert.deepEqual(deletes(), ['d.txt']);
  assert.deepEqual(sel(), ['a.txt', 'b.txt'], 'still selected after acting on another row');
  assert.ok(!$main.querySelector('.ctx'), 'the mark goes with the menu');
});

test('a partial failure keeps the failed items selected and counts them', async () => {
  await reset();
  backend.fail.set('b.txt', 'b.txt is read only');
  document.querySelector('[data-bar="more"]').click();
  menuItem('Select').click(); // touch select mode, as on a phone
  for (const p of ['a.txt', 'b.txt', 'c.txt']) click(row(p));
  $main.querySelector('.selbar [data-op="delete"], .selbar [data-act="delete"]').click();
  await settle();
  assert.deepEqual(deletes(), ['a.txt', 'b.txt', 'c.txt'], 'each item is tried');
  assert.deepEqual(rows().map((r) => r.dataset.path), ['Docs', 'Many', 'Photos', 'b.txt', 'd.txt']);
  assert.deepEqual(sel(), ['b.txt'], 'the failed one stays selected');
  const t = [...document.querySelectorAll('sol-toast .toast')].map((x) => x.textContent).join(' | ');
  assert.ok(/Deleted 2 of 3; 1 item failed.*read only/.test(t), t);
  assert.ok(/Moved 2 items to Trash/.test(t), t);
});

test('a marquee on empty space selects the rows it touches; the click that ends it does not clear', async () => {
  await reset();
  const list = $main.querySelector('sol-list.files');
  const lr = list.getBoundingClientRect();
  const x = lr.left + 40, y0 = lr.bottom + 20;
  assert.ok(y0 < $main.getBoundingClientRect().bottom, 'there is empty space under the list');
  ptr($main, 'pointerdown', x, y0);
  ptr($main, 'pointermove', x + 30, y0 - 10);
  const cr = row('c.txt').getBoundingClientRect();
  ptr($main, 'pointermove', x + 60, cr.top + 4);
  assert.ok(document.querySelector('.marquee'), 'the marquee is drawn');
  assert.deepEqual(sel(), ['c.txt', 'd.txt']);
  ptr($main, 'pointerup', x + 60, cr.top + 4, { buttons: 0 });
  click($main);
  assert.ok(!document.querySelector('.marquee'));
  assert.deepEqual(sel(), ['c.txt', 'd.txt'], 'the drag-ending click is swallowed');
  click($main);
  assert.deepEqual(sel(), [], 'a plain click on empty space clears the selection');
  // Ctrl adds the marquee to what is selected.
  click(row('Docs'), { ctrlKey: true });
  ptr($main, 'pointerdown', x, y0, { ctrlKey: true });
  ptr($main, 'pointermove', x + 60, row('d.txt').getBoundingClientRect().top + 4, { ctrlKey: true });
  ptr($main, 'pointerup', x + 60, 0, { buttons: 0 });
  assert.deepEqual(sel(), ['Docs', 'd.txt']);
});

test('a marquee scrolls the list at the edge and keeps selecting', async () => {
  await reset('#/Many');
  await settle();
  assert.equal(rows().length, 60);
  const mr = $main.getBoundingClientRect();
  const first = row('Many/f00.txt').getBoundingClientRect();
  const x = mr.left + 4; // the page margin left of the list is empty space
  assert.ok(x < first.left, 'empty margin');
  $main.scrollTop = 0;
  ptr($main, 'pointerdown', x, first.top + 2);
  ptr($main, 'pointermove', first.left + 40, first.top + 30);
  ptr($main, 'pointermove', first.left + 40, Math.min(mr.bottom, innerHeight) - 2);
  const visible = sel().length;
  const deadline = performance.now() + 3000;
  while (($main.scrollTop <= 100 || sel().length <= visible) && performance.now() < deadline) await wait(30);
  ptr($main, 'pointerup', first.left + 40, Math.min(mr.bottom, innerHeight) - 2, { buttons: 0 });
  assert.ok($main.scrollTop > 100, 'scrolled: ' + $main.scrollTop);
  assert.ok(sel().length > visible, `selection grew while scrolling (${visible} -> ${sel().length})`);
  assert.equal(sel()[0], 'Many/f00.txt');
  click($main);
  location.hash = '#/';
  await settle();
});

test('keyboard: arrows move, Shift extends, Space toggles, Ctrl+A, menu key, Escape', async () => {
  await reset();
  row('a.txt').focus();
  key(document.activeElement, 'ArrowDown');
  assert.equal(document.activeElement.dataset.path, 'b.txt');
  key(document.activeElement, 'ArrowDown', { shiftKey: true });
  assert.equal(document.activeElement.dataset.path, 'c.txt');
  assert.deepEqual(sel(), ['b.txt', 'c.txt']);
  key(document.activeElement, ' ');
  assert.deepEqual(sel(), ['b.txt'], 'Space toggles the focused row');
  key(document.activeElement, 'F10', { shiftKey: true });
  assert.ok(menu(), 'Shift+F10 opens the menu');
  assert.ok(menuLabels().includes('Rename'), 'c.txt is outside the selection: its own menu');
  key(document.activeElement, 'Escape');
  assert.ok(!menu(), 'Escape closes the menu first');
  assert.equal(document.activeElement.dataset.path, 'c.txt', 'focus comes back to the row');
  assert.deepEqual(sel(), ['b.txt'], 'the selection is still there');
  key(document.activeElement, 'a', { ctrlKey: true });
  assert.deepEqual(sel(), ['Docs', 'Many', 'Photos', 'a.txt', 'b.txt', 'c.txt', 'd.txt']);
  key(document.activeElement, 'ContextMenu');
  assert.ok(menuLabels().includes('Delete') && !menuLabels().includes('Rename'), 'the menu key on a selected row: the selection menu');
  key(document.activeElement, 'Escape');
  key(document.activeElement, 'Escape');
  assert.deepEqual(sel(), [], 'a second Escape clears the selection');
  assert.equal(document.activeElement.dataset.path, 'c.txt', 'and focus stays on the row');
  key(document.activeElement, 'Enter');
  assert.equal(document.querySelectorAll('.viewer').length, 1, 'Enter opens the file once');
  key(document.body, 'Escape');
});

test('the overflow button and a long press offer the same actions as right-click', async () => {
  await reset();
  click(row('a.txt'), { ctrlKey: true });
  click(row('b.txt'), { ctrlKey: true });
  rightClick(row('a.txt'));
  const ctx = menuLabels().filter((l) => l !== 'Select');
  key(document.activeElement, 'Escape');
  document.querySelector('[data-bar="more"]').click();
  const more = menuLabels();
  for (const l of ctx) assert.ok(more.includes(l), `overflow menu has ${l}: ${more}`);
  key(document.activeElement, 'Escape');
  const r = row('b.txt').getBoundingClientRect();
  row('b.txt').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 9, pointerType: 'touch', clientX: r.left + 20, clientY: r.top + 5, isPrimary: true }));
  await wait(600);
  assert.deepEqual(menuLabels().filter((l) => l !== 'Select'), ctx, 'long press: same items');
  row('b.txt').dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 9, pointerType: 'touch', clientX: r.left + 20, clientY: r.top + 5 }));
  key(document.activeElement, 'Escape');
  // A finger's next tap starts with a touch pointerdown, which ends the long press for the kit.
  $main.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 9, pointerType: 'touch', clientX: 1, clientY: 1 }));
  $main.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 9, pointerType: 'touch', clientX: 1, clientY: 1 }));
  assert.deepEqual(sel(), ['a.txt', 'b.txt']);
});

test('touch select mode: taps toggle, folders do not open, Done leaves', async () => {
  await reset();
  document.querySelector('[data-bar="more"]').click();
  menuItem('Select').click();
  assert.ok($main.querySelector('input.pick'), 'checkboxes are visible');
  click(row('a.txt'));
  assert.deepEqual(sel(), ['a.txt'], 'a tap selects');
  click(row('Docs'));
  assert.deepEqual(sel(), ['Docs', 'a.txt']);
  assert.equal(location.hash, '#/', 'tapping a folder in select mode selects it');
  click(row('a.txt'));
  assert.deepEqual(sel(), ['Docs']);
  document.querySelector('[data-bar="done"]').click();
  assert.ok(!$main.querySelector('input.pick') && sel().length === 0);
});

test('rerenders do not add listeners: one Ctrl-click is one toggle', async () => {
  await reset();
  for (let i = 0; i < 6; i++) { document.querySelector('[data-bar="grid"]').click(); document.querySelector('[data-bar="list"]').click(); }
  click(row('a.txt'), { ctrlKey: true });
  assert.deepEqual(sel(), ['a.txt']);
  rightClick(row('a.txt'));
  assert.equal(document.querySelectorAll('body > .menu').length, 1, 'one menu');
  key(document.activeElement, 'Escape');
});

test('grid: arrows move by tile and by row; selection works the same', async () => {
  await reset();
  document.querySelector('[data-bar="grid"]').click();
  const tiles = rows();
  const top0 = tiles[0].getBoundingClientRect().top;
  const cols = tiles.filter((t) => Math.abs(t.getBoundingClientRect().top - top0) < 2).length;
  tiles[0].focus();
  key(document.activeElement, 'ArrowRight');
  assert.equal(document.activeElement.dataset.path, tiles[1].dataset.path);
  if (cols < tiles.length) {
    key(document.activeElement, 'ArrowDown');
    assert.equal(document.activeElement.dataset.path, tiles[Math.min(1 + cols, tiles.length - 1)].dataset.path, `down one row of ${cols}`);
  }
  click(row('a.txt'), { ctrlKey: true });
  click(row('c.txt'), { shiftKey: true });
  assert.deepEqual(sel(), ['a.txt', 'b.txt', 'c.txt']);
  document.querySelector('[data-bar="list"]').click();
  click($main);
});

// ---- quiet layout: the bulk bar exists only while something is selected; no sideways overflow ----

for (const width of [320, 360]) {
  test(`quiet files at ${width}px: bulk bar hidden with no selection, shown with one, long names do not overflow`, async () => {
    const f = document.createElement('iframe');
    f.style.cssText = `width:${width}px;height:700px;border:0;position:absolute;left:0;top:0;visibility:hidden`;
    f.src = 'frame.html';
    document.body.append(f);
    for (let i = 0; i < 100 && !f.contentWindow.frameReady; i++) await wait(50);
    assert.ok(f.contentWindow.frameReady, 'frame loaded');
    const d = f.contentDocument, w = f.contentWindow, main = d.getElementById('main');
    for (let i = 0; i < 60 && !main.querySelector('[data-item]'); i++) await wait(50);
    const over = () => Math.max(0, d.documentElement.scrollWidth - width, main.scrollWidth - main.clientWidth);
    const items = () => [...main.querySelectorAll('[data-item][data-path]')];
    assert.equal(items().length, 6, 'rows drawn: ' + items().length + ' ' + (w.frameError || main.innerHTML.slice(0, 100)));
    assert.equal(main.querySelector('.selbar'), null, 'no selection: no bulk bar');
    assert.equal(over(), 0, 'rest: no overflow');
    const long = items().find((r) => r.dataset.path.length > 100);
    long.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true }));
    await wait(60);
    const bar = main.querySelector('.selbar');
    assert.ok(bar, 'one selected: the bar shows');
    assert.ok(bar.querySelector('.selcount').textContent.includes('1 selected'));
    assert.equal(main.querySelectorAll('.selbar').length, 1, 'exactly one bar');
    assert.ok(bar.getBoundingClientRect().right <= width + 1, 'the bar fits the width');
    const shown = [...bar.querySelectorAll('button')].filter((b) => w.getComputedStyle(b).display !== 'none');
    assert.ok(shown.every((b) => b.getBoundingClientRect().right <= width + 1 && b.getBoundingClientRect().left >= -1), 'every bar button is on screen');
    assert.ok(bar.querySelector('[data-op="more"]') && bar.querySelectorAll('[data-op]:not([data-op="clear"])').length <= 4, 'at most four actions, the rest under More');
    assert.equal(over(), 0, 'selected: no overflow');
    assert.ok(w.getComputedStyle(bar).borderRadius === '0px' && !/blur/.test(w.getComputedStyle(bar).backdropFilter || ''), 'flat bar, no glass');
    d.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await wait(60);
    assert.equal(main.querySelector('.selbar'), null, 'Escape clears the selection and the bar');
    f.remove();
  });
}

// ---- the Send dialog: the selected recipient's row is never clipped ----

for (const [width, zoom] of [[320, 1], [360, 1], [320, 1.6]]) {
  test(`send dialog at ${width}px, text x${zoom}: recipient rows fit, the chosen one stays whole and visible`, async () => {
    const f = document.createElement('iframe');
    f.style.cssText = `width:${width}px;height:640px;border:0;position:absolute;left:0;top:0;visibility:hidden`;
    f.src = 'frame.html';
    document.body.append(f);
    for (let i = 0; i < 100 && !f.contentWindow.frameReady; i++) await wait(50);
    const d = f.contentDocument, w = f.contentWindow, main = d.getElementById('main');
    d.documentElement.style.fontSize = (16 * zoom) + 'px';
    for (let i = 0; i < 60 && !main.querySelector('[data-item]'); i++) await wait(50);
    const item = [...main.querySelectorAll('[data-item][data-path]')].find((r) => r.dataset.path === 'b.txt');
    const source = '<div data-long="' + 'x'.repeat(4096) + '">text</div>\n';
    const realFetch = w.fetch;
    w.fetch = (url, options) => String(url).includes('preview.html')
      ? Promise.resolve(new w.Response(source.repeat(4)))
      : realFetch(url, options);
    d.documentElement.style.setProperty('--safe-bottom', '24px');
    main.querySelector('[data-path="preview.html"]').click();
    const pre = d.querySelector('.v-text');
    for (let i = 0; i < 40 && pre && pre.textContent !== source.repeat(4); i++) await wait(25);
    assert.equal(pre?.textContent, source.repeat(4), 'long HTML is displayed as source');
    assert.ok(pre.scrollHeight > pre.clientHeight && pre.clientHeight > 0, 'source scroll is bounded');
    assert.ok(pre.scrollWidth <= pre.clientWidth + 1, 'long source wraps inside the preview');
    const bar = d.querySelector('.v-acts.v-bottom');
    assert.ok(bar?.clientHeight && bar.querySelectorAll('button').length > 1);
    assert.ok(bar.scrollWidth <= bar.clientWidth + 1, 'all preview actions fit horizontally');
    for (const button of bar.querySelectorAll('button')) {
      button.scrollIntoView({ block: 'nearest' });
      const rect = button.getBoundingClientRect();
      assert.ok(rect.left >= 0 && rect.right <= width && rect.bottom <= w.innerHeight - 23, 'above gesture inset: ' + button.title);
    }
    d.body.dispatchEvent(new w.KeyboardEvent('keydown', {key:'Escape', bubbles:true}));
    await wait(60);
    item.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, button: 0, ctrlKey: true }));
    await wait(60);
    main.querySelector('.selbar [data-op="send"], .selbar [data-op="more"]').click();
    await wait(60);
    const mi = [...d.querySelectorAll('.menu [role="menuitem"]')].find((b) => b.textContent.trim() === 'Send a copy…');
    if (mi) mi.click();
    await wait(700); // the sheet's entrance animation
    const dlg = d.querySelector('sol-dialog dialog');
    assert.ok(dlg && dlg.open, 'the dialog is open');
    assert.ok(/Received/.test(dlg.textContent) && /not stay in sync|does not stay in sync|not kept in sync/i.test(dlg.textContent), 'copy says it is a copy in Received that does not sync');
    const rows = [...dlg.querySelectorAll('.person.peer')];
    assert.equal(rows.length, 2);
    rows[0].click();
    await wait(60);
    const dr = dlg.getBoundingClientRect();
    for (const r of rows) {
      const rr = r.getBoundingClientRect();
      assert.ok(rr.left >= dr.left - 1 && rr.right <= dr.right + 1, 'row inside dialog horizontally');
      assert.ok(r.scrollWidth <= r.clientWidth + 1, 'row has no sideways overflow ' + r.scrollWidth + '>' + r.clientWidth + ' ' + [...r.children].map((c) => c.tagName + ':' + Math.round(c.getBoundingClientRect().width) + '@' + Math.round(c.getBoundingClientRect().left)).join(',') + ' row@' + Math.round(rr.left) + '-' + Math.round(rr.right));
      for (const c of r.children) {
        const cr = c.getBoundingClientRect();
        assert.ok(cr.height > 0 && cr.top >= rr.top - 1 && cr.bottom <= rr.bottom + 1, 'row part ' + c.tagName + ' inside its row: ' + [cr.top, cr.bottom, rr.top, rr.bottom]);
        assert.ok(cr.right <= rr.right + 1 && cr.left >= rr.left - 1, 'row part inside row horizontally');
      }
      const small = r.querySelector('small');
      assert.ok(small.getBoundingClientRect().height > 0 && small.textContent.trim() !== '', 'status visible');
    }
    assert.ok(dlg.scrollWidth <= dlg.clientWidth + 1, 'dialog does not scroll sideways');
    const sel = dlg.querySelector('.person.peer:has(input:checked)');
    assert.ok(sel, 'chosen row is marked');
    assert.ok(dlg.getBoundingClientRect().top >= -1 && dlg.getBoundingClientRect().bottom <= w.innerHeight + 1, 'dialog fits the window ' + [dlg.getBoundingClientRect().top, dlg.getBoundingClientRect().bottom, w.innerHeight]);
    dlg.querySelector('[data-go]').scrollIntoView({ block: 'nearest' });
    const send = dlg.querySelector('[data-go]').getBoundingClientRect(), box = dlg.getBoundingClientRect();
    assert.ok(send.bottom <= box.bottom + 1 && send.top >= box.top - 1 && !dlg.querySelector('[data-go]').disabled, 'Send button is reachable in the dialog and enabled');
    dlg.querySelector('[data-no]').click();
    f.remove();
  });
}

test('Share (stays in sync) is separate from Send a copy and shows who has access', async () => {
  await reset();
  backend.people = [{ id: 'p2', name: 'Bob', petname: 'Bobby', online: true }, { id: 'p3', name: 'Cy <i>', petname: '', online: false }];
  backend.shared = [{ id: 's1', path: 'Docs', mode: 'read', people: [{ id: 'p2', name: 'Bob' }] }];
  rightClick(row('Docs'));
  await wait(60);
  assert.ok(menuLabels().includes('Share folder (stays in sync)…'), menuLabels().join('|'));
  assert.ok(!menuLabels().includes('Send a copy…'), 'a folder cannot be sent as a copy');
  menuItem('Share folder (stays in sync)…').click();
  await wait(300);
  const dlg = document.querySelector('sol-dialog dialog');
  assert.ok(/stays in sync|keeps this folder in sync/.test(dlg.textContent) && /Send a copy/.test(dlg.textContent), 'explains sync versus copy');
  assert.equal(dlg.querySelector('.has-access').textContent.trim(), 'Has access: Bobby (can view)');
  assert.ok(!dlg.querySelector('i'), 'names are escaped');
  dlg.querySelector('[data-no]').click();
  await wait(100);
  backend.shared = [];
  backend.people = [];
});

test('Download new files on open preserves copies and skips remote thumbnails', async () => {
  await reset('#/Docs');
  backend.files.set('Docs/online.jpg', { type: 'file', local: false });
  backend.files.set('Docs/local.jpg', { type: 'file', local: true });
  dispatchEvent(new HashChangeEvent('hashchange'));
  await settle();
  assert.ok(row('Docs/local.jpg').querySelector('img.thumb'));
  assert.ok(!row('Docs/online.jpg').querySelector('img'));
  document.querySelector('[data-bar="more"]').click();
  menuItem('Download new files on open').click();
  await settle();
  assert.deepEqual(backend.calls.filter(c => c.action === 'files.ondemand').map(c => c.args.path), ['Docs']);
  assert.ok(!backend.calls.some(c => c.action === 'files.keep'));
});

test('Offload picks a device, shows its progress and what stayed', async () => {
  await reset('#/Docs');
  backend.files.set('Docs/song.mp3', { type: 'file', size: 100, local: true });
  backend.files.set('Docs/<i>x.mp3', { type: 'file', size: 100, local: true });
  backend.devices = [
    { id: 'd1', name: 'old box', ok: false, online: true, reason: 'old_version', message: 'update Sol on the device' },
    { id: 'd2', name: 'desk <b>', ok: true, online: true, free: 5e9 },
    { id: 'd3', name: 'server', anchor: true, ok: true, online: true, free: 9e11 },
    { id: 'd4', name: 'laptop', ok: false, reason: 'offline', message: 'the device is not connected' },
  ];
  dispatchEvent(new HashChangeEvent('hashchange'));
  await settle();
  document.querySelector('[data-bar="more"]').click();
  assert.ok(!menuLabels().includes('Remove local copies…'), 'no way to free copies without a check');
  menuItem('Offload to a device…').click();
  await settle();
  const dlg = document.querySelector('sol-dialog dialog');
  assert.ok(/confirmed/.test(dlg.textContent) && /Nothing is deleted/.test(dlg.textContent));
  assert.ok(!dlg.querySelector('b, i'), 'names are escaped');
  const radio = (id) => dlg.querySelector(`input[value="${id}"]`);
  assert.ok(radio('d3').checked, 'the anchor is chosen first');
  assert.ok(radio('d1').disabled && !radio('d4').disabled, 'one that refuses cannot be chosen, one that is away can');
  assert.ok(/Update Sol on the device/.test(dlg.textContent) && /Not connected/.test(dlg.textContent));
  dlg.querySelector('#offload-new').click();
  dlg.querySelector('[data-go]').click();
  await settle();
  assert.deepEqual(backend.calls.filter((c) => c.action === 'files.offload').map((c) => c.args), [{ paths: ['Docs'], device: 'd3' }]);
  assert.deepEqual(backend.calls.filter((c) => c.action === 'files.ondemand').map((c) => c.args.path), ['Docs']);
  assert.ok(!document.querySelector('sol-dialog dialog[open]'));
  const card = () => $main.querySelector('.card.job');
  assert.ok(/Offloading 2 files to server/.test(card().textContent), card()?.textContent);
  backend.change(backend.jobs[0].id, { done: 1, done_bytes: 100, items: [{ path: 'Docs/song.mp3', size: 100, have: 50, state: 'checking' }] });
  await settle();
  assert.ok(/1 of 2 done, checking the copy/.test(card().textContent), card().textContent);
  assert.ok(Math.abs(card().querySelector('progress').value - 0.875) < 0.01, 'progress ' + card().querySelector('progress').value);
  backend.change(backend.jobs[0].id, { state: 'paused', message: 'server is not connected; this goes on when it is' });
  await settle();
  assert.ok(/Server is not connected/.test(card().textContent), card().textContent);
  backend.change(backend.jobs[0].id, { state: 'done', kept: 1, items: [{ path: 'Docs/<i>x.mp3', state: 'kept', reason: 'changed', message: 'it changed after this was asked for' }] });
  await settle();
  assert.ok(/1 file stayed on this device/.test(card().textContent) && /it changed after/.test(card().textContent) && !card().querySelector('i'), card().textContent);
  card().querySelector('[data-act="jobClose"]').click();
  await settle();
  assert.ok(!card(), 'closed');
  assert.ok(!backend.calls.some((c) => c.action === 'files.keep' || c.action === 'files.delete'));
});

test('an offloaded file says where it is, and comes back; a job can be stopped', async () => {
  await reset('#/Docs');
  backend.files.set('Docs/there.mp3', { type: 'file', local: false, held_by_name: 'server' });
  backend.files.set('Docs/here.mp3', { type: 'file', local: true });
  dispatchEvent(new HashChangeEvent('hashchange'));
  await settle();
  assert.equal(row('Docs/there.mp3').querySelector('.cloud').getAttribute('aria-label'), 'On server');
  rightClick(row('Docs/here.mp3'));
  await wait(40);
  assert.ok(menuLabels().includes('Offload to a device…') && !menuLabels().includes('Keep on this device'), menuLabels().join('|'));
  key(document.activeElement || document.body, 'Escape');
  await wait(40);
  rightClick(row('Docs/there.mp3'));
  await wait(40);
  assert.ok(!menuLabels().includes('Offload to a device…'), menuLabels().join('|'));
  menuItem('Keep on this device').click();
  await settle();
  assert.deepEqual(backend.calls.filter((c) => c.action === 'files.bring_back').map((c) => c.args.paths), [['Docs/there.mp3']]);
  const card = () => $main.querySelector('.card.job');
  assert.ok(/Downloading 2 files/.test(card().textContent), card().textContent);
  card().querySelector('[data-act="jobStop"]').click();
  await settle();
  assert.deepEqual(backend.calls.filter((c) => c.action === 'files.offload_cancel').map((c) => c.args.id), [backend.jobs[0].id]);
  assert.ok(!card(), 'a stopped job leaves');
});

test('with no other device Offload says so', async () => {
  await reset('#/');
  rightClick(row('a.txt'));
  await wait(40);
  menuItem('Offload to a device…').click();
  await settle();
  const dlg = document.querySelector('sol-dialog dialog');
  assert.ok(/No other device/.test(dlg.textContent) && !dlg.querySelector('[data-go]'));
  dlg.querySelector('[data-no]').click();
  await settle();
});

test('online-only share can retry after chooser dismissal and ignores old progress during vetting', async () => {
  await reset('#/Docs');
  const path = 'Docs/Q1 + #1.csv';
  for (const p of [path, 'Docs/next.jpg']) backend.files.set(p, { type: 'file', local: false });
  dispatchEvent(new HashChangeEvent('hashchange'));
  await settle();
  const requests = [];
  const ready = () => dispatchEvent(new CustomEvent('sol-share-app', { detail: { state: 'ready' } }));
  const share = async () => {
    rightClick(row(path));
    await wait(40);
    menuItem('Share to another app…').click();
    await wait(60);
  };
  window.SolAndroid = { shareFile: (url, mime, name) => { requests.push({ url, mime, name }); return true; } };
  try {
    assert.ok(!row('Docs/next.jpg').querySelector('img'));
    assert.ok(!backend.calls.some(c => c.action === 'files.share_app'));
    await share();
    assert.deepEqual(requests, [{ url: '/raw?path=Docs%2FQ1%20%2B%20%231.csv&v=h&download=1', mime: 'text/csv', name: 'Q1 + #1.csv' }]);
    ready(); // The chooser opens. Dismissing it sends no further result to Files.
    let finish;
    backend.shareDelay = new Promise(resolve => { finish = resolve; });
    await share();
    ready(); // A late event cannot belong to this still-pending action.
    finish();
    await wait(60);
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1], requests[0]);
    assert.deepEqual(backend.calls.filter(c => c.action === 'files.share_app').map(c => c.args.path), [path, path]);
  } finally {
    ready();
    delete window.SolAndroid;
  }
});

test('Android share refuses a revision changed since the listing', async () => {
  await reset();
  let opened = 0;
  window.SolAndroid = { shareFile() { opened++; return true; } };
  try {
    rightClick(row('a.txt'));
    await wait(40);
    backend.files.get('a.txt').blob = 'replacement';
    menuItem('Share to another app…').click();
    await wait(100);
    assert.equal(opened, 0);
    assert.ok(lastToast().includes('changed'), lastToast());
  } finally {
    dispatchEvent(new CustomEvent('sol-share-app', { detail: { state: 'ready' } }));
    delete window.SolAndroid;
  }
});

test('Web Share never hands an error body to another app', async () => {
  await reset();
  const original = window.fetch;
  const shared = [];
  const restore = ['share','canShare'].map(k => Object.getOwnPropertyDescriptor(navigator,k));
  Object.defineProperties(navigator, {
    canShare: { configurable:true, value:() => true },
    share: { configurable:true, value:({files}) => shared.push(files[0]) },
  });
  try {
    click(row('a.txt'));
    await settle();
    const button = document.querySelector('[data-v-act="share"]');
    let request;
    window.fetch = async url => {
      request = new URL(url,location.href);
      return new Response('offline', {status:503});
    };
    button.click();
    await wait(60);
    assert.equal(shared.length,0);
    assert.equal(request.searchParams.get('download'),'1');
    assert.equal(request.searchParams.get('v'),'h');
    window.fetch = async () => new Response('original');
    button.click();
    await wait(60);
    assert.equal(shared.length,1);
    assert.equal(await shared[0].text(),'original');
  } finally {
    window.fetch = original;
    ['share','canShare'].forEach((k,i) => {
      if (restore[i]) Object.defineProperty(navigator,k,restore[i]);
      else delete navigator[k];
    });
    key(document.body,'Escape');
  }
});

test('sorting is local, retains selection and uses display order for ranges', async () => {
  await reset();
  const sort = value => {
    const control = $main.querySelector('#files-sort');
    control.value = value;
    control.dispatchEvent(new Event('change', { bubbles: true }));
  };
  click(row('a.txt'), { ctrlKey: true });
  const before = backend.calls.length;
  try {
    sort('za');
    assert.equal(backend.calls.length, before);
    assert.equal(localStorage.getItem('files-sort'), 'za');
    assert.deepEqual(rows().map(r => r.dataset.path), ['Photos', 'Many', 'Docs', 'd.txt', 'c.txt', 'b.txt', 'a.txt']);
    assert.deepEqual(sel(), ['a.txt']);
    click(row('c.txt'), { shiftKey: true });
    assert.deepEqual(sel(), ['c.txt', 'b.txt', 'a.txt']);
  } finally {
    sort('az');
  }
});
