// Pure rules of "Offload to a device" for the Files UI: which entries can be offloaded or
// brought back, and how devices and jobs are described. No DOM and no calls, so they are tested
// in a browser page (test/offload.test.js) without a daemon.

const plural = (n, w) => n + ' ' + w + (n === 1 ? '' : 's');

/** Folders the app keeps on this device whatever is chosen (see androidKept in the app). */
const FIXED = ['Shared', 'Notes', '.sol', '.solignore'];
const mine = (e) => !e.virtual && !e.copy && !FIXED.includes(String(e.path).split('/')[0]);

/** Whether these entries can be offloaded: my own, and with something on this device. */
export function offloadable(es) {
  return es.length > 0 && es.every(mine) && es.some((e) => (e.type === 'dir' ? e.items !== 0 : e.local));
}

/** Whether these entries have something to bring back to this device. */
export function bringable(es) {
  return es.length > 0 && es.every(mine) && es.some((e) => (e.type === 'dir' ? e.offloaded > 0 || e.kept === false : !e.local));
}

/** The words under a device in the picker. */
export function deviceNote(d, fmtSize) {
  if (!d.ok) return d.reason === 'offline' ? 'Not connected: starts when it is back' : cap(d.message || 'Cannot keep files');
  return ['Connected', d.free ? fmtSize(d.free) + ' free' : ''].filter(Boolean).join(' · ');
}

/** Whether a device can be chosen: one that is away can (the job waits), one that refuses not. */
export const choosable = (d) => d.ok || d.reason === 'offline';

/** The device chosen at first: my anchor if it can take files, else the first that can, else one that is away. */
export function firstDevice(ds) {
  return (ds.find((d) => d.ok && d.anchor) || ds.find((d) => d.ok) || ds.find(choosable) || null)?.id ?? null;
}

const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

export const active = (j) => j.state === 'running' || j.state === 'paused';

/** How far a job is, 0 to 1: finished files, plus the part of those under way. */
export function progress(j) {
  if (!j.files) return 1;
  let have = j.done_bytes;
  for (const it of j.items || []) if (it.state === 'copying' || it.state === 'checking') have += ((it.have || 0) + (it.state === 'checking' ? it.size : 0)) / 2;
  const part = j.bytes ? have / j.bytes : (j.done + j.kept) / j.files;
  return Math.min(1, Math.max(0, part));
}

/** The title of a job's card. */
export function jobTitle(j) {
  const back = j.kind === 'bring_back';
  if (active(j)) return back ? `Downloading ${plural(j.files, 'file')}` : `Offloading ${plural(j.files, 'file')} to ${j.device_name}`;
  if (j.state === 'cancelled') return 'Stopped';
  if (!j.kept) return back ? `${plural(j.done, 'file')} back on this device` : `${plural(j.done, 'file')} offloaded to ${j.device_name}`;
  return back ? `${plural(j.kept, 'file')} could not be downloaded` : `${plural(j.kept, 'file')} stayed on this device`;
}

/** The line under it. */
export function jobNote(j, fmtSize) {
  if (j.state === 'paused') return cap(j.message || 'Waiting');
  const n = `${j.done} of ${j.files} done`;
  if (active(j)) {
    const doing = (j.items || []).some((it) => it.state === 'checking') ? 'checking the copy' : (j.items || []).some((it) => it.state === 'copying') ? 'copying' : '';
    return [n, doing].filter(Boolean).join(', ');
  }
  return [n, j.freed ? fmtSize(j.freed) + ' freed' : ''].filter(Boolean).join(' · ');
}

/** The files that were left where they were, for the list of a finished job. */
export const leftAlone = (j) => (j.items || []).filter((it) => it.state === 'kept' && it.reason !== 'cancelled');

/** The jobs to show: active ones, and finished ones that left something, until dismissed. */
export function jobsToShow(jobs, dismissed) {
  return jobs.filter((j) => active(j) || (!dismissed.has(j.id) && leftAlone(j).length > 0));
}
