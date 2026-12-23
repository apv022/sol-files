package files

import (
	"fmt"
	"math/rand/v2"
	"os/exec"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/apv022/sol/sdk/go/sol"
)

// tells compares what a job says with what is in the folder.
func (n *node) tells(t *testing.T, when, id string) sol.OffloadJob {
	t.Helper()
	j := n.jobNow(t, id)
	for _, it := range j.Items {
		if (it.State == sol.OffloadDone) != n.gone(it.Path) {
			t.Fatalf("%s: %s is %s (%s), gone from the folder: %v", when, it.Path, it.State, it.Reason, n.gone(it.Path))
		}
	}
	return j
}

func album(t *testing.T, a, b *node, n, size int) (paths []string) {
	t.Helper()
	for i := range n {
		p := fmt.Sprintf("Songs/%02d.flac", i)
		a.write(t, p, strings.Repeat(fmt.Sprintf("song %02d ", i), size/8))
		paths = append(paths, p)
	}
	waitFor(t, "the songs on b", func() bool {
		return !slices.ContainsFunc(paths, func(p string) bool { return b.gone(p) })
	})
	return paths
}

// crashCopy goes on from what the disk holds now, as after a power cut.
func (n *node) crashCopy(t *testing.T) (data, root string) {
	t.Helper()
	data, root = t.TempDir(), t.TempDir()
	for from, to := range map[string]string{n.data: data, n.root: root} {
		if out, err := exec.Command("cp", "-a", from+"/.", to).CombinedOutput(); err != nil {
			t.Fatalf("cp: %v %s", err, out)
		}
	}
	return data, root
}

// A cancel at every step of an offload: once it is answered nothing more is freed, and what the
// offload says of each file is what the folder shows, then, later and after a power cut.
func TestCancelAtEveryStep(t *testing.T) {
	steps := []struct {
		at  string
		nth int
	}{{"asking", 1}, {"asking", 3}, {"checked", 1}, {"begun", 1}, {"marked", 1}, {"removing", 1}, {"removing", 3}, {"removed", 1}}
	for _, how := range []string{"all", "one", "bring back"} {
		for _, step := range steps {
			t.Run(fmt.Sprintf("%s-%s-%d", how, step.at, step.nth), func(t *testing.T) {
				w, a, b := pair(t)
				paths := album(t, a, b, 4, 4096)
				var mu sync.Mutex
				seen, answered := 0, make(chan struct{})
				var id string
				cancel := func() {
					defer close(answered)
					switch how {
					case "all":
						a.must(t, "files.offload_cancel", map[string]any{"paths": paths})
					case "one":
						a.must(t, "files.offload_cancel", map[string]any{"paths": paths[2:3]})
					default:
						a.must(t, "files.bring_back", map[string]any{"paths": paths})
					}
				}
				hit := func() {
					mu.Lock()
					seen++
					now := seen == step.nth
					mu.Unlock()
					if !now {
						return
					}
					go cancel()
					// The cancel is in by now: answered, or waiting for this step to end.
					select {
					case <-answered:
					case <-time.After(60 * time.Millisecond):
					}
				}
				if step.at == "asking" {
					w.a2.BeforeOffload(func(string) { hit() })
				} else {
					SetTestStage(func(s string) {
						if s == step.at {
							hit()
						}
					})
				}
				t.Cleanup(func() { SetTestStage(nil) })
				id = offJob(t, a.must(t, "files.offload", map[string]any{"paths": paths, "device": w.a2.ID})).ID
				select {
				case <-answered:
				case <-time.After(10 * time.Second):
					t.Fatal("the cancel was not answered")
				}
				w.a2.BeforeOffload(nil)
				SetTestStage(nil)
				if how == "bring back" {
					waitFor(t, "all of it here", func() bool {
						return !slices.ContainsFunc(paths, a.gone) && a.jobNow(t, id).Finished()
					})
					a.settle(t)
					if slices.ContainsFunc(paths, a.gone) {
						t.Fatalf("freed after it was asked back: %v", a.files())
					}
					return
				}
				if how == "one" {
					before := a.gone(paths[2])
					waitFor(t, "the others", func() bool { return a.jobNow(t, id).State == sol.JobDone })
					a.settle(t)
					j := a.tells(t, "at the end", id)
					if a.gone(paths[2]) != before || j.Done+j.Kept != 4 || j.Done < 3 {
						t.Fatalf("gone was %v, now %v: %+v", before, a.gone(paths[2]), j)
					}
					return
				}
				data, root := a.crashCopy(t)
				before := a.files()
				first := a.tells(t, "at once", id)
				if !first.Finished() {
					waitFor(t, "the end of the job", func() bool { return a.jobNow(t, id).Finished() })
				}
				time.Sleep(50 * time.Millisecond)
				a.settle(t)
				if got := a.files(); !slices.Equal(got, before) {
					t.Fatalf("freed after the cancel was answered: %v, then %v", before, got)
				}
				j := a.tells(t, "later", id)
				for i, p := range paths {
					h := blobOf(strings.Repeat(fmt.Sprintf("song %02d ", i), 512))
					if !a.gone(p) {
						waitFor(t, "the promise for a file that stayed returned", func() bool { return w.a1.HasBlob(h) && !w.a2.KeepsFor(h, w.a1) })
					} else if !w.a2.KeepsFor(h, w.a1) {
						t.Fatalf("nobody keeps %s", p)
					}
				}
				if j.Kept == 0 && j.State != sol.JobDone || j.Kept > 0 && j.State != sol.JobCancelled {
					t.Fatalf("job: %+v", j)
				}
				a.app.Stop()
				a.data, a.root = data, root
				a.restart(t, w.a1)
				a.settle(t)
				time.Sleep(50 * time.Millisecond)
				a.settle(t)
				a.tells(t, "after a power cut", id)
				if got := a.files(); !slices.Equal(got, before) {
					t.Fatalf("after a power cut: %v, want %v", got, before)
				}
				for i, p := range paths {
					if want := strings.Repeat(fmt.Sprintf("song %02d ", i), 512); !b.has(p, want) || !a.gone(p) && !a.has(p, want) {
						t.Fatalf("%s is not whole", p)
					}
				}
			})
		}
	}
}

// The same at random moments, over and over, with files that take a while to read.
func TestCancelAtRandom(t *testing.T) {
	w, a, b := pair(t)
	paths := album(t, a, b, 6, 1<<20)
	seed := uint64(time.Now().UnixNano())
	t.Logf("seed %d", seed)
	r := rand.New(rand.NewPCG(seed, 1))
	some, end := 0, time.Now().Add(5*time.Second)
	for time.Now().Before(end) {
		id := offJob(t, a.must(t, "files.offload", map[string]any{"paths": paths, "device": w.a2.ID})).ID
		time.Sleep(time.Duration(r.IntN(60_000)) * time.Microsecond)
		a.must(t, "files.offload_cancel", map[string]any{"id": id})
		before := a.files()
		a.tells(t, "at once", id)
		time.Sleep(time.Duration(r.IntN(20)) * time.Millisecond)
		if j := a.tells(t, "later", id); j.Done > 0 && j.Kept > 0 || j.Done == 0 {
			some++
		}
		if got := a.files(); !slices.Equal(got, before) {
			t.Fatalf("freed after the cancel was answered: %v, then %v", before, got)
		}
		if j := a.bringBack(t, paths...); j.Kept != 0 || slices.ContainsFunc(paths, a.gone) {
			t.Fatalf("bring back: %+v", j)
		}
	}
	if some == 0 {
		t.Log("no cancel came early enough this time")
	}
}
