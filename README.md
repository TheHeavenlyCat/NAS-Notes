# NAS Notes

Read your Obsidian notes on an iPad, in the normal Obsidian app, through the Jellyfin that already runs on your NAS.

1. **Laptop:** a small script puts all notes in one file and copies it to the NAS.
2. **NAS:** Jellyfin sees that file as a book in the library `Notes`.
3. **iPad:** the plugin NAS Notes gets the file and puts the notes in Obsidian.

It goes one way only, from the laptop to the iPad. There is no password on the notes themselves. The plugin only needs your normal Jellyfin login.

## Status

Built and tested on the laptop on 24 December 2026, with a fake Jellyfin and with the real Obsidian app in iPad mode. In use since the same day with a real Synology NAS, Jellyfin 12.4 and an iPad.

## On the iPad

Do this once:

1. Install Obsidian from the App Store and make a **new, empty vault**. Choose "On My iPad", not iCloud.
2. In Obsidian: Settings, Community plugins, turn them on, and install **BRAT**.
3. In the settings of BRAT: "Add beta plugin", and type `TheHeavenlyCat/NAS-Notes`. Turn the plugin on.
4. In the settings of NAS Notes: type the address of your Jellyfin, your user name and password, and tap **Log in**. The notes come in right away. Keep Obsidian open the first time, because about 93 MB has to come in. The text comes first, then the pictures.

A local address such as `http://192.168.1.20:8096` works too. Then new notes only come in at home, and the iPad asks once if Obsidian may find devices on your local network.

After that it works by itself: when you open Obsidian, when you come back to it, and every 10 minutes while it is open. With the NAS off you can still read everything.

| Situation | What happens |
|---|---|
| You change a note of the laptop on the iPad | It stays until the laptop has a new version. Then your version moves to the folder `Edited on this device`, with the date in the name |
| You make your own note on the iPad | The plugin never touches it. It does not go to the laptop |
| A note is removed on the laptop | It also goes away on the iPad |
| More than 20 notes and more than half of all notes are gone | Nothing is removed until you tap "Get notes now" and choose |

## On the laptop

Needs Python 3. Copy `laptop/config.example.json` to `laptop/config.json` and fill in the folder of the vault and the place on the NAS. Then:

    python laptop/pack_notes.py

`--dry-run` only counts, `--force` copies also when nothing changed. The script only reads the vault. It leaves out programs, archives, hidden files, key files, Python environments and everything in `leave_out`. The last results are in `data/pack_notes.log`.

## When something is wrong

| Message | Meaning |
|---|---|
| The NAS did not answer. Is it on? | The NAS is off, or the iPad has no internet |
| Your login has ended | Log in again in the settings of NAS Notes |
| There is no book "Obsidian Notes" in Jellyfin | The library was not scanned yet, or this account may not see it. The file must be directly in the folder of the library, not in a subfolder |
| This is not the address of a Jellyfin server | Look at the address. It is the same one as in Infuse |
| The pack on the NAS is damaged | Run the script on the laptop with `--force` |

Good to know: everyone who can see the library `Notes` in Jellyfin can also get the notes. So give only your own account access to it.

## For developers

`SPEC.md` has the file format, the Jellyfin calls and the rules of the plugin. No build step and nothing to install. All tests:

    node --test tests/plugin.test.js
    python -X utf8 -B -m unittest tests.test_pack
    python -X utf8 -B -m unittest tests.test_fake_jellyfin
    node tests/real_obsidian.js --example
    node tests/real_edit.js

The last two start a second Obsidian with its own profile, see `tests/README.md`. Run them one after the other.
