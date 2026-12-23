package files

import (
	"context"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"sync/atomic"
	"testing"
	"time"

	"github.com/apv022/sol/sdk/go/sol"
)

// A start that cannot read the whole tree (Sol is stopping, or not answering yet) knows nothing
// about the files it lacks: they are neither removed from the folder nor published as deleted.
func TestStartWithoutTheTreeKeepsTheFolder(t *testing.T) {
	for name, broken := range map[string]func(*node){
		"no answer":        func(n *node) { n.api.down.Store(true) },
		"stops half-way":   func(n *node) { n.api.from.Store(501) },
		"nothing readable": func(n *node) { n.api.from.Store(1) },
	} {
		t.Run(name, func(t *testing.T) {
			w := newWorld()
			a := startNode(t, w.a1, nil)
			// The files come after the first page of the feed.
			for i := range 510 {
				if _, err := w.a1.Client(appID).Append(context.Background(), treeFeed, body{Op: opMkdir, Path: fmt.Sprintf("d%d", i%3), Dev: "x", At: 1}); err != nil {
					t.Fatal(err)
				}
			}
			b := startNode(t, w.a2, nil)
			for i := range 5 {
				a.write(t, fmt.Sprintf("Music/%d.mp3", i), fmt.Sprint("song ", i))
			}
			a.write(t, "Notes.txt", "one")
			music := func(n *node) (out []string) {
				for _, f := range n.files() {
					if f != "Notes.txt" {
						out = append(out, f)
					}
				}
				return out
			}
			// The exact names: a file still being written has a temporary one, which counts too.
			want := music(a)
			waitFor(t, "b has everything", func() bool { return slices.Equal(b.files(), a.files()) })
			if len(want) != 5 {
				t.Fatalf("a has %v", want)
			}

			broken(b)
			b.restart(t, w.a2)
			// Meanwhile the person deletes one file and edits another.
			if err := os.Remove(b.path("Music/0.mp3")); err != nil {
				t.Fatal(err)
			}
			b.write(t, "Notes.txt", "two")
			time.Sleep(200 * time.Millisecond)
			if got := music(b); !slices.Equal(got, want[1:]) {
				t.Fatalf("the folder has %v, want %v", got, want[1:])
			}
			// A stop now must not leave a state that deletes them later either.
			b.restart(t, w.a2)
			if got := music(b); !slices.Equal(got, want[1:]) {
				t.Fatalf("after a second start: %v", got)
			}
			if !slices.Equal(music(a), want) {
				t.Fatalf("a lost files: %v", a.files())
			}

			b.api.down.Store(false)
			b.api.from.Store(0)
			waitFor(t, "the edit and the one deletion on a", func() bool {
				return slices.Equal(music(a), want[1:]) && a.has("Notes.txt", "two")
			})
			time.Sleep(100 * time.Millisecond)
			if !slices.Equal(music(a), want[1:]) || !slices.Equal(music(b), want[1:]) {
				t.Fatalf("a %v b %v", a.files(), b.files())
			}
			if es, _ := a.must(t, "files.trash_list", map[string]any{})["items"].([]any); len(es) != 1 {
				t.Fatalf("Trash: %v", es)
			}
		})
	}
}

// A start whose context ends at once, as when Sol is told to stop while it starts.
func TestStartCancelledKeepsTheFolder(t *testing.T) {
	w, a, b := pair(t)
	before := b.files()
	b.app.Stop()
	for range 5 {
		ctx, cancel := context.WithCancel(context.Background())
		b.app = New(cancelAfterWho{b.api, cancel}, Config{Root: b.root, DataDir: b.data, Logf: t.Logf, NoWatch: true})
		_ = b.app.Start(ctx)
		b.app.Stop()
		if got := b.files(); !slices.Equal(got, before) {
			t.Fatalf("the folder has %v, want %v", got, before)
		}
	}
	b.restart(t, w.a2)
	time.Sleep(200 * time.Millisecond)
	if !slices.Equal(b.files(), before) || !slices.Equal(a.files(), before) {
		t.Fatalf("a %v b %v", a.files(), b.files())
	}
}

type cancelAfterWho struct {
	sol.API
	cancel context.CancelFunc
}

