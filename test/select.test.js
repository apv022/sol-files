// The pure selection rules of ui/select.js (the app suite in test/app drives them for real).
import { test, assert } from '../../../ui/kit/testing.js';
import { rangeOf, clickSelect, menuTargets, marqueeHits, boxOf, edgeSpeed, stepTo, settle } from '../ui/select.js';

const order = ['a', 'b', 'c', 'd', 'e'];
const S = (...xs) => new Set(xs);
const arr = (s) => [...s].sort();

test('ranges in display order, either direction', () => {
  assert.deepEqual(rangeOf(order, 'b', 'd'), ['b', 'c', 'd']);
  assert.deepEqual(rangeOf(order, 'd', 'b'), ['b', 'c', 'd']);
  assert.deepEqual(rangeOf(order, 'x', 'c'), ['c'], 'a vanished anchor (sync) falls back to the row');
});

test('click rules: plain, toggle, range, toggle+range', () => {
  let r = clickSelect(S('a'), order, 'c', 'a', {});
  assert.deepEqual(arr(r.sel), ['c']); assert.equal(r.anchor, 'c');
  r = clickSelect(S('a'), order, 'c', 'a', { toggle: true });
  assert.deepEqual(arr(r.sel), ['a', 'c']);
  r = clickSelect(r.sel, order, 'a', r.anchor, { toggle: true });
  assert.deepEqual(arr(r.sel), ['c'], 'toggle off'); assert.equal(r.anchor, 'a');
  r = clickSelect(S('a'), order, 'd', 'b', { range: true });
  assert.deepEqual(arr(r.sel), ['b', 'c', 'd'], 'range replaces'); assert.equal(r.anchor, 'b', 'anchor stays');
  r = clickSelect(S('a'), order, 'e', 'd', { range: true, toggle: true });
  assert.deepEqual(arr(r.sel), ['a', 'd', 'e'], 'range adds with toggle');
  r = clickSelect(S(), order, 'c', null, { range: true });
  assert.deepEqual(arr(r.sel), ['c'], 'no anchor yet: just the row');
});

test('menu targets: the selection when inside it, the row alone outside', () => {
  assert.deepEqual(menuTargets(S('d', 'b'), 'b', order), ['b', 'd'], 'inside: all, in display order');
  assert.deepEqual(menuTargets(S('d', 'b'), 'c', order), ['c'], 'outside: only the row');
  assert.deepEqual(menuTargets(S(), 'a', order), ['a']);
});

test('marquee hits and edge scroll speed', () => {
  const rows = [0, 1, 2, 3].map((i) => ({ path: 'r' + i, rect: { left: 0, right: 100, top: i * 40, bottom: i * 40 + 40 } }));
  assert.deepEqual(marqueeHits(rows, boxOf(50, 50, 10, 95)), ['r1', 'r2']);
  assert.deepEqual(marqueeHits(rows, boxOf(120, 0, 150, 200)), [], 'beside the rows');
  assert.equal(edgeSpeed(300, 0, 600), 0);
  assert.ok(edgeSpeed(590, 0, 600) > 0 && edgeSpeed(5, 0, 600) < 0);
  assert.equal(edgeSpeed(700, 0, 600), 24, 'capped past the edge');
  assert.ok(edgeSpeed(599, 0, 600) > edgeSpeed(570, 0, 600), 'faster nearer the edge');
});

test('arrow steps by geometry: list and grid', () => {
  const list = [0, 1, 2].map((i) => ({ left: 0, right: 100, top: i * 40, bottom: i * 40 + 40 }));
  assert.equal(stepTo(list, 0, 'ArrowDown'), 1);
  assert.equal(stepTo(list, 2, 'ArrowDown'), 2, 'no wrap');
  assert.equal(stepTo(list, 1, 'ArrowUp'), 0);
  assert.equal(stepTo(list, -1, 'ArrowDown'), 0, 'nothing focused: the first');
  const grid = Array.from({ length: 7 }, (_, i) => ({ left: (i % 3) * 100, right: (i % 3) * 100 + 90, top: Math.floor(i / 3) * 120, bottom: Math.floor(i / 3) * 120 + 110 }));
  assert.equal(stepTo(grid, 1, 'ArrowDown'), 4, 'same column, next row');
  assert.equal(stepTo(grid, 5, 'ArrowDown'), 6, 'short last row: nearest column');
  assert.equal(stepTo(grid, 4, 'ArrowUp'), 1);
  assert.equal(stepTo(grid, 2, 'ArrowRight'), 3);
  assert.equal(stepTo(grid, 3, 'End'), 6);
});

test('settle: failures stay selected with a count', () => {
  const err = new Error('read only');
  let s = settle([{ path: 'a', error: null }, { path: 'b', error: err }, { path: 'c', error: null }], 'Moved');
  assert.deepEqual([...s.sel], ['b']);
  assert.equal(s.message, 'Moved 2 of 3; 1 item failed (still selected): read only');
  s = settle([{ path: 'a', error: err }, { path: 'b', error: err }], 'Deleted', 'delete');
  assert.equal(s.message, 'Could not delete 2 items: read only');
  s = settle([{ path: 'a', error: null }], 'Copied');
  assert.equal(s.sel.size, 0); assert.equal(s.message, '');
});

import { ordered } from '../ui/sort.js';

test('sort keeps folders first and unknown dates last without changing the source', () => {
  const file = (name, mtime, size) => ({ name, path: name, type: 'file', mtime, size });
  const entries = [file('Z', 20, 0), file('B', 10, 5), file('A', 10, 3), file('X', 0, 1), { type: 'dir', name: 'D', path: 'D' }];
  const order = mode => ordered(entries, mode).map(e => e.name).join('');
  assert.equal(order('az'), 'DABXZ');
  assert.equal(order('za'), 'DZXBA');
  assert.equal(order('new'), 'DZABX');
  assert.equal(order('old'), 'DABZX');
  assert.equal(order('small'), 'DZXAB');
  assert.equal(order('large'), 'DBAXZ');
  assert.equal(entries[0].name, 'Z');
});
