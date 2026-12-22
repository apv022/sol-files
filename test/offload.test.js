// Tests for the pure rules of Offload to a device (ui/offload.js).
import { test, assert } from '../../../ui/kit/testing.js';
import { offloadable, bringable, deviceNote, choosable, firstDevice, progress, jobTitle, jobNote, leftAlone, jobsToShow } from '../ui/offload.js';

const file = (name, extra = {}) => ({ type: 'file', name, path: 'Music/' + name, local: true, ...extra });
const dir = (name, extra = {}) => ({ type: 'dir', name, path: name, items: 3, kept: true, ...extra });
const fmt = (n) => n + ' B';

test('what can be offloaded and brought back', () => {
  assert.ok(offloadable([file('a')]) && offloadable([dir('Music')]) && offloadable([file('a'), file('b', { local: false })]));
  assert.ok(!offloadable([]) && !offloadable([file('a', { local: false })]) && !offloadable([dir('Empty', { items: 0 })]));
  for (const p of ['Shared/bob/x', 'Notes/a.md', '.sol/x']) assert.ok(!offloadable([file('a', { path: p })]) && !bringable([file('a', { path: p, local: false })]), p);
  assert.ok(!offloadable([file('a', { virtual: true })]) && !offloadable([file('a', { copy: true })]));
  assert.ok(bringable([file('a', { local: false })]) && bringable([dir('Music', { offloaded: 2 })]) && bringable([dir('Music', { kept: false })]));
  assert.ok(!bringable([file('a')]) && !bringable([dir('Music')]) && !bringable([]));
});

test('devices: which can be chosen, and which is chosen first', () => {
  const ok = { id: 'a', ok: true, free: 5 }, anchor = { id: 'b', ok: true, anchor: true }, away = { id: 'c', ok: false, reason: 'offline', anchor: true }, old = { id: 'd', ok: false, reason: 'old_version', message: 'update it' };
  assert.equal(firstDevice([ok, anchor]), 'b');
  assert.equal(firstDevice([away, ok]), 'a', 'an anchor that is away does not come before one that is there');
  assert.equal(firstDevice([old, away]), 'c');
  assert.equal(firstDevice([old]), null);
  assert.ok(choosable(away) && !choosable(old));
  assert.equal(deviceNote(ok, fmt), 'Connected · 5 B free');
  assert.equal(deviceNote(old, fmt), 'Update it');
});

test('how a job reads', () => {
  const j = { id: 'x', kind: 'offload', state: 'running', device_name: 'server', files: 4, done: 1, kept: 0, bytes: 400, done_bytes: 100, freed: 0, items: [] };
  assert.equal(jobTitle(j), 'Offloading 4 files to server');
  assert.equal(progress(j), 0.25);
  assert.equal(progress({ ...j, items: [{ state: 'copying', have: 50, size: 100 }] }), 0.3125);
  assert.equal(progress({ ...j, bytes: 0, done_bytes: 0 }), 0.25, 'empty files count by number');
  assert.equal(progress({ ...j, files: 0 }), 1);
  assert.equal(jobNote({ ...j, state: 'paused', message: 'server is away' }, fmt), 'Server is away');
  const done = { ...j, state: 'done', done: 3, kept: 1, freed: 600, items: [{ path: 'a', state: 'kept', reason: 'full', message: 'no room' }] };
  assert.equal(jobTitle(done), '1 file stayed on this device');
  assert.equal(jobNote(done, fmt), '3 of 4 done · 600 B freed');
  assert.equal(jobTitle({ ...j, state: 'done', done: 4 }), '4 files offloaded to server');
  assert.equal(jobTitle({ ...j, kind: 'bring_back', state: 'done', done: 4 }), '4 files back on this device');
  assert.equal(leftAlone({ items: [{ state: 'kept', reason: 'cancelled' }] }).length, 0, 'what the person stopped is no problem to show');
  assert.deepEqual(jobsToShow([j, done, { ...j, id: 'y', state: 'done', done: 4 }], new Set()).map((x) => x.id), ['x', 'x']);
  assert.equal(jobsToShow([done], new Set(['x'])).length, 0);
});
