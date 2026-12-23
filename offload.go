package files

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/apv022/sol/sdk/go/sol"
)

// Offloading (design/apps/FILES.md "Offload"): making files online only on this device after
// another device of mine confirmed that it keeps them.
//
// The daemon does the confirming (sol.API.OffloadBlobs): it answers "offloaded" for a content
// only once the other device has read it back from its own disk and promised to keep it. What
// is left for Files is its own copy in the folder, and the rules here are about that one:
//
//   - a job names exact contents, fixed when it was asked for. A file that changed since, or
//     appeared since, is not part of it;
//   - the copy on disk is read once more right before it goes, and goes only if it is still the
//     confirmed content;
//   - that it is meant to be gone is on disk before it is gone (settle). A crash in between
//     leaves a file too many, never a missing file that the next scan would publish as deleted;
//   - nothing is published: the tree does not change, so no other device loses anything.
//
// Jobs are kept in offload.json and go on after a restart.

const (
	offloadBatchFiles = 32
	offloadBatchBytes = 256 << 20
	// offloadPatience is how long a job waits for a device before it gives up on what is left.
	offloadPatience = 7 * 24 * time.Hour
	// movedGrace is how long an offloaded file that left the tree is remembered, so that the
	// same content turning up at another path (a rename on another device) stays online only.
	movedGrace = 24 * time.Hour
	// approvalAge is how old an approval may be when it runs an offload.
	approvalAge = 10 * time.Minute
	// jobsKept is how many finished jobs are remembered.
	jobsKept = 20
	// statusWait bounds how long files.offload_status waits for news.
	statusWait = 25 * time.Second
)

// stallRetry is how soon a job tries again a device that is connected but made no progress. A
// variable so tests can shorten it.
var stallRetry = time.Minute

// moveMin and moveWait: see followMoves. Variables so tests can change them.
var (
	moveMin     int64 = 64 << 10
	moveWait          = 10 * time.Second
	cancelGrace       = 300 * time.Millisecond
)

// awayFile is a file this device offloaded.
type awayFile struct {
	Blob   string `json:"blob"`
	Device string `json:"device"`
	Name   string `json:"name"`
	At     int64  `json:"at"`
	Gone   int64  `json:"gone,omitempty"` // when its path left the tree
}

// job is one offload or bring-back.
type job struct {
	sol.OffloadJob
	Created int64             `json:"created"`
	By      string            `json:"by,omitempty"` // the app that asked
	All     []sol.FileOffload `json:"all"`

	cancel context.CancelFunc
	// busy are the files whose copy is being removed or written right now. That step is not
	// undone, so what is asked meanwhile waits for how it ends: stop has the files to leave
	// alone if it does not go through, and ending says that the whole job was cancelled.
	busy   map[string]bool
	stop   map[string]string
	ending bool
}

// begin makes a file one whose step can no longer be cancelled, and reports false when it is
// finished already (it was cancelled meanwhile). item ends the step.
func (a *App) begin(j *job, path string) bool {
	a.off.mu.Lock()
	defer a.off.mu.Unlock()
	for _, it := range j.All {
		if it.Path == path && !finalItem(it.State) {
			if j.busy == nil {
				j.busy = map[string]bool{}
			}
			j.busy[path] = true
			return true
		}
	}
	return false
}

// settled waits until no matching file of an offload is being freed, so that what the caller
// says or does next is about the folder as it stays.
func (a *App) settled(ctx context.Context, match func(j *job, path string) bool) error {
	for {
		a.off.mu.Lock()
		busy := false
		for _, j := range a.off.jobs {
			for p := range j.busy {
				busy = busy || j.Kind == sol.JobOffload && match(j, p)
			}
		}
		changed := a.off.changed
		a.off.mu.Unlock()
		if !busy {
			return nil
		}
		select {
		case <-changed:
		case <-ctx.Done():
			return ctx.Err()
		case <-a.ctx.Done():
			return a.ctx.Err()
		}
	}
}

func finalItem(state string) bool {
	return state == sol.OffloadDone || state == sol.OffloadRestored || state == sol.OffloadKept
}

// offloader holds the jobs.
type offloader struct {
	mu      sync.Mutex
	jobs    []*job
	rev     uint64
	changed chan struct{} // closed at every change
	nudge   chan struct{} // closed when a device may have come back
	saveMu  sync.Mutex
}

func newOffloader() *offloader {
	return &offloader{changed: make(chan struct{}), nudge: make(chan struct{})}
}

// touch notes a change of j. o.mu held.
func (o *offloader) touch(j *job) {
	o.rev++
	j.Rev = o.rev
	close(o.changed)
	o.changed = make(chan struct{})
}

// wakeJobs lets paused jobs look at their device again.
func (o *offloader) wakeJobs() {
	o.mu.Lock()
	close(o.nudge)
	o.nudge = make(chan struct{})
	o.mu.Unlock()
}

func (a *App) offloadPath() string { return filepath.Join(a.data, "offload.json") }

// loadJobs reads the jobs of the last run and goes on with the unfinished ones.
func (a *App) loadJobs() {
	b, err := os.ReadFile(a.offloadPath())
	if err != nil {
		return
	}
	var js []*job
	if err := json.Unmarshal(b, &js); err != nil {
		a.logf("files: offload.json: %v", err)
		return
	}
	a.off.mu.Lock()
	for _, j := range js {
		for i := range j.All {
			if it := &j.All[i]; !finalItem(it.State) {
				it.State, it.Have = sol.OffloadWaiting, 0
			}
		}
		a.off.jobs = append(a.off.jobs, j)
		a.off.rev = max(a.off.rev, j.Rev)
	}
	a.off.mu.Unlock()
	for _, j := range js {
		if !j.Finished() {
			a.runJob(j)
		}
	}
}

func (a *App) saveJobs() error {
	a.off.saveMu.Lock()
	defer a.off.saveMu.Unlock()
	a.off.mu.Lock()
	b, err := json.Marshal(a.off.jobs)
	a.off.mu.Unlock()
	if err != nil {
		return err
	}
	if err := writeFileAtomic(a.offloadPath(), b, 0o600); err != nil {
		a.logf("files: save offloads: %v", err)
		return err
	}
	return nil
}

