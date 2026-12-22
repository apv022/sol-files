package files

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/apv022/sol/sdk/go/sol"
	"github.com/apv022/sol/sdk/go/sol/memsol"
)

// offJob decodes an answer of files.offload and friends.
func offJob(t *testing.T, out map[string]any) sol.OffloadJob {
	t.Helper()
	b, _ := json.Marshal(out)
	var j sol.OffloadJob
	if err := json.Unmarshal(b, &j); err != nil {
		t.Fatal(err)
	}
	return j
}

func (n *node) offload(t *testing.T, dev *memsol.Device, paths ...string) sol.OffloadJob {
	t.Helper()
	return offJob(t, n.must(t, "files.offload", map[string]any{"paths": paths, "device": dev.ID, "wait": true}))
}

func (n *node) bringBack(t *testing.T, paths ...string) sol.OffloadJob {
	t.Helper()
	return offJob(t, n.must(t, "files.bring_back", map[string]any{"paths": paths, "wait": true}))
}

func (n *node) jobNow(t *testing.T, id string) sol.OffloadJob {
	t.Helper()
	return offJob(t, n.must(t, "files.offload_status", map[string]any{"id": id, "all": true}))
}

func reasons(j sol.OffloadJob) string {
	var s []string
	for _, it := range j.Items {
		if it.State == sol.OffloadKept {
			s = append(s, it.Path+":"+it.Reason)
		}
	}
	return strings.Join(s, " ")
}

// deletes counts the entries of my tree that remove a path.
func (n *node) entries(t *testing.T, w *world) int {
	t.Helper()
	return len(treeEntries(t, n.api.API, w.alice.ID))
}

func shortRetry(t *testing.T) {
	old := stallRetry
	stallRetry = 20 * time.Millisecond
	t.Cleanup(func() { stallRetry = old })
}

// pair is my laptop (a) and anchor (b), with a folder both have.
func pair(t *testing.T) (*world, *node, *node) {
	t.Helper()
	w := newWorld()
	a, b := startNode(t, w.a1, nil), startNode(t, w.a2, nil)
	a.write(t, "Music/one.mp3", "first song")
	a.write(t, "Music/Album/two.mp3", "second song")
	a.write(t, "Notes.txt", "stays")
	waitFor(t, "b has everything", func() bool {
		return b.has("Music/one.mp3", "first song") && b.has("Music/Album/two.mp3", "second song") && b.has("Notes.txt", "stays")
	})
	a.settle(t)
	return w, a, b
}

func TestOffloadFreesOnlyAfterTheOtherDeviceConfirmed(t *testing.T) {
	w, a, b := pair(t)
	before := a.entries(t, w)
	var early []string
	w.a2.BeforeOffload(func(h string) {
		// The other device has not confirmed yet: everything must still be here.
		if !a.has("Music/one.mp3", "first song") || !a.has("Music/Album/two.mp3", "second song") {
			early = append(early, h)
		}
	})
	j := a.offload(t, w.a2, "Music")
	if j.State != sol.JobDone || j.Files != 2 || j.Done != 2 || j.Kept != 0 || j.Freed < 21 {
		t.Fatalf("job: %+v", j)
	}
	if len(early) != 0 {
		t.Fatal("files went before they were confirmed")
	}
	if !a.gone("Music/one.mp3") || !a.gone("Music") || !a.has("Notes.txt", "stays") {
		t.Fatalf("left on disk: %v", a.files())
	}
	for _, s := range []string{"first song", "second song"} {
		if w.a1.HasBlob(blobOf(s)) {
			t.Fatal("the daemon's own copy stayed")
		}
		if !w.a2.HasBlob(blobOf(s)) || !w.a2.KeepsFor(blobOf(s), w.a1) {
			t.Fatal("the other device does not hold it")
		}
	}
	a.settle(t)
	b.settle(t)
	if n := a.entries(t, w); n != before {
		t.Fatalf("offloading published %d entries", n-before)
	}
	if !b.has("Music/one.mp3", "first song") || !b.has("Music/Album/two.mp3", "second song") {
		t.Fatal("the other device lost files")
	}
	// Still listed, marked with who has it, and opens in ranges.
	if got := strings.Join(a.list(t, "Music"), ","); got != "Album/,one.mp3" {
		t.Fatalf("list: %s", got)
	}
	st := a.must(t, "files.stat", map[string]any{"path": "Music/one.mp3"})
	if st["held_by"] != w.a2.ID || st["held_by_name"] != "laptop2" || st["local"] == true {
		t.Fatalf("stat: %v", st)
	}
	if st = a.must(t, "files.stat", map[string]any{"path": "Music"}); st["offloaded"].(float64) != 2 {
		t.Fatalf("folder stat: %v", st)
	}
	rec := rawGet(t, a, "Music/one.mp3", "bytes=6-", true)
	if body, _ := io.ReadAll(rec.Body); rec.Code != http.StatusPartialContent || string(body) != "song" {
		t.Fatalf("range: %d %q", rec.Code, body)
	}
	// A restart and full scans change nothing.
	a.restart(t, w.a1)
	a.must(t, "files.sync", map[string]any{})
	a.settle(t)
	if !a.gone("Music/one.mp3") || a.entries(t, w) != before || !b.has("Music/one.mp3", "first song") {
		t.Fatal("a restart brought it back or deleted it")
	}
	// Asking again is a no-op.
	if j = a.offload(t, w.a2, "Music"); j.Files != 0 || j.State != sol.JobDone {
		t.Fatalf("again: %+v", j)
	}

	// Back on this device.
	j = a.bringBack(t, "Music")
	if j.State != sol.JobDone || j.Done != 2 || !a.has("Music/one.mp3", "first song") || !a.has("Music/Album/two.mp3", "second song") {
		t.Fatalf("bring back: %+v %v", j, a.files())
	}
	if w.a2.KeepsFor(blobOf("first song"), w.a1) {
		t.Fatal("the other device was not told")
	}
	a.settle(t)
	if a.entries(t, w) != before {
		t.Fatal("bringing back published something")
	}
	a.write(t, "Music/one.mp3", "edited after it came back")
	waitFor(t, "edits sync again", func() bool { return b.has("Music/one.mp3", "edited after it came back") })
}

