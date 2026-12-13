# TASKS.md

Open work for this repo. Canonical with AGENTS.md: read both first. Work on the default branch,
keep this list current in the same commit as the work, and delete a task when it is done.
Report on finishing: final SHA, checks run with counts, remaining risks, manual phone steps,
and anything Sol (Codex) must pin or provide.

## Multi-select and context menus

Reuse entryActions in ui/app.js. Right-click currently replaces the selection with one path.
Keep a selected group when right-clicking inside it and target only an outside row otherwise.
Support Ctrl/Cmd toggles, Shift ranges, a blank-space marquee with edge scroll, a keyboard menu
and visible touch selection. Keep native text selection, file drops, folder navigation and
virtual/read-only rules. Test partial errors and the selection changing during sync.

## Android Files visibility

Empty and populated nested folders made on desktop: compare files.list, kept versus online-only
state, the Android Sol UI and the system document picker before and after files.keep.
DriveProvider (in Sol's android/) enumerates the local directory only, and on Android every
folder but Notes is online only, so nothing else is on disk (android_test.go pins that). Copies
other apps save into an online-only folder are now removed or moved with files.delete/move. List remote folders without mirroring the drive; fetch on open or show a clear
offline state. Verify on the Pixel.
