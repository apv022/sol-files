# TASKS.md

Files remembers the local sort order for folders and search in list and grid views. Folders stay first. Missing file metadata sorts last.

Linux CI 49226101005 missed initial appearance. Arm the watcher before the initial walk and consume Home theme events on all platforms. Regression disables watching and periodic scans to prove event delivery. make check and 50 race runs of the event regression passed. Paired daemon regression passed 50 race runs each at default and GOMAXPROCS=2.

Beta 9 syncs only .sol/appearance.json beside existing theme files. Device-local theme-settings.json stays excluded. TestThemeFilesSync and paired daemon TestPortableAppearance cover the boundary.

Open work for this repo. Canonical with AGENTS.md: read both first. Work on the default branch,
keep this list current in the same commit as the work, and delete a task when it is done.
Report on finishing: final SHA, checks run with counts, remaining risks, manual phone steps,
and anything Sol (Codex) must pin or provide.

## Android: file preview actions clipped at the bottom

The desktop Firefox fixture now previews fetched long HTML source at 320/360px, with larger text and a simulated gesture inset. Physical WebView remains open.

- [ ] **Physical phone repro (APV, 2026-12-14):** Open an HTML file in Files to show the source preview. The bottom action row extends off-screen after Rename, and a horizontal swipe does not reach the remaining actions. Check whether long source lines are widening the preview or whether the toolbar itself clips. Keep preview scrolling separate, fit the toolbar within the viewport and make every action reachable (use a More menu if needed). Verify on Android WebView with long HTML lines, a narrow screen, and larger text; the system gesture area must not cover controls.

## Beta 9: user-owned artifacts and folder shortcuts

