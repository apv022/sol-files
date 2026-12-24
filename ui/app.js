// Files UI. It only calls actions (sol.call) and listens to events; it never touches the disk,
// feeds or blobs directly, except to hand an uploaded file to the daemon (putBlob) and then ask
// the app to write it (files.write), and to read file content from /raw for previews. Every API
// value reaches the DOM through html`` (escaped). The viewer (viewer.js) lives outside the list.
import { call, events, putBlob, people, html, raw, render } from '/sol.js';
import { toast, showMenu, contextMenu } from '/kit/kit.js';
import { openViewer, openViewerNow, viewKind, fmtSize } from './viewer.js';
import { sendable, sendWhat, statusLabel, orderPeople, personLabel, pendingIn, recentOut, suggestedFolders } from './send.js';
import { trashWhere, trashWhat, trashWho, goneIn, trashSummary, expiryDelay, hasVersions, versionWho } from './trash.js';
import { offloadable, bringable, deviceNote, choosable, firstDevice, active, progress, jobTitle, jobNote, leftAlone, jobsToShow } from './offload.js';
import { ordered, sorts } from './sort.js';
import { bindSelection, menuTargets, settle, focusRow } from './select.js';

const $main = document.getElementById('main');
const $shell = document.getElementById('shell');
const $veil = document.getElementById('dropveil');

function readTrash() { try { return JSON.parse(localStorage.getItem('files-trash') || 'null'); } catch { return null; } }
const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* optional */ } },
};

const state = {
  route: { kind: 'dir', path: '' },
  view: new URLSearchParams(location.search).get('view') || store.get('files-view', 'list'),
  sort: store.get('files-sort', 'az'),
  entries: [],
  here: null, // the current folder (files.list "here")
  sel: new Set(),
  query: '',
  status: null,
  conflicts: [],
  error: '',
  ready: false, // the folder's listing has arrived (or came from the local cache)
  selecting: false, // explicit select mode, like iOS "Select"
  sends: { received: [], sent: [] }, // files people sent me, files I sent (the Shared view)
  jobs: [], // files.offload_status: offloads and downloads of this device
  dismissed: new Set(), // finished jobs whose list of files left alone was closed
  trash: readTrash(), // files.trash_list, kept locally so Trash paints at once
};
const phoneQ = matchMedia('(max-width: 760px)');
// The Android app opens files in the system viewer: its WebView cannot show a PDF in a frame.
// Share to another app… exists only there too: the shell hands one file to the system chooser.
const canShareApp = () => typeof window.SolAndroid?.shareFile === 'function';
const opener = window.SolAndroid?.open ? (url, mime, name) => window.SolAndroid.open(url, mime, name) : null;

// ---------- helpers ----------

const join = (d, n) => (d ? d + '/' + n : n);
const parent = (p) => p.slice(0, Math.max(0, p.lastIndexOf('/')));
const trimSlashes = (p) => p.replace(/^\/+|\/+$/g, '');
/** /raw URL of a file; with its blob the URL names one content, so the browser caches it. */
const rawURL = (e, dl) => '/raw?path=' + encodeURIComponent(e.path) + (e.blob ? '&v=' + encodeURIComponent(e.blob) : '') + (dl ? '&download=1' : '');
const fail = (e) => toast(e?.message || String(e), { kind: 'error' });
const isVirtual = (p) => p === 'Shared' || (p.startsWith('Shared/') && p.split('/').length <= 2);
const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');