func TestOffloadOneFileOfAKeptFolder(t *testing.T) {
	w, a, b := pair(t)
	a.offload(t, w.a2, "Music/one.mp3")
	if !a.gone("Music/one.mp3") || !a.has("Music/Album/two.mp3", "second song") {
		t.Fatal("wrong files went")
	}
	// New songs in the folder still arrive, and an edit elsewhere does not download the
	// offloaded one again.
	b.write(t, "Music/three.mp3", "third song")
	waitFor(t, "new song arrives", func() bool { return a.has("Music/three.mp3", "third song") })
	b.write(t, "Music/one.mp3", "a better take")
	waitFor(t, "a knows the edit", func() bool {
		f := a.app.getView().files["Music/one.mp3"]
		return f != nil && f.Blob == blobOf("a better take")
	})
	a.settle(t)
	if !a.gone("Music/one.mp3") {
		t.Fatal("an edit elsewhere brought it back")
	}
	if st := a.must(t, "files.stat", map[string]any{"path": "Music/one.mp3"}); st["held_by"] != nil {
		t.Fatalf("the new version is not one that was confirmed: %v", st)
	}
	rec := rawGet(t, a, "Music/one.mp3", "", true)
	if body, _ := io.ReadAll(rec.Body); string(body) != "a better take" {
		t.Fatalf("reads %q", body)
	}
}

func TestOffloadKeepsWhatCannotBeConfirmed(t *testing.T) {
	for _, reason := range []string{sol.OffloadFull, sol.OffloadOldVersion, sol.OffloadRefused, sol.OffloadDamaged} {
		w, a, _ := pair(t)
		var once sync.Once
		w.a2.BeforeOffload(func(string) { once.Do(func() { w.a2.RefuseOffload(reason, "because") }) })
		j := a.offload(t, w.a2, "Music")
		if j.State != sol.JobDone || j.Done != 0 || j.Kept != 2 || len(j.Items) != 2 || j.Items[0].Reason != reason || j.Items[0].Message != "because" {
			t.Fatalf("%s: %+v", reason, j)
		}
		if !a.has("Music/one.mp3", "first song") || !w.a1.HasBlob(blobOf("first song")) {
			t.Fatalf("%s: freed anyway", reason)
		}
		// Known before the start, it is an error at once.
		out, code := a.act(t, "files.offload", map[string]any{"paths": []string{"Music"}, "device": w.a2.ID}, false)
		if code == 200 || !strings.Contains(fmt.Sprint(out), "because") {
			t.Fatalf("%s: %d %v", reason, code, out)
		}
	}
}

