# TASKS.md

Open work for this repo. Canonical with AGENTS.md: read both first. Work on the default branch,
keep this list current in the same commit as the work, and delete a task when it is done.
Report on finishing: final SHA, checks run with counts, remaining risks, manual phone steps,
and anything Sol (Codex) must pin or provide.

## Beta 9: user-owned artifacts, image viewer and gallery

- [ ] Treat agent-created documents, images and other artifacts saved through Sol Files as
  ordinary user-owned files. See Raygent's artifact task for the caller. Verify a scoped
  `sol do` Files action can save to an allowed destination and return the actual file reference;
  if needed expose a narrow typed save action with collision and permission handling. Use the
  same indexing, on-demand download, sync, previews and explicit sharing as for human-created files.
- [ ] Add a useful image viewer and gallery view for common images on phone and desktop:
  thumbnails loaded lazily, open an image full-size, swipe/arrow between images, pinch/zoom and
  accessible controls. Show offline/unavailable state and fetch the selected online-only original
  on demand without predownloading an entire folder. A gallery is a view on the same files,
  not a second photo library or a requirement to move photos.
- [ ] Offer `documents` and `downloads` as convenient defaults or shortcuts, not mandatory
  storage. Follow existing conventions where already established and use lowercase for newly
  suggested folder names. Reuse equivalent user folders; don't rename existing paths or create
  case-only duplicates. Keep the destination visible and changeable.

## Beta 9 backlog: distinguish sending a copy from sharing a synced file

- [ ] **Fix the Send dialog layout.** APV's screenshot of “Send Untitled.md” shows the selected
  peer's avatar and “Online” status clipped below the explanation. Make the recipient row fit
  naturally, with readable selected/focus states and status; test narrow widths, larger text,
  keyboard/touch, and long names. Make clear that Send puts a copy in Received after acceptance,
  and does not keep it synced. Preserve one-off sending.
- [ ] **Offer an ongoing share with a peer.** APV found Send for a document but no discoverable
  way to share that file so changes stay in sync across people. Verify actual beta 8 peer folder
  sharing independently; reuse its scoped permissions and sync where possible instead of assuming
  there is no sharing underneath. For the first useful slice, let a chosen Sol peer accept an
  ongoing read-only share and reopen the same shared item after the owner updates it, without
  sending another copy. Make shared items easy to find and show who has access and whether the
  latest version is available. Define offline/reconnect behavior and revocation (no promise to
  delete copies they've already kept). Test two distinct Sol identities on device, not two
  devices of one identity. Record any Sol core dependency before changing its protocol.
- [ ] Add optional edit access after the read-only path works. Prove offline/reconnect and
  concurrent saves cannot silently lose edits. A shared Notes document should use the same
  permission and sync model. Live cursors, character-by-character merging, and public links
  are separate decisions, not requirements for the first synced share.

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