// view of a job for callers: counts, and the items worth showing. o.mu held.
func (j *job) out(all bool) sol.OffloadJob {
	r := j.OffloadJob
	r.Files, r.Done, r.Kept, r.Bytes, r.DoneBytes = len(j.All), 0, 0, 0, 0
	r.Items = []sol.FileOffload{}
	for _, it := range j.All {
		r.Bytes += it.Size
		switch it.State {
		case sol.OffloadDone, sol.OffloadRestored:
			r.Done++
			r.DoneBytes += it.Size
		case sol.OffloadKept:
			r.Kept++
		}
		if all || it.State != sol.OffloadWaiting && it.State != sol.OffloadDone && it.State != sol.OffloadRestored {
			r.Items = append(r.Items, it)
		}
	}
	return r
}

// addJob registers a job, takes its files away from older unfinished jobs, saves it and starts
// it.
func (a *App) addJob(j *job) (sol.OffloadJob, error) {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	j.ID, j.Created, j.State = "off-"+hex.EncodeToString(b), a.nowMs(), sol.JobRunning
	if len(j.All) == 0 {
		j.State = sol.JobDone
	}
	mine := map[string]bool{}
	for _, it := range j.All {
		mine[it.Path] = true
	}
	a.off.mu.Lock()
	for _, old := range a.off.jobs {
		if !old.Finished() {
			old.drop(func(p string) bool { return mine[p] }, "a newer request took its place")
			a.off.touch(old)
		}
	}
	a.off.jobs = append(a.off.jobs, j)
	for done := 0; ; done = 0 {
		first := -1
		for i, x := range a.off.jobs {
			if x.Finished() {
				done++
				if first < 0 {
					first = i
				}
			}
		}
		if done <= jobsKept {
			break
		}
		a.off.jobs = slices.Delete(a.off.jobs, first, first+1)
	}
	a.off.touch(j)
	r := j.out(false)
	a.off.mu.Unlock()
	if err := a.saveJobs(); err != nil {
		a.off.mu.Lock()
		a.off.jobs = slices.DeleteFunc(a.off.jobs, func(x *job) bool { return x == j })
		a.off.mu.Unlock()
		return r, sol.Errorf("unavailable", "could not save the request: check the free space on this device")
	}
	if !r.Finished() {
		a.runJob(j)
	}
	return r, nil
}

// drop marks unfinished files as left alone, but for one whose copy is being removed or written
// just now: it ends as what became of it. The offloader's mu is held.
func (j *job) drop(match func(path string) bool, why string) (n int) {
	for i := range j.All {
		if it := &j.All[i]; !finalItem(it.State) && match(it.Path) {
			if j.busy[it.Path] {
				if j.stop == nil {
					j.stop = map[string]string{}
				}
				j.stop[it.Path] = why
				continue
			}
			it.State, it.Reason, it.Message, it.Have = sol.OffloadKept, sol.OffloadCancelled, why, 0
			n++
		}
	}
	return n
}

func (a *App) runJob(j *job) {
	ctx, cancel := context.WithCancel(a.ctx)
	a.off.mu.Lock()
	j.cancel = cancel
	a.off.mu.Unlock()
	a.wg.Add(1)
	go func() {
		defer a.wg.Done()
		defer cancel()
		a.work(ctx, j)
	}()
}

// work runs a job to its end, or until ctx ends (cancelled, or Files is stopping: then the job
// stays unfinished on disk and the next start goes on).
func (a *App) work(ctx context.Context, j *job) {
	var backoff time.Duration
	for ctx.Err() == nil {
		a.off.mu.Lock()
		nudge := a.off.nudge // before trying, so a device coming back meanwhile is not missed
		var batch []string
		var size int64
		for _, it := range j.All {
			if finalItem(it.State) {
				continue
			}
			if len(batch) > 0 && (len(batch) == offloadBatchFiles || size+it.Size > offloadBatchBytes) {
				break
			}
			batch, size = append(batch, it.Path), size+it.Size
		}
		if len(batch) == 0 {
			if !j.Finished() {
				j.State, j.Message = sol.JobDone, ""
				if j.ending {
					j.State = sol.JobCancelled
				}
				a.off.touch(j)
			}
			a.off.mu.Unlock()
			_ = a.saveJobs()
			return
		}
		if j.State != sol.JobRunning {
			j.State, j.Message = sol.JobRunning, ""
			a.off.touch(j)
		}
		kind := j.Kind
		a.off.mu.Unlock()
		a.mu.RLock()
		blind := a.pullErr
		a.mu.RUnlock()

		var wait *sol.FileOffload // why the job has to pause
		if blind {
			// The tree could not be read (Sol is starting, or away): what it lacks may well exist.
			wait = &sol.FileOffload{Reason: sol.OffloadFailed, Message: "Sol is not answering"}
		} else if kind == sol.JobBringBack {
			wait = a.bringBatch(ctx, j, batch)
		} else {
			wait = a.offloadBatch(ctx, j, batch)
		}
		_ = a.saveJobs()
		if ctx.Err() != nil {
			return
		}
		if wait == nil {
			backoff = 0
			continue
		}
		left := time.Until(time.UnixMilli(j.Created).Add(offloadPatience))
		a.off.mu.Lock()
		if left <= 0 {
			for i := range j.All {
				if it := &j.All[i]; !finalItem(it.State) {
					it.State, it.Reason, it.Message = sol.OffloadKept, wait.Reason, wait.Message
				}
			}
			a.off.touch(j)
			a.off.mu.Unlock()
			continue
		}
		j.State, j.Message = sol.JobPaused, wait.Message
		a.off.touch(j)
		a.off.mu.Unlock()
		_ = a.saveJobs()
		var retry <-chan time.Time
		if wait.Reason != sol.OffloadOffline {
			backoff = min(max(backoff*2, stallRetry), 15*stallRetry)
			retry = time.After(backoff)
		}
		select {
		case <-ctx.Done():
		case <-nudge:
		case <-retry:
		case <-time.After(left):
		}
	}
}