- [ ] Raygent artifacts: files.write exclusive create + url done (see README "files.write"); the
  remaining check is the real scoped `sol do` call from Raygent against a Sol that pins this commit
  (permission and scope handling are Sol's side). Sol pin NOT bumped.
- Image viewer and gallery belong to a separate Sol app (see Sol’s roadmap), not Sol Files.

## Peer-synced file sharing (on hold; keep Send a copy working)

APV deferred persistent peer-synced sharing. Keep fixing the existing Send a copy dialog independently; do not add live peer sync in the v0.3.0 sweep.

Done, local (not pushed; SHAs in git log): Send dialog row fixed (cause: the recipient row's
class `pick` collided with the row checkbox's `.pick {width:20px}`; now `.person.peer`) with copy
saying Send puts a copy in Received after acceptance and does not stay in sync; browser tests at
320/360px and 1.6x text with long names. files.write `exclusive` + `url`. Folder picker suggests
documents/downloads. Menus say "Send a copy…" and "Share folder (stays in sync)…"; the share dialog
explains sync and shows "Has access: …". Sharing audit: folder sharing (files.share/unshare/shared,
read and write modes) already existed. TestReadOnlyShareLifecycleTwoIdentities (memsol: Alice and
Bob are separate paired identities) proves read-only share, the peer opens it online-only, the owner
updates, the peer reopens the new blob with no Send, the peer's write/delete/move are refused (403),
unshared blobs are unreachable, and after revoke the share is gone and later versions cannot be
fetched. TestWriteShareConcurrentEditsKeepBoth proves edit access: concurrent edits of one file by
two people keep both (conflict copy).

- [ ] Share UI is folder-only. A single file or Notes document stays in sync only inside a shared
  folder; single-file sharing needs a design decision. No per-share "latest version available"
  indicator or offline/reconnect wording in the UI yet.
- **Real daemons, two identities: passed (2026-12-13, commit with this note, after `fdd234f`).**
  `scripts/share-two-identities.sh` runs two disposable Sol daemons (Sol `f478859` with this
  checkout through an out-of-tree go.work; loopback clearnet, temp HOMEs, both stopped after):
  Alice and Bob paired as contacts; Alice shares Project read-only; Bob lists it and reads
  version one; Alice writes version two and Bob reads it without a Send (Received empty); Bob's
  write is refused and nothing changed; after unshare Bob does not get version three. 7/7 PASS,
  twice. Run: `SOL=/path/to/sol sh scripts/share-two-identities.sh`.
- [ ] Real devices on separate networks: the same flow on two people's phones/laptops, then
  write mode with concurrent edits (expect a conflict copy, nothing lost).

## Files · quiet UI: phone check pending

Done 2026-12-13 (desktop browser simulation only, headless Chromium; no emulator, no device): the
list is flat (no sheet, hairlines, neutral folder and file icons, "Shared" as plain text, selected
rows and the menu's target row a soft fill, no accent block or ring; grid tiles likewise). The one
selection bar exists only while something is selected: a flat strip docked at the bottom (above the
tab bar on phones) with the count, at most four actions (Move, Copy and Delete stay; the rest sit
under More) and Clear. No glass or blur in the bar or the viewer's bars. Fixed a 3px sideways
overflow of the phone search row at 320px. Keep/sync is untouched (More menu: Keep on this device /
Make online only, and the "Kept on this device" / "Online only" folder note). Playbook
checklist.html walked: flat surfaces, accent for selection and focus only.

- make check passes. make browser-test (SOL_BROWSER = headless Chromium wrapper dropping the
  Firefox flags): PASS 32 (apps/app/test) and PASS 14 (apps/app/test/app; 12 before + 2 new
  320px/360px tests with long names: bar absent with no selection, present with one, every button on
  screen, no sideways overflow, Escape clears).
- Manual phone checks still to do: Select mode and the bar above the tab bar at 320/360px, More
  menu placement, long press, keep/sync of a folder on a real device, 200% zoom, the viewer on a
  phone.

## Selection follow-ups

Done (ui/select.js, test/app): Ctrl/Cmd toggle, Shift range, blank-space marquee with edge
scroll, arrows/Shift+arrows/Space/Ctrl+A/Shift+F10/menu key/F2/Delete, touch select mode, one
entryMenu for right-click, overflow, long press and the keyboard menu (inside the selection it
acts on all of it, outside only on the clicked row), per-item calls so failures stay selected
with a count. Open: drag selected rows onto a folder to move them (needs a drop target design),
and a kit fix so a mouse click right after a touch long-press is not swallowed (ui/kit
contextMenu keeps `fired` until the next click).

## Android Files visibility

Empty and populated nested folders made on desktop: compare files.list, kept versus online-only
state, the Android Sol UI and the system document picker before and after files.keep.
DriveProvider (in Sol's android/) enumerates the local directory only, and on Android every
folder but Notes is online only, so nothing else is on disk (android_test.go pins that). Copies
other apps save into an online-only folder are now removed or moved with files.delete/move. List remote folders without mirroring the drive; fetch on open or show a clear
offline state. Verify on the Pixel.

## Android: Share to another app (distinct from Sol sharing)

Prepared downloads now refuse a changed version (409) before reading replacement bytes.
A late bridge event during a retry's action lookup is ignored. TestShareAppRemoteDownload
uses two memsol identities to check browsing without prefetch, offline before and after
preparation, exact CSV bytes and MIME, version changes, retry and an uncached sibling.
Firefox models dismissal after ready and retry. A local files-dev run in Chromium with
a stub bridge fetched Bob's shared dusk.png twice (1,572 bytes, image/png, equal to
Alice's file), leaving gradient.png and sea.png uncached. Native chooser dismissal,
temporary URI grants and DocumentsProvider still need an Android build with this pin.

A browser regression models an action response arriving after the share timeout. The expired request must not open the chooser or clear a newer request. The test uses a stub Android bridge; it does not verify the system chooser or DocumentsProvider.

Built 2026-12-13: action files.share_app (vets one file, returns name/MIME/size and its /raw URL;
unreachable source is an "unavailable" error), and "Share to another app…" in the selection bar,
menus and viewer when window.SolAndroid.shareFile exists (Android only; desktop keeps Download).
The UI calls the action, then the bridge (Sol android/, SharePolicy + ShareProvider) fetches only
that file and opens the chooser when ready; progress arrives as "sol-share-app" events. Checks:
make check passes; make browser-test PASS 32 + PASS 15. Emulator results: see Sol's TASKS.md.
Sol pin NOT bumped (needs APV); the bridge in Sol is inert until the pin includes this commit.

- Keep Send to… and Share folder for Sol peers. For a single file add Share to another app…
  on Android, taking a one-time copy into the native chooser. Desktop can keep Download;
  public links, public hosting, folder permissions and multi-file export are out of this slice.
- Coordinate the APK bridge in apv022/sol with one writer per repo. Fetch only the chosen file
  if it is online-only, show progress and clear unavailable/offline errors, and do not open
  the chooser until the file is ready. Ensure only the authorized Files UI can request the
  selected file; no general shell, host paths or network bridge. Export through an Android
  content URI with a temporary read grant and bounded temporary storage; keep existing data,
  permissions and chooser dismissal unchanged.
- Test the actual system Files provider on a current build as a separate step: nested online-only
  dir and empty dir visible; open one file and compare bytes; the sibling stays remote. Test
  Share to another app with a synthetic MIME fixture, chooser cancellation, unavailable source,
  and no access to a second unrelated file. Record emulator vs. phone separately. Beta.7 lacks
  the provider fix. No releases, signing or Sol pin changes in this task.

## v0.3.0 verification on 048fe17 plus the preview changes

The mobile preview grid wraps actions and keeps large text scrollable above the gesture area. Recipient radios have a bounded width. make check passed. Two unisolated Firefox attempts hit a frame timeout and a marquee timing failure. With Sol’s isolated Firefox profile, 33 helper and 19 app tests passed, including preview and recipient checks at 320 and 360 px and enlarged text. Physical WebView, long HTML and gesture inset checks remain open. Persistent peer sync stays parked.

Sol v0.3.0 db3a095 includes f119c17. Local browser suite passed. Bundled updates dispatch from main to Sol. Workflow lint passed. Hosted dispatch awaits SOL_DISPATCH_TOKEN. No separate app tag.

## Signed Latest bundle checks

Owner pushes to main that touch imported Go sources, module metadata, app.json or ui/ must pass make check before notifying Sol. Manual runs only test the app. Local make check and actionlint passed. Add SOL_DISPATCH_TOKEN to this repo’s protected bundle-dispatch environment secrets (main branch only) for live bundle-changed dispatch (apv022 identity, Contents write on apv022/sol only). Verify the next product push updates Sol’s pin.

## On-demand reader rollout

Files → personal folder → More → Download new files on open saves a choice for
this device. Existing synced files and explicitly kept subfolders continue to
sync. Keep on this device restores automatic download. Ordinary folders and
the Anchor write policy are unchanged.

A mixed test with the Files revision from Sol v0.3.6 preserved this choice after
downgrade. Unconfigured older desktops still mirror new files, and their image
previews can request remote bytes. Keep automatic Anchor-only uploads disabled
until every target can enforce the policy, including after rollback. Test
interrupted uploads, verified Anchor acknowledgement, source retention and
offline reopening on hardware before enabling the writer.

## Owner feed timing (local, 2026-12-19)

Linux scan-only reproduction with a 180 ms owner period and initial explicit scan
failed 6/6. A trace showed mkdir Photos/sub after the snapshot, 7 to 8 entries.
A slower first scan also missed Notes/secret.md. TestShareReadOnlyToBob now
rescans the initial tree, requires the empty directory on Alice's feed before
counting, and processes Bob's disk edit before checking the unchanged count,
original bytes and skipped edit. Race runs passed 20 each with the Linux watcher,
scan fallback and delayed scan. Sol 50536689183 job 155935062269 still needs a
macOS rerun. The Linux trace does not establish the cause on that runner.

## Backlog triage (2026-12-19, local)

- Reproduced and fixed in the app. Web Share sent an HTTP failure body as
  file bytes. Android could prepare a replacement between listing and handoff.
  The UI now requests a versioned download, rejects errors and checks the
  prepared blob against the selection. Both browser tests failed before the fix.
  The edge-scroll test now waits for observable progress with a deadline after
  a loaded run only advanced 69 px in 600 ms. Original assertions remain.
- Superseded. Preview wrapping, selection bar, recipient layout, exclusive
  writes, Send a copy and single-file native handoff UI already exist. Earlier
  beta pin and provider notes are historical. Use the actual bundled revision
  when checking a build. Long HTML and gesture inset simulations are covered.
- Open features. Drag onto a folder needs a drop target. Persistent individual
  file sharing, freshness and offline labels stay deferred. The touch-to-mouse
  context menu issue belongs to the shared kit. Keep Anchor-only writing off.
- Unverified. Physical Android preview, zoom, selection, keep, nested provider
  visibility, scoped URI grants, cancellation and retry, separate-device peer
  edits, scoped Raygent creation, mixed-version hardware rollback and verified
  Anchor receipts remain open. Hosted dispatch and pin verification belong to
  the release owner. No dispatch or pin changes here.
- Checks. make check and Chromium 34 helper + 25 app tests passed. Real disposable
  daemons passed scripts/share-two-identities.sh (7 checks). Browser bridge
  fixtures do not prove system chooser behavior.

## Scan-only fixture follow-up (2026-12-19)

The hosted macOS log for Sol job 155935062269 shows Alice still had the
expected bytes and 7 entries became 8 at share_test.go:114. Linux reproduced
the same signature with a late mkdir. The hosted log does not name the event.

At 6f81be8 the scan-only shuffled suite also caught TestTwoDevicesConverge
publishing a fixture before Chtimes. With a 100 ms gap that failed 4/4.
Stage timestamped edits with the ignored temporary suffix and rename only
after setting the time. The original mtime assertion passed 10/10 with the gap.

With a 180 ms scan period both the upstream and 515702d revisions raced
the agent-delete and Send dry runs and the online-only folder listing.
Wait for indexed hashes and the recipient's exact listing instead of
assuming the debounce delay proves publication. Two delayed full package
runs passed (140 top-level cases), as did two shuffled fallback suites,
make check, Darwin arm64 test compilation and 34 + 25 browser checks.
Native macOS execution is still pending. No production timing change.

## Reviewed history recovery and slow downloads

- Files supplies the private tree recovery plan to Sol's local manager review.
  Restore only unambiguous live metadata absent from active chains. Skip share
  boundaries, deletes, moves, conflicts and reserved paths. Never reauthorize
  an old writer. Verify byte availability separately through Files.
- A blocked blob read no longer serializes the on-demand preference behind
  the full reconcile. Recheck the preference before committing downloaded bytes.
  Test status, on-demand and existing copies while GetBlob is paused.

## Offloading

- [x] files.offload and friends, jobs that survive a restart, the UI (device picker, progress,
  what stayed and why). `Remove local copies…` gave way to it: it freed only the folder's copy
  and checked nothing. `files.keep {keep: false}` still works for the CLI and other apps.
- [x] files.keep forgot the files in its index half a second after it removed them; a crash in
  between published their deletion. The index is now on disk first.
