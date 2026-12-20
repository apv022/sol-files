package files

import (
	"bytes"
	"encoding/json"
	"sort"
	"strings"

	"github.com/apv022/sol/sdk/go/sol"
)

// A seed fills a missing path only. It cannot replace a head, resurrect a
// tombstone, move a path, grant a share or change trash or retention settings.
// Earlier clients ignore this op and see it on upgrade when rebuilding the tree.
const opSeed = "seed"

func (t *Tree) protect(p string) {
	if t.hist == nil || p == "" {
		return
	}
	if t.protected == nil {
		t.protected = make(map[string]bool)
	}
	t.protected[strings.ToLower(p)] = true
}

func (t *Tree) private(p string) bool {
	if ValidatePath(p, false) != nil {
		return false
	}
	root, _, _ := strings.Cut(p, "/")
	switch strings.ToLower(root) {
	case "shared", ".sol", ".solignore":
		return false
	}
	for q := p; q != ""; q = parentOf(q) {
		if t.protected[strings.ToLower(q)] || builtinIgnored(baseOf(q)) || (q != p && len(t.files[q]) != 0) {
			return false
		}
	}
	return true
}

func (t *Tree) seed(device string, seq uint64, b body) {
	if t.hist == nil || !t.private(b.Path) || len(t.files[b.Path]) != 0 || b.Size < 0 {
		return
	}
	if _, exists := t.dirs[b.Path]; exists {
		return
	}
	// Whitelist only the visible metadata. Never fold delete/merge/retention fields.
	clean := body{Op: opMkdir, Path: b.Path, Mtime: b.Mtime}
	if b.Blob != "" {
		clean.Op = opPut
		clean.Blob = b.Blob
		clean.Size = b.Size
	}
	t.Apply(device, "", seq, clean)
}

// RecoveryPlan folds the already accepted private tree in store order. Only
// unambiguous live paths missing from the active chains may be republished.
// No dependency on author clocks or on the presence of local disk bytes.
func RecoveryPlan(feed string, entries []sol.Entry, active map[string]bool) ([][]byte, bool) {
	if feed != treeFeed {
		return nil, false
	}
	tree := newOwnTree()
	seen := map[string]bool{}
	names := map[string]string{}
	for _, e := range entries {
		var b body
		dec := json.NewDecoder(bytes.NewReader(e.Body))
		dec.DisallowUnknownFields()
		if !json.Valid(e.Body) || dec.Decode(&b) != nil {
			return nil, false
		}
		switch b.Op {
		case opShare:
			if ValidatePath(b.Path, false) != nil {
				return nil, false
			}
			tree.protect(b.Path)
		case opUnshare, opRelease, opKeep, opTrashSettings, opPurge:
			continue
		case opDelete, opMove, opMkdir, opPut, opSeed:
			if ValidatePath(b.Path, false) != nil || b.Op == opMove && ValidatePath(b.To, false) != nil {
				return nil, false
			}
			if b.Op == opPut && !sol.ValidHash(b.Blob) || b.Op == opSeed && b.Blob != "" && !sol.ValidHash(b.Blob) || b.Size < 0 {
				return nil, false
			}
			for p := b.Path; p != ""; p = parentOf(p) {
				key := strings.ToLower(p)
				if prev := names[key]; prev != "" && prev != p {
					tree.protect(p)
				}
				names[key] = p
			}
			if active[e.Device] {
				seen[b.Path] = true
			}
			tree.Apply(e.Device, "", e.Seq, b)
		default:
			return nil, false
		}
	}
	var paths []string
	for p := range tree.dirs {
		if len(tree.files[p]) == 0 {
			paths = append(paths, p)
		}
	}
	for p, h := range tree.files {
		if _, dir := tree.dirs[p]; !dir && len(h) == 1 {
			paths = append(paths, p)
		}
	}
	sort.Strings(paths)
	var out [][]byte
	for _, p := range paths {
		if seen[p] || !tree.private(p) {
			continue
		}
		b := body{Op: opSeed, Path: p, Mtime: tree.dirs[p]}
		if h := tree.files[p]; len(h) > 0 {
			b.Blob = h[0].Blob
			b.Size = h[0].Size
			b.Mtime = h[0].Mtime
		}
		data, _ := json.Marshal(b)
		out = append(out, data)
	}
	return out, true
}