func TestOffloadNeverTakesAFileThatChanged(t *testing.T) {
	w, a, b := pair(t)
	// Edited, replaced, removed and added while the other device was checking.
	a.write(t, "Music/three.mp3", "third song")
	a.write(t, "Music/four.mp3", "fourth song")
	waitFor(t, "synced", func() bool { return b.has("Music/four.mp3", "fourth song") && b.has("Music/three.mp3", "third song") })
	a.settle(t)
	var once sync.Once
	w.a2.BeforeOffload(func(string) {
		once.Do(func() {
			a.write(t, "Music/one.mp3", "edited while checking")
			a.write(t, "Music/three.mp3", "THIRD SONG") // same size
			_ = os.Remove(a.path("Music/four.mp3"))
			a.write(t, "Music/new.mp3", "added while checking")
		})
	})
	j := a.offload(t, w.a2, "Music")
	if j.State != sol.JobDone || j.Done != 1 || j.Kept != 3 {
		t.Fatalf("job: %+v", j)
	}
	if got := reasons(j); got != "Music/four.mp3:changed Music/one.mp3:changed Music/three.mp3:changed" {
		t.Fatalf("reasons: %s", got)
	}
	if !a.has("Music/one.mp3", "edited while checking") || !a.has("Music/three.mp3", "THIRD SONG") || !a.has("Music/new.mp3", "added while checking") {
		t.Fatalf("an edit was lost: %v", a.files())
	}
	waitFor(t, "edits reach the other device", func() bool {
		return b.has("Music/one.mp3", "edited while checking") && b.has("Music/three.mp3", "THIRD SONG") &&
			b.has("Music/new.mp3", "added while checking") && b.gone("Music/four.mp3")
	})
	if !b.has("Music/Album/two.mp3", "second song") {
		t.Fatal("the offloaded one is gone elsewhere")
	}
}

func TestOffloadWaitsForTheDeviceAcrossARestart(t *testing.T) {
	w, a, _ := pair(t)
	w.a2.SetOnline(false)
	j := offJob(t, a.must(t, "files.offload", map[string]any{"paths": []string{"Music"}, "device": w.a2.ID}))
	waitFor(t, "paused", func() bool { return a.jobNow(t, j.ID).State == sol.JobPaused })
	if p := a.jobNow(t, j.ID); !strings.Contains(p.Message, "laptop2 is not connected") || p.Done != 0 {
		t.Fatalf("paused job: %+v", p)
	}
	a.settle(t)
	if !a.has("Music/one.mp3", "first song") {
		t.Fatal("freed while the other device was away")
	}
	a.restart(t, w.a1)
	waitFor(t, "paused again", func() bool { return a.jobNow(t, j.ID).State == sol.JobPaused })
	// One of the files is edited meanwhile: that one stays.
	a.write(t, "Music/one.mp3", "edited while waiting")
	a.settle(t)
	w.a2.SetOnline(true)
	waitFor(t, "goes on by itself", func() bool { return a.jobNow(t, j.ID).State == sol.JobDone })
	p := a.jobNow(t, j.ID)
	if p.Done != 1 || reasons(p) != "Music/one.mp3:changed" || !a.gone("Music/Album/two.mp3") || !a.has("Music/one.mp3", "edited while waiting") {
		t.Fatalf("after: %+v %v", p, a.files())
	}
}

func TestOffloadJobSurvivesAStartWithoutTheDaemon(t *testing.T) {
	shortRetry(t)
	w, a, _ := pair(t)
	w.a2.SetOnline(false)
	j := offJob(t, a.must(t, "files.offload", map[string]any{"paths": []string{"Music"}, "device": w.a2.ID}))
	a.app.Stop()
	w.a2.SetOnline(true)
	a.api.down.Store(true)
	a.restart(t, w.a1)
	time.Sleep(60 * time.Millisecond)
	if p := a.jobNow(t, j.ID); p.Kept != 0 || p.Finished() {
		t.Fatalf("gave up while the tree was unknown: %+v", p)
	}
	a.api.down.Store(false)
	waitFor(t, "done", func() bool { p := a.jobNow(t, j.ID); return p.State == sol.JobDone && p.Done == 2 })
}