// item changes one unfinished file of a job, and reports false when it is finished already (it
// was cancelled meanwhile).
func (a *App) item(j *job, path string, fn func(it *sol.FileOffload)) bool {
	a.off.mu.Lock()
	defer a.off.mu.Unlock()
	for i := range j.All {
		if it := &j.All[i]; it.Path == path {
			if finalItem(it.State) {
				return false
			}
			fn(it)
			if j.busy[path] && (finalItem(it.State) || it.State == sol.OffloadWaiting) {
				delete(j.busy, path)
				if why, ok := j.stop[path]; ok && !finalItem(it.State) {
					it.State, it.Reason, it.Message, it.Have = sol.OffloadKept, sol.OffloadCancelled, why, 0
				}
			}
			a.off.touch(j)
			return true
		}
	}
	return false
}

func (a *App) keepItem(j *job, path, reason, message string) {
	a.item(j, path, func(it *sol.FileOffload) {
		it.State, it.Reason, it.Message, it.Have = sol.OffloadKept, reason, message, 0
	})
}

const changedMessage = "it changed after this was asked for"

// offloadBatch confirms and frees some files. It returns a non-nil reason when the device has
// to come back first.
func (a *App) offloadBatch(ctx context.Context, j *job, paths []string) (wait *sol.FileOffload) {
	byBlob := map[string][]string{}
	var hashes []string
	v := a.getView()
	for _, p := range paths {
		var blob string
		if !a.item(j, p, func(it *sol.FileOffload) { blob = it.Blob }) {
			continue
		}
		if f := v.files[p]; f == nil || f.Blob != blob || a.hasConflict(v, p) {
			a.keepItem(j, p, sol.OffloadChanged, changedMessage)
			continue
		}
		if a.offloadedAlready(p, blob) { // done before a restart cut the job short
			a.item(j, p, func(it *sol.FileOffload) { it.State = sol.OffloadDone })
			continue
		}
		if byBlob[blob] == nil {
			hashes = append(hashes, blob)
		}
		byBlob[blob] = append(byBlob[blob], p)
	}
	if len(hashes) == 0 {
		return nil
	}
	results, err := a.confirm(ctx, j, hashes, byBlob)
	// Blobs the daemon does not have although the file is here on disk: store them, ask again.
	var again []string
	for h, u := range results {
		if u.State == sol.OffloadKept && u.Reason == sol.OffloadMissing && a.storeFromDisk(ctx, byBlob[h], h) {
			again = append(again, h)
		}
	}
	if len(again) > 0 {
		sort.Strings(again)
		more, err2 := a.confirm(ctx, j, again, byBlob)
		maps.Copy(results, more)
		err = errors.Join(err, err2)
	}

	var ok []string
	freed := map[string]int64{} // by content
	for h, ps := range byBlob {
		u, answered := results[h]
		switch {
		case answered && u.State == sol.OffloadDone:
			freed[h] = u.Freed
			ok = append(ok, ps...)
		case ctx.Err() != nil:
			// Cancelled (what is left was marked so) or stopping (the next start asks again).
		case !answered:
			wait = &sol.FileOffload{Reason: sol.OffloadFailed, Message: "Sol is not answering"}
			if err != nil {
				a.logf("files: offload: %v", err)
			}
		case u.Reason == sol.OffloadOffline || u.Reason == sol.OffloadStalled:
			if wait == nil {
				wait = &sol.FileOffload{Reason: u.Reason, Message: a.pausedMessage(j, u.Reason)}
			}
			for _, p := range ps {
				a.item(j, p, func(it *sol.FileOffload) { it.State, it.Have = sol.OffloadWaiting, 0 })
			}
		default:
			for _, p := range ps {
				a.keepItem(j, p, u.Reason, u.Message)
			}
		}
	}
	// Even when the job was cancelled meanwhile: settle decides per file what that means for a
	// content that was confirmed.
	sort.Strings(ok)
	a.settle(context.WithoutCancel(ctx), j, ok, freed)
	if ctx.Err() != nil {
		var open []string
		for h, ps := range byBlob {
			if _, answered := results[h]; !answered || results[h].State != sol.OffloadDone {
				open = append(open, ps...)
			}
		}
		a.takeBackCancelled(open)
	}
	return wait
}

// takeBackCancelled is for contents that Sol was asked about when the job was cancelled, and did
// not answer for any more: one it had just handed over is stored here again, and the other device
// is told that it need not keep it. The files themselves never left the folder.
func (a *App) takeBackCancelled(paths []string) {
	if len(paths) == 0 {
		return
	}
	select { // Sol may be in the middle of the last one
	case <-time.After(cancelGrace):
	case <-a.ctx.Done():
		return
	}
	a.syncMu.Lock()
	defer a.syncMu.Unlock()
	for _, p := range paths {
		if a.ctx.Err() != nil {
			return
		}
		e, ok := a.idx(p)
		if !ok || a.wantedAway(p) {
			continue
		}
		if st, err := a.api.StatBlob(a.ctx, e.Blob, sol.BlobOptions{}); err == nil && !st.Local {
			a.reclaim(a.ctx, p)
		}
	}
}

// wantedAway reports whether an unfinished offload has the file.
func (a *App) wantedAway(p string) bool {
	a.off.mu.Lock()
	defer a.off.mu.Unlock()
	return slices.ContainsFunc(a.off.jobs, func(j *job) bool {
		return j.Kind == sol.JobOffload && !j.Finished() &&
			slices.ContainsFunc(j.All, func(it sol.FileOffload) bool { return it.Path == p && !finalItem(it.State) })
	})
}

func (a *App) pausedMessage(j *job, reason string) string {
	if reason == sol.OffloadStalled {
		return j.DeviceName + " stopped answering; this goes on by itself"
	}
	return j.DeviceName + " is not connected; this goes on when it is"
}