func (c cancelAfterWho) Feeds(ctx context.Context, o string) ([]sol.FeedInfo, error) {
	c.cancel()
	return nil, context.Canceled
}

// stopAt ends a context at the n-th call to Sol, as when Sol is told to stop just then.
type stopAt struct {
	sol.API
	left   atomic.Int64
	cancel context.CancelFunc
}

func (s *stopAt) step(ctx context.Context) error {
	if s.left.Add(-1) <= 0 {
		s.cancel()
	}
	return ctx.Err()
}

func (s *stopAt) Feeds(ctx context.Context, o string) ([]sol.FeedInfo, error) {
	if err := s.step(ctx); err != nil {
		return nil, err
	}
	return s.API.Feeds(ctx, o)
}

func (s *stopAt) Read(ctx context.Context, a string, from uint64, n int) ([]sol.Entry, error) {
	if err := s.step(ctx); err != nil {
		return nil, err
	}
	return s.API.Read(ctx, a, from, n)
}

func (s *stopAt) People(ctx context.Context) ([]sol.Contact, error) {
	if err := s.step(ctx); err != nil {
		return nil, err
	}
	return s.API.People(ctx)
}

func (s *stopAt) Append(ctx context.Context, f string, b any) (sol.Entry, error) {
	if err := s.step(ctx); err != nil {
		return sol.Entry{}, err
	}
	return s.API.Append(ctx, f, b)
}

func (s *stopAt) PutBlob(ctx context.Context, r io.Reader, name string) (sol.BlobInfo, error) {
	if err := s.step(ctx); err != nil {
		return sol.BlobInfo{}, err
	}
	return s.API.PutBlob(ctx, r, name)
}

func (s *stopAt) GetBlob(ctx context.Context, h string, o sol.BlobOptions) (io.ReadCloser, error) {
	if err := s.step(ctx); err != nil {
		return nil, err
	}
	return s.API.GetBlob(ctx, h, o)
}

// Sol is stopped at each step of a start, politely or by a crash (which loses the state Files
// had not written yet), with files in the folder. Nothing leaves this folder, the other
// device's folder or the tree.
func TestStopAtEveryStepOfAStart(t *testing.T) {
	for _, crash := range []bool{false, true} {
		t.Run(fmt.Sprintf("crash=%v", crash), func(t *testing.T) {
			w := newWorld()
			a, b := startNode(t, w.a1, nil), startNode(t, w.a2, nil)
			for i := range 520 { // so the tree takes more than one read
				if _, err := w.a1.Client(appID).Append(context.Background(), treeFeed, body{Op: opMkdir, Path: fmt.Sprintf("d%d", i%3), Dev: "x", At: 1}); err != nil {
					t.Fatal(err)
				}
			}
			for i := range 6 {
				a.write(t, fmt.Sprintf("Music/%d.mp3", i), fmt.Sprint("song ", i))
			}
			want := a.files()
			waitFor(t, "b has everything", func() bool { return slices.Equal(b.files(), want) })
			state := filepath.Join(b.data, "state.json")
			for n := int64(1); n <= 12; n++ {
				b.app.Stop()
				before, err := os.ReadFile(state)
				if err != nil {
					t.Fatal(err)
				}
				ctx, cancel := context.WithCancel(context.Background())
				api := &stopAt{API: b.api, cancel: cancel}
				api.left.Store(n)
				b.app = New(api, Config{Root: b.root, DataDir: b.data, Logf: t.Logf, NoWatch: true})
				_ = b.app.Start(ctx)
				b.app.Stop()
				cancel()
				if crash {
					if err := os.WriteFile(state, before, 0o600); err != nil {
						t.Fatal(err)
					}
				}
				if got := b.files(); !slices.Equal(got, want) {
					t.Fatalf("stopped at step %d: the folder has %v", n, got)
				}
				b.restart(t, w.a2)
				time.Sleep(60 * time.Millisecond)
				if !slices.Equal(b.files(), want) || !slices.Equal(a.files(), want) {
					t.Fatalf("after a stop at step %d: a %v b %v", n, a.files(), b.files())
				}
				if es, _ := a.must(t, "files.trash_list", map[string]any{})["items"].([]any); len(es) != 0 {
					t.Fatalf("a stop at step %d deleted %d files", n, len(es))
				}
			}
		})
	}
}
