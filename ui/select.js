// Selection in the Files list and grid: the pure rules (click, range, marquee hits, edge scroll,
// keyboard steps, partial failures) and one binder that turns pointer and key events on a
// container of [data-item][data-path] rows into a new selection. Selection is local UI state:
// the binder never calls actions, it hands the app a new Set through set().

/** The paths from a to b in display order, both included (a alone when either is unknown). */
export function rangeOf(order, a, b) {
  const i = order.indexOf(a), j = order.indexOf(b);
  if (i < 0 || j < 0) return j >= 0 ? [b] : i >= 0 ? [a] : [];
  return order.slice(Math.min(i, j), Math.max(i, j) + 1);
}

/**
 * The selection after a click on path: plain replaces it, toggle (Ctrl/Cmd, or a tap in select
 * mode) flips one row, range (Shift) selects from the anchor to path, adding to the selection
 * when toggle is held too. The anchor moves on plain and toggle clicks, not on range clicks.
 */
export function clickSelect(sel, order, path, anchor, { toggle = false, range = false } = {}) {
  if (range) {
    const base = toggle ? new Set(sel) : new Set();
    const from = anchor && order.includes(anchor) ? anchor : path;
    for (const p of rangeOf(order, from, path)) base.add(p);
    return { sel: base, anchor: from };
  }
  if (toggle) {
    const next = new Set(sel);
    if (next.has(path)) next.delete(path); else next.add(path);
    return { sel: next, anchor: path };
  }
  return { sel: new Set([path]), anchor: path };
}

/**
 * What a context menu on path acts on: the whole selection, in display order, when path is in
 * it; otherwise only path (the selection is left alone).
 */
export function menuTargets(sel, path, order = [...sel]) {
  if (!sel.has(path)) return [path];
  const inOrder = order.filter((p) => sel.has(p));
  for (const p of sel) if (!inOrder.includes(p)) inOrder.push(p);
  return inOrder;
}

/** A rectangle {left, top, right, bottom} spanning two points. */
export const boxOf = (x0, y0, x1, y1) => ({ left: Math.min(x0, x1), top: Math.min(y0, y1), right: Math.max(x0, x1), bottom: Math.max(y0, y1) });
const meets = (a, b) => a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

/** The paths of the rows ([{path, rect}]) the marquee box touches. */
export const marqueeHits = (rows, box) => rows.filter((r) => meets(r.rect, box)).map((r) => r.path);

/**
 * How far to scroll per frame while a marquee drag is at y inside a scroller spanning top..bottom:
 * zero away from the edges, growing to max at (and past) an edge, negative at the top.
 */
export function edgeSpeed(y, top, bottom, zone = 48, max = 24) {
  if (y < top + zone) return -Math.ceil(max * Math.min(1, (top + zone - y) / zone));
  if (y > bottom - zone) return Math.ceil(max * Math.min(1, (y - (bottom - zone)) / zone));
  return 0;
}

/**
 * The row an arrow key moves to from row i, by geometry so it works for the list and the grid:
 * Up/Down go to the nearest row above or below in the same column, Left/Right to the previous or
 * next row in order, Home/End to the ends. Returns i when there is nowhere to go.
 */
export function stepTo(rects, i, key) {
  const n = rects.length;
  if (!n) return -1;
  if (i < 0) return key === 'End' || key === 'ArrowUp' ? n - 1 : 0;
  if (key === 'Home') return 0;
  if (key === 'End') return n - 1;
  if (key === 'ArrowLeft') return Math.max(0, i - 1);
  if (key === 'ArrowRight') return Math.min(n - 1, i + 1);
  const dir = key === 'ArrowDown' ? 1 : key === 'ArrowUp' ? -1 : 0;
  if (!dir) return i;
  const me = rects[i], cx = (me.left + me.right) / 2;
  let best = i, bestRow = Infinity, bestDx = Infinity;
  for (let j = 0; j < n; j++) {
    const r = rects[j];
    const dy = dir > 0 ? r.top - me.top : me.top - r.top;
    if (dy <= 1) continue;
    const dx = Math.abs((r.left + r.right) / 2 - cx);
    if (dy < bestRow - 1 || (Math.abs(dy - bestRow) <= 1 && dx < bestDx)) { best = j; bestRow = dy; bestDx = dx; }
  }
  return best;
}