const clock = (d) => d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
/** Relative, human dates: "Today 9:21", "Yesterday 9:21", "Mon 9:21", then "Nov 3" or "Nov 3, 2025". */
function fmtTime(ms) {
  if (!ms) return '';
  const d = new Date(ms), now = new Date();
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate());
  const diff = Math.round((day(now) - day(d)) / 864e5);
  if (diff === 0) return 'Today ' + clock(d);
  if (diff === 1) return 'Yesterday ' + clock(d);
  if (diff > 1 && diff < 7) return d.toLocaleDateString([], { weekday: 'short' }) + ' ' + clock(d);
  return d.toLocaleDateString([], { month: 'short', day: 'numeric', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' });
}
const kindOf = (e) => (e.type === 'dir' ? 'dir' : viewKind(e.name));
const ICON = { dir: 'folder', image: 'image', audio: 'music', video: 'video', pdf: 'file', text: 'file', file: 'file' };

// ---------- routing and loading ----------

function parseHash() {
  const h = decodeURIComponent(location.hash || '#/');
  if (h.startsWith('#!conflicts')) return { kind: 'conflicts' };
  if (h.startsWith('#!sync')) return { kind: 'sync' };
  if (h.startsWith('#!trash')) return { kind: 'trash' };
  if (h.startsWith('#!search=')) return { kind: 'search', q: h.slice(9) };
  return { kind: 'dir', path: h.replace(/^#\/?/, '').replace(/\/+$/, '') };
}
const hashOf = (p) => '#/' + p.split('/').filter(Boolean).map(encodeURIComponent).join('/');
const go = (p) => { location.hash = hashOf(p); };

let loadSeq = 0;
// The last listing per folder is kept locally so the folder paints at once on the next visit;
// the live answer replaces it a moment later (this is local data, so no skeletons).
const cacheKey = (p) => 'files-cache:' + p;
function readCache(p) { try { return JSON.parse(localStorage.getItem(cacheKey(p)) || 'null'); } catch { return null; } }
function writeCache(p, entries, here) { store.set(cacheKey(p), JSON.stringify({ entries: entries.slice(0, 300), here })); }

async function load() {
  const seq = ++loadSeq;
  const r = state.route = parseHash();
  if (r.kind === 'dir' && state.here?.path !== r.path) {
    const c = readCache(r.path);
    state.entries = c ? ordered(c.entries, state.sort) : [];
    state.here = c ? c.here : null;
    state.error = '';
    state.ready = !!c;
    draw();
  }
  // Trash paints at once from the copy kept in the page; the live list follows.
  if (r.kind === 'trash') { state.entries = []; state.error = ''; draw(); }
  if (r.kind !== 'search') state.query = '';
  try {
    const main = r.kind === 'dir' ? call('files.list', { path: r.path })
      : r.kind === 'search' ? call('files.search', { query: r.q })
        : r.kind === 'trash' ? call('files.trash_list', {}) : null;
    const sends = r.kind === 'dir' && r.path === 'Shared' ? Promise.all([call('files.received', {}), call('files.sent', {})]) : null;
    const [status, c, got, sd] = await Promise.all([call('files.status', {}), call('files.conflicts', {}), main, sends]);
    if (seq !== loadSeq) return;
    if (sd) state.sends = { received: sd[0].received, sent: sd[1].sent };
    state.status = status;
    state.conflicts = c.conflicts;
    if (r.kind === 'dir') {
      state.entries = ordered(got.entries, state.sort);
      state.here = got.here;
      writeCache(r.path, got.entries, got.here);
    } else if (r.kind === 'search') {
      state.query = r.q;
      state.entries = ordered(got.results, state.sort);
      state.here = null;
    } else if (r.kind === 'trash') {
      state.trash = got;
      state.entries = [];
      store.set('files-trash', JSON.stringify({ ...got, items: got.items.slice(0, 200) }));
      armExpiry();
    }
    state.error = '';
    // Keep only selections that still exist.
    const live = new Set(state.entries.map((e) => e.path));
    state.sel = new Set([...state.sel].filter((p) => live.has(p)));
  } catch (e) {
    if (seq !== loadSeq) return;
    if (r.kind === 'dir' && r.path && e.code === 'bad_request' && (await openLink(r.path, seq))) return;
    state.error = e.code === 'not_found' ? 'That folder is not here (any more).' : e.message;
    state.entries = [];
  }
  state.ready = true;
  draw();
  painted();
}
let painted;
const firstPaint = new Promise((r) => { painted = r; });

// A link to a file (#/Photos/dusk.png) shows its folder with the file open in the viewer;
// closing the viewer leaves the folder's address behind.
async function openLink(path, seq) {
  try {
    if ((await call('files.stat', { path })).type !== 'file') return false;
  } catch { return false; }
  if (seq !== loadSeq) return true;
  const dir = parent(path);
  history.replaceState(null, '', hashOf(dir));
  await load();
  preview(path, undefined, { history: false });
  return true;
}

let timer = null;
const soon = () => { clearTimeout(timer); timer = setTimeout(load, 120); };
// Trash changes by itself only when something expires: one timer to that moment, no polling.
let expiryTimer = null;
function armExpiry() {
  clearTimeout(expiryTimer);
  const d = expiryDelay(state.trash);
  if (d !== null) expiryTimer = setTimeout(() => { if (state.route.kind === 'trash') soon(); }, d);
}

// ---------- drawing ----------

// Ancestors only: the current folder is the title. On a phone this is a single "back" link.
function crumbs(path) {
  const parts = path ? path.split('/') : [];
  if (!parts.length) return '';
  let acc = '';
  const anc = [{ name: 'My files', path: '' }];
  for (const p of parts.slice(0, -1)) { acc = join(acc, p); anc.push({ name: p, path: acc }); }
  const last = anc[anc.length - 1];
  return html`<nav class="crumbs" aria-label="Folder path">
    <a class="backlink" href="${hashOf(last.path)}"><sol-icon name="back"></sol-icon>${last.name}</a>
    <span class="trail">${anc.map((a) => html`<a href="${hashOf(a.path)}">${a.name}</a><sol-icon name="chevron"></sol-icon>`)}</span></nav>`;
}

function badges(e) {
  return html`${e.conflict ? html`<span class="badge warn">${e.copy ? 'Conflict copy' : 'Conflict'}</span>` : ''}${e.shared ? html`<span class="badge sun">Shared</span>` : ''}${e.read_only && !e.virtual ? html`<span class="badge">Read only</span>` : ''}${e.type === 'file' && !e.local ? html`<sol-icon class="cloud" name="${e.held_by_name ? 'storage' : 'globe'}" title="${e.held_by_name ? 'On ' + e.held_by_name + ': fetched when opened' : 'Online only: fetched when opened'}" aria-label="${e.held_by_name ? 'On ' + e.held_by_name : 'Online only'}"></sol-icon>` : ''}`;
}

const sizeCell = (e) => (e.type === 'dir' ? (e.items != null ? plural(e.items, 'item') : '') : fmtSize(e.size));
const subLine = (e) => [e.type === 'file' ? fmtTime(e.mtime) : '', sizeCell(e)].filter(Boolean).join(' · ');
const pickBox = (e, sel) => (state.selecting
  ? html`<input type="checkbox" class="pick" data-act="pick" data-path="${e.path}" aria-label="Select ${e.name}" ${raw(sel ? 'checked' : '')} ${raw(e.virtual ? 'disabled' : '')}>` : '');
const glyph = (e, k) => (k === 'image' && e.local && !e.virtual
  ? html`<img class="thumb" loading="lazy" alt="" src="${rawURL(e)}">`
  : html`<sol-icon class="ico ${e.type}" name="${ICON[k]}"></sol-icon>`);

function listRow(e) {
  const sel = state.sel.has(e.path);
  return html`<div data-item class="frow ${sel ? 'sel' : ''}" ${raw(e.type === 'dir' && !state.selecting ? 'data-chevron' : '')} data-path="${e.path}" data-type="${e.type}" aria-selected="${sel ? 'true' : 'false'}" tabindex="-1">
    ${pickBox(e, sel)}
    <span class="glyph">${glyph(e, kindOf(e))}</span>
    <div class="grow name"><div class="line"><span class="title">${e.name}</span>${badges(e)}</div><span class="row-sub">${state.route.kind === 'search' ? parent(e.path) || 'My files' : subLine(e)}</span></div>
    <span class="cell-mtime">${e.type === 'file' ? fmtTime(e.mtime) : ''}</span>
    <span class="cell-size">${sizeCell(e)}</span>
  </div>`;
}

function tile(e) {
  const sel = state.sel.has(e.path);
  return html`<div class="tile ${sel ? 'sel' : ''}" data-item data-path="${e.path}" data-type="${e.type}" role="listitem" aria-selected="${sel ? 'true' : 'false'}" tabindex="-1">
    ${pickBox(e, sel)}
    <span class="art">${glyph(e, kindOf(e))}</span>
    <span class="title">${e.name}</span>
    <small>${e.type === 'dir' ? sizeCell(e) : subLine(e)}</small>
  </div>`;
}

const writable = (es) => !es.some((e) => e.read_only || e.virtual);
/** What can be done with these entries: the one list behind the selection bar and context menus. */
function entryActions(es) {
  const one = es.length === 1 ? es[0] : null;
  const w = writable(es);
  return [
    one && one.type === 'file' && { act: 'download', icon: 'download', label: 'Download' },
    one && one.type === 'file' && !one.virtual && canShareApp() && { act: 'shareapp', icon: 'upload', label: 'Share to another app…' },
    one && w && { act: 'rename', icon: 'edit', label: 'Rename' },
    one && hasVersions(one) && { act: 'versions', icon: 'clock', label: 'Versions' },
    one && one.type === 'dir' && w && !one.path.startsWith('Shared/') && { act: 'share', icon: 'share', label: 'Share folder (stays in sync)…' },
    sendable(es) && { act: 'send', icon: 'send', label: 'Send a copy…' },
    offloadable(es) && { act: 'offload', icon: 'storage', label: 'Offload to a device…' },
    bringable(es) && { act: 'bringback', icon: 'arrow-down', label: 'Keep on this device' },
    w && { act: 'move', icon: 'folder', label: 'Move' },
    !es.some((e) => e.virtual) && { act: 'copy', icon: 'copy', label: 'Copy' },
    w && { act: 'delete', icon: 'trash', label: 'Delete', danger: true },
  ].filter(Boolean);
}

/** The bar shows at most four actions (Move, Copy and Delete first); the rest sit under More. */
function barSplit(es) {
  const all = entryActions(es);
  if (all.length <= 4) return { shown: all, rest: [] };
  const keep = ['move', 'copy', 'delete'];
  return { shown: all.filter((a) => keep.includes(a.act)), rest: all.filter((a) => !keep.includes(a.act)) };
}
let barShown = false; // the bar animates in only when it appears, not on every rerender
// The selection bar: what can be done with the selection, its count and a way to clear it. It
// shows for any selection (Ctrl/Shift clicks, a marquee, the keyboard or touch select mode).
function selBar() {
  const es = selected();
  if (!es.length) return '';
  return html`<div class="selbar ${barShown ? '' : 'enter'}" role="toolbar" aria-label="Selection">
    <span class="selcount" aria-live="polite">${es.length} selected</span>
    ${barSplit(es).shown.map((a) => html`<button type="button" class="${a.danger ? 'danger' : 'ghost'}" data-op="${a.act}"><sol-icon name="${a.icon}"></sol-icon><span>${a.label}</span></button>`)}
    ${barSplit(es).rest.length ? html`<button type="button" class="ghost" data-op="more" aria-haspopup="menu" aria-label="More actions"><sol-icon name="more"></sol-icon><span>More</span></button>` : ''}
    <button type="button" class="ghost icon-btn selclear" data-op="clear" aria-label="Clear selection" title="Clear selection (Esc)"><sol-icon name="close"></sol-icon></button></div>`;
}

const canWriteHere = () => state.route.kind === 'dir' && !isVirtual(state.route.path) && !(state.here && state.here.read_only);

const searchBox = () => html`<input class="search" type="search" id="search" placeholder="Search" aria-label="Search names" value="${state.query}">`;

// The window's toolbar: sync pill, view switch, search, + menu and ... menu.
function drawBar() {
  const phone = phoneQ.matches;
  const r = state.route;
  if (state.selecting) {
    render($shell.actions, html`<button type="button" class="plain" data-bar="done">Done</button>`);
    return;
  }
  const menuBtn = (id, icon, label) => html`<button type="button" class="ghost icon-btn" data-bar="${id}" aria-label="${label}" aria-haspopup="menu"><sol-icon name="${icon}"></sol-icon></button>`;
  const listing = r.kind === 'dir' || r.kind === 'search';
  render($shell.actions, html`
    ${phone ? '' : html`<span class="bar-pill">${syncPill()}</span>
      ${listing ? html`<div class="segmented" role="group" aria-label="View"><button type="button" class="icon-btn" data-bar="list" aria-label="List" aria-pressed="${state.view === 'list'}"><sol-icon name="list"></sol-icon></button><button type="button" class="icon-btn" data-bar="grid" aria-label="Grid" aria-pressed="${state.view === 'grid'}"><sol-icon name="grid"></sol-icon></button></div>` : ''}
      ${searchBox()}`}
    ${canWriteHere() ? menuBtn('add', 'plus', 'Add') : ''}
    ${listing ? menuBtn('more', 'more', 'More') : ''}`);
}

const barMenus = {
  add: (el) => showMenu([
    { label: 'Upload files', icon: 'upload', onSelect: () => actions.upload() },
    { label: 'New folder', icon: 'folder-plus', onSelect: () => actions.mkdir() },
  ], { anchor: el, placement: 'bottom-end' }),
  more(el) {
    const here = state.here;
    const mine = here && state.route.kind === 'dir' && state.route.path && !isVirtual(state.route.path);
    const es = selected();
    showMenu([
      ...(es.length ? [...entryMenu(es, null), { separator: true }] : []),
      !es.length && { label: 'Select', icon: 'check', disabled: !state.entries.some((e) => !e.virtual), onSelect: () => { state.selecting = true; draw(); } },
      { label: 'Select all', icon: 'check', disabled: !state.entries.some((e) => !e.virtual), onSelect: () => { state.selecting = phoneQ.matches || state.selecting; selCtl.selectAll(); } },
      { label: state.view === 'list' ? 'View as grid' : 'View as list', icon: state.view === 'list' ? 'grid' : 'list', onSelect: () => actions.view() },
      mine && { separator: true },
      mine && here.kept && !['Shared', 'Notes', '.sol'].includes(state.route.path.split('/')[0]) &&
        { label: 'Download new files on open', icon: 'globe', onSelect: () => actions.onDemand(here.path) },
      mine && offloadable([here]) && { label: 'Offload to a device…', icon: 'storage', onSelect: () => offloadSheet([here]) },
      mine && bringable([here]) && { label: 'Keep on this device', icon: 'arrow-down', onSelect: () => actions.keep(here.path, true) },
      mine && !here.read_only && !state.route.path.startsWith('Shared/') && { label: 'Share folder (stays in sync)…', icon: 'share', onSelect: () => shareSheet(state.route.path) },
    ].filter(Boolean), { anchor: el, placement: 'bottom-end' });
  },
};

function folderNote() {
  const h = state.here;
  if (!h || !state.route.path || isVirtual(state.route.path)) return '';
  return html`<p class="folder-note">${h.offloaded ? plural(h.offloaded, 'file') + ' offloaded' + (h.kept ? '' : ' · New files download when opened') : h.kept ? 'Kept on this device' : 'New files download when opened'}${h.shared ? ' · Shared' : ''}${h.read_only ? ' · Read only' : ''}</p>`;
}

function sortControl() {
  return html`<label class="sort-order">Sort by
    <select id="files-sort">${sorts.map(([value, label]) => html`<option value="${value}" ${raw(state.sort === value ? 'selected' : '')}>${label}</option>`)}</select>
  </label>`;
}

$main.addEventListener('change', (ev) => {
  if (ev.target.id !== 'files-sort') return;
  state.sort = ev.target.value;
  store.set('files-sort', state.sort);
  state.entries = ordered(state.entries, state.sort);
  draw();
});

function dirView() {
  const r = state.route;
  const sel = state.selecting ? state.sel.size : 0;
  const title = state.selecting ? (sel ? sel + ' selected' : 'Select items') : r.path ? r.path.split('/').pop() : 'My files';
  const empty = r.path === 'Shared'
    ? html`<div slot="empty" class="empty"><sol-icon name="people"></sol-icon><h3>Nothing shared with you yet</h3><p>Folders people share with you show up here.</p></div>`
    : html`<div slot="empty" class="empty"><sol-icon name="folder"></sol-icon><h3>This folder is empty</h3><p>${isVirtual(r.path) ? 'Open one of the folders inside.' : canWriteHere() ? (phoneQ.matches ? 'Tap + to add files.' : 'Drop files here or use + to add some.') : ''}</p></div>`;
  const rows = state.entries.map(state.view === 'list' ? listRow : tile);
  const none = state.ready ? empty : '';
  return html`${state.selecting ? '' : crumbs(r.path)}
    <div class="head"><h1 class="large-title">${title}</h1></div>
    ${phoneQ.matches && !state.selecting ? html`<div class="searchrow">${searchBox()}${phonePill()}</div>` : ''}
    ${sortControl()}
    ${folderNote()}
    ${jobCards()}
    ${r.path === 'Shared' && !state.selecting ? sendsView() : ''}
    ${state.error ? html`<div class="card empty"><sol-icon name="alert"></sol-icon><h3>${state.error}</h3></div>` :
      state.view === 'list'
        ? html`<sol-list class="files" aria-label="Files">${rows}${none}</sol-list>`
        : html`<div class="grid" role="list">${rows}</div>${state.entries.length ? '' : none}`}
    ${selBar()}`;
}

/** Offloads and downloads under way, and what the last ones left where it was. */
function jobCards() {
  return html`${jobsToShow(state.jobs, state.dismissed).map((j) => {
    const left = leftAlone(j);
    return html`<div class="card job" data-job="${j.id}" data-state="${j.state}">
      <div class="job-head"><sol-icon name="${j.kind === 'bring_back' ? 'arrow-down' : 'storage'}"></sol-icon>
        <div class="grow"><div class="title wrap">${jobTitle(j)}</div><small>${jobNote(j, fmtSize)}</small></div>
        ${active(j) ? html`<button type="button" data-act="jobStop" data-id="${j.id}">Stop</button>` : html`<button type="button" class="ghost icon-btn" data-act="jobClose" data-id="${j.id}" aria-label="Close"><sol-icon name="close"></sol-icon></button>`}</div>
      ${active(j) ? html`<progress max="1" value="${progress(j)}" aria-label="Progress"></progress>` : ''}
      ${left.length ? html`<ul class="job-left">${left.slice(0, 5).map((it) => html`<li>${it.path} <small>${it.message}</small></li>`)}${left.length > 5 ? html`<li><small>and ${left.length - 5} more</small></li>` : ''}</ul>` : ''}</div>`;
  })}`;
}

/** Incoming sends waiting for an answer, and a short list of what I sent (top of Shared). */
function sendsView() {
  const inc = pendingIn(state.sends.received);
  const out = recentOut(state.sends.sent);
  if (!inc.length && !out.length) return '';
  return html`${inc.map((r) => html`<div class="card incoming" data-send="${r.send}">
      <div class="incoming-head"><sol-icon name="send"></sol-icon>
        <div class="grow"><div class="title">${r.from_name} sent you ${sendWhat(r.items)}</div>
        <small>${fmtSize(r.bytes)} · ${fmtTime(r.time)}</small></div></div>
      ${r.note ? html`<p class="incoming-note">${r.note}</p>` : ''}
      <ul class="incoming-files">${r.items.slice(0, 5).map((it) => html`<li>${it.name} <small>${fmtSize(it.size)}</small></li>`)}${r.items.length > 5 ? html`<li><small>and ${r.items.length - 5} more</small></li>` : ''}</ul>
      <div class="row-actions"><button type="button" class="primary" data-act="receive" data-send="${r.send}" data-accept="1">Save</button>
        <button type="button" data-act="receive" data-send="${r.send}" data-accept="0">Decline</button></div></div>`)}
    ${out.length ? html`<h2 class="sent-head">Sent</h2>
      <sol-list class="sent">${out.map((o) => html`<div data-item><sol-icon name="send"></sol-icon>
        <div class="grow"><div class="title">${sendWhat(o.items)} to ${o.to_name}</div><small>${fmtTime(o.time)}</small></div>
        <span class="badge ${o.status === 'saved' ? 'ok' : o.status === 'declined' ? 'warn' : ''}">${statusLabel(o.status)}</span></div>`)}</sol-list>` : ''}`;
}

// On a phone the pill only shows when something needs attention; "Up to date" is the norm.
const phonePill = () => (phoneQ.matches && state.status && state.status.state !== 'synced' ? syncPill() : '');

function syncPill() {
  const s = state.status;
  if (!s) return '';
  const label = { synced: 'Up to date', syncing: 'Syncing', offline: 'Waiting for the network' }[s.state] || s.state;
  return html`<a class="pill" href="#!sync" data-state="${s.state}">${label}</a>`;
}

function searchView() {
  const rows = state.entries.map(state.view === 'list' ? listRow : tile);
  const none = html`<div slot="empty" class="empty"><sol-icon name="search"></sol-icon><h3>No match</h3><p>Nothing has a name like that.</p></div>`;
  return html`<div class="head"><h1 class="large-title">Search</h1></div>
    ${phoneQ.matches ? html`<div class="searchrow">${searchBox()}${phonePill()}</div>` : ''}
    ${sortControl()}
    ${state.view === 'list' ? html`<sol-list class="files">${rows}${none}</sol-list>` : html`<div class="grid" role="list">${rows}</div>${state.entries.length ? '' : none}`}
    ${selBar()}`;
}

function conflictsView() {
  const cs = state.conflicts;
  return html`<div class="head"><h1 class="large-title">Conflicts</h1></div>
    <p class="muted">When two of your devices (or you and someone you share with) edit the same file at the same time, both versions are kept. Choose what to keep.</p>
    ${cs.length === 0 ? html`<div class="card empty"><sol-icon name="check"></sol-icon><h3>No conflicts</h3><p>Every file has one version everywhere.</p></div>` :
      cs.map((c) => html`<div class="card conflict"><h3>${c.path}</h3>
        <div class="versions">${c.versions.map((v) => html`<div class="version">
          <span class="badge ${v.winner ? 'ok' : 'warn'}">${v.winner ? 'Has the name' : 'Other version'}</span>
          <div class="grow"><strong>${v.device || 'a device'}</strong> <small class="muted">${fmtTime(v.mtime)} · ${fmtSize(v.size)}</small></div>
          <button type="button" data-act="preview" data-path="${v.winner ? c.path : v.copy_path}" data-size="${v.size}">View</button></div>`)}</div>
        <div class="row-actions">
          <button type="button" class="primary" data-act="resolve" data-keep="this" data-path="${c.path}">Keep this</button>
          <button type="button" data-act="resolve" data-keep="that" data-path="${c.path}">Keep that</button>
          <button type="button" data-act="resolve" data-keep="both" data-path="${c.path}">Keep both</button></div></div>`)}`;
}

function syncView() {
  const s = state.status;
  const head = html`<div class="head"><h1 class="large-title">Sync</h1></div>`;
  if (!s) return head;
  return html`${head}
    <div class="sync-now"><p class="muted">${{ synced: 'Everything is up to date.', syncing: 'Syncing changes…', offline: 'Waiting for the network: changes are kept and sent later.' }[s.state] || ''}</p>
      <button type="button" data-act="syncnow"><sol-icon name="refresh"></sol-icon>Sync now</button></div>
    <h2>Devices</h2>
    <sol-list>${s.devices.map((d) => html`<div class="dev" data-item><sol-icon name="${d.anchor ? 'device' : 'phone'}"></sol-icon>
      <div class="grow"><div class="title">${d.name}${d.self ? ' (this device)' : ''}</div>
      <small>${plural(d.entries || 0, 'change')}${d.last_entry ? ' · last ' + fmtTime(Date.parse(d.last_entry)) : ''}</small></div>
      <span class="badge ${d.online ? 'sun' : ''}">${d.online ? 'Online' : 'Offline'}</span></div>`)}</sol-list>
    <h2 class="gap-above">This device</h2>
    <dl class="kv"><dt>Folder</dt><dd>${s.folder}</dd><dt>Files</dt><dd>${s.files}</dd><dt>Watching</dt><dd>${s.watcher === 'inotify' ? 'live' : 'a full scan every few seconds'}</dd>
    <dt>Waiting to sync</dt><dd>${s.pending}</dd>${s.last_error ? html`<dt>Last problem</dt><dd>${s.last_error}</dd>` : ''}</dl>
    ${s.skipped.length ? html`<h2 class="gap-above">Not synced</h2><p class="muted">These names or changes cannot be synced everywhere:</p>
      <sol-list>${s.skipped.map((k) => html`<div data-item><div class="grow"><div class="title">${k.path}</div><small>${k.reason}</small></div></div>`)}</sol-list>` : ''}`;
}

const trashIcon = (r) => (r.dir ? 'folder' : ICON[viewKind(r.name)] || 'file');

function trashView() {
  const t = state.trash;
  const rows = t ? t.items : [];
  const days = t ? t.days : 30;
  return html`<div class="head"><h1 class="large-title">Trash</h1></div>
    <div class="trash-top"><p class="muted">Deleted files stay here for ${plural(days, 'day')}, the same on all your devices, wherever they were deleted (in Files, or on disk by any program). ${t ? trashSummary(t, fmtSize) : ''}</p>
      ${rows.length ? html`<button type="button" class="danger" data-act="trashEmpty"><sol-icon name="trash"></sol-icon>Empty trash</button>` : ''}</div>
    ${state.error ? html`<div class="card empty"><sol-icon name="alert"></sol-icon><h3>${state.error}</h3></div>` :
      html`<sol-list class="files trash" aria-label="Deleted items">${rows.map((r) => html`<div data-item class="frow trow" data-id="${r.id}">
        <span class="glyph"><sol-icon class="ico ${r.dir ? 'dir' : 'file'}" name="${trashIcon(r)}"></sol-icon></span>
        <div class="grow name"><div class="line"><span class="title">${r.name}</span>${r.dir ? html`<span class="badge">${trashWhat(r)}</span>` : ''}</div>
          <span class="row-sub">${trashWhere(r)} · ${fmtTime(r.deleted_at)} · ${trashWho(r)} · ${fmtSize(r.size)} · ${goneIn(r.expires_at)}</span></div>
        <div class="row-actions"><button type="button" data-act="trashRestore" data-id="${r.id}">Restore</button>
          <button type="button" class="ghost danger" data-act="trashPurge" data-id="${r.id}" aria-label="Delete ${r.name} forever">Delete forever</button></div>
      </div>`)}${state.ready || t ? html`<div slot="empty" class="empty"><sol-icon name="trash"></sol-icon><h3>Trash is empty</h3><p>Deleted files show up here.</p></div>` : ''}</sol-list>`}`;
}

function draw() {
  const r = state.route;
  const cc = document.getElementById('conflict-count');
  cc.hidden = state.conflicts.length === 0;
  cc.textContent = state.conflicts.length;
  $shell.setCurrent(r.kind === 'conflicts' ? 'conflicts' : r.kind === 'sync' ? 'sync' : r.kind === 'trash' ? 'trash' : r.kind === 'dir' && (r.path === 'Shared' || r.path.startsWith('Shared/')) ? 'shared' : 'files');
  const active = document.activeElement;
  const hadSearch = active && active.id === 'search';
  // A rerender (a click, a sync, a selection change) replaces the rows: keep keyboard focus on
  // the same row, and one row in the Tab order.
  const focused = $main.contains(active) ? active.closest?.('[data-item][data-path]')?.dataset.path : null;
  if (!state.entries.length && state.selecting) state.selecting = false;
  drawBar();
  render($main, r.kind === 'conflicts' ? conflictsView() : r.kind === 'sync' ? syncView() : r.kind === 'trash' ? trashView() : r.kind === 'search' ? searchView() : dirView());
  if (active?.id === 'files-sort') document.getElementById('files-sort')?.focus({ preventScroll: true });
  if (hadSearch) { const s = document.getElementById('search'); if (s) { s.focus(); s.setSelectionRange(s.value.length, s.value.length); } }
  barShown = !!$main.querySelector('.selbar');
  $main.classList.toggle('has-selbar', barShown);
  const rows = rowEls();
  if (rows.length) {
    const cur = rows.find((el) => el.dataset.path === (focused ?? selCtl?.anchor)) || rows[0];
    for (const el of rows) el.tabIndex = el === cur ? 0 : -1;
    if (focused && cur.dataset.path === focused) cur.focus({ preventScroll: true });
  }
}

// ---------- dialogs ----------

function dialog(heading, content) {
  const el = document.createElement('sol-dialog');
  el.setAttribute('heading', heading);
  const box = document.createElement('div');
  el.append(box);
  document.body.append(el);
  render(box, content);
  el.addEventListener('close', () => el.remove());
  el.show();
  return { el, box, close: () => el.close() };
}

function ask({ title, label, value = '', ok = 'OK' }) {
  return new Promise((resolve) => {
    let done = false;
    const d = dialog(title, html`<form><label>${label}<input name="v" value="${value}" autocomplete="off" required></label>
      <div class="dlg-actions"><button type="button" data-no>Cancel</button><button class="primary" type="submit">${ok}</button></div></form>`);
    const finish = (v) => { if (!done) { done = true; resolve(v); } d.close(); };
    const form = d.box.querySelector('form');
    const input = form.elements.v;
    input.focus();
    // Select the name without its extension, like a file manager does.
    const dot = value.lastIndexOf('.');
    input.setSelectionRange(0, dot > 0 ? dot : value.length);
    form.addEventListener('submit', (e) => { e.preventDefault(); finish(input.value.trim() || null); });
    d.box.querySelector('[data-no]').addEventListener('click', () => finish(null));
    d.el.addEventListener('close', () => finish(null));
  });
}

function confirmBox({ title, body, ok, danger }) {
  return new Promise((resolve) => {
    let done = false;
    const d = dialog(title, html`<p>${body}</p><div class="dlg-actions"><button type="button" data-no>Cancel</button><button class="${danger ? 'danger primary' : 'primary'}" type="button" data-yes>${ok}</button></div>`);
    const finish = (v) => { if (!done) { done = true; resolve(v); } d.close(); };
    d.box.querySelector('[data-yes]').addEventListener('click', () => finish(true));
    d.box.querySelector('[data-no]').addEventListener('click', () => finish(false));
    d.el.addEventListener('close', () => finish(false));
  });
}

/** A folder chooser for Move and Copy: browse my writable folders, then pick one. */
function pickFolder({ title, ok, start, exclude }) {
  return new Promise((resolve) => {
    let done = false, at = isVirtual(start) || start.startsWith('Shared/') ? '' : start;
    const d = dialog(title, html`<div class="picker"></div>`);
    const box = d.box.querySelector('.picker');
    const finish = (v) => { if (!done) { done = true; resolve(v); } d.close(); };
    const show = async () => {
      let dirs = [], all = [];
      try {
        all = (await call('files.list', { path: at })).entries.filter((e) => e.type === 'dir');
        dirs = all.filter((e) => !e.virtual && !e.read_only && !exclude.some((x) => x === e.path || e.path.startsWith(x + '/')));
      } catch (e) { fail(e); }
      const sug = at ? [] : suggestedFolders(all).filter((s) => !s.exists || dirs.some((d) => d.path === s.path));
      render(box, html`<div class="pick-at">${at ? html`<button type="button" class="ghost icon-btn" data-up aria-label="Up"><sol-icon name="back"></sol-icon></button>` : ''}<strong>${at ? at.split('/').pop() : 'My files'}</strong></div>
        <sol-list class="pick-list">${dirs.map((e) => html`<div data-item data-chevron data-path="${e.path}"><sol-icon class="ico dir" name="folder"></sol-icon><div class="grow">${e.name}</div></div>`)}<div slot="empty" class="muted pick-none">No folders inside</div></sol-list>
        ${sug.length ? html`<div class="pick-sug muted">Suggested: ${sug.map((s) => html`<button type="button" class="plain" data-sug="${s.path}" data-new="${s.exists ? '' : '1'}">${s.name}${s.exists ? '' : ' (new)'}</button>`)}</div>` : ''}
        <div class="dlg-actions"><button type="button" data-no>Cancel</button><button class="primary" type="button" data-yes>${ok}</button></div>`);
    };
    box.addEventListener('click', (e) => {
      if (e.target.closest('[data-no]')) finish(null);
      else if (e.target.closest('[data-yes]')) finish(at);
      else if (e.target.closest('[data-up]')) { at = parent(at); show(); } else if (e.target.closest('[data-sug]')) {
        const b = e.target.closest('[data-sug]');
        (async () => { try { if (b.dataset.new) await call('files.mkdir', { path: b.dataset.sug }); at = b.dataset.sug; show(); } catch (er) { fail(er); } })();
      } else {
        const row = e.target.closest('[data-path]');
        if (row) { at = row.dataset.path; show(); }
      }
    });
    d.el.addEventListener('close', () => finish(null));
    show();
  });
}

async function shareSheet(path) {
  let ppl, shared;
  try { [ppl, shared] = await Promise.all([people(), call('files.shared', {})]); } catch (e) { return fail(e); }
  const current = new Map(); // person id -> mode
  for (const s of shared.by_me) if (s.path === path) for (const p of s.people) current.set(p.id, s.mode);
  const d = dialog('Share ' + path.split('/').pop(), html`
    <p class="muted">Sharing keeps this folder in sync: people you choose see it under Shared and always get your latest version. Can view is read only; Can edit lets their changes come back to you, and if you both change a file at once, both versions are kept. Removing access stops future updates; copies they already kept stay with them. To hand over a one-off copy instead, use Send a copy.</p>
    <p class="has-access" aria-live="polite">${[...current].length ? 'Has access: ' + ppl.filter((p) => current.has(p.id)).map((p) => (p.petname || p.name) + ' (' + (current.get(p.id) === 'write' ? 'can edit' : 'can view') + ')').join(', ') : 'No one has access yet.'}</p>
    ${ppl.length === 0 ? html`<div class="empty"><sol-icon name="people"></sol-icon><h3>No one to share with</h3><p>Pair with someone in Sol first.</p></div>` :
      ppl.map((p) => html`<div class="person"><sol-avatar name="${p.name}" id="${p.id}" ${raw(p.online ? 'online' : '')}></sol-avatar>
        <div class="grow"><div class="title">${p.name}</div><small>${p.petname}</small></div>
        <select data-person="${p.id}" aria-label="Access for ${p.name}">
          ${[['', 'Not shared'], ['read', 'Can view'], ['write', 'Can edit']].map(([v, l]) => html`<option value="${v}" ${raw((current.get(p.id) || '') === v ? 'selected' : '')}>${l}</option>`)}
        </select></div>`)}
    <div class="dlg-actions"><button type="button" data-no>Cancel</button>${ppl.length ? html`<button class="primary" type="button" data-save>Save</button>` : ''}</div>`);
  d.box.querySelector('[data-no]').addEventListener('click', d.close);
  d.box.querySelector('[data-save]')?.addEventListener('click', async () => {
    try {
      for (const sel of d.box.querySelectorAll('select[data-person]')) {
        const id = sel.dataset.person;
        const was = current.get(id) || '';
        if (sel.value === was) continue;
        if (sel.value === '') await call('files.unshare', { path, people: [id] });
        else await call('files.share', { path, people: [id], mode: sel.value });
      }
      toast('Sharing updated');
      d.close();
      soon();
    } catch (e) { fail(e); }
  });
}

/** "Send a copy…": pick a contact, add a note, send these files (a copy goes to their Files). */
async function sendSheet(es) {
  let ppl;
  try { ppl = orderPeople(await people()); } catch (e) { return fail(e); }
  const d = dialog('Send ' + sendWhat(es), html`
    <p class="muted">Send delivers a copy. They are asked first; if they accept, the copy is saved in their Received. It does not stay in sync: later changes you make are not sent. To keep a folder in sync, use Share instead.</p>
    ${ppl.length === 0 ? html`<div class="empty"><sol-icon name="people"></sol-icon><h3>No one to send to</h3><p>Pair with someone in Sol first.</p></div>` : html`
      <div class="people" role="radiogroup" aria-label="Send to">${ppl.map((p) => html`<label class="person peer"><sol-avatar name="${p.name}" id="${p.id}" ${raw(p.online ? 'online' : '')}></sol-avatar>
        <div class="grow"><div class="title wrap">${personLabel(p)}</div><small>${p.online ? 'Online' : 'Offline: they get it when they are back'}</small></div>
        <input type="radio" name="to" value="${p.id}" aria-label="${personLabel(p)}"></label>`)}</div>
      <label class="field">Note (optional)<input type="text" id="send-note" maxlength="500" placeholder="Say what it is"></label>`}
    <div class="dlg-actions"><button type="button" data-no>Cancel</button>${ppl.length ? html`<button class="primary" type="button" data-go disabled>Send</button>` : ''}</div>`);
  const go = d.box.querySelector('[data-go]');
  d.box.querySelector('[data-no]').addEventListener('click', d.close);
  d.box.addEventListener('change', (ev) => { if (ev.target.name === 'to' && go) go.disabled = false; });
  go?.addEventListener('click', async () => {
    const id = d.box.querySelector('input[name=to]:checked')?.value;
    if (!id) return;
    go.disabled = true;
    try {
      const out = await call('files.send', { paths: es.map((e) => e.path), person: id, note: d.box.querySelector('#send-note').value.trim() });
      toast('Sent to ' + out.to_name);
      d.close();
      soon();
    } catch (e) { go.disabled = false; fail(e); }
  });
}

/** "Offload to a device…": pick one of my devices; it confirms its copies before anything goes. */
async function offloadSheet(es) {
  let devices;
  try { ({ devices } = await call('files.offload_devices', {})); } catch (e) { return fail(e); }
  const first = firstDevice(devices);
  const folder = es.length === 1 && es[0].type === 'dir' && es[0].kept !== false ? es[0] : null;
  const d = dialog('Offload ' + (es.length === 1 ? es[0].name : plural(es.length, 'item')), html`
    <p class="muted">Frees space on this device. A file leaves only after the other device has read its own copy back and confirmed it. Nothing is deleted: your files stay in the list and open from there.</p>
    ${devices.length === 0 ? html`<div class="empty"><sol-icon name="device"></sol-icon><h3>No other device</h3><p>Add your server or another computer in Sol first.</p></div>` : html`
      <div class="people" role="radiogroup" aria-label="Offload to">${devices.map((x) => html`<label class="person peer ${choosable(x) ? '' : 'off'}"><sol-icon name="${x.anchor ? 'storage' : 'device'}"></sol-icon>
        <div class="grow"><div class="title wrap">${x.name}${x.anchor ? html` <span class="badge">Anchor</span>` : ''}</div><small>${deviceNote(x, fmtSize)}</small></div>
        <input type="radio" name="to" value="${x.id}" aria-label="${x.name}" ${raw(x.id === first ? 'checked' : '')} ${raw(choosable(x) ? '' : 'disabled')}></label>`)}</div>
      ${folder ? html`<label class="check"><input type="checkbox" id="offload-new"> New files in this folder download only when opened</label>` : ''}`}
    <div class="dlg-actions"><button type="button" data-no>Cancel</button>${devices.length ? html`<button class="primary" type="button" data-go ${raw(first ? '' : 'disabled')}>Offload</button>` : ''}</div>`);
  const go = d.box.querySelector('[data-go]');
  d.box.querySelector('[data-no]').addEventListener('click', d.close);
  d.box.addEventListener('change', (ev) => { if (ev.target.name === 'to' && go) go.disabled = false; });
  go?.addEventListener('click', async () => {
    const id = d.box.querySelector('input[name=to]:checked')?.value;
    if (!id) return;
    go.disabled = true;
    try {
      if (d.box.querySelector('#offload-new')?.checked) await call('files.ondemand', { path: folder.path });
      const j = await call('files.offload', { paths: es.map((e) => e.path), device: id });
      d.close();
      if (!j.files) toast('Nothing to offload: these files are not on this device');
      gotJob(j);
    } catch (e) { go.disabled = false; fail(e); }
  });
}

/** Brings paths back as a job one can follow; folders among them also keep new files from now on. */
async function keepHere(paths, folders) {
  gotJob(await call('files.bring_back', { paths }));
  for (const path of folders) await call('files.keep', { path, keep: true });
}

// Following jobs: files.offload_status answers when something changed, so nothing polls.
const following = new Set();
function gotJob(j) {
  const at = state.jobs.findIndex((x) => x.id === j.id);
  const was = at < 0 ? null : state.jobs[at];
  if (was && was.rev > j.rev) return;
  if (at < 0) state.jobs.unshift(j); else state.jobs[at] = j;
  if (active(j)) { follow(j.id); draw(); return; }
  if ((!was || active(was)) && j.files && j.state === 'done' && !leftAlone(j).length) toast(jobTitle(j));
  soon();
}
async function follow(id) {
  if (following.has(id)) return;
  following.add(id);
  for (let failed = 0; failed < 5;) {
    const j = state.jobs.find((x) => x.id === id);
    if (!j || !active(j)) break;
    try {
      gotJob(await call('files.offload_status', { id, after: j.rev }));
      failed = 0;
    } catch (e) {
      if (e?.code === 'not_found') { state.jobs = state.jobs.filter((x) => x.id !== id); draw(); break; }
      failed++;
      await new Promise((r) => setTimeout(r, 2000 * failed));
    }
  }
  following.delete(id);
}
async function loadJobs() {
  try { for (const j of (await call('files.offload_status', {})).jobs.reverse()) if (active(j)) gotJob(j); } catch { /* an older Files */ }
}

/** A toast with an Undo button (the kit's toast takes text; the button is added here). */
function undoToast(message, undo) {
  const t = toast(message, { ms: 6000 });
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'plain undo';
  b.textContent = 'Undo';
  b.addEventListener('click', async () => { b.disabled = true; t.dataset.leaving = ''; try { await undo(); } catch (e) { fail(e); } soon(); }, { once: true });
  t.append(b);
}

// ---------- the viewer ----------

const viewerActions = [
  { act: 'download', icon: 'download', label: 'Download' },
  { act: 'send', icon: 'send', label: 'Send a copy…', when: (e) => sendable([e]) },
  { act: 'shareapp', icon: 'upload', label: 'Share to another app…', when: (e) => !e.virtual && canShareApp() },
  { act: 'share', icon: 'share', label: 'Share', when: () => canShareFiles() && !canShareApp() },
  { act: 'rename', icon: 'edit', label: 'Rename', when: (e) => writable([e]) },
  { act: 'versions', icon: 'clock', label: 'Versions', when: (e) => hasVersions(e) },
  { act: 'delete', icon: 'trash', label: 'Delete', danger: true, when: (e) => writable([e]) },
];
const canShareFiles = () => { try { return !!navigator.canShare?.({ files: [new File([''], 'x.txt', { type: 'text/plain' })] }); } catch { return false; } };

/** Opens the viewer on one file, moving through the files of the list it was opened from. */
function preview(path, size, more = {}) {
  const files = state.entries.filter((e) => e.type === 'file');
  let i = files.findIndex((e) => e.path === path);
  const list = i >= 0 ? files : [{ path, name: path.split('/').pop(), size: Number(size) || undefined, type: 'file' }];
  if (i < 0) i = 0;
  openViewer(list, i, {
    src: (e) => rawURL(e), download: (e) => rawURL(e, true), opener, actions: viewerActions,
    onAction: (act, e, v) => viewerAct(act, e, v),
    onClose: () => soon(),
    ...more,
  });
}

async function viewerAct(act, e, v) {
  if (act === 'download') return saveFile(e);
  if (act === 'send') return sendSheet([e]);
  if (act === 'shareapp') return shareToApp(e);
  if (act === 'versions') return versionsSheet(e);
  if (act === 'open-failed') return toast('Could not open it here; try Download', { kind: 'error' });
  if (act === 'share') {
    try {
      const response = await fetch(rawURL(e, true), { cache: 'no-store' });
      if (!response.ok) throw new Error('Could not fetch this file. Refresh and try again.');
      const blob = await response.blob();
      await navigator.share({ files: [new File([blob], e.name, { type: blob.type })], title: e.name });
    } catch (err) { if (err.name !== 'AbortError') fail(err); }
    return;
  }
  if (act === 'rename') {
    const name = await ask({ title: 'Rename', label: 'New name', value: e.name, ok: 'Rename' });
    if (!name || name === e.name) return;
    const to = join(parent(e.path), name);
    try { await call('files.move', { from: e.path, to }); v.replace(v.index, { ...e, name, path: to }); } catch (err) { fail(err); }
    return;
  }
  if (act === 'delete') {
    try { await removeFiles([e]); v.remove(v.index); } catch (err) { fail(err); }
  }
}

/**
 * Share to another app… (Android): files.share_app vets the one file (reachable now, even when
 * online only), then the shell fetches just that file and opens the system chooser only when it
 * is ready. The shell reports on window as "sol-share-app" ({state: fetching|ready|error, done,
 * total, message}); a progress toast shows until then. Nothing here writes to Sol.
 */
let sharingApp = false;
async function shareToApp(e) {
  if (sharingApp || !canShareApp()) return;
  sharingApp = true;
  const t = toast('Preparing ' + e.name + '…', { kind: 'info', ms: 600000 });
  let active = true;
  const end = () => { if (!active) return; active = false; sharingApp = false; removeEventListener('sol-share-app', onEvent); clearTimeout(timer); t.dataset.leaving = ''; setTimeout(() => t.remove(), 220); };
  const onEvent = (ev) => {
    const d = ev.detail || {};
    if (d.state === 'fetching') {
      t.textContent = 'Preparing ' + e.name + (d.total > 0 ? ' · ' + Math.min(100, Math.floor((100 * d.done) / d.total)) + '%' : ' · ' + fmtSize(d.done || 0));
    } else if (d.state === 'ready') end();
    else if (d.state === 'error') { end(); toast(d.message || 'Could not share ' + e.name, { kind: 'error', ms: 8000 }); }
  };
  const timer = setTimeout(() => { if (active) { end(); toast('Sharing ' + e.name + ' took too long. Try again.', { kind: 'error', ms: 8000 }); } }, 10 * 60 * 1000);
  try {
    const r = await call('files.share_app', { path: e.path });
    if (!active) return;
    if (e.blob && e.blob !== r.blob) throw new Error('This file changed. Reopen it before sharing.');
    // Until this handoff, bridge events can only belong to a previous request.
    addEventListener('sol-share-app', onEvent);
    if (!window.SolAndroid.shareFile(r.url, r.mime, r.name)) throw new Error('Share to another app is not available here');
  } catch (err) {
    if (!active) return;
    end();
    toast(err?.message || String(err), { kind: 'error', ms: 8000 });
  }
}

function saveFile(e, url = rawURL(e, true)) {
  const a = document.createElement('a');
  a.href = url;
  a.download = e.name;
  document.body.append(a);
  a.click();
  a.remove();
}

/**
 * Runs one call per entry and reports: the results ([{path, error}]) say which failed, so they
 * can stay selected, and the error toast counts them (settle in select.js).
 */
async function eachEntry(es, verb, doVerb, fn) {
  const results = [];
  for (const e of es) {
    try { await fn(e); results.push({ path: e.path, error: null }); } catch (error) { results.push({ path: e.path, error }); }
  }
  const s = settle(results, verb, doVerb);
  if (s.failed) toast(s.message, { kind: 'error', ms: 8000 });
  soon();
  return { results, sel: s.sel, ok: results.length - s.failed };
}

/**
 * Deletes entries into Trash, one call each so one that cannot go (read only, gone meanwhile)
 * does not stop the others; the toast's Undo restores everything that went (folders too).
 */
async function removeFiles(es) {
  const ids = [];
  const out = await eachEntry(es, 'Deleted', 'delete', async (e) => { ids.push(...((await call('files.delete', { paths: [e.path] })).trash || [])); });
  if (!out.ok) { if (es.length === 1) throw out.results[0].error; return out; }
  const gone = es.filter((e) => !out.sel.has(e.path));
  const what = gone.length === 1 ? gone[0].name : plural(gone.length, 'item');
  // Things deleted in a folder someone shares with me go to its owner's Trash, not mine.
  if (ids.length) undoToast('Moved ' + what + ' to Trash', () => call('files.trash_restore', { ids }));
  else toast('Deleted ' + what);
  return out;
}

/** The Versions sheet of one file: earlier contents with Download, Restore and Delete. */
async function versionsSheet(e) {
  const d = dialog('Versions of ' + e.name, html`<div class="versions-box"></div>`);
  const box = d.box.querySelector('.versions-box');
  let list = null;
  const show = () => render(box, html`
    <p class="muted">Earlier contents of this file, kept when an edit, another device or a merge replaced them${state.trash ? ' (' + plural(state.trash.days, 'day') + ', at most ' + state.trash.versions + ')' : ''}.</p>
    ${list && list.current ? html`<div class="vrow current"><sol-icon name="file"></sol-icon><div class="grow"><strong>Current</strong> <small class="muted">${fmtTime(list.current.mtime)} · ${fmtSize(list.current.size)}</small></div></div>` : ''}
    <sol-list class="vlist">${(list ? list.versions : []).map((v) => html`<div data-item class="vrow" data-id="${v.id}">
      <sol-icon name="clock"></sol-icon>
      <div class="grow"><div class="title">${fmtTime(v.mtime)}</div><small class="muted">${versionWho(v)} ${fmtTime(v.replaced_at)} · ${fmtSize(v.size)}</small></div>
      <div class="row-actions"><button type="button" class="ghost icon-btn" data-vact="download" data-blob="${v.blob}" aria-label="Download this version"><sol-icon name="download"></sol-icon></button>
        <button type="button" data-vact="restore" data-id="${v.id}">Restore</button>
        <button type="button" class="ghost danger" data-vact="delete" data-id="${v.id}" aria-label="Delete this version">Delete</button></div></div>`)}
      ${list ? html`<div slot="empty" class="muted pick-none">No earlier versions</div>` : ''}</sol-list>
    <div class="dlg-actions"><button type="button" data-no>Close</button></div>`);
  const refresh = async () => {
    try { list = await call('files.versions', { path: e.path }); } catch (err) { fail(err); list = { versions: [] }; }
    show();
  };
  box.addEventListener('click', async (ev) => {
    if (ev.target.closest('[data-no]')) return d.close();
    const b = ev.target.closest('[data-vact]');
    if (!b) return;
    if (b.dataset.vact === 'download') return saveFile({ name: e.name }, versionURL(e.path, b.dataset.blob));
    b.disabled = true;
    try {
      if (b.dataset.vact === 'restore') {
        await call('files.version_restore', { path: e.path, id: b.dataset.id });
        toast('Version restored');
      } else {
        if (!(await confirmBox({ title: 'Delete version', body: 'Delete this version forever, on all your devices?', ok: 'Delete', danger: true }))) { b.disabled = false; return; }
        await call('files.version_delete', { path: e.path, ids: [b.dataset.id] });
      }
      await refresh();
      soon();
    } catch (err) { b.disabled = false; fail(err); }
  });
  show();
  refresh();
}
const versionURL = (p, blob) => '/raw?path=' + encodeURIComponent(p) + '&blob=' + encodeURIComponent(blob) + '&download=1';

// ---------- actions ----------

async function run(fn) {
  try { await fn(); } catch (e) { fail(e); }
  soon();
}

async function upload(files, base) {
  const dir = base ?? state.route.path;
  if (state.route.kind !== 'dir' || !canWriteHere()) return toast('Open one of your folders to upload', { kind: 'error' });
  if (!files.length) return;
  const t = toast(files.length === 1 ? 'Uploading ' + files[0].name : 'Uploading ' + plural(files.length, 'file'), { kind: 'info', ms: 600000 });
  let ok = 0;
  for (const f of files) {
    try {
      const b = await putBlob(f);
      await call('files.write', { path: join(dir, f.relPath || f.name), blob: b.hash });
      ok++;
      soon();
    } catch (e) { fail(e); }
  }
  t.remove();
  if (ok) toast(ok === 1 ? 'Uploaded ' + (files.length === 1 ? files[0].name : '1 file') : 'Uploaded ' + plural(ok, 'file'));
}

// Dropped folders: walk them with the (widely supported) entry API.
async function collect(dt) {
  const out = [];
  const walk = async (entry, prefix) => {
    if (entry.isFile) {
      const file = await new Promise((ok, no) => entry.file(ok, no));
      file.relPath = prefix + entry.name;
      out.push(file);
    } else if (entry.isDirectory) {
      const rd = entry.createReader();
      for (;;) {
        const batch = await new Promise((ok, no) => rd.readEntries(ok, no));
        if (!batch.length) break;
        for (const c of batch) await walk(c, prefix + entry.name + '/');
      }
    }
  };
  const items = [...(dt.items || [])].map((i) => i.webkitGetAsEntry?.()).filter(Boolean);
  if (items.length) for (const e of items) await walk(e, '');
  else out.push(...dt.files);
  return out;
}

const selected = () => state.entries.filter((e) => state.sel.has(e.path));
const entryOf = (p) => state.entries.find((x) => x.path === p);
const orderPaths = () => state.entries.filter((e) => !e.virtual).map((e) => e.path);
const nameOrCount = (es) => (es.length === 1 ? `"${es[0].name}"` : plural(es.length, 'item'));

/**
 * The operations behind entryActions, each on an explicit list of entries (the selection, or the
 * one row a context menu was opened on). Each returns the paths that should stay selected (the
 * ones that failed; empty when all worked), or undefined when nothing was done (cancelled).
 */
const ops = {
  download(es) { saveFile(es[0]); return new Set(); },
  shareapp(es) { if (es[0].type === 'file') shareToApp(es[0]); return undefined; },
  async rename([e]) {
    const name = await ask({ title: 'Rename', label: 'New name', value: e.name, ok: 'Rename' });
    if (!name || name === e.name) return undefined;
    return (await eachEntry([e], 'Renamed', 'rename', () => call('files.move', { from: e.path, to: join(parent(e.path), name) }))).sel;
  },
  versions([e]) { if (hasVersions(e)) versionsSheet(e); return undefined; },
  share([e]) { shareSheet(e.path); return undefined; },
  send(es) { if (sendable(es)) sendSheet(es); return undefined; },
  offload(es) { if (offloadable(es)) offloadSheet(es); return undefined; },
  async bringback(es) {
    await keepHere(es.map((e) => e.path), es.filter((e) => e.type === 'dir' && e.kept === false).map((e) => e.path));
    return new Set();
  },
  async move(es) {
    const dest = await pickFolder({ title: 'Move ' + (es.length === 1 ? es[0].name : plural(es.length, 'item')), ok: 'Move here', start: state.route.kind === 'dir' ? state.route.path : '', exclude: es.filter((e) => e.type === 'dir').map((e) => e.path) });
    if (dest === null) return undefined;
    const out = await eachEntry(es, 'Moved', 'move', async (e) => { if (parent(e.path) !== dest) await call('files.move', { from: e.path, to: join(dest, e.name) }); });
    if (out.ok) toast((out.ok === es.length ? 'Moved' : 'Moved ' + out.ok + ' of ' + es.length) + ' to ' + (dest || 'My files'));
    return out.sel;
  },
  async copy(es) {
    const dest = await pickFolder({ title: 'Copy ' + (es.length === 1 ? es[0].name : plural(es.length, 'item')), ok: 'Copy here', start: state.route.kind === 'dir' ? state.route.path : '', exclude: es.filter((e) => e.type === 'dir').map((e) => e.path) });
    if (dest === null) return undefined;
    const out = await eachEntry(es, 'Copied', 'copy', (e) => call('files.copy', { from: e.path, to: join(dest, parent(e.path) === trimSlashes(dest) ? 'Copy of ' + e.name : e.name) }));
    if (out.ok) toast((out.ok === es.length ? 'Copied ' + nameOrCount(es) : 'Copied ' + out.ok + ' of ' + es.length) + ' to ' + (dest || 'My files'));
    return out.sel;
  },
  async delete(es) {
    if (es.some((e) => e.type === 'dir')) {
      const what = es.length === 1 ? `the folder "${es[0].name}" and everything in it` : plural(es.length, 'item') + ', folders with everything in them';
      if (!(await confirmBox({ title: 'Delete', body: `Delete ${what} from all your devices? It stays in Trash for a while.`, ok: 'Delete', danger: true }))) return undefined;
    }
    try { return (await removeFiles(es)).sel; } catch (e) { fail(e); return new Set(es.map((x) => x.path)); }
  },
};

/**
 * Runs an operation on entries. When they are the selection, the selection becomes what failed
 * (select mode ends when everything worked); a context menu on a row outside the selection acts
 * on that row only and leaves the selection alone.
 */
async function runOp(act, es) {
  if (!es.length || !ops[act]) return;
  const onSel = es.every((e) => state.sel.has(e.path)) && es.length === state.sel.size;
  let keep;
  try { keep = await ops[act](es); } catch (e) { fail(e); soon(); return; }
  if (keep === undefined || !onSel) return;
  state.sel = keep;
  if (!keep.size) state.selecting = false;
  draw();
}

/** Context, overflow and long-press menu items for entries (one list for all of them). */
function entryMenu(es, row) {
  const one = es.length === 1 ? es[0] : null;
  const items = [];
  if (one) items.push({ label: one.type === 'dir' ? 'Open' : 'Preview', icon: one.type === 'dir' ? 'folder' : 'eye', onSelect: () => actions.open(one.path, row) });
  if (one?.virtual) return items;
  if (one && items.length) items.push({ separator: true });
  for (const a of entryActions(es)) items.push({ label: a.label, icon: a.icon, danger: a.danger, onSelect: () => runOp(a.act, es) });
  items.push({ separator: true });
  if (!state.selecting) items.push({ label: 'Select', icon: 'check', onSelect: () => { state.selecting = true; state.sel = new Set([...state.sel, ...es.map((e) => e.path)]); draw(); } });
  if (state.sel.size) items.push({ label: 'Clear selection', icon: 'close', onSelect: () => actions.clear() });
  return items;
}

// Marks the rows a menu acts on while it is open (outside the selection, so it is clear that
// only that row is meant); the mark goes when the menu closes.
function markTargets(paths) {
  for (const el of document.querySelectorAll('[data-item].ctx')) el.classList.remove('ctx');
  for (const p of paths) $main.querySelector(`[data-item][data-path="${CSS.escape(p)}"]`)?.classList.add('ctx');
  requestAnimationFrame(() => {
    const menu = document.querySelector('body > .menu');
    if (!menu) { markTargets([]); return; }
    const mo = new MutationObserver(() => { if (!menu.isConnected) { mo.disconnect(); for (const el of document.querySelectorAll('[data-item].ctx')) el.classList.remove('ctx'); } });
    mo.observe(document.body, { childList: true });
  });
}

/** The menu for a row: the selection when the row is in it, else the row alone. */
function rowMenu(row) {
  const e = entryOf(row.dataset.path);
  if (!e) return [];
  const es = menuTargets(state.sel, e.path, orderPaths()).map(entryOf).filter(Boolean);
  row.focus({ preventScroll: true }); // the menu gives focus back here when it closes
  if (!state.sel.has(e.path)) markTargets([e.path]);
  return entryMenu(es, row);
}

const actions = {
  open(p, el) {
    const type = entryOf(p)?.type ?? el?.closest('[data-type]')?.dataset.type;
    if (type === 'dir') { state.sel.clear(); go(p); } else preview(p);
  },
  pick(p, el) { if (el.checked) state.sel.add(p); else state.sel.delete(p); draw(); },
  clear() { state.sel.clear(); state.selecting = false; draw(); },
  upload() { document.getElementById('picker').click(); },
  view() { state.view = state.view === 'list' ? 'grid' : 'list'; store.set('files-view', state.view); draw(); },
  async mkdir() {
    const name = await ask({ title: 'New folder', label: 'Name', ok: 'Create' });
    if (name) await run(() => call('files.mkdir', { path: join(state.route.path, name) }));
  },
  async receive(p, el) {
    el.disabled = true;
    try {
      const accept = el.dataset.accept === '1';
      const r = await call('files.receive', { send: el.dataset.send, accept });
      toast(accept ? 'Saved to ' + r.saved_to : 'Declined');
    } catch (e) { el.disabled = false; fail(e); }
    soon();
  },
  async onDemand(path) {
    await run(async () => {
      await call('files.ondemand', { path });
      toast('Existing copies stay here. New files download when opened.');
    });
  },
  // Everything in the folder, now and later: the offloaded files as a job one can follow, then
  // the folder's own setting.
  async keep(path) {
    await run(() => keepHere([path], state.here?.path === path && !state.here.kept ? [path] : []));
  },
  async jobStop(p, el) {
    el.disabled = true;
    await run(async () => {
      await call('files.offload_cancel', { id: el.dataset.id });
      gotJob(await call('files.offload_status', { id: el.dataset.id }));
    });
  },
  jobClose(p, el) { state.dismissed.add(el.dataset.id); draw(); },
  async resolve(p, el) { await run(async () => { await call('files.resolve', { path: p, keep: el.dataset.keep }); toast('Conflict settled'); }); },
  async syncnow(p, el) {
    el.disabled = true;
    try { state.status = await call('files.sync', {}); toast('Synced'); } catch (e) { fail(e); }
    el.disabled = false;
    soon();
  },
  preview(p, el) { preview(p, el.dataset.size); },
  async trashRestore(p, el) {
    el.disabled = true;
    try {
      const r = await call('files.trash_restore', { ids: [el.dataset.id] });
      const moved = r.restored.find((x) => x.from !== x.to);
      toast(moved ? 'Restored as ' + moved.to : 'Restored');
    } catch (e) { el.disabled = false; fail(e); }
    soon();
  },
  async trashPurge(p, el) {
    const row = state.trash?.items.find((r) => r.id === el.dataset.id);
    if (!(await confirmBox({ title: 'Delete forever', body: `Delete "${row ? row.name : 'this'}" forever, on all your devices? It cannot be restored.`, ok: 'Delete forever', danger: true }))) return;
    await run(() => call('files.trash_purge', { ids: [el.dataset.id] }));
  },
  async trashEmpty() {
    const n = state.trash?.count || 0;
    if (!(await confirmBox({ title: 'Empty trash', body: `Delete ${plural(n, 'item')} forever, on all your devices? They cannot be restored.`, ok: 'Empty trash', danger: true }))) return;
    await run(() => call('files.trash_empty', {}));
  },
};

const rowOf = (ev) => ev.target.closest('[data-item][data-path]');
const listing = () => state.route.kind === 'dir' || state.route.kind === 'search';
const rowEls = () => (listing() ? [...$main.querySelectorAll('.files > [data-item][data-path], .grid > [data-item][data-path]')] : []);
// Selection by pointer and keyboard (select.js): Ctrl/Cmd toggles, Shift ranges, a drag on empty
// space draws a marquee, arrows move, Shift+arrows extend, Space toggles, Ctrl+A selects all,
// Shift+F10 or the menu key opens the row's menu.
const selCtl = bindSelection($main, {
  items: rowEls,
  selectable: (el) => !entryOf(el.dataset.path)?.virtual,
  get: () => state.sel,
  set: (next) => { state.sel = next; draw(); },
  blank: (t) => listing() && !state.error && (t === $main || t.matches('sol-list.files, .grid, .head, .searchrow')),
  scroller: () => $main,
  selecting: () => state.selecting,
  menu: (row) => { const items = rowMenu(row); if (items.length) showMenu(items, { anchor: row, placement: 'bottom' }); },
  open: (row) => actions.open(row.dataset.path, row),
});
$main.addEventListener('click', (ev) => {
  const t = ev.target.closest('[data-act]');
  if (t && actions[t.dataset.act]) {
    if (t.dataset.act === 'pick') { actions.pick(t.dataset.path, t); return; }
    ev.preventDefault();
    actions[t.dataset.act](t.dataset.path, t);
    return;
  }
  const op = ev.target.closest('.selbar [data-op]');
  if (op) {
    const es = selected();
    if (op.dataset.op === 'clear') actions.clear();
    else if (op.dataset.op === 'more') showMenu(barSplit(es).rest.map((a) => ({ label: a.label, icon: a.icon, onSelect: () => runOp(a.act, es) })), { anchor: op, placement: 'top-end' });
    else runOp(op.dataset.op, es);
    return;
  }
  if (ev.target.closest('a, button, input, select, label')) return;
  const row = rowOf(ev);
  if (!row || !entryOf(row.dataset.path)) return;
  if (selCtl.click(ev, row)) return;
  actions.open(row.dataset.path, row);
});
$shell.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-bar]');
  if (!b) return;
  const id = b.dataset.bar;
  if (id === 'done') actions.clear();
  else if (id === 'list' || id === 'grid') { if (state.view !== id) actions.view(); }
  else barMenus[id]?.(b);
});
// Right-click (desktop) or long-press (touch) on a row: the same items as the selection bar,
// the overflow button and the keyboard menu (entryMenu).
contextMenu($main, (ev) => {
  const row = rowOf(ev);
  return row ? rowMenu(row) : [];
});
document.getElementById('picker').addEventListener('change', (ev) => { upload([...ev.target.files]); ev.target.value = ''; });
let searchTimer = null;
const searchInput = (input) => {
  const q = input.value.trim();
  state.query = input.value;
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { location.hash = q ? '#!search=' + encodeURIComponent(q) : '#/'; }, 250);
};
$shell.addEventListener('input', (ev) => { if (ev.target.id === 'search') searchInput(ev.target); });
document.addEventListener('keydown', (ev) => {
  if (ev.defaultPrevented || openViewerNow() || document.querySelector('sol-dialog dialog[open]')) return;
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '');
  if (ev.key === 'Escape' && (state.selecting || state.sel.size) && !document.querySelector('.menu')) { ev.preventDefault(); actions.clear(); }
  if (typing || !listing()) return;
  if ((ev.key === 'Delete' || (ev.key === 'Backspace' && ev.metaKey)) && state.sel.size) { ev.preventDefault(); runOp('delete', selected()); }
  if (ev.key === 'F2' && state.sel.size === 1 && writable(selected())) { ev.preventDefault(); runOp('rename', selected()); }
  if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'a' && !$main.contains(document.activeElement)) { ev.preventDefault(); selCtl.selectAll(); }
});

// Drag and drop upload.
let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
document.addEventListener('dragenter', (e) => { if (hasFiles(e) && canWriteHere()) { dragDepth++; $veil.hidden = false; e.preventDefault(); } });
document.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
document.addEventListener('dragleave', () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) $veil.hidden = true; });
document.addEventListener('drop', async (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $veil.hidden = true;
  try { upload(await collect(e.dataTransfer)); } catch (err) { fail(err); }
});

phoneQ.addEventListener('change', draw);
window.addEventListener('hashchange', () => { state.sel.clear(); state.selecting = false; openViewerNow()?.teardown(); load(); });
events({ people: true }, soon, () => { state.status = state.status && { ...state.status, state: 'offline' }; draw(); });
// Hold the page's load event for the first complete answer (capped), so the first paint is the
// real list. A live event may start a newer load meanwhile; whichever finishes first counts.
load();
loadJobs();
await Promise.race([firstPaint, new Promise((r) => setTimeout(r, 3000))]);
