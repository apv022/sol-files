package files

import (
	"net/http"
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