// confirm asks the daemon to offload contents and follows the progress.
func (a *App) confirm(ctx context.Context, j *job, hashes []string, byBlob map[string][]string) (map[string]sol.OffloadUpdate, error) {
	res, err := a.api.OffloadBlobs(ctx, sol.OffloadRequest{Device: j.Device, Hashes: hashes}, func(u sol.OffloadUpdate) {
		if u.Final() {
			return
		}
		for _, p := range byBlob[u.Hash] {
			a.item(j, p, func(it *sol.FileOffload) { it.State, it.Have = u.State, u.Have })
		}
	})
	out := map[string]sol.OffloadUpdate{}
	for _, u := range res {
		out[u.Hash] = u
	}
	return out, err
}

// storeFromDisk puts a content back into the daemon from one of its files on disk.
func (a *App) storeFromDisk(ctx context.Context, paths []string, blob string) bool {
	for _, p := range paths {
		e, ok := a.idx(p)
		if !ok || e.Blob != blob {
			continue
		}
		f, err := os.Open(a.disk(p))
		if err != nil {
			continue
		}
		info, err := a.api.PutBlob(ctx, f, baseOf(p))
		f.Close()
		if err == nil && info.Hash == blob {
			return true
		}
	}
	return false
}

func (a *App) offloadedAlready(p, blob string) bool {
	a.mu.RLock()
	defer a.mu.RUnlock()
	w, ok := a.away[p]
	_, here := a.index[p]
	return ok && w.Blob == blob && !here
}

// leaving is a file whose copy on disk is about to go.
type leaving struct {
	path string
	blob string
	st   os.FileInfo // nil: there is no copy
}

// settle frees the folder's copies of confirmed files. For every file it looks again at what
// is there now; see the package rules at the top of this file. freed is what Sol's own copies
// took, by content.
func (a *App) settle(ctx context.Context, j *job, paths []string, freed map[string]int64) {
	if len(paths) == 0 {
		return
	}
	a.syncMu.Lock()
	defer a.syncMu.Unlock()
	v := a.getView()
	var out []leaving
	defer func() {
		a.off.mu.Lock()
		for _, n := range freed {
			j.Freed += n
		}
		a.off.mu.Unlock()
	}()
	reclaim := func(p string) {
		if blob := a.reclaim(ctx, p); blob != "" {
			delete(freed, blob)
		}
	}
	for _, p := range paths {
		var blob string
		if !a.item(j, p, func(it *sol.FileOffload) { blob = it.Blob }) {
			reclaim(p)
			continue
		}
		f := v.files[p]
		st, err := os.Lstat(a.disk(p))
		_, indexed := a.idx(p)
		switch {
		case f == nil || f.Blob != blob || a.hasConflict(v, p):
			a.keepItem(j, p, sol.OffloadChanged, changedMessage)
		case errors.Is(err, fs.ErrNotExist) && indexed:
			// Removed on disk a moment ago and not published yet: that is a deletion, not ours to
			// turn into "online only".
			a.keepItem(j, p, sol.OffloadChanged, "it was removed from the folder")
			a.kickPath(p)
		case errors.Is(err, fs.ErrNotExist):
			out = append(out, leaving{path: p, blob: blob})
		case err != nil:
			a.keepItem(j, p, sol.OffloadFailed, "could not read it")
		case !st.Mode().IsRegular():
			a.keepItem(j, p, sol.OffloadChanged, changedMessage)
		default:
			h, err := sha256File(a.disk(p))
			switch {
			case err != nil:
				a.keepItem(j, p, sol.OffloadFailed, "could not read it")
			case h != blob:
				a.keepItem(j, p, sol.OffloadChanged, changedMessage)
				if err := a.localChange(ctx, p); err != nil {
					a.kickPath(p)
				}
			default:
				out = append(out, leaving{path: p, blob: blob, st: st})
			}
		}
	}
	stage("checked")
	// Reading the files took a while. From here on nothing is cancelled any more: a file is
	// either left alone now, or freed and reported so.
	out = slices.DeleteFunc(out, func(l leaving) bool {
		if a.begin(j, l.path) {
			return false
		}
		reclaim(l.path)
		return true
	})
	stage("begun")
	if err := a.markAway(j, out); err != nil {
		a.logf("files: offload: saving state: %v", err)
		for _, l := range out {
			a.keepItem(j, l.path, sol.OffloadFailed, "could not save the change: check the free space on this device")
		}
		return
	}
	stage("marked")
	for _, l := range out {
		stage("removing")
		n, gone := a.removeCopy(ctx, l, v)
		if !gone {
			a.keepItem(j, l.path, sol.OffloadChanged, changedMessage)
			continue
		}
		a.off.mu.Lock()
		j.Freed += n
		a.off.mu.Unlock()
		a.item(j, l.path, func(it *sol.FileOffload) { it.State, it.Have = sol.OffloadDone, 0 })
	}
	stage("removed")
}

// testStage, set only by tests, runs at the named moments of an offload.
var testStage atomic.Pointer[func(string)]

func stage(name string) {
	if fn := testStage.Load(); fn != nil {
		(*fn)(name)
	}
}

// SetTestStage installs a hook that runs in the middle of an offload: "marked" (the change is on
// disk, the files are not gone yet) and "removed"; "checked" and "begun" are just before and
// after the last moment to cancel, "removing" is before each file. Tests only.
func SetTestStage(fn func(string)) {
	if fn == nil {
		testStage.Store(nil)
		return
	}
	testStage.Store(&fn)
}

// kickPath has the loop look at a path of the folder again.
func (a *App) kickPath(p string) {
	a.mu.Lock()
	a.pending[p] = true
	a.mu.Unlock()
	a.kick()
}

// markAway records that files are online only here now, on disk, before their copies go. On an
// error nothing has changed.
func (a *App) markAway(j *job, ls []leaving) error {
	if len(ls) == 0 {
		return nil
	}
	now := a.nowMs()
	return a.changeState(func(s *stateChange) {
		for _, l := range ls {
			delete(s.index, l.path)
			s.away[l.path] = awayFile{Blob: l.blob, Device: j.Device, Name: j.DeviceName, At: now}
			if a.keptLocked(l.path) {
				// Older versions of Files know this choice too.
				s.keep[l.path] = false
			}
		}
	})
}

