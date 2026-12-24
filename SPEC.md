# NAS Notes: how it works inside

Goal: read an Obsidian vault on an iPad (iPadOS) in the real Obsidian app. The laptop (Windows 10) packs the vault into ONE file with a book extension, a Jellyfin 12.4 book library on a NAS hands it out, and our own Obsidian plugin fetches it and writes the notes into the iPad's vault. One direction only: laptop -> NAS -> iPad.

There is no password or encryption on the notes themselves, on purpose. The only login is the normal Jellyfin login.

## The pack file
- Name `Obsidian Notes.mobi`. Jellyfin 12.4 accepts .azw .azw3 .cb7 .cbr .cbt .cbz .epub .mobi .pdf as books and does not open .mobi. The item's Name becomes `Obsidian Notes`.
- Inside it is a normal ZIP: method STORED only (no compression), no zip64, no data descriptors, no extra fields in local headers, no folder entries, UTF-8 names (flag bit 11), `/` as separator, names in Unicode NFC. Date = the note's own modification time in local time.
- Order: `.md`, `.canvas`, `.base` first (sorted by path), then everything else, smallest first.
- ZIP comment: JSON `{"format":1,"made":"2026-12-24T15:20:00Z","files":800}`.
- Because nothing is compressed, the bytes of entry N are exactly the range from its local header offset to the next local header offset (or the start of the central directory).

## What is left out by the packer
- every file or folder whose name starts with `.` (so also `.obsidian`, `.trash`, `.git`)
- folders with a `pyvenv.cfg` inside, `node_modules`, `__pycache__`
- programs and archives: `.exe .dll .pyc .pyd .so .msi .zip .7z .rar .gz .tar .iso .bin`, and files without an extension
- key files: `.p12 .pfx .pem .key .ppk .kdbx`
- everything in `leave_out` of the config (paths relative to the vault)
It prints a short summary of what was left out.

## Jellyfin calls (checked in the v12.4 source)
Header on every call: `Authorization: MediaBrowser Client="NAS Notes", Device="Obsidian", DeviceId="<random id>", Version="1.0.0"` and after login also `, Token="<token>"`. No legacy headers, no token in a URL.
1. `POST /Users/AuthenticateByName` with JSON `{"Username":"..","Pw":".."}` -> `{"AccessToken":"..","User":{"Id":"..","Name":".."}}`; wrong login gives 401.
2. `GET /Items?userId=<id>&recursive=true&includeItemTypes=Book&limit=2000` -> `{"Items":[{"Id":"..","Name":"Obsidian Notes","Type":"Book"}],"TotalRecordCount":1}`.
3. `GET /Items/<id>/File` -> the file as it is on disk now, with `Last-Modified`, `Accept-Ranges: bytes`, supports `Range` (206 with `Content-Range`), 416 for a range outside the file. Unknown item or no access to the library 404, invalid token 401. HEAD is not supported (405). NOT `/Download`: that adds a line to Jellyfin's activity log for every range and needs download permission.

Found in the source afterwards:
- The item has the name of the pack only when the pack lies directly in the library folder, so not in a subfolder.
- Login can also give 400 (empty name) and 403 (account switched off).
- A wrong path in the address gives a 302 to the web page, so 200 with HTML, also at login. A Jellyfin that is starting gives 503 with HTML. Never take HTML for an answer.
- Header values are URL-decoded and quotes cannot be escaped: keep the DeviceId plain hex.
The address can have a path in front, for example `https://host/jellyfin`.

## The plugin (id `nas-notes`, name `NAS Notes`, `isDesktopOnly: false`, `minAppVersion` 1.11.4)
Plain CommonJS `main.js`, only `require('obsidian')`, no Node or Electron modules, no regex lookbehind, must run on iOS. Network only through `requestUrl` with `throw: false`; response header names can have any case; send `Cache-Control: no-cache`. Files only through `app.vault.adapter`, paths through `normalizePath`.

Public methods (the tests use these):
- `async login(address, username, password)`: adds `https://` when no scheme is given, removes a trailing `/`, logs in, stores the token in `app.secretStorage` (id `nas-notes-token`). The password is never stored or logged. Throws an Error with a message for the user when it fails.
- `async logout()`
- `async getNotes({ manual: true|false })` returns `{ state, added, changed, removed, kept, message }`; state is one of `updated`, `same`, `offline`, `login`, `missing`, `forbidden`, `blocked`, `busy`, `error`. Never throws.

