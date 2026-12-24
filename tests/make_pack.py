"""Makes a small example vault and a pack from it, in the format of SPEC.md.

This is a second maker of the format, written from SPEC.md only. It does not use
laptop/pack_notes.py or the zipfile module, so the two can check each other.

    python tests/make_pack.py --out data/example
        writes   data/example/<version>/vault/...
                 data/example/<version>/Obsidian Notes.mobi
                 data/example/expected.json
        versions: one   the first vault
                  next  some files changed, added and removed
                  few   almost everything is gone (for the safety stop)

    python tests/make_pack.py --vault <folder> --pack <file.mobi>
        only packs an existing folder; the folder is never changed

From Python: make_vault(), read_vault(), pack_bytes(), make_pack(), make_example().
"""

import argparse
import json
import os
import random
import struct
import sys
import time
import unicodedata
import zlib
from pathlib import Path

PACK_NAME = "Obsidian Notes.mobi"
VERSIONS = ("one", "next", "few")
MADE = {"one": "2026-12-24T15:20:00Z", "next": "2026-12-25T08:00:00Z", "few": "2026-12-26T08:00:00Z"}

NOTE_TYPES = (".md", ".canvas", ".base")
SKIP_FOLDERS = ("node_modules", "__pycache__")
SKIP_TYPES = (".exe", ".dll", ".pyc", ".pyd", ".so", ".msi", ".zip", ".7z", ".rar", ".gz", ".tar", ".iso", ".bin")

# 1 November 2026, 10:00 local time. Fixed, so every run makes the same files.
START = time.mktime((2026, 11, 1, 10, 0, 0, 0, 0, -1))


# ---------------------------------------------------------------- the pack

def dos_time(mtime):
    """(time, date) as a ZIP keeps them: local time, in steps of 2 seconds."""
    t = time.localtime(mtime)
    if t.tm_year < 1980:
        return 0, (1 << 5) | 1
    return (t.tm_hour << 11) | (t.tm_min << 5) | (t.tm_sec // 2), ((t.tm_year - 1980) << 9) | (t.tm_mon << 5) | t.tm_mday


def pack_order(entry):
    name, data = entry[0], entry[1]
    if name.lower().endswith(NOTE_TYPES):
        return (0, 0, name)
    return (1, len(data), name)


def pack_bytes(entries, made="2026-12-24T15:20:00Z", sort=True):
    """entries: list of (path, bytes, mtime). Names are not checked here, so a
    test can also make a pack with unsafe names."""
    entries = [(unicodedata.normalize("NFC", n), d, m) for n, d, m in entries]
    if sort:
        entries.sort(key=pack_order)
    if len(entries) > 65534:
        raise ValueError("too many files for a ZIP without zip64")

    parts, central, offset = [], [], 0
    for name, data, mtime in entries:
        raw = name.encode("utf-8")
        dtime, ddate = dos_time(mtime)
        # version needed, flags (bit 11 = UTF-8), method 0, time, date, crc, 2 sizes, name length, extra length
        common = struct.pack("<HHHHHIIIHH", 20, 0x0800, 0, dtime, ddate, zlib.crc32(data), len(data), len(data), len(raw), 0)
        parts += [b"PK\x03\x04", common, raw, data]
        # comment length, disk number, internal attributes, external attributes, offset
        central += [b"PK\x01\x02", struct.pack("<H", 20), common, struct.pack("<HHHII", 0, 0, 0, 0, offset), raw]
        offset += 4 + len(common) + len(raw) + len(data)

    directory = b"".join(central)
    if offset + len(directory) >= 0xFFFFFFFF:
        raise ValueError("too big for a ZIP without zip64")
    comment = json.dumps({"format": 1, "made": made, "files": len(entries)}, separators=(",", ":")).encode()
    end = struct.pack("<4sHHHHIIH", b"PK\x05\x06", 0, 0, len(entries), len(entries), len(directory), offset, len(comment))
    return b"".join(parts) + directory + end + comment


def left_out(path, is_folder):
    """The rules under "What is left out by the packer" in SPEC.md."""
    name = path.name
    if name.startswith("."):
        return True
    if is_folder:
        return name in SKIP_FOLDERS or (path / "pyvenv.cfg").is_file()
    return path.suffix == "" or path.suffix.lower() in SKIP_TYPES


def read_vault(vault):
    """Returns the list of (path, bytes, mtime) that belongs in the pack."""
    vault, found = Path(vault), []
    for folder, folders, files in os.walk(vault):
        here = Path(folder)
        folders[:] = sorted(f for f in folders if not left_out(here / f, True))
        for name in sorted(files):
            path = here / name
            if not left_out(path, False):
                found.append((path.relative_to(vault).as_posix(), path.read_bytes(), path.stat().st_mtime))
    return found


def make_pack(vault, out, made="2026-12-24T15:20:00Z"):
    """Packs a folder into the file `out`. Returns {path: {size, crc, mtime}}."""
    vault, out = Path(vault).resolve(), Path(out).resolve()
    if out.is_relative_to(vault):
        raise ValueError("the pack must not be written inside the vault")
    entries = read_vault(vault)
    out.parent.mkdir(parents=True, exist_ok=True)
    part = out.with_name(out.name + ".part")
    part.write_bytes(pack_bytes(entries, made))
    os.replace(part, out)
    return {
        unicodedata.normalize("NFC", n): {"size": len(d), "crc": zlib.crc32(d), "mtime": int(m)}
        for n, d, m in entries
    }


# ---------------------------------------------------------------- the example vault

def png(width, height, pixel):
    """A real PNG. pixel(x, y) gives (r, g, b)."""
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))
    rows = b"".join(b"\0" + bytes(v for x in range(width) for v in pixel(x, y)) for y in range(height))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(rows, 9)) + chunk(b"IEND", b""))