// stateChange is a copy of what changeState may change.
type stateChange struct {
	index map[string]idxEntry
	keep  map[string]bool
	away  map[string]awayFile
}

// changeState applies fn to copies of the index and the choices, writes them to disk and only
// then uses them.
func (a *App) changeState(fn func(*stateChange)) error {
	a.saveMu.Lock()
	defer a.saveMu.Unlock()
	a.mu.Lock()
	defer a.mu.Unlock()
	s := &stateChange{index: maps.Clone(a.index), keep: maps.Clone(a.keep), away: maps.Clone(a.away)}
	fn(s)
	oldIndex, oldAway := a.index, a.away
	a.index, a.away = s.index, s.away
	if err := a.persistLocked(s.keep); err != nil {
		a.index, a.away = oldIndex, oldAway
		return err
	}
	a.keep = s.keep
	return nil
}

// removeCopy deletes a file from the folder if it is still the one that was checked. a.syncMu
// held, and the index no longer names it, so nothing is published.
func (a *App) removeCopy(ctx context.Context, l leaving, v *view) (freed int64, gone bool) {
	if l.st == nil {
		return 0, true
	}
	full := a.disk(l.path)
	st, err := os.Lstat(full)
	if errors.Is(err, fs.ErrNotExist) {
		return 0, true
	}
	if err != nil || !os.SameFile(st, l.st) || st.Size() != l.st.Size() || !st.ModTime().Equal(l.st.ModTime()) {
		// Written to since it was read: a new edit, to publish.
		if err := a.localChange(ctx, l.path); err != nil {
			a.kickPath(l.path)
		}
		return 0, false
	}
	if err := os.Remove(full); err != nil {
		a.logf("files: freeing %s: %v", l.path, err)
		a.kickPath(l.path)
		return 0, false
	}
	a.removeEmptyParents(l.path, v)
	return st.Size(), true
}

// reclaim undoes a confirmation nobody wants any more: the file stays here, so the daemon gets
// its content back from disk and the other device is told that it need not keep it. It returns
// the content that Sol has again.
func (a *App) reclaim(ctx context.Context, p string) (blob string) {
	e, ok := a.idx(p)
	if !ok || !a.storeFromDisk(ctx, []string{p}, e.Blob) {
		return ""
	}
	if _, err := a.api.RestoreBlobs(ctx, []string{e.Blob}, nil); err != nil {
		a.logf("files: offload: taking %s back: %v", p, err)
	}
	return e.Blob
}

// bringBatch brings some files back.
func (a *App) bringBatch(ctx context.Context, j *job, paths []string) (wait *sol.FileOffload) {
	v := a.getView()
	byBlob := map[string][]string{}
	var hashes []string
	for _, p := range paths {
		f := v.files[p]
		if f == nil {
			a.keepItem(j, p, sol.OffloadChanged, "it is no longer there")
			continue
		}
		if !a.item(j, p, func(it *sol.FileOffload) { it.Blob, it.Size = f.Blob, f.Size }) {
			continue
		}
		if byBlob[f.Blob] == nil {
			hashes = append(hashes, f.Blob)
		}
		byBlob[f.Blob] = append(byBlob[f.Blob], p)
	}
	if len(hashes) == 0 {
		return nil
	}
	res, err := a.api.RestoreBlobs(ctx, hashes, func(u sol.OffloadUpdate) {
		if !u.Final() {
			for _, p := range byBlob[u.Hash] {
				a.item(j, p, func(it *sol.FileOffload) { it.State, it.Have = u.State, u.Have })
			}
		}
	})
	if err != nil && ctx.Err() == nil {
		a.logf("files: bring back: %v", err)
	}
	results := map[string]sol.OffloadUpdate{}
	for _, u := range res {
		results[u.Hash] = u
	}
	for _, h := range hashes {
		u, answered := results[h]
		for _, p := range byBlob[h] {
			switch {
			case answered && u.State == sol.OffloadRestored:
				if !a.putBack(ctx, j, p) && wait == nil {
					wait = &sol.FileOffload{Reason: sol.OffloadFailed, Message: "Sol is not answering"}
				}
			case ctx.Err() != nil:
			case !answered:
				wait = &sol.FileOffload{Reason: sol.OffloadFailed, Message: "Sol is not answering"}
			case u.Reason == sol.OffloadMissing || u.Reason == sol.OffloadStalled || u.Reason == sol.OffloadOffline:
				a.item(j, p, func(it *sol.FileOffload) { it.State, it.Have = sol.OffloadWaiting, 0 })
				if wait == nil {
					wait = &sol.FileOffload{Reason: sol.OffloadOffline, Message: a.holderMessage(p)}
				}
			default:
				a.keepItem(j, p, u.Reason, u.Message)
			}
		}
	}
	return wait
}

func (a *App) holderMessage(p string) string {
	a.mu.RLock()
	defer a.mu.RUnlock()
	if w, ok := a.away[p]; ok && w.Name != "" {
		return w.Name + " has it and is not connected; this goes on when it is"
	}
	return "no connected device has it; this goes on when one is"
}