func TestOffloadCancel(t *testing.T) {
	w, a, _ := pair(t)
	w.a2.SetOnline(false)
	j := offJob(t, a.must(t, "files.offload", map[string]any{"paths": []string{"Music"}, "device": w.a2.ID}))
	if out, _ := a.act(t, "files.offload_cancel", map[string]any{"paths": []string{"Music/Album"}}, true); !strings.Contains(fmt.Sprint(out), "1 files") {
		t.Fatalf("dry run: %v", out)
	}
	if out := a.must(t, "files.offload_cancel", map[string]any{"paths": []string{"Music/Album"}}); out["cancelled"].(float64) != 1 {
		t.Fatalf("cancel: %v", out)
	}
	w.a2.SetOnline(true)
	waitFor(t, "rest goes on", func() bool { return a.jobNow(t, j.ID).State == sol.JobDone })
	if !a.gone("Music/one.mp3") || !a.has("Music/Album/two.mp3", "second song") {
		t.Fatalf("after partial cancel: %v", a.files())
	}

	// Cancelled while the other device is checking: the file stays and the promise is returned.
	entered, resume := make(chan struct{}), make(chan struct{})
	w.a2.BeforeOffload(func(string) { close(entered); <-resume })
	j = offJob(t, a.must(t, "files.offload", map[string]any{"paths": []string{"Notes.txt"}, "device": w.a2.ID}))
	<-entered
	a.must(t, "files.offload_cancel", map[string]any{"id": j.ID})
	close(resume)
	if p := a.jobNow(t, j.ID); p.State != sol.JobCancelled {
		t.Fatalf("state: %+v", p)
	}
	w.a2.BeforeOffload(nil)
	waitFor(t, "promise returned", func() bool {
		return w.a1.HasBlob(blobOf("stays")) && !w.a2.KeepsFor(blobOf("stays"), w.a1)
	})
	a.settle(t)
	if !a.has("Notes.txt", "stays") {
		t.Fatal("a cancelled file went")
	}
	if _, code := a.act(t, "files.offload_cancel", map[string]any{}, false); code == 200 {
		t.Fatal("cancel without a name")
	}
}

// TestOffloadCrashes stops Files dead at every step (a panic in the hook, no clean stop, no save)
// and starts it again on what the disk holds.
func TestOffloadCrashes(t *testing.T) {
	for _, at := range []string{"marked", "removed"} {
		for _, how := range []string{"offload", "keep"} {
			t.Run(how+"-"+at, func(t *testing.T) {
				w, a, b := pair(t)
				before := a.entries(t, w)
				// "Crash": copy the data directory as it is at that moment, and go on from the copy.
				var data string
				var once sync.Once
				SetTestStage(func(s string) {
					if s == at {
						once.Do(func() {
							data = t.TempDir()
							if out, err := exec.Command("cp", "-a", a.data+"/.", data).CombinedOutput(); err != nil {
								t.Errorf("cp: %v %s", err, out)
							}
							if at == "marked" && !a.has("Music/one.mp3", "first song") {
								t.Error("gone before it was recorded")
							}
							// Everything after this moment did not happen.
							a.api.down.Store(true)
							root := t.TempDir()
							if out, err := exec.Command("cp", "-a", a.root+"/.", root).CombinedOutput(); err != nil {
								t.Errorf("cp: %v %s", err, out)
							}
							a.root = root
						})
					}
				})
				defer SetTestStage(nil)
				if how == "offload" {
					a.act(t, "files.offload", map[string]any{"paths": []string{"Music"}, "device": w.a2.ID, "wait": true}, false)
				} else {
					a.act(t, "files.keep", map[string]any{"path": "Music", "keep": false}, false)
				}
				if data == "" {
					t.Fatal("the hook did not run")
				}
				SetTestStage(nil)
				a.app.Stop()
				a.data = data
				a.api.down.Store(false)
				a.restart(t, w.a1)
				a.must(t, "files.sync", map[string]any{})
				a.settle(t)
				b.settle(t)
				if n := a.entries(t, w); n != before {
					t.Fatalf("the crash published %d entries", n-before)
				}
				if !b.has("Music/one.mp3", "first song") || !b.has("Music/Album/two.mp3", "second song") {
					t.Fatal("the crash deleted files elsewhere")
				}
				if got := strings.Join(a.list(t, "Music"), ","); got != "Album/,one.mp3" {
					t.Fatalf("list: %s", got)
				}
				if how == "offload" {
					// The unfinished job goes on: in the end the copies are gone.
					waitFor(t, "job finished", func() bool { return a.gone("Music/one.mp3") && a.gone("Music/Album/two.mp3") })
				}
			})
		}
	}
}

// bigFile is content large enough for a rename to be followed.
func bigFile(s string) string { return strings.Repeat(s+" ", int(moveMin)/len(s)) }

