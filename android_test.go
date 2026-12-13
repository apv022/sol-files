package files

import (
	"strings"
	"testing"
)

// The Android scenario behind "folders don't show in Android's Files": desktop folders (empty
// and nested) are online only on a phone, so they exist in files.list but not on disk, and a
// file another app saved through the system picker lands on disk inside such a folder. These
// tests pin what the phone's disk and files.list hold, which the Android DocumentsProvider
// merges.

func TestAndroidListsOnlineOnlyFoldersWithoutMirroring(t *testing.T) {
	w := newWorld()
	desk := startNode(t, w.a1, nil)
	phone := startNode(t, w.a2, func(c *Config) { c.Role = RoleAndroid })
	desk.must(t, "files.mkdir", map[string]any{"path": "Empty"})
	desk.must(t, "files.mkdir", map[string]any{"path": "Projects/Deep/Deeper"})
	desk.write(t, "Projects/plan.txt", "plan")
	waitFor(t, "phone knows the tree", func() bool { return len(phone.list(t, "")) == 2 && len(phone.list(t, "Projects")) == 2 })
	if got := strings.Join(phone.list(t, ""), ","); got != "Empty/,Projects/" {
		t.Fatalf("root: %s", got)
	}
	if got := strings.Join(phone.list(t, "Projects"), ","); got != "Deep/,plan.txt" {
		t.Fatalf("Projects: %s", got)
	}
	if got := strings.Join(phone.list(t, "Projects/Deep"), ","); got != "Deeper/" {
		t.Fatalf("Projects/Deep: %s", got)
	}
	phone.settle(t)
	if fs := phone.files(); len(fs) != 0 {
		t.Fatalf("an online-only phone mirrored the drive: %v", fs)
	}
	if isDir(phone, "Empty") || isDir(phone, "Projects") {
		t.Fatal("online-only folders are not made on disk")
	}
}

// A file saved into an online-only folder by another Android app (through the system picker)
// syncs, and deleting or moving it with the actions must not leave the copy on disk, where the
// next scan would publish it again.
func TestAndroidLocalFileInOnlineOnlyFolderDeletesAndMoves(t *testing.T) {
	w := newWorld()
	desk := startNode(t, w.a1, nil)
	phone := startNode(t, w.a2, func(c *Config) { c.Role = RoleAndroid })
	desk.must(t, "files.mkdir", map[string]any{"path": "Docs"})
	waitFor(t, "phone knows Docs", func() bool { return len(phone.list(t, "")) == 1 })
	phone.write(t, "Docs/scan.pdf", "pdf")
	phone.write(t, "Docs/note.txt", "note")
	waitFor(t, "desktop gets both", func() bool { return desk.has("Docs/scan.pdf", "pdf") && desk.has("Docs/note.txt", "note") })
	phone.settle(t)

	phone.must(t, "files.delete", map[string]any{"paths": []string{"Docs/scan.pdf"}})
	phone.must(t, "files.move", map[string]any{"from": "Docs/note.txt", "to": "Docs/renamed.txt"})
	phone.settle(t)
	phone.must(t, "files.sync", map[string]any{})
	phone.settle(t)
	if !phone.gone("Docs/scan.pdf") || !phone.gone("Docs/note.txt") {
		t.Fatalf("stale copies left on the phone: %v", phone.files())
	}
	waitFor(t, "desktop follows", func() bool {
		return desk.gone("Docs/scan.pdf") && desk.gone("Docs/note.txt") && desk.has("Docs/renamed.txt", "note")
	})
	stays(t, "nothing comes back", func() bool {
		got := strings.Join(phone.list(t, "Docs"), ",")
		return got == "renamed.txt" && desk.gone("Docs/scan.pdf") && desk.gone("Docs/note.txt")
	})
}