How getNotes works:
1. One run at a time (`busy`). Find the item once and remember its id; look again after a 404.
2. `Range: bytes=0-0` gives Last-Modified and the total size. Same as after the last complete run and not manual: stop with `same`.
3. Read the end of the file (256 KB, more when the central directory is bigger) and read the ZIP list. Check everything: format, only method 0, sizes inside the file, safe names. Refuse the whole pack when it is damaged. Skip an unsafe name (`..`, `.`, empty part, backslash, leading `/`, a part that starts with `.`, the config folder).
4. For each entry: when the saved state has the same crc and size and the file still exists, skip it. Otherwise get it.
5. Get neighbouring entries together in ranges of at most 4 MB (a bigger file alone is one range), in pack order so notes come first. One request at a time. Check the CRC-32 of every file before writing. Every answer must have the same Last-Modified and total as step 2, otherwise start again (at most 3 times). When a server ignores Range and sends 200, use the whole body.
6. Write with `writeBinary(path, data, { mtime })`, make folders first. After writing, `stat` the file and save `{crc,size,mtime,fsize}` in the state. Save the state after every range, so an interrupted run goes on where it stopped.
7. If the file on the iPad was changed by the user since we wrote it (mtime or size differs from the state), or it exists but is not ours and has other content: copy it to the folder `Edited on this device` as `Name (2026-12-24).md` first (an iPad hides `.trash`; not a rename, because then Obsidian changes canvases and bookmarks to the new place), then write the new one, and count it in `kept`. The user always hears about this, also when the run stops halfway. If it is not ours but has the same content, just take it into the state.
8. Files in the state that are no longer in the pack: `remove` when unchanged, move it to `Edited on this device` when changed. Then remove parent folders that became empty. Files that are not in the state are never touched.
9. Safety: when more than 20 files AND more than half of the files would disappear, an automatic run removes nothing and returns `blocked`; a manual run asks first in a small window. After "Keep them" these files belong to the user and it does not ask again.
10. Stop cleanly when the plugin is unloaded.
11. Before a range is written, its paths and CRCs go in `pending` in data.json. When iOS closes the app while writing, the next run knows that a half or complete file there is ours and not an edit.

When: after `onLayoutReady` (setting, on by default), when the app comes back to the front (`visibilitychange`, not more than once a minute), and every 10 minutes while open (setting, 0 = off). Also a ribbon button and a command "Get notes now".

What the user sees: automatic runs are quiet when nothing changed or the NAS is off; a short notice such as "3 notes updated" otherwise. A manual run always gives an answer. The first big run shows progress in one notice. The settings page shows: address, user name, password with a "Log in" button, whether it is logged in, when the notes were last updated and from when the pack is, "Get notes now", the two automatic settings, the book name (default `Obsidian Notes`), and "Log out". Warn when the address starts with `http://` and is not localhost.

## The laptop script (`python laptop/pack_notes.py [--config file] [--dry-run] [--force]`)
Config JSON: `{"vault": "...", "to": "C:/folder" or "\\\\server\\share\\folder" or "ssh:user@host:/folder", "leave_out": []}`.
- Reads every file completely into memory, one by one, writes the pack to `data/` first, checks it by reading it back, then copies it to the target as `Obsidian Notes.mobi.part` and renames it, so the NAS never has half a file. A failed copy leaves the old pack in place.
- `ssh:` uses the `ssh` program with `-o BatchMode=yes -o ConnectTimeout=5`: `cat > file.part`, compare the size, `mv -f`. Quote paths safely. Unit tests use a fake `ssh` command; never a real host.
- Does nothing when no file changed since the last successful copy to that target (paths, sizes and times are remembered in `data/`). Once a day it looks if the pack is still there, because looking wakes the disks of the NAS.
- Never writes in the vault. Refuses: a missing vault, 0 notes, a target inside the vault, and fewer than half of the notes of last time (unless `--force`).
- Works when a file disappears or is locked while packing: retry once, then stop with a clear message and keep the old pack.
- Exit code 0 = done or nothing to do, 1 = problem, 2 = target not reachable (NAS off). One or two short lines of output.