// putBack writes a file the daemon has again into the folder and makes it one that is kept
// here. It reports false when that has to be tried again.
func (a *App) putBack(ctx context.Context, j *job, p string) bool {
	a.syncMu.Lock()
	defer a.syncMu.Unlock()
	if !a.begin(j, p) {
		return true // cancelled: it stays online only, with a cached copy
	}
	a.mu.Lock()
	delete(a.away, p)
	delete(a.keep, p)
	if !a.keptLocked(p) {
		a.keep[p] = true
	}
	a.mu.Unlock()
	a.markDirty()
	f := a.getView().files[p]
	if f == nil {
		a.keepItem(j, p, sol.OffloadChanged, "it is no longer there")
		return true
	}
	if e, ok := a.idx(p); !ok || e.Blob != f.Blob {
		if _, err := os.Lstat(a.disk(p)); err == nil {
			_ = a.localChange(ctx, p) // something is there already: that is a change of its own
		} else if err := a.materialise(ctx, p, f); err != nil {
			var disk *fs.PathError
			if ctx.Err() != nil || transient(err) && !noRoom(err) && !errors.As(err, &disk) {
				a.item(j, p, func(it *sol.FileOffload) { it.State, it.Have = sol.OffloadWaiting, 0 })
				return false
			}
			reason, msg := sol.OffloadFailed, "could not write it into the folder"
			if noRoom(err) {
				reason, msg = sol.OffloadFull, "not enough free space"
			}
			a.logf("files: write %s: %v", p, err)
			a.keepItem(j, p, reason, msg)
			return true
		}
	}
	a.item(j, p, func(it *sol.FileOffload) { it.State, it.Have = sol.OffloadRestored, 0 })
	return true
}

// followMoves keeps offloaded files online only when they were renamed on another device. A
// rename arrives as a new path and, a moment earlier or later, the end of the old one. So the
// same content at a new path takes over from an offloaded path that left the tree, and while
// the old path is still there the new one is left for a moment (the paths returned): then it
// was a copy, and is downloaded like any file. Small files are not worth it, and are often equal
// without having moved (an empty file, a cover). a.syncMu held.
func (a *App) followMoves(v *view) (later map[string]bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if len(a.away) == 0 {
		return nil
	}
	type source struct {
		gone, here []string // offloaded paths with this content: left the tree, still in it
		to         []string // paths that would be downloaded now
	}
	now, changed := a.nowMs(), false
	src := map[string]*source{}
	forget := func(p string) {
		delete(a.away, p)
		if kept, ok := a.keep[p]; ok && !kept {
			delete(a.keep, p)
		}
		changed = true
	}
	for p, w := range a.away {
		f := v.files[p]
		switch {
		case f == nil && w.Gone == 0:
			w.Gone, changed = now, true
			a.away[p] = w
		case f == nil && now-w.Gone > movedGrace.Milliseconds():
			forget(p)
			continue
		case f != nil && w.Gone != 0: // it came back
			w.Gone, changed = 0, true
			a.away[p] = w
		}
		if src[w.Blob] == nil {
			src[w.Blob] = &source{}
		}
		if s := src[w.Blob]; f == nil {
			s.gone = append(s.gone, p)
		} else if f.Blob == w.Blob {
			s.here = append(s.here, p)
		}
	}
	for p, f := range v.files {
		if s := src[f.Blob]; s != nil && f.Size >= moveMin {
			if _, here := a.index[p]; !here && a.away[p].Blob == "" && a.keptLocked(p) {
				s.to = append(s.to, p)
			}
		}
	}
	for _, s := range src {
		sort.Strings(s.gone)
		sort.Strings(s.to)
		for i, p := range s.to {
			switch {
			case i < len(s.gone):
				w := a.away[s.gone[i]]
				forget(s.gone[i])
				w.Gone = 0
				a.away[p] = w
				a.keep[p] = false
				delete(a.newAt, p)
			case i-len(s.gone) < len(s.here):
				if a.newAt[p] == 0 {
					a.newAt[p] = now
				}
				if now-a.newAt[p] < moveWait.Milliseconds() {
					if later == nil {
						later = map[string]bool{}
					}
					later[p] = true
					a.pending[p] = true // the loop looks again soon
				}
			}
		}
	}
	for p := range a.newAt {
		if _, here := a.index[p]; here || v.files[p] == nil {
			delete(a.newAt, p)
		}
	}
	if changed {
		if a.saveT == nil {
			a.saveT = time.AfterFunc(500*time.Millisecond, a.saveState)
		} else {
			a.saveT.Reset(500 * time.Millisecond)
		}
	}
	return later
}

// takeBackKept releases the devices that keep files at or under p, because the person chose to
// keep p here: the files are downloaded by the reconcile that follows. a.syncMu held.
func (a *App) takeBackKept(ctx context.Context, p string) {
	a.dropOffloads([]string{p})
	a.mu.Lock()
	var hs []string
	for q, w := range a.away {
		if under(q, p) {
			hs = append(hs, w.Blob)
			delete(a.away, q)
		}
	}
	a.mu.Unlock()
	if len(hs) == 0 {
		return
	}
	if _, err := a.api.RestoreBlobs(ctx, hs, nil); err != nil {
		a.logf("files: keep: %v", err)
	}
}

// The actions.

type offloadArg struct {
	Paths  []string `json:"paths"`
	Device string   `json:"device"`
	Wait   bool     `json:"wait"`
	ID     string   `json:"id"`
	After  uint64   `json:"after"`
	All    bool     `json:"all"`
}

func offloadArgs(c sol.Call) (offloadArg, error) {
	var in offloadArg
	if err := c.Decode(&in); err != nil {
		return in, bad("%v", err)
	}
	for i, p := range in.Paths {
		q, err := cleanArg(p, false)
		if err != nil {
			return in, err
		}
		if under(q, sharedDir) {
			return in, bad("Files that others shared with you are online only already")
		}
		if under(q, ".sol") || q == ".solignore" {
			return in, bad("Sol's own settings stay on every device")
		}
		in.Paths[i] = q
	}
	return in, nil
}

// filesAt lists the files at or under paths, once each, sorted.
func filesAt(v *view, paths []string) ([]*vfile, error) {
	seen := map[string]bool{}
	var out []*vfile
	for _, p := range paths {
		fs := v.filesUnder(p)
		if len(fs) == 0 && !v.dirs[p] {
			return nil, sol.Errorf("not_found", fmt.Sprintf("no such file or folder: %s", p))
		}
		for _, f := range fs {
			if !seen[f.Path] {
				seen[f.Path] = true
				out = append(out, f)
			}
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Path < out[j].Path })
	return out, nil
}