func TestOffloadedFilesMovedAndDeletedElsewhere(t *testing.T) {
	w := newWorld()
	a, b := startNode(t, w.a1, nil), startNode(t, w.a2, nil)
	one, two := bigFile("first song"), bigFile("second song")
	a.write(t, "Music/one.mp3", one)
	a.write(t, "Music/Album/two.mp3", two)
	a.write(t, "Music/cover.jpg", "small")
	waitFor(t, "b has everything", func() bool {
		return b.has("Music/one.mp3", one) && b.has("Music/Album/two.mp3", two) && b.has("Music/cover.jpg", "small")
	})
	a.offload(t, w.a2, "Music")
	// Renamed on the device that has it: stays online only here.
	if err := os.Rename(b.path("Music"), b.path("Songs")); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "a knows", func() bool {
		v := a.app.getView()
		return v.files["Songs/one.mp3"] != nil && v.files["Songs/Album/two.mp3"] != nil && v.files["Music/one.mp3"] == nil
	})
	a.settle(t)
	if !a.gone("Songs/one.mp3") || !a.gone("Songs/Album/two.mp3") {
		t.Fatalf("a move elsewhere downloaded: %v", a.files())
	}
	if st := a.must(t, "files.stat", map[string]any{"path": "Songs/one.mp3"}); st["held_by"] != w.a2.ID {
		t.Fatalf("stat: %v", st)
	}
	// Moved here, by an action.
	a.must(t, "files.move", map[string]any{"from": "Songs/one.mp3", "to": "Songs/uno.mp3"})
	waitFor(t, "b follows", func() bool { return b.has("Songs/uno.mp3", one) && b.gone("Songs/one.mp3") })
	a.settle(t)
	if !a.gone("Songs/uno.mp3") {
		t.Fatal("moving it here downloaded it")
	}
	a.restart(t, w.a1)
	a.settle(t)
	if !a.gone("Songs/uno.mp3") {
		t.Fatal("a restart after a move downloaded it")
	}
	// Deleted here: a deletion like any other, with the Trash behind it.
	a.must(t, "files.delete", map[string]any{"paths": []string{"Songs/uno.mp3"}})
	waitFor(t, "b deletes", func() bool { return b.gone("Songs/uno.mp3") })
	tr := a.must(t, "files.trash_list", map[string]any{})
	if !strings.Contains(fmt.Sprint(tr), "uno.mp3") {
		t.Fatalf("trash: %v", tr)
	}
}

// TestCopyOfAnOffloadedFileArrives: only a move is followed. A copy made elsewhere is a file of
// its own, and a small file never waits.
func TestCopyOfAnOffloadedFileArrives(t *testing.T) {
	old := moveWait
	moveWait = 400 * time.Millisecond
	t.Cleanup(func() { moveWait = old })
	w := newWorld()
	a, b := startNode(t, w.a1, nil), startNode(t, w.a2, nil)
	one := bigFile("first song")
	a.write(t, "Music/one.mp3", one)
	a.write(t, "Music/empty", "")
	waitFor(t, "b has it", func() bool { return b.has("Music/one.mp3", one) && b.has("Music/empty", "") })
	a.offload(t, w.a2, "Music")
	b.write(t, "Other/copy.mp3", one)
	b.write(t, "Other/empty", "")
	waitFor(t, "small copy", func() bool { return a.has("Other/empty", "") })
	waitFor(t, "large copy", func() bool { return a.has("Other/copy.mp3", one) })
	if !a.gone("Music/one.mp3") || !a.gone("Music/empty") {
		t.Fatal("the offloaded ones came back too")
	}
}

func TestKeepTakesOffloadedFilesBack(t *testing.T) {
	w, a, _ := pair(t)
	a.offload(t, w.a2, "Music")
	a.must(t, "files.keep", map[string]any{"path": "Music", "keep": true})
	if !a.has("Music/one.mp3", "first song") || !a.has("Music/Album/two.mp3", "second song") {
		t.Fatalf("keep: %v", a.files())
	}
	if w.a2.KeepsFor(blobOf("first song"), w.a1) {
		t.Fatal("still held for me")
	}
	a.settle(t)
	if st := a.must(t, "files.stat", map[string]any{"path": "Music/one.mp3"}); st["held_by"] != nil || st["local"] != true {
		t.Fatalf("stat: %v", st)
	}
}

func TestBringBackWaitsAndReportsAFullDisk(t *testing.T) {
	w, a, _ := pair(t)
	a.offload(t, w.a2, "Music")
	w.a2.SetOnline(false)
	j := a.bringBack(t, "Music")
	if j.State != sol.JobPaused || !strings.Contains(j.Message, "laptop2 has it and is not connected") {
		t.Fatalf("job: %+v", j)
	}
	if a.has("Music/one.mp3", "first song") {
		t.Fatal("from where?")
	}
	w.a2.SetOnline(true)
	waitFor(t, "comes back", func() bool {
		return a.has("Music/one.mp3", "first song") && a.has("Music/Album/two.mp3", "second song")
	})
}

