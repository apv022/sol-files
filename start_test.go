package files

import (
	"context"
	"fmt"
	"os"
	"slices"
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
			waitFor(t, "b has everything", func() bool { return len(b.files()) == 6 })
			want := music(b)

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