def pdf(text):
    """A real PDF with one page and one line of text."""
    stream = b"BT /F1 24 Tf 60 760 Td (" + text.encode("ascii") + b") Tj ET"
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R"
        b" /Resources << /Font << /F1 5 0 R >> >> >>",
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(stream), stream),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out, places = b"%PDF-1.4\n", []
    for i, body in enumerate(objects, 1):
        places.append(len(out))
        out += b"%d 0 obj\n%s\nendobj\n" % (i, body)
    table = len(out)
    out += b"xref\n0 6\n0000000000 65535 f \n" + b"".join(b"%010d 00000 n \n" % p for p in places)
    return out + b"trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % table


def big_note():
    """Exactly 6 MB of text: bigger than one range of 4 MB."""
    size, head = 6 * 1024 * 1024, "# Big note\n\nBack to [[Start]].\n\n"
    line = "Line {:06d}: this note is long on purpose, so it does not fit in one range.\n"
    lines = [head] + [line.format(i) for i in range(size // len(line.format(0)) + 1)]
    return "".join(lines).encode()[:size - 1] + b"\n"


def example_files(version="one"):
    """{path: (bytes, mtime)} for one version. Always the same content."""
    if version not in VERSIONS:
        raise ValueError(version)
    noise = random.Random(1)
    canvas = {
        "nodes": [
            {"id": "a", "type": "file", "file": "Start.md", "x": 0, "y": 0, "width": 300, "height": 200},
            {"id": "b", "type": "text", "text": "Caf\u00e9 \U0001f431", "x": 400, "y": 0, "width": 200, "height": 100},
        ],
        "edges": [{"id": "c", "fromNode": "a", "fromSide": "right", "toNode": "b", "toSide": "left"}],
    }
    texts = {
        "Start.md": "# Start\n\n- [[Caf\u00e9 notes]]\n- [[Emoji \U0001f431 note|the cat]]\n- [[deep note]]\n"
                    "- [[Big note#Big note]]\n- [[Empty]]\n- ![[red square.png]]\n- ![[Example.pdf]]\n- [[Map.canvas]]\n\nVersion A\n",
        "Caf\u00e9 notes.md": "# Caf\u00e9\n\nCr\u00e8me br\u00fbl\u00e9e, na\u00efve, \u0141\u00f3d\u017a, \u65e5\u672c\u8a9e.\n\nSee [[Start]].\n",
        # On the disk this name has loose accents (NFD). In the pack it must be NFC.
        "Re\u0301sume\u0301.md": "# R\u00e9sum\u00e9\n\nThe file name has loose accents on the disk.\n",
        "Emoji \U0001f431 note.md": "# Emoji \U0001f431\n\n\U0001f468\u200d\U0001f469\u200d\U0001f467 and \U0001f1e7\U0001f1ea. Back to [[Start]].\n",
        "100% sure & 'more' + (2026).md": "Signs in the file name. [[Start]]\n",
        "Windows lines.md": "line one\r\nline two\r\n",
        "Empty.md": "",
        "Deep/One/Two/Three/Four/Five/deep note.md": "# Deep note\n\n![[blue wave.png]]\n\n[[Start]]\n",
        "Deep/One/same name.md": "The first one.\n",
        "Deep/One/Two/same name.md": "The second one.\n",
        "Old folder/Sub/only here.md": "This folder disappears in the next version.\n",
        "Old folder/also gone.md": "Gone in the next version.\n",
        "Map.canvas": json.dumps(canvas, ensure_ascii=False, indent="\t"),
        "Table.base": "views:\n  - type: table\n    name: All notes\n",
        "Images/drawing.svg": '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><circle cx="20" cy="20" r="18"/></svg>\n',
    }
    for day in range(1, 31):
        texts["Daily/2026-11-%02d.md" % day] = "# Day %d\n\n[[Start]]\n" % day
    files = {name: text.encode("utf-8") for name, text in texts.items()}
    files["Big note.md"] = big_note()
    files["Images/red square.png"] = png(64, 64, lambda x, y: (200, 30, 30))
    files["Images/With space/blue wave.png"] = png(96, 48, lambda x, y: (x, y * 2, 255 - x))
    files["Images/noise.png"] = png(200, 200, lambda x, y: noise.randbytes(3))
    files["Files/Example.pdf"] = pdf("Example")
    # The packer must leave all of these out.
    for name in (".obsidian/app.json", ".obsidian/plugins/x/main.js", ".trash/old.md", ".hidden.md", "Deep/.git/config.md",
                 "node_modules/x/readme.md", "Code/__pycache__/a.md", "Code/env/pyvenv.cfg", "Code/env/lib/readme.md",
                 "Files/tool.exe", "Files/archive.ZIP", "LICENSE"):
        files[name] = b"left out\n"

    # Steps of 1 minute and 1 second, so there are odd seconds too.
    result = {name: (data, START + i * 61) for i, (name, data) in enumerate(sorted(files.items()))}
    if version == "one":
        return result

    later = START + 30 * 86400
    if version == "few":
        return {name: result[name] for name in ("Start.md", "Empty.md", "Images/red square.png")}

    def put(name, data):
        result[name] = (data, later)
    put("Start.md", files["Start.md"].replace(b"Version A", b"Version B"))  # same size, other content
    put("Daily/2026-11-03.md", files["Daily/2026-11-03.md"] + b"One more line.\n")
    put("Images/red square.png", png(64, 64, lambda x, y: (30, 200, 30)))
    put("Empty.md", b"Not empty any more.\n")
    put("Windows lines.md", files["Windows lines.md"])  # only a new date, same content
    put("New/New note.md", "# New\n\nHello \U0001f44b, see [[Start]].\n".encode())
    put("New/new picture.png", png(32, 32, lambda x, y: (0, 0, x * 8)))
    for name in ("Daily/2026-11-30.md", "Files/Example.pdf", "Old folder/Sub/only here.md", "Old folder/also gone.md"):
        del result[name]
    return result


def make_vault(folder, version="one"):
    """Writes the example vault in a new or empty folder."""
    folder = Path(folder)
    if folder.exists() and any(folder.iterdir()):
        raise FileExistsError("not empty: %s" % folder)
    for name, (data, mtime) in example_files(version).items():
        path = folder / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        os.utime(path, (mtime, mtime))
    return folder


def difference(old, new):
    """What a reader has to do to go from one list of files to the next."""
    return {
        "added": sorted(set(new) - set(old)),
        "changed": sorted(n for n in set(new) & set(old) if (new[n]["crc"], new[n]["size"]) != (old[n]["crc"], old[n]["size"])),
        "removed": sorted(set(old) - set(new)),
    }


def make_example(folder, versions=VERSIONS):
    """Makes the vaults and packs. Returns the same as expected.json:
    {version: {"pack": path, "vault": path, "files": {...}, "from_one": {added, changed, removed}}}"""
    folder, result = Path(folder), {}
    for version in versions:
        vault = make_vault(folder / version / "vault", version)
        pack = folder / version / PACK_NAME
        files = make_pack(vault, pack, MADE[version])
        result[version] = {"pack": str(pack.resolve()), "vault": str(vault.resolve()), "made": MADE[version], "files": files}
    for version in versions:
        if "one" in result:
            result[version]["from_one"] = difference(result["one"]["files"], result[version]["files"])
    (folder / "expected.json").write_text(json.dumps(result, ensure_ascii=False, indent=1), encoding="utf-8")
    return result


def main():
    parser = argparse.ArgumentParser(description="Makes an example vault and a pack, or packs one folder.")
    parser.add_argument("--out", help="new or empty folder for the example")
    parser.add_argument("--vault", help="pack this folder (read only)")
    parser.add_argument("--pack", help="the pack file to write, together with --vault")
    args = parser.parse_args()
    if args.vault and args.pack:
        files = make_pack(args.vault, args.pack, time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
        print("%d files packed" % len(files))
    elif args.out:
        result = make_example(args.out)
        for version, info in result.items():
            print("%-5s %3d files  %s" % (version, len(info["files"]), info["pack"]))
    else:
        parser.error("use --out, or --vault together with --pack")


if __name__ == "__main__":
    sys.exit(main())