func TestNewRequestTakesOverFromAnOlderOne(t *testing.T) {
	w, a, _ := pair(t)
	w.a2.SetOnline(false)
	j1 := offJob(t, a.must(t, "files.offload", map[string]any{"paths": []string{"Music"}, "device": w.a2.ID}))
	// The person changes their mind: "keep Music here".
	j2 := a.bringBack(t, "Music")
	if j2.State != sol.JobDone {
		t.Fatalf("bring back of files that are here: %+v", j2)
	}
	w.a2.SetOnline(true)
	a.settle(t)
	if p := a.jobNow(t, j1.ID); p.State != sol.JobDone && p.State != sol.JobCancelled || p.Done != 0 {
		t.Fatalf("the old request went on: %+v", p)
	}
	if !a.has("Music/one.mp3", "first song") {
		t.Fatal("offloaded after the person asked to keep it")
	}
	// So does "Keep on this device".
	w.a2.SetOnline(false)
	j1 = offJob(t, a.must(t, "files.offload", map[string]any{"paths": []string{"Music"}, "device": w.a2.ID}))
	a.must(t, "files.keep", map[string]any{"path": "Music", "keep": true})
	w.a2.SetOnline(true)
	waitFor(t, "old request ends", func() bool { return a.jobNow(t, j1.ID).Finished() })
	if p := a.jobNow(t, j1.ID); p.Done != 0 || !a.has("Music/one.mp3", "first song") {
		t.Fatalf("offloaded after the person asked to keep the folder: %+v", p)
	}
}

func TestOffloadArguments(t *testing.T) {
	w, a, _ := pair(t)
	call := func(args map[string]any) (map[string]any, int) { return a.act(t, "files.offload", args, false) }
	for _, args := range []map[string]any{
		{"paths": []string{}},
		{"paths": []string{"Nope"}, "device": w.a2.ID},
		{"paths": []string{""}, "device": w.a2.ID},
		{"paths": []string{"../x"}, "device": w.a2.ID},
		{"paths": []string{"Shared/bob/x"}, "device": w.a2.ID},
		{"paths": []string{".sol"}, "device": w.a2.ID},
		{"paths": []string{"Notes"}, "device": w.a2.ID},
		{"paths": []string{"Music"}, "device": w.a1.ID},
		{"paths": []string{"Music"}, "device": w.b1.ID},
		{"paths": []string{"Music"}, "device": "nobody"},
		{"paths": []string{"Music"}}, // no anchor to default to
	} {
		if out, code := call(args); code == 200 {
			t.Errorf("%v: %v", args, out)
		}
	}
	if !a.has("Music/one.mp3", "first song") {
		t.Fatal("a refused call freed something")
	}
	// A dry run says what would happen and does nothing.
	out, code := a.act(t, "files.offload", map[string]any{"paths": []string{"Music"}, "device": "LAPTOP2"}, true)
	if code != 200 || !strings.Contains(fmt.Sprint(out), "2 files") || !strings.Contains(fmt.Sprint(out), "laptop2") {
		t.Fatalf("dry run: %d %v", code, out)
	}
	if js := a.must(t, "files.offload_status", map[string]any{}); len(js["jobs"].([]any)) != 0 {
		t.Fatalf("jobs: %v", js)
	}
	// The anchor is the default.
	anchor := w.alice.AddDevice("server", true)
	j := offJob(t, a.must(t, "files.offload", map[string]any{"paths": []string{"Music", "Music/one.mp3"}, "wait": true}))
	if j.Device != anchor.ID || j.Files != 2 || !anchor.KeepsFor(blobOf("first song"), w.a1) {
		t.Fatalf("anchor: %+v", j)
	}
	ds := a.must(t, "files.offload_devices", map[string]any{})["devices"].([]any)
	if len(ds) != 2 || ds[0].(map[string]any)["name"] != "server" {
		t.Fatalf("devices: %v", ds)
	}
}

func TestOffloadCheck(t *testing.T) {
	w, a, _ := pair(t)
	a.offload(t, w.a2, "Music")
	out := a.must(t, "files.offload_check", map[string]any{"paths": []string{"Music"}})
	if out["checked"].(float64) != 2 || out["ok"].(float64) != 2 {
		t.Fatalf("check: %v", out)
	}
	// An older Files that ran in between forgot which files were offloaded; Sol did not.
	a.app.Stop()
	b, err := os.ReadFile(a.app.statePath())
	if err != nil {
		t.Fatal(err)
	}
	var st map[string]json.RawMessage
	if err := json.Unmarshal(b, &st); err != nil || st["away"] == nil {
		t.Fatalf("state: %s %v", b, err)
	}
	delete(st, "away")
	b, _ = json.Marshal(st)
	if err := os.WriteFile(a.app.statePath(), b, 0o600); err != nil {
		t.Fatal(err)
	}
	a.restart(t, w.a1)
	if out = a.must(t, "files.offload_check", map[string]any{"paths": []string{"Music"}}); out["ok"].(float64) != 2 {
		t.Fatalf("check after an older Files: %v", out)
	}
	if !a.gone("Music/one.mp3") {
		t.Fatal("an older Files in between brought it back")
	}
	w.a2.SetOnline(false)
	out = a.must(t, "files.offload_check", map[string]any{"paths": []string{"Music/one.mp3"}})
	if out["ok"].(float64) != 0 || len(out["problems"].([]any)) != 1 {
		t.Fatalf("check while away: %v", out)
	}
}