/**
 * After an action on several items: the ones that failed stay selected, and the message says how
 * many worked and why the others did not. results is [{path, error}] (error null when it worked);
 * verb is the past tense for the count ("Moved"), doVerb the plain one ("move").
 */
export function settle(results, verb, doVerb = verb.toLowerCase()) {
  const failed = results.filter((r) => r.error);
  const ok = results.length - failed.length;
  if (!failed.length) return { sel: new Set(), failed: 0, message: '' };
  const why = failed[0].error?.message || String(failed[0].error);
  const n = (k) => k + ' item' + (k === 1 ? '' : 's');
  const message = ok
    ? `${verb} ${ok} of ${results.length}; ${n(failed.length)} failed (still selected): ${why}`
    : `Could not ${doVerb} ${failed.length === 1 ? 'it' : n(failed.length)}: ${why}`;
  return { sel: new Set(failed.map((r) => r.path)), failed: failed.length, message };
}

const INTERACTIVE = 'a, button, input, select, textarea, label, summary, [contenteditable], sol-dialog, .menu, .selbar';

/**
 * Binds selection to root. opts:
 *  - items(): the row elements in display order ([data-item][data-path])
 *  - selectable(el): whether a row can be selected (virtual folders cannot)
 *  - get(): the current Set of paths; set(next): show a new selection
 *  - blank(target): whether a press on target is on empty space (marquee and click-to-clear)
 *  - scroller(): the element that scrolls the rows
 *  - selecting(): touch select mode is on (a tap toggles)
 *  - menu(row): open the row's context menu from the keyboard
 *  - open(row): open a row (Enter)
 * Returns {click(ev, row) → handled, anchor, destroy()}. Listeners are added once, on root and
 * window, so rerendering the rows never doubles them.
 */
