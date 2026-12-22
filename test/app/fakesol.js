// A stand-in for /sol.js in the app suite: the real html/raw/render, and call() answered from
// an in-memory folder so app.js runs unchanged in the test page. Tests read `backend.calls` and
// set `backend.fail` (path -> message) to make single items fail.
export { html, raw, render, esc, SafeHtml } from '/sdk/js/sol.js';

class FakeError extends Error { constructor(code, message) { super(message); this.code = code; } }

const now = Date.now();
export const backend = {
  calls: [],
  fail: new Map(),
  shared: [], // files.shared by_me
  people: [], // contacts for people()
  devices: [], // files.offload_devices
  jobSeq: 0,
  jobs: [], // files.offload_status, newest first
  news: null, // resolves the next files.offload_status that waits
  offline: false, // files.share_app: the source device is unreachable
  files: new Map(), // path -> {type, size}
  /** Changes a job and answers whoever waits for news of it. */
  change(id, o) {
    const j = this.jobs.find((x) => x.id === id);
    Object.assign(j, o, { rev: j.rev + 1 });
    this.news?.();
  },
  reset(paths) {
    this.calls = [];
    this.fail = new Map();
    this.offline = false;
    this.devices = [];
    this.jobs = [];
    this.shareDelay = null;
    this.files = new Map();
    for (const p of paths) {
      const parts = p.split('/');
      for (let i = 1; i < parts.length; i++) this.files.set(parts.slice(0, i).join('/'), { type: 'dir' });
      this.files.set(p.replace(/\/$/, ''), p.endsWith('/') ? { type: 'dir' } : { type: 'file', size: 100 + p.length });
    }
  },
};

const parentOf = (p) => p.slice(0, Math.max(0, p.lastIndexOf('/')));
const entry = (p, f) => ({ name: p.split('/').pop(), path: p, type: f.type, blob: f.blob || 'h', size: f.size || 0, mtime: now - 3600e3, local: f.local ?? true, kept: true,
  held_by_name: f.held_by_name, offloaded: f.offloaded, items: f.type === 'dir' ? [...backend.files.keys()].filter((k) => parentOf(k) === p).length : undefined });
const check = (p) => {
  if (backend.fail.has(p)) throw new FakeError('forbidden', backend.fail.get(p));
  if (!backend.files.has(p)) throw new FakeError('not_found', 'nothing at ' + p);
};
const moveTree = (from, to, copy) => {
  for (const [k, v] of [...backend.files]) {
    if (k === from || k.startsWith(from + '/')) {
      if (!copy) backend.files.delete(k);
      backend.files.set(to + k.slice(from.length), v);
    }
  }
};

export async function call(action, args = {}) {
  backend.calls.push({ action, args: JSON.parse(JSON.stringify(args)) });
  await Promise.resolve();
  switch (action) {
    case 'files.ondemand': return { path: args.path, keep: false };
    case 'files.list': {
      const p = args.path || '';
      if (p && backend.files.get(p)?.type !== 'dir') throw new FakeError('not_found', 'no such folder');
      const entries = [...backend.files].filter(([k]) => parentOf(k) === p && k !== '').map(([k, v]) => entry(k, v))
        .sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
      return { entries, here: { name: p.split('/').pop(), path: p, type: 'dir', kept: true } };
    }
    case 'files.status': return { state: 'synced', devices: [], folder: '/tmp/x', files: backend.files.size, watcher: 'inotify', pending: 0, skipped: [] };
    case 'files.conflicts': return { conflicts: [] };
    case 'files.delete': {
      for (const p of args.paths) check(p);
      for (const p of args.paths) for (const k of [...backend.files.keys()]) if (k === p || k.startsWith(p + '/')) backend.files.delete(k);
      return { trash: args.paths.map((p) => 'trash:' + p) };
    }
    case 'files.move': check(args.from); moveTree(args.from, args.to, false); return { from: args.from, to: args.to };
    case 'files.copy': check(args.from); moveTree(args.from, args.to, true); return { from: args.from, to: args.to };
    case 'files.mkdir': backend.files.set(args.path, { type: 'dir' }); return { path: args.path };
    case 'files.stat': check(args.path); return entry(args.path, backend.files.get(args.path));
    case 'files.share_app': {
      if (backend.shareDelay) await backend.shareDelay;
      check(args.path);
      if (backend.files.get(args.path).type !== 'file') throw new FakeError('bad_request', 'folder');
      if (backend.offline) throw new FakeError('unavailable', 'this file cannot be fetched right now: the device that has it is offline. Try again when it is back');
      const name = args.path.split('/').pop();
      return { path: args.path, name, blob: backend.files.get(args.path).blob || 'h', mime: 'text/csv', size: backend.files.get(args.path).size, ready: true, url: '/raw?path=' + encodeURIComponent(args.path) + '&v=h&download=1' };
    }
    case 'files.offload_devices': return { devices: backend.devices };
    case 'files.offload': case 'files.bring_back': {
      for (const p of args.paths) check(p);
      const j = { id: 'off-' + ++backend.jobSeq, kind: action === 'files.offload' ? 'offload' : 'bring_back', state: 'running', rev: 1,
        device: args.device, device_name: backend.devices.find((d) => d.id === args.device)?.name, files: 2, done: 0, kept: 0, bytes: 200, done_bytes: 0, freed: 0, items: [] };
      backend.jobs.unshift(j);
      return { ...j };
    }
    case 'files.offload_status': {
      if (!args.id) return { jobs: backend.jobs.map((j) => ({ ...j })) };
      const j = () => backend.jobs.find((x) => x.id === args.id);
      if (!j()) throw new FakeError('not_found', 'no such offload');
      while (args.after && j().rev <= args.after) await new Promise((r) => { backend.news = r; });
      return { ...j() };
    }
    case 'files.offload_cancel': backend.change(args.id, { state: 'cancelled' }); return { cancelled: 1 };
    case 'files.keep': check(args.path); return { path: args.path, keep: args.keep };
    case 'files.trash_restore': return { restored: [] };
    case 'files.shared': return { with_me: [], by_me: backend.shared };
    case 'files.received': return { received: [] };
    case 'files.sent': return { sent: [] };
    default: throw new FakeError('not_implemented', action + ' is not faked');
  }
}

export function events() { return () => {}; }
export async function people() { return backend.people; }
export async function putBlob() { throw new FakeError('not_implemented', 'no blobs in tests'); }
