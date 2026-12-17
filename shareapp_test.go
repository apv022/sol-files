package files

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// files.share_app is the agent-reachable half of Share to another app…: it vets one file and
// says where to fetch it, never writing to the device.
func TestShareAppPreparesOneOnlineOnlyFile(t *testing.T) {
	w := newWorld()
	desk := startNode(t, w.a1, nil)
	phone := startNode(t, w.a2, func(c *Config) { c.Role = RoleAndroid })
	desk.write(t, "Reports/q1.csv", "a,b\n1,2\n")
	desk.write(t, "Reports/q2.csv", "c,d\n3,4\n")
	desk.must(t, "files.mkdir", map[string]any{"path": "Empty"})
	waitFor(t, "phone knows the tree", func() bool {
		o, code := phone.act(t, "files.list", map[string]any{"path": "Reports"}, false)
		es, _ := o["entries"].([]any)
		return code == 200 && len(es) == 2
	})

	out := phone.must(t, "files.share_app", map[string]any{"path": "Reports/q1.csv"})
	if out["ready"] != true || out["name"] != "q1.csv" || out["mime"] != "text/csv" || out["size"].(float64) != 8 {
		t.Fatalf("share_app: %v", out)
	}
	u, _ := out["url"].(string)
	if !strings.HasPrefix(u, "/raw?path=Reports%2Fq1.csv&v=") || !strings.HasSuffix(u, "&download=1") {
		t.Fatalf("url: %q", u)
	}
	if len(phone.files()) != 0 {
		t.Fatalf("share_app wrote to the phone: %v", phone.files())
	}
	// The sibling is not part of the answer and stays remote.
	if rd := phone.must(t, "files.read", map[string]any{"path": "Reports/q2.csv"}); rd["local_path"] != "" {
		t.Fatalf("sibling: %v", rd)
	}
	// Dry run takes it without side effects, and only my own devices may ask.
	if _, code := phone.act(t, "files.share_app", map[string]any{"path": "Reports/q1.csv"}, true); code != http.StatusOK {
		t.Fatalf("dry run: %d", code)
	}
	if _, code := actOn(t, phone.app.Handler(), "files.share_app", map[string]any{"path": "Reports/q1.csv"}, false, false); code != http.StatusForbidden {
		t.Fatalf("not self: %d", code)
	}
	for _, bad := range []map[string]any{{"path": "Empty"}, {"path": "Reports"}, {"path": "nope.txt"}, {"path": "../x"}, {"path": ""}} {
		if o, code := phone.act(t, "files.share_app", bad, false); code == http.StatusOK {
			t.Errorf("%v: accepted: %v", bad, o)
		}
	}
}

func TestShareAppUnavailableSourceIsAClearError(t *testing.T) {
	w := newWorld()
	desk := startNode(t, w.a1, nil)
	phone := startNode(t, w.a2, func(c *Config) { c.Role = RoleAndroid })
	desk.write(t, "gone.txt", "bytes")
	waitFor(t, "phone knows the file", func() bool { return len(phone.list(t, "")) == 1 })
	phone.api.down.Store(true)
	out, code := phone.act(t, "files.share_app", map[string]any{"path": "gone.txt"}, false)
	phone.api.down.Store(false)
	if code == http.StatusOK || out["ready"] == true {
		t.Fatalf("offline source reported ready: %d %v", code, out)
	}
	e, _ := out["error"].(map[string]any)
	if msg, _ := e["message"].(string); e["code"] != "unavailable" || !strings.Contains(msg, "offline") {
		t.Fatalf("error should say why: %v", out)
	}
}

func TestShareAppRemoteDownload(t *testing.T) {
	w := newWorld()
	owner := startNode(t, w.a1, nil)
	phone := startNode(t, w.b1, func(c *Config) { c.Role = RoleAndroid })
	const dir = "Shared/alice/Reports/Tax"
	const name = "Q1 + #1.csv"
	const original = "a,b\r\n1,2\r\n"
	owner.write(t, "Reports/Tax/"+name, original)
	owner.write(t, "Reports/Tax/next.csv", "private sibling")
	owner.settle(t)
	owner.must(t, "files.share", map[string]any{"path": "Reports", "people": []string{"bob"}, "mode": "read"})
	waitFor(t, "browse online-only files", func() bool { return len(phone.list(t, dir)) == 2 })
	chosen := map[string]any{"path": dir + "/" + name}
	sibling := map[string]any{"path": dir + "/next.csv"}
	remote := func(args map[string]any) {
		t.Helper()
		if r := phone.must(t, "files.read", args); r["cached"] != false || r["local_path"] != "" {
			t.Fatalf("unexpected download: %v", r)
		}
	}
	download := func(out map[string]any) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, out["url"].(string), nil)
		r.Header.Set("Sol-Self", "1")
		rec := httptest.NewRecorder()
		phone.app.Handler().ServeHTTP(rec, r)
		return rec
	}
	remote(chosen)
	remote(sibling)
	w.alice.SetOnline(false)
	if out, code := phone.act(t, "files.share_app", chosen, false); code == 200 || out["url"] != nil || out["error"].(map[string]any)["code"] != "unavailable" {
		t.Fatalf("offline: %d %v", code, out)
	}
	w.alice.SetOnline(true)
	out := phone.must(t, "files.share_app", chosen)
	remote(chosen)
	w.alice.SetOnline(false)
	if rec := download(out); rec.Code < 400 || rec.Body.String() == original {
		t.Fatalf("offline during handoff: %d %q", rec.Code, rec.Body.String())
	}
	w.alice.SetOnline(true)
	remote(chosen)
	rec := download(out)
	if out["name"] != name || out["mime"] != "text/csv" || rec.Code != 200 || rec.Body.String() != original || !strings.HasPrefix(rec.Header().Get("Content-Type"), "text/csv") {
		t.Fatalf("handoff: %v %d %v %q", out, rec.Code, rec.Header(), rec.Body.String())
	}
	// A retry after dismissal must never silently export replacement bytes.
	retry := phone.must(t, "files.share_app", chosen)
	owner.write(t, "Reports/Tax/"+name, "replacement")
	waitFor(t, "new version", func() bool { return phone.must(t, "files.stat", chosen)["blob"] != retry["blob"] })
	if rec := download(retry); rec.Code != http.StatusConflict || strings.Contains(rec.Body.String(), "replacement") {
		t.Fatalf("stale handoff: %d %q", rec.Code, rec.Body.String())
	}
	remote(chosen)
	if rec := download(phone.must(t, "files.share_app", chosen)); rec.Code != 200 || rec.Body.String() != "replacement" {
		t.Fatalf("fresh handoff: %d %q", rec.Code, rec.Body.String())
	}
	remote(sibling)
	if len(phone.files()) != 0 {
		t.Fatalf("unexpected mirrored files: %v", phone.files())
	}
}