// target finds the device to offload to: by ID or name, or my one anchor when none is named.
func (a *App) target(ctx context.Context, want string) (sol.OffloadDevice, error) {
	ds, err := a.api.OffloadTargets(ctx)
	if err != nil {
		return sol.OffloadDevice{}, err
	}
	var hit []sol.OffloadDevice
	for _, d := range ds {
		if want == "" && d.Anchor || want != "" && (d.ID == want || strings.EqualFold(d.Name, want)) {
			hit = append(hit, d)
		}
	}
	switch {
	case len(ds) == 0:
		return sol.OffloadDevice{}, sol.Errorf("conflict", "you have no other device to keep these files: add one in Sol first")
	case len(hit) == 0 && want == "":
		return sol.OffloadDevice{}, bad("choose a device: you have no anchor")
	case len(hit) == 0 && want == a.devID:
		return sol.OffloadDevice{}, bad("that is this device: choose another one")
	case len(hit) == 0:
		return sol.OffloadDevice{}, sol.Errorf("not_found", "no such device: "+want)
	case len(hit) > 1:
		return sol.OffloadDevice{}, bad("several devices match: give the ID of one")
	}
	d := hit[0]
	if d.Name == "" {
		d.Name = d.ID[:min(8, len(d.ID))]
	}
	if !d.OK && d.Reason != sol.OffloadOffline {
		return d, sol.Errorf("conflict", d.Name+": "+d.Message)
	}
	return d, nil
}

func (a *App) actOffloadDevices(ctx context.Context, c sol.Call) (any, error) {
	ds, err := a.api.OffloadTargets(ctx)
	if err != nil {
		return nil, err
	}
	return map[string]any{"devices": ds}, nil
}

func (a *App) actOffload(ctx context.Context, c sol.Call) (any, error) {
	in, err := offloadArgs(c)
	if err != nil {
		return nil, err
	}
	if at := c.Caller.Requested; !at.IsZero() && a.cfg.Now().Sub(at) > approvalAge {
		// The person may have forgotten what they were asked, and the folder holds other files
		// by now: an old yes frees nothing.
		return nil, sol.Errorf("conflict", "this was asked for too long ago: start it again")
	}
	if len(in.Paths) == 0 {
		return nil, bad("name the files or folders to offload")
	}
	for _, p := range in.Paths {
		for _, k := range androidKept {
			if under(p, k) || under(k, p) {
				return nil, bad("%s stays on this device: the Notes app reads it from disk", k)
			}
		}
	}
	d, err := a.target(ctx, in.Device)
	if err != nil {
		return nil, err
	}
	// Edits made a moment ago are published first, so they are what gets offloaded.
	if !c.DryRun {
		if err := a.Rescan(ctx); err != nil {
			a.logf("files: offload: rescan: %v", err)
		}
	}
	v := a.freshView(ctx)
	fs, err := filesAt(v, in.Paths)
	if err != nil {
		return nil, err
	}
	j := &job{By: c.Caller.App, All: []sol.FileOffload{}}
	j.Kind, j.Device, j.DeviceName = sol.JobOffload, d.ID, d.Name
	var bytes int64
	for _, f := range fs {
		if a.offloadedAlready(f.Path, f.Blob) {
			continue
		}
		it := sol.FileOffload{Path: f.Path, Blob: f.Blob, Size: f.Size, State: sol.OffloadWaiting}
		if f.Orig != "" || a.hasConflict(v, f.Path) {
			it.State, it.Reason, it.Message = sol.OffloadKept, sol.OffloadChanged, "it has two versions: choose one in Conflicts first"
		}
		bytes += f.Size
		j.All = append(j.All, it)
	}
	if c.DryRun {
		return plan(planItem{Op: "offload", To: d.Name, Path: strings.Join(in.Paths, ", "),
			Note: fmt.Sprintf("%d files, %d bytes: each leaves this device once %s has read it back and confirmed it", len(j.All), bytes, d.Name)}), nil
	}
	return a.startJob(ctx, j, in.Wait)
}

func (a *App) startJob(ctx context.Context, j *job, wait bool) (any, error) {
	r, err := a.addJob(j)
	for err == nil && wait && !r.Finished() && r.State != sol.JobPaused {
		r, err = a.jobNews(ctx, r.ID, r.Rev, false)
	}
	if err != nil {
		return nil, err
	}
	return r, nil
}

func (a *App) actBringBack(ctx context.Context, c sol.Call) (any, error) {
	in, err := offloadArgs(c)
	if err != nil {
		return nil, err
	}
	if len(in.Paths) == 0 {
		return nil, bad("name the files or folders to bring back")
	}
	v := a.freshView(ctx)
	fs, err := filesAt(v, in.Paths)
	if err != nil {
		return nil, err
	}
	if !c.DryRun { // first, so a file that was being freed is one to bring back
		a.dropOffloads(in.Paths)
	}
	j := &job{By: c.Caller.App, All: []sol.FileOffload{}}
	j.Kind = sol.JobBringBack
	var bytes int64
	for _, f := range fs {
		a.mu.RLock()
		_, away := a.away[f.Path]
		e, here := a.index[f.Path]
		kept := a.keptLocked(f.Path)
		a.mu.RUnlock()
		if here && e.Blob == f.Blob && kept && !away {
			continue
		}
		bytes += f.Size
		j.All = append(j.All, sol.FileOffload{Path: f.Path, Blob: f.Blob, Size: f.Size, State: sol.OffloadWaiting})
	}
	if c.DryRun {
		return plan(planItem{Op: "bring-back", Path: strings.Join(in.Paths, ", "),
			Note: fmt.Sprintf("%d files, %d bytes: downloaded and kept on this device", len(j.All), bytes)}), nil
	}
	return a.startJob(ctx, j, in.Wait)
}