export function bindSelection(root, opts) {
  const ctl = { anchor: null };
  const order = () => opts.items().filter(opts.selectable).map((el) => el.dataset.path);
  const set = (next) => { opts.set(next); };

  ctl.click = (ev, row) => {
    const toggle = ev.ctrlKey || ev.metaKey || opts.selecting(), range = ev.shiftKey;
    if (!toggle && !range) { ctl.anchor = row.dataset.path; return false; }
    if (!opts.selectable(row)) return true;
    const r = clickSelect(opts.get(), order(), row.dataset.path, ctl.anchor, { toggle, range });
    ctl.anchor = r.anchor;
    set(r.sel);
    return true;
  };

  // ---- marquee ----
  let drag = null, swallow = false;
  const isBlank = (t) => !t.closest('[data-item]') && !t.closest(INTERACTIVE) && opts.blank(t);
  const down = (ev) => {
    if (ev.button !== 0 || ev.pointerType === 'touch' || !isBlank(ev.target)) return;
    const sc = opts.scroller();
    drag = { x0: ev.clientX, y0: ev.clientY, top0: sc.scrollTop, x: ev.clientX, y: ev.clientY, on: false, id: ev.pointerId,
      base: ev.shiftKey || ev.ctrlKey || ev.metaKey ? new Set(opts.get()) : new Set(), last: '', raf: 0, node: null };
  };
  const update = () => {
    const sc = opts.scroller();
    const shift = sc.scrollTop - drag.top0;
    const box = boxOf(drag.x0, drag.y0 - shift, drag.x, drag.y);
    const n = drag.node.style;
    n.left = box.left + 'px'; n.top = box.top + 'px'; n.width = box.right - box.left + 'px'; n.height = box.bottom - box.top + 'px';
    const rows = opts.items().filter(opts.selectable).map((el) => ({ path: el.dataset.path, rect: el.getBoundingClientRect() }));
    const next = new Set(drag.base);
    for (const p of marqueeHits(rows, box)) next.add(p);
    const key = [...next].sort().join('\n');
    if (key !== drag.last) { drag.last = key; set(next); }
  };
  const tick = () => {
    if (!drag?.on) return;
    const sc = opts.scroller(), r = sc.getBoundingClientRect();
    const v = edgeSpeed(drag.y, Math.max(r.top, 0), Math.min(r.bottom, innerHeight));
    if (v) {
      const before = sc.scrollTop;
      sc.scrollTop = before + v;
      if (sc.scrollTop !== before) update();
    }
    drag.raf = requestAnimationFrame(tick);
  };
  const move = (ev) => {
    if (!drag || ev.pointerId !== drag.id) return;
    drag.x = ev.clientX; drag.y = ev.clientY;
    if (!drag.on) {
      if (Math.hypot(drag.x - drag.x0, drag.y - drag.y0) < 5) return;
      drag.on = true;
      getSelection()?.removeAllRanges();
      document.documentElement.classList.add('marqueeing');
      drag.node = document.createElement('div');
      drag.node.className = 'marquee';
      drag.node.setAttribute('aria-hidden', 'true');
      document.body.append(drag.node);
      drag.raf = requestAnimationFrame(tick);
    }
    ev.preventDefault();
    update();
  };
  const up = (ev) => {
    if (!drag || (ev.pointerId !== undefined && ev.pointerId !== drag.id)) return;
    const was = drag;
    drag = null;
    if (!was.on) return;
    cancelAnimationFrame(was.raf);
    was.node.remove();
    document.documentElement.classList.remove('marqueeing');
    swallow = true; // the click that ends a drag is not a click on the blank space
    setTimeout(() => { swallow = false; }, 0);
    const ps = order().filter((p) => opts.get().has(p));
    if (ps.length) ctl.anchor = ps[0];
  };
  const blankClick = (ev) => {
    if (swallow) { swallow = false; ev.stopPropagation(); ev.preventDefault(); return; }
    if (ev.button === 0 && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && isBlank(ev.target) && opts.get().size && !opts.selecting()) set(new Set());
  };

  // ---- keyboard ----
  const key = (ev) => {
    if (ev.defaultPrevented || ev.altKey) return;
    const row = ev.target.closest?.('[data-item][data-path]');
    const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName) || ev.target.isContentEditable;
    if (typing) return;
    const els = opts.items();
    if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === 'a') {
      ev.preventDefault();
      ctl.selectAll();
      return;
    }
    if (!row) return;
    if (ev.key === 'ContextMenu' || (ev.shiftKey && ev.key === 'F10')) { ev.preventDefault(); opts.menu(row); return; }
    if (ev.key === ' ' && !ev.ctrlKey && !ev.metaKey) {
      ev.preventDefault();
      ev.stopPropagation(); // the kit's list would click (open) the row on Space
      if (!opts.selectable(row)) return;
      const r = clickSelect(opts.get(), order(), row.dataset.path, ctl.anchor, { toggle: !ev.shiftKey, range: ev.shiftKey });
      ctl.anchor = r.anchor;
      set(r.sel);
      return;
    }
    if (ev.key === 'Enter') { ev.preventDefault(); ev.stopPropagation(); opts.open(row); return; }
    if (!/^(Arrow(Up|Down|Left|Right)|Home|End)$/.test(ev.key)) return;
    const i = els.indexOf(row);
    const j = stepTo(els.map((el) => el.getBoundingClientRect()), i, ev.key);
    ev.preventDefault();
    ev.stopPropagation();
    if (j < 0 || j === i) return;
    const to = els[j];
    if (ev.shiftKey) {
      if (!ctl.anchor) ctl.anchor = row.dataset.path;
      set(clickSelect(opts.get(), order(), to.dataset.path, ctl.anchor, { range: true }).sel);
    } else ctl.anchor = to.dataset.path;
    focusRow(opts.items, to.dataset.path);
  };

  ctl.selectAll = () => set(new Set(order()));

  root.addEventListener('pointerdown', down);
  addEventListener('pointermove', move, { passive: false });
  addEventListener('pointerup', up);
  addEventListener('pointercancel', up);
  root.addEventListener('click', blankClick, true);
  root.addEventListener('keydown', key, true);
  ctl.destroy = () => {
    root.removeEventListener('pointerdown', down);
    removeEventListener('pointermove', move);
    removeEventListener('pointerup', up);
    removeEventListener('pointercancel', up);
    root.removeEventListener('click', blankClick, true);
    root.removeEventListener('keydown', key, true);
  };
  return ctl;
}

/** Focuses the row for path (after a rerender the element may be new), roving its tabindex. */
export function focusRow(items, path) {
  const els = items();
  const el = els.find((e) => e.dataset.path === path);
  if (!el) return null;
  for (const e of els) e.tabIndex = e === el ? 0 : -1;
  el.focus({ preventScroll: false });
  el.scrollIntoView?.({ block: 'nearest' });
  return el;
}
