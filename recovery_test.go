package files

import (
	"encoding/json"
	"github.com/apv022/sol/sdk/go/sol"
	"testing"
)

func TestRecoveryPlan(t *testing.T) {
	var entries []sol.Entry
	add := func(device string, b body) {
		raw, _ := json.Marshal(b)
		entries = append(entries, sol.Entry{Device: device, Seq: uint64(len(entries) + 1), Body: raw})
	}
	for _, p := range []string{"Plain/item", "Empty", "Shared/reader/item", ".sol/appearance.json", "Private/shared/item", "Trashed", "Renamed/item", "Collision", "collision", "Current", "Conflict"} {
		if p == "Empty" {
			add("removed", body{Op: opMkdir, Path: p})
			continue
		}
		add("removed", body{Op: opPut, Path: p, Blob: h1, Size: 6, Mtime: 50})
	}
	add("removed", body{Op: opPut, Path: "Plain/item", Blob: h2, Size: 7, Mtime: 10, Base: h1})
	add("removed", body{Op: opShare, Path: "Private/shared", ID: "allowed", People: []string{"someone"}, Mode: sol.ModeWrite})
	add("removed", body{Op: opDelete, Path: "Trashed", Base: h1})
	add("removed", body{Op: opMove, Path: "Renamed", To: "NewName"})
	add("current", body{Op: opPut, Path: "Current", Blob: h3, Base: h1})
	add("removed", body{Op: opPut, Path: "Conflict", Blob: h2})
	active := map[string]bool{"current": true}
	if _, ok := RecoveryPlan("share.allowed", entries, active); ok {
		t.Fatal("share accepted")
	}
	plan, ok := RecoveryPlan("tree", entries, active)
	if !ok || len(plan) != 2 {
		t.Fatalf("plan %q", plan)
	}
	for i, data := range plan {
		var b body
		if json.Unmarshal(data, &b) != nil || b.Op != opSeed || b.Path != []string{"Empty", "Plain/item"}[i] || b.Base != "" || b.ID != "" || len(b.Release) > 0 {
			t.Fatalf("unexpected %s", data)
		}
		if i == 1 && (b.Blob != h2 || b.Size != 7 || b.Mtime != 10) {
			t.Fatalf("wrong version %s", data)
		}
		add("current", b)
	}
	if more, ok := RecoveryPlan("tree", entries, active); !ok || len(more) != 0 {
		t.Fatal("duplicate recovery")
	}
	add("removed", body{Op: opPut, Path: "../bad", Blob: h1})
	if _, ok := RecoveryPlan("tree", entries, active); ok {
		t.Fatal("invalid retained tree")
	}
}

func TestLateSeed(t *testing.T) {
	b := body{Op: opSeed, Path: "P/x", Blob: h1, Size: 1}
	for _, op := range []body{{Op: opMove, Path: "P", To: "Q"}, {Op: opDelete, Path: "P/x", Base: h1}, {Op: opDelete, Path: "P"}} {
		tr := newOwnTree()
		tr.Apply("local", "", 1, op)
		tr.Apply("manager", "", 1, b)
		if len(tr.Heads(b.Path)) > 0 {
			t.Fatal("resurrected", op)
		}
	}
	tr := newOwnTree()
	tr.Apply("manager", "", 1, b)
	tr.Apply("manager", "", 2, b)
	put(tr, "local", 1, b.Path, h2, h1, 10)
	tr.Apply("manager", "", 3, b)
	if h := tr.Heads(b.Path); len(h) != 1 || h[0].Blob != h2 {
		t.Fatal("overwrote current", h)
	}
}