// TestOffloadRefusesAnOldApproval: a yes given long after the question frees nothing.
func TestOffloadRefusesAnOldApproval(t *testing.T) {
	w, a, _ := pair(t)
	call := func(asked time.Time) int {
		r := httptest.NewRequest("POST", "/_sol/actions/files.offload", strings.NewReader(fmt.Sprintf(`{"paths":["Music/one.mp3"],"device":%q,"wait":true}`, w.a2.ID)))
		r.Header.Set("Sol-Self", "1")
		r.Header.Set("Sol-App", "ares")
		r.Header.Set("Sol-Requested", asked.UTC().Format(time.RFC3339Nano))
		rec := httptest.NewRecorder()
		a.app.Handler().ServeHTTP(rec, r)
		return rec.Code
	}
	if code := call(time.Now().Add(-11 * time.Minute)); code != 409 || !a.has("Music/one.mp3", "first song") {
		t.Fatalf("old approval: %d", code)
	}
	if code := call(time.Now().Add(-time.Minute)); code != 200 || !a.gone("Music/one.mp3") {
		t.Fatalf("fresh approval: %d", code)
	}
}

// TestAnotherAppOffloadsItsFolder is what Ares does, over the SDK calls.
func TestAnotherAppOffloadsItsFolder(t *testing.T) {
	w, a, _ := pair(t)
	w.alice.Install(a.app.manifest, a.app.Handler())
	player := &sol.Manifest{ID: "player", Name: "Player", Version: "1.0.0", Exec: "builtin:player", Scopes: []string{"actions"},
		Folders: []sol.FolderAccess{{Path: "Music", Mode: "write"}}}
	w.alice.Install(player, http.NotFoundHandler())
	api := w.a1.Client("player")
	ctx := context.Background()
	ds, err := sol.OffloadDevices(ctx, api)
	if err != nil || len(ds) != 1 || !ds[0].OK {
		t.Fatalf("devices: %+v %v", ds, err)
	}
	j, err := sol.OffloadFiles(ctx, api, ds[0].ID, "Music/one.mp3", "Music/Album")
	for err == nil && !j.Finished() {
		j, err = sol.OffloadStatus(ctx, api, j.ID, j.Rev)
	}
	if err != nil || j.Done != 2 || !a.gone("Music/one.mp3") {
		t.Fatalf("offload: %+v %v", j, err)
	}
	j, err = sol.BringBackFiles(ctx, api, "Music")
	for err == nil && !j.Finished() {
		j, err = sol.OffloadStatus(ctx, api, j.ID, j.Rev)
	}
	if err != nil || j.Done != 2 || !a.has("Music/one.mp3", "first song") {
		t.Fatalf("bring back: %+v %v", j, err)
	}
	if err := sol.CancelOffload(ctx, api, "Music"); err != nil {
		t.Fatal(err)
	}
	// Anything outside its folder needs the person.
	for _, paths := range [][]string{{"Notes.txt"}, {"Music/one.mp3", "Notes.txt"}, {"Music/../Notes.txt"}, {"Musical"}} {
		var need *sol.ApprovalNeeded
		if _, err := sol.OffloadFiles(ctx, api, ds[0].ID, paths...); !errors.As(err, &need) || need.ID == "" {
			t.Errorf("%v: %v", paths, err)
		}
	}
	if !a.has("Notes.txt", "stays") {
		t.Fatal("offloaded without approval")
	}
	// Approved in the Inbox, it runs.
	_, err = sol.OffloadFiles(ctx, api, ds[0].ID, "Notes.txt")
	var need *sol.ApprovalNeeded
	if !errors.As(err, &need) {
		t.Fatal(err)
	}
	if err := w.alice.Answer(need.ID, true); err != nil {
		t.Fatal(err)
	}
	waitFor(t, "approved offload", func() bool { return a.gone("Notes.txt") })
	// Read access to the folder is not enough.
	player.Folders[0].Mode = "read"
	if _, err := sol.OffloadFiles(ctx, api, ds[0].ID, "Music/one.mp3"); !errors.As(err, &need) {
		t.Fatalf("read-only folder: %v", err)
	}
}

