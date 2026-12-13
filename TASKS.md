# TASKS.md

Open work for this repo. Canonical with AGENTS.md: read both first. Work on the default branch,
keep this list current in the same commit as the work, and delete a task when it is done.
Report on finishing: final SHA, checks run with counts, remaining risks, manual phone steps,
and anything Sol (Codex) must pin or provide.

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
