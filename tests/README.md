# Tests

## Our plugin in the real Obsidian app

`real_obsidian.js` starts a second copy of the installed Obsidian with its own temporary profile and an empty vault, turns on Obsidian's mobile mode in iPad size and uses our plugin in it. Your own Obsidian stays open and is not touched. The test window is transparent, does not take the keyboard and is not in the taskbar.

Needs Node 23, Python 3.13 and the installed Obsidian. Nothing else.

Complete test with the example vault and the fake Jellyfin (about half a minute):

    node tests/real_obsidian.js --example

With a server that already runs on this laptop:

    node tests/real_obsidian.js --address http://127.0.0.1:8197 --user test --password-file FILE --originals FOLDER

Extra options:

| Option | What it does |
|---|---|
| `--pack FILE --changed-pack FILE --changed-originals FOLDER` | also tests a changed pack. `--pack` is the file that the server gives out. It is replaced during the test and put back at the end. |
| `--plugin FOLDER` | another plugin folder (default `plugin/`) |
| `--shots FOLDER` | where the screenshots go |
| `--temp FOLDER` | where the temporary profile and vault go. They are removed at the end. |
| `--word WORD` | the word for the search test (default: one that is in a few notes) |
| `--leave-out PATH` | same as `leave_out` of the laptop script, can be used more than once |
| `--clean` | ends a test that was cut off and removes its folder. Use the same `--temp`. |

Exit code 0 = everything ok, 1 = something failed. Run one Obsidian test at a time, and do not open or close your own Obsidian meanwhile, because the test checks that its processes stay the same.

The test copy can only reach this laptop (`127.0.0.1`), not the NAS or the internet.

## What it does not prove

It is the Windows app in mobile mode, not an iPad. Not tested: the file system and `requestUrl` of iPadOS, Safari's engine, memory, a real network, iPadOS stopping the app in the background, the keychain of the iPad, and touch.

## A note that is open while a new version comes in

`node tests/real_edit.js` (about half a minute) types in a note in the real Obsidian and then lets a new version come from the laptop. It checks that no text gets lost, also text that was not saved yet, and that canvases and bookmarks keep pointing to the note.