func TestOffloadALargeLibrary(t *testing.T) {
	w := newWorld()
	a := startNode(t, w.a1, func(c *Config) { c.Debounce = 200 * time.Millisecond })
	const n = 1500
	for i := range n {
		a.write(t, fmt.Sprintf("Music/%02d/%04d.mp3", i%40, i), fmt.Sprintf("song %d", i/2)) // every content twice
	}
	a.must(t, "files.sync", map[string]any{})
	waitFor(t, "published", func() bool { return len(a.app.getView().files) == n })
	j := a.offload(t, w.a2, "Music")
	for !j.Finished() {
		j = offJob(t, a.must(t, "files.offload_status", map[string]any{"id": j.ID, "after": j.Rev}))
	}
	if j.Done != n || len(a.files()) != 0 {
		t.Fatalf("job: %d of %d, kept %d, left %d", j.Done, j.Files, j.Kept, len(a.files()))
	}
	before := a.entries(t, w)
	a.restart(t, w.a1)
	a.settle(t)
	if a.entries(t, w) != before || len(a.app.getView().files) != n {
		t.Fatal("a restart changed the library")
	}
}

// TestOffloadStorm edits, offloads, brings back, cancels, disconnects and restarts at random on
// two devices, and checks that every file's last content is readable everywhere at the end.
func TestOffloadStorm(t *testing.T) {
	shortRetry(t)
	seed := uint64(time.Now().UnixNano())
	r := rand.New(rand.NewPCG(seed, 1))
	t.Logf("seed %d", seed)
	w := newWorld()
	a, b := startNode(t, w.a1, nil), startNode(t, w.a2, nil)
	nodes, devs := []*node{a, b}, []*memsol.Device{w.a1, w.a2}
	want := map[string]string{}
	const files = 12
	name := func(i int) string { return fmt.Sprintf("Lib/%d/f%d", i%3, i) }
	for i := range files {
		want[name(i)] = fmt.Sprintf("v0 of %d", i)
		a.write(t, name(i), want[name(i)])
	}
	synced := func() bool {
		for _, n := range nodes {
			v := n.app.getView()
			for p, c := range want {
				if f := v.files[p]; f == nil || f.Blob != blobOf(c) {
					return false
				}
			}
		}
		return true
	}
	waitFor(t, "first sync", synced)
	paths := func() []string {
		return [][]string{{"Lib"}, {"Lib/0"}, {"Lib/1", "Lib/2"}, {name(r.IntN(files))}}[r.IntN(4)]
	}
	for step := range 150 {
		k := r.IntN(2)
		n, other := nodes[k], devs[1-k]
		switch r.IntN(9) {
		case 0, 1, 2:
			n.act(t, "files.offload", map[string]any{"paths": paths(), "device": other.ID, "wait": r.IntN(2) == 0}, false)
		case 3, 4:
			n.act(t, "files.bring_back", map[string]any{"paths": paths(), "wait": r.IntN(2) == 0}, false)
		case 5:
			waitFor(t, "in step before an edit", synced) // no conflicts wanted here
			p := name(r.IntN(files))
			want[p] = fmt.Sprintf("v%d of %s", step, p)
			n.must(t, "files.write", map[string]any{"path": p, "text": want[p]})
		case 6:
			n.act(t, "files.offload_cancel", map[string]any{"paths": paths()}, false)
		case 7:
			other.SetOnline(false)
			time.Sleep(time.Duration(r.IntN(4)) * time.Millisecond)
			other.SetOnline(true)
		case 8:
			if r.IntN(3) == 0 {
				n.restart(t, devs[k])
			}
		}
		// At no moment does the last copy go.
		for p, c := range want {
			if !w.a1.HasBlob(blobOf(c)) && !w.a2.HasBlob(blobOf(c)) {
				t.Fatalf("step %d: nobody has %s any more", step, p)
			}
		}
	}
	waitFor(t, "in step at the end", synced)
	for _, n := range nodes {
		j := n.bringBack(t, "Lib")
		waitFor(t, "all back", func() bool { p := n.jobNow(t, j.ID); return p.Finished() && p.Kept == 0 })
	}
	for i, n := range nodes {
		for p, c := range want {
			if !n.has(p, c) {
				got, ok := n.read(p)
				t.Errorf("node %d: %s is %q (%v), want %q", i, p, got, ok, c)
			}
		}
	}
	if fs := a.files(); !slices.Equal(fs, b.files()) || len(fs) != files {
		t.Fatalf("folders differ: %v %v", fs, b.files())
	}
}
