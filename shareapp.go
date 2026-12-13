package files

import (
	"context"
	"mime"
	"net/url"
	"path"
	"strings"

	"github.com/apv022/sol/sdk/go/sol"
)

// actShareApp is files.share_app: the Go half of "Share to another app…" (Android; desktop keeps
// Download). It touches nothing on disk. It checks that one file exists and that its content can
// be reached now (here, or on a device that is online), and returns what the shell needs to hand
// it to another app: the name, MIME type, size and the same-origin /raw URL that serves exactly
// that file. The shell (Sol's Android app) then fetches those bytes into bounded temporary storage
// and only then opens the system chooser, so an online-only file is fetched alone and an
// unreachable one is a clear error before any chooser appears.
func (a *App) actShareApp(ctx context.Context, c sol.Call) (any, error) {
	var in pathArg
	if err := c.Decode(&in); err != nil {
		return nil, bad("%v", err)
	}
	p, err := cleanArg(in.Path, false)
	if err != nil {
		return nil, err
	}
	v := a.freshView(ctx)
	f := v.files[p]
	if f == nil {
		if v.dirs[p] {
			return nil, bad("%q is a folder: Share to another app takes one file", p)
		}
		return nil, sol.Errorf("not_found", "no such file")
	}
	st, err := a.api.StatBlob(ctx, f.Blob, sol.BlobOptions{From: f.From})
	if err != nil {
		return nil, sol.Errorf("unavailable", "this file cannot be fetched right now: the device that has it is offline. Try again when it is back")
	}
	name := baseOf(p)
	ct := "application/octet-stream"
	if t := mime.TypeByExtension(strings.ToLower(path.Ext(name))); t != "" {
		if m, _, err := mime.ParseMediaType(t); err == nil {
			ct = m
		}
	}
	return map[string]any{
		"path":   p,
		"name":   name,
		"mime":   ct,
		"size":   f.Size,
		"blob":   f.Blob,
		"cached": st.Local,
		"ready":  true,
		"url":    "/raw?path=" + url.QueryEscape(p) + "&v=" + url.QueryEscape(f.Blob) + "&download=1",
	}, nil
}
