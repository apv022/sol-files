# Files

The synced folder (`~/SolDrive`): the same on all your devices, shared with people you choose.
Spec: [design/apps/FILES.md](https://github.com/apv022/sol/blob/main/design/apps/FILES.md). Manifest: [app.json](app.json).

- Entry point: `files.New(api, files.Config{...})`, then `Run(ctx)` (serves the UI,
  `/raw` and `/_sol/actions/*`) or `Start(ctx)` + `Handler()`.
- `SOL_FILES` is the folder, `SOL_APP_DATA` holds Files' own state (index, keep choices).
- The UI (`ui/`) uses only `ui/kit` and `sol.js` and calls only actions and events.

## Try the UI without a daemon

```sh
go run ./cmd/files-dev            # Alice (laptop + phone) and Bob, in memory
```

It prints two URLs: Alice's UI (default `http://127.0.0.1:8787/`) and Bob's (next port). Alice's
folder is a temp directory (printed) seeded with a few files, and `Photos` is already shared with
Bob. Drop files into the browser or the folder and watch the other side follow. Everything is
reset when you stop it (`-keep` keeps the temp folders).

## files.write (for apps and agents)

`sol do files.write --json '{"path":"documents/Report.md","text":"...","exclusive":true}'`

- Input: `path`; exactly one of `text` or `blob`; optional `base` (blob you started from) and
  `exclusive` (boolean).
- `exclusive: true` creates only. If a file or a folder exists at `path` it fails with error
  code `conflict` (HTTP 409, the same code as other name clashes) and writes nothing. The check
  and the write happen under one lock, so of several concurrent exclusive writers on a device
  exactly one wins. Two devices racing offline are not locked against each other: the later one
  becomes the usual conflict copy.
- Result: `{"path", "blob", "size", "url"}`. `url` is the Files UI route that opens the file in
  the viewer, relative to the UI root (`#/documents/Report.md`, path segments percent-encoded).
- Folders: the Move/Copy picker suggests `documents` and `downloads`; an existing folder that
  matches ignoring case (`Documents`) is reused, otherwise the lowercase name is offered as new.
  Nothing is renamed and no case-only twin is created.

## Offloading

`sol do files.offload --args '{"paths":["Music"],"device":"server","wait":true}'` frees this device's
copies once the other device has read its own back and confirmed them; `files.bring_back` undoes
it. Spec: design/apps/FILES.md "Offload". The code and its rules are in `offload.go`.

## Tests

```sh
go test -race ./
```

They run against `memsol` with real temp folders, a real inotify watcher on Linux and the scan
fallback elsewhere. The viewer's browser tests are in `test/` (`make browser-test`). A link to a
file, `http://127.0.0.1:8787/#/Photos/dusk.png`, opens it in the viewer.
Extracted from [Sol](https://github.com/apv022/sol/tree/22f7656/apps/files). Run make check and make browser-test here. Sol selects the bundled revision in its go.mod.