// dropOffloads takes what is at or under the paths out of offloads that are not finished: the
// person wants those files here.
func (a *App) dropOffloads(paths []string) {
	a.off.mu.Lock()
	changed := false
	for _, j := range a.off.jobs {
		if j.Finished() || j.Kind != sol.JobOffload {
			continue
		}
		if j.drop(func(p string) bool {
			return slices.ContainsFunc(paths, func(q string) bool { return under(p, q) })
		}, "a newer request took its place") > 0 {
			a.off.touch(j)
			changed = true
		}
	}
	a.off.mu.Unlock()
	if changed {
		_ = a.saveJobs()
		a.off.wakeJobs() // a paused job may have nothing left to wait for
	}
	_ = a.settled(a.ctx, func(_ *job, p string) bool {
		return slices.ContainsFunc(paths, func(q string) bool { return under(p, q) })
	})
}

// jobNews returns a job once it changed after rev, or after statusWait.
func (a *App) jobNews(ctx context.Context, id string, rev uint64, all bool) (sol.OffloadJob, error) {
	limit := time.NewTimer(statusWait)
	defer limit.Stop()
	for {
		a.off.mu.Lock()
		var j *job
		for _, x := range a.off.jobs {
			if x.ID == id {
				j = x
			}
		}
		if j == nil {
			a.off.mu.Unlock()
			return sol.OffloadJob{}, sol.Errorf("not_found", "no such offload")
		}
		r, changed := j.out(all), a.off.changed
		a.off.mu.Unlock()
		if rev == 0 || r.Rev > rev || r.Finished() {
			return r, nil
		}
		select {
		case <-changed:
		case <-limit.C:
			return r, nil
		case <-ctx.Done():
			return r, ctx.Err()
		case <-a.ctx.Done():
			return r, sol.Errorf("unavailable", "Files is stopping")
		}
	}
}

func (a *App) actOffloadStatus(ctx context.Context, c sol.Call) (any, error) {
	in, err := offloadArgs(c)
	if err != nil {
		return nil, err
	}
	if in.ID != "" {
		return a.jobNews(ctx, in.ID, in.After, in.All)
	}
	a.off.mu.Lock()
	jobs := []sol.OffloadJob{}
	for _, j := range slices.Backward(a.off.jobs) {
		jobs = append(jobs, j.out(in.All))
	}
	a.off.mu.Unlock()
	return map[string]any{"jobs": jobs}, nil
}

func (a *App) actOffloadCancel(ctx context.Context, c sol.Call) (any, error) {
	in, err := offloadArgs(c)
	if err != nil {
		return nil, err
	}
	if len(in.Paths) == 0 && in.ID == "" {
		return nil, bad("name the files or folders, or the id, to cancel")
	}
	match := func(p string) bool {
		return len(in.Paths) == 0 || slices.ContainsFunc(in.Paths, func(q string) bool { return under(p, q) })
	}
	n := 0
	a.off.mu.Lock()
	for _, j := range a.off.jobs {
		if j.Finished() || in.ID != "" && j.ID != in.ID {
			continue
		}
		if c.DryRun {
			for _, it := range j.All {
				if !finalItem(it.State) && match(it.Path) {
					n++
				}
			}
			continue
		}
		k := j.drop(match, "cancelled")
		if n += k; k == 0 {
			continue
		}
		if !slices.ContainsFunc(j.All, func(it sol.FileOffload) bool { return !finalItem(it.State) && !j.busy[it.Path] }) {
			j.ending = true
			if len(j.busy) == 0 {
				j.State, j.Message = sol.JobCancelled, ""
				if j.cancel != nil {
					j.cancel()
				}
			} // else the job ends once those files are done
		}
		a.off.touch(j)
	}
	a.off.mu.Unlock()
	if !c.DryRun {
		// A cancel that was answered frees nothing more.
		if err := a.settled(ctx, func(j *job, p string) bool { return (in.ID == "" || j.ID == in.ID) && match(p) }); err != nil {
			return nil, sol.Errorf("unavailable", "cancelled, but some files were still being freed: look at the offload's status")
		}
	}
	if c.DryRun {
		return plan(planItem{Op: "cancel", Note: fmt.Sprintf("%d files that are not finished", n)}), nil
	}
	if err := a.saveJobs(); err != nil {
		return nil, sol.Errorf("unavailable", "cancelled, but it could not be saved: check the free space on this device")
	}
	return map[string]any{"cancelled": n}, nil
}

// actOffloadCheck has the devices that keep my offloaded files read them back now.
func (a *App) actOffloadCheck(ctx context.Context, c sol.Call) (any, error) {
	in, err := offloadArgs(c)
	if err != nil {
		return nil, err
	}
	v := a.freshView(ctx)
	fs, err := filesAt(v, in.Paths)
	if err != nil {
		return nil, err
	}
	dev := ""
	if in.Device != "" {
		d, err := a.target(ctx, in.Device)
		if err != nil {
			return nil, err
		}
		dev = d.ID
	}
	byBlob := map[string][]string{}
	var hs []string
	for _, f := range fs {
		if _, here := a.idx(f.Path); dev == "" && here {
			continue // not offloaded
		}
		if byBlob[f.Blob] == nil {
			hs = append(hs, f.Blob)
		}
		byBlob[f.Blob] = append(byBlob[f.Blob], f.Path)
	}
	out := map[string]any{"checked": 0, "ok": 0, "problems": []sol.FileOffload{}}
	if len(hs) == 0 {
		return out, nil
	}
	res, err := a.api.CheckBlobs(ctx, sol.OffloadRequest{Device: dev, Hashes: hs}, nil)
	if err != nil {
		return nil, err
	}
	checked, okay, problems := 0, 0, []sol.FileOffload{}
	for _, u := range res {
		for _, p := range byBlob[u.Hash] {
			if dev == "" && u.Reason == sol.OffloadMissing && !a.offloadedAlready(p, u.Hash) {
				continue // online only without having been offloaded: nobody promised anything
			}
			checked++
			if u.State == sol.OffloadConfirmed {
				okay++
				continue
			}
			problems = append(problems, sol.FileOffload{Path: p, Blob: u.Hash, Size: u.Size, State: u.State, Reason: u.Reason, Message: u.Message})
		}
	}
	sort.Slice(problems, func(i, j int) bool { return problems[i].Path < problems[j].Path })
	out["checked"], out["ok"], out["problems"] = checked, okay, problems
	return out, nil
}
