"""Tests for laptop/pack_notes.py. Only temporary folders and a fake ssh, never a real host.

    python -X utf8 -B -m unittest tests.test_pack
"""
import contextlib
import ctypes
import io
import json
import msvcrt
import os
import shutil
import struct
import subprocess
import sys
import tempfile
import time
import unittest
import zipfile
import zlib
from pathlib import Path
from unittest import mock

PROJECT = Path(__file__).resolve().parent.parent
SCRIPT = PROJECT / "laptop" / "pack_notes.py"
sys.path.insert(0, str(SCRIPT.parent))
import pack_notes  # noqa: E402

NAME = "Obsidian Notes.mobi"
GIT_SH = shutil.which("sh") or r"C:\Program Files\Git\usr\bin\sh.exe"

# Plays the ssh program. It checks the options, then does what the NAS would do inside a folder.
FAKE_SSH = r'''
import json, os, shlex, shutil, subprocess, sys
from pathlib import Path
from urllib.parse import quote
mode, root = os.environ["FAKE_SSH_MODE"], os.environ["FAKE_SSH_ROOT"]
args = sys.argv[1:]
with open(os.path.join(root, "calls.txt"), "a", encoding="utf-8") as f:
    f.write(json.dumps(args) + "\n")
assert "BatchMode=yes" in args and "ConnectTimeout=5" in args
command = args[-1]
def stop(code, text):
    sys.stderr.write("some banner\n" + text + "\n")
    sys.exit(code)
if mode == "off":
    stop(255, "ssh: connect to host nas port 22: Connection timed out")
if mode == "denied":
    stop(255, "user@nas: Permission denied (publickey).")
if mode == "real_sh":
    sys.exit(subprocess.run([os.environ["FAKE_SSH_SH"], "-c", command], env={"PATH": "/usr/bin:/bin"}).returncode)
real = lambda p: Path(root) / quote(p, safe="/ '").lstrip("/")
match shlex.split(command):
    case ["test", "-d", folder]:
        sys.exit(0 if real(folder).is_dir() else 1)
    case ["cat", ">", file]:
        data = sys.stdin.buffer.read()
        if mode == "full":
            real(file).write_bytes(data[:100])
            stop(1, "cat: write error: No space left on device")
        if mode == "lost":
            real(file).write_bytes(data[:100])
            stop(255, "client_loop: send disconnect: Connection reset")
        real(file).write_bytes(data[:-1] if mode == "short" else data)
    case ["wc", "-c", "<", file]:
        print("Welcome to the NAS")
        print(real(file).stat().st_size)
    case ["mv", "-f", a, b]:
        if mode == "no_mv":
            stop(1, "mv: Permission denied")
        os.replace(real(a), real(b))
    case ["rm", "-f", file]:
        real(file).unlink(missing_ok=True)
    case other:
        stop(127, "unknown command")
'''


def long(path):
    return Path("\\\\?\\" + os.path.abspath(path))


def snapshot(folder):
    """Names, sizes, times, attributes and content of everything in a folder."""
    result = {}
    for base, folders, files in os.walk(long(folder)):
        for name in folders + files:
            path = os.path.join(base, name)
            info = os.lstat(path)
            data = Path(path).read_bytes() if name in files else b""
            result[path] = (info.st_size if data else 0, info.st_mtime_ns, info.st_file_attributes, zlib.crc32(data))
    return result


def raw_zip(data):
    """Reads the pack byte by byte, without zipfile, the way the plugin needs it."""
    entries, at = [], 0
    while data[at:at + 4] == b"PK\x03\x04":
        need, flags, method, clock, date, crc, packed, size, n, extra = struct.unpack("<HHHHHIIIHH", data[at + 4:at + 30])
        start = at + 30 + n + extra
        name = data[at + 30:at + 30 + n].decode("utf-8")
        entries.append(dict(name=name, offset=at, need=need, flags=flags, method=method, crc=crc, packed=packed,
                            size=size, extra=extra, data=data[start:start + packed],
                            when=((date >> 9) + 1980, date >> 5 & 15, date & 31, clock >> 11, clock >> 5 & 63, (clock & 31) * 2)))
        at = start + packed
    directory, central = at, []
    while data[at:at + 4] == b"PK\x01\x02":
        flags, method = struct.unpack("<HH", data[at + 8:at + 12])
        crc, packed, size, n, extra, comment = struct.unpack("<IIIHHH", data[at + 16:at + 34])
        offset, = struct.unpack("<I", data[at + 42:at + 46])
        central.append((data[at + 46:at + 46 + n].decode("utf-8"), offset, flags, method, crc, packed, size, extra, comment))
        at += 46 + n + extra + comment
    end = struct.unpack("<IHHHHIIH", data[at:at + 22])  # no zip64 record may stand before it
    return entries, central, directory, at, end, data[at + 22:]


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix="nas notes test "))
        self.addCleanup(lambda: shutil.rmtree(long(self.tmp)))
        self.vault, self.to, self.data = self.tmp / "My Vault", self.tmp / "to", self.tmp / "data"
        for folder in (self.vault, self.to):
            folder.mkdir()
        self.config = self.tmp / "config.json"
        self.set_config()
        for name, value in (("DATA", self.data), ("RETRY_WAIT", 0)):
            patch = mock.patch.object(pack_notes, name, value)
            patch.start()
            self.addCleanup(patch.stop)

    def set_config(self, to=None, leave_out=(), vault=None):
        config = {"vault": str(vault or self.vault), "to": str(to or self.to), "leave_out": list(leave_out)}
        self.config.write_text(json.dumps(config), "utf-8")

    def put(self, name, data=b"text", when=None):
        path = long(self.vault) / name.replace("/", "\\")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(data)
        if when is not None:
            os.utime(path, (when, when))
        return path

    def run_pack(self, *options, code=0, vault_changes=False):
        """Runs the script and checks the exit code and that the vault stayed the same."""
        before = snapshot(self.vault)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            result = pack_notes.main(["--config", str(self.config), *options])
        self.assertEqual(result, code, out.getvalue())
        if not vault_changes:
            self.assertEqual(snapshot(self.vault), before, "the vault was changed")
        self.assertFalse((self.data / "new_pack.tmp").exists())
        return out.getvalue()

    def pack(self):
        return self.to / NAME

    def names(self):
        with zipfile.ZipFile(self.pack()) as pack:
            return pack.namelist()


class PackTests(Base):
    def test_raw_format(self):
        when = time.mktime((2024, 7, 5, 13, 14, 16, 0, 0, -1))
        content = {"a.md": b"# hello", "caf\u00e9/\U0001F600 note.md": "\u00fc".encode(), "empty.md": b"",
                   "pic.png": bytes(range(256)) * 50, "fake.pdf": b"PK\x03\x04 PK\x01\x02 PK\x05\x06"}
        for name, data in content.items():
            self.put(name, data, when)
        self.run_pack()
        entries, central, directory, end_at, end, comment = raw_zip(self.pack().read_bytes())
        self.assertEqual({e["name"]: e["data"] for e in entries}, content)
        self.assertEqual(end[0], 0x06054B50)
        self.assertEqual(end[1:5], (0, 0, len(content), len(content)))
        self.assertEqual(end[5:7], (end_at - directory, directory))
        self.assertEqual(end[7], len(comment))
        for entry, listed in zip(entries, central, strict=True):
            self.assertEqual((entry["flags"], entry["method"], entry["extra"], entry["need"]), (0x800, 0, 0, 20))
            self.assertEqual((entry["size"], entry["crc"]), (entry["packed"], zlib.crc32(entry["data"])))
            self.assertEqual(entry["when"], time.localtime(when)[:6])
            self.assertEqual(listed, (entry["name"], entry["offset"], 0x800, 0, entry["crc"], entry["size"], entry["size"], 0, 0))
        info = json.loads(comment)
        self.assertEqual(sorted(info), ["files", "format", "made"])
        self.assertEqual((info["format"], info["files"]), (1, len(content)))
        made = time.strptime(info["made"], "%Y-%m-%dT%H:%M:%SZ")
        self.assertLess(abs(time.mktime(made) - time.mktime(time.gmtime())), 60)

    def test_left_out(self):
        for name in (".obsidian/app.json", ".trash/old.md", ".hidden.md", "venv/pyvenv.cfg", "venv/readme.md",
                     "code/node_modules/x/readme.md", "code/__pycache__/x.txt", "code/run.PY", "setup.EXE", "x.tar.gz",
                     "lib.dll", "LICENSE", "dot.", "Private/deep/x.md", "Work/Secret/y.md", "Work/one.md", "Work/two.md"):
            self.put(name)
        for ext in "pyc pyd so msi zip 7z rar gz tar iso bin".split():
            self.put("file." + ext)
        for name in ("client.p12", "a.PFX", "b.pem", "c.key", "d.ppk", "e.kdbx"):
            self.put(name)
        self.set_config(leave_out=["private", "Work\\Secret\\", "/Work/one.md"])
        out = self.run_pack()
        self.assertEqual(self.names(), ["Work/two.md", "code/run.PY"])
        self.assertEqual(len(out.splitlines()), 2, out)
        for text in ("14 programs and archives", "6 key files", "3 program folders", "3 hidden", "3 from leave_out", "2 without extension"):
            self.assertIn(text, out)

    def test_order(self):
        for name, size in (("z.md", 1), ("B/b.canvas", 9000), ("B/a.md", 5), ("a.BASE", 7), ("big.png", 500),
                           ("small.pdf", 3), ("mid.jpg", 50), ("also mid.jpg", 50)):
            self.put(name, b"x" * size)
        self.run_pack()
        self.assertEqual(self.names(), ["B/a.md", "B/b.canvas", "a.BASE", "z.md",
                                        "small.pdf", "also mid.jpg", "mid.jpg", "big.png"])

    def test_long_path(self):
        name = "/".join(["a long folder name " + "x" * 60] * 5) + "/note.md"
        self.assertGreater(len(str(self.vault / name)), 260)
        self.put(name, b"deep")
        self.run_pack()
        self.assertEqual(self.names(), [name])

    def test_strange_dates(self):
        self.put("old.md", when=100_000)  # 1970
        self.put("later.md", when=5_000_000_000)  # 2128
        self.run_pack()
        when = {e["name"]: e["when"] for e in raw_zip(self.pack().read_bytes())[0]}
        self.assertEqual(when["old.md"][0], 1980)
        self.assertEqual(when["later.md"][0], 2107)

    def test_same_name_after_nfc(self):
        self.put("caf\u00e9.md", b"one")
        self.put("cafe\u0301.md", b"two")
        self.put("u\u0308/x.md", b"three")
        self.run_pack()
        with zipfile.ZipFile(self.pack()) as pack:
            self.assertEqual({n: pack.read(n) for n in pack.namelist()},
                             {"caf\u00e9.md": b"one", "caf\u00e9 (2).md": b"two", "\u00fc/x.md": b"three"})
        self.assertIn("Nothing changed", self.run_pack())

    def test_ss_and_sharp_s_are_two_names(self):
        self.put("Stra\u00dfe.md", b"one")
        self.put("Strasse.md", b"two")
        self.put("Masse.md", b"three")
        self.set_config(leave_out=["Ma\u00dfe.md"])
        self.run_pack()
        self.assertEqual(sorted(self.names()), ["Masse.md", "Strasse.md", "Stra\u00dfe.md"])

    def test_pack_gone_from_the_target(self):
        self.put("a.md")
        self.run_pack()
        self.pack().unlink()
        self.assertEqual(self.run_pack(), "Nothing changed.\n")  # looks only once a day
        with mock.patch.object(pack_notes, "LOOK_AGAIN", -1):
            self.assertIn("Copied", self.run_pack())
            self.assertEqual(self.run_pack(), "Nothing changed.\n")
            self.pack().write_bytes(b"half")
            self.assertIn("Copied", self.run_pack())
            self.pack().parent.rename(self.tmp / "nas is off")
            self.assertEqual(self.run_pack(), "Nothing changed.\n")

    def test_broken_name(self):
        self.put("good.md")
        self.put("bad\ud800.md")
        self.assertIn("1 with a broken name", self.run_pack())
        self.assertEqual(self.names(), ["good.md"])

    def test_link_is_left_out(self):
        self.put("a.md")
        outside = self.tmp / "outside"
        outside.mkdir()
        (outside / "x.md").write_text("x")
        subprocess.run(["cmd", "/c", "mklink", "/J", str(self.vault / "link"), str(outside)], check=True, capture_output=True)
        self.assertIn("1 links", self.run_pack())
        self.assertEqual(self.names(), ["a.md"])

    def test_nothing_changed(self):
        note = self.put("a.md", b"one", 1_700_000_000)
        self.assertIn("Copied: 1 notes and 0 other files", self.run_pack())
        first = self.pack().stat().st_mtime_ns
        self.assertEqual(self.run_pack(), "Nothing changed.\n")
        self.assertEqual(self.pack().stat().st_mtime_ns, first)
        self.run_pack("--force")
        self.assertNotEqual(self.pack().stat().st_mtime_ns, first)
        os.utime(note, (1_700_000_009, 1_700_000_009))
        self.assertIn("Copied", self.run_pack())
        note.rename(note.with_name("b.md"))
        self.assertIn("Copied", self.run_pack())
        self.assertEqual(self.names(), ["b.md"])
        other = self.tmp / "other"
        other.mkdir()
        self.set_config(to=other)
        self.assertIn("Copied", self.run_pack())  # another target has its own memory
        self.assertTrue((other / NAME).exists())

    def test_damaged_memory(self):
        self.put("a.md")
        self.run_pack()
        (self.data / "last_copy.json").write_text("{broken")
        self.assertIn("Copied", self.run_pack())

    def test_target_is_the_data_folder(self):
        self.put("a.md")
        self.set_config(to=self.data)
        self.data.mkdir()
        self.run_pack()
        self.assertTrue((self.data / NAME).exists())


class RefuseTests(Base):
    def test_config(self):
        self.put("a.md")
        good = {"vault": str(self.vault), "to": str(self.to)}
        for text in ("{", "[]", '{"vault": "C:\\Users"}', json.dumps({**good, "vault": "My Vault"}), json.dumps({**good, "to": ""}),
                     json.dumps({**good, "to": "folder"}), json.dumps({**good, "leave_out": "x"}), json.dumps({**good, "to": "ssh:nas"}),
                     json.dumps({**good, "to": "ssh:-oProxyCommand=x:/a"}), json.dumps({**good, "to": "ssh:nas:relative"})):
            self.config.write_text(text)
            self.run_pack(code=1)
        self.config.unlink()
        self.assertIn("Config not found", self.run_pack(code=1))
        self.assertEqual(list(self.to.iterdir()), [])
        self.config.write_text(json.dumps(good), "utf-8-sig")  # Notepad adds a BOM, leave_out may be missing
        self.run_pack()

    def test_missing_vault_and_no_notes(self):
        self.set_config(vault=self.tmp / "nowhere")
        self.assertIn("Vault not found", self.run_pack(code=1))
        self.set_config()
        self.put("picture.png")
        self.assertIn("No notes", self.run_pack(code=1))
        self.assertIn("No notes", self.run_pack("--force", code=1))
        self.assertFalse(self.pack().exists())

    def test_target_inside_vault(self):
        self.put("Sub/a.md")
        link = self.tmp / "link"
        subprocess.run(["cmd", "/c", "mklink", "/J", str(link), str(self.vault / "Sub")], check=True, capture_output=True)
        for to in (self.vault, self.vault / "Sub", str(self.vault).upper() + "/sub", self.vault / "new", link):
            self.set_config(to=to)
            self.assertIn("inside the vault", self.run_pack(code=1))
        self.set_config(to=self.vault)
        self.assertIn("inside the vault", self.run_pack("--dry-run", code=1))
        self.set_config(to=self.tmp)  # the folder above the vault is fine
        self.run_pack()

    def test_data_folder_inside_vault(self):
        self.put("a.md")
        with mock.patch.object(pack_notes, "DATA", self.vault / "project" / "data"):
            self.assertIn("inside the vault", self.run_pack(code=1))

    def test_too_few_notes(self):
        notes = [self.put(f"{i}.md") for i in range(10)]
        self.run_pack()
        old = self.pack().read_bytes()
        for note in notes[:6]:
            note.unlink()
        out = self.run_pack(code=1)
        self.assertIn("Only 4 notes found, last time 10", out)
        self.assertIn("Only 4 notes", self.run_pack("--dry-run", code=1))
        self.assertEqual(self.pack().read_bytes(), old)
        self.put("extra.md")  # exactly half is allowed
        self.run_pack("--dry-run")
        self.run_pack("--force")
        self.assertEqual(len(self.names()), 5)

    def test_too_big(self):
        self.put("a.md", b"x" * 300)
        with mock.patch.object(pack_notes, "MAX_BYTES", 200):
            self.assertIn("Too much", self.run_pack(code=1))
        with mock.patch.object(zipfile, "ZIP64_LIMIT", 200):  # zipfile itself also refuses zip64
            self.assertIn("LargeZipFile", self.run_pack(code=1))
        self.assertFalse(self.pack().exists())

    def test_wrong_option(self):
        with contextlib.redirect_stderr(io.StringIO()):
            self.run_pack("--nonsense", code=1)


class TroubleTests(Base):
    def test_dry_run(self):
        self.put("a.md", b"12345")
        self.put("b.png", b"12345")
        self.put(".x.md")
        before = snapshot(self.tmp)
        out = self.run_pack("--dry-run")
        self.assertIn("Test only, nothing was copied: 1 notes and 1 other files", out)
        self.assertIn("1 hidden", out)
        self.assertIn(".md 1", out)
        self.assertEqual(snapshot(self.tmp), before)
        self.set_config(to="ssh:user@nas:/x")
        with mock.patch.object(pack_notes, "SSH", ["does not exist"]):
            self.run_pack("--dry-run")

    def disappearing(self, times):
        """Removes one file directly after the vault was listed, the first few times."""
        real, left = pack_notes.scan, list(range(times))

        def scan(*args):
            result = real(*args)
            if left:
                (self.vault / f"gone{left.pop(0)}.md").unlink()
            return result
        return mock.patch.object(pack_notes, "scan", scan)

    def test_file_disappears(self):
        for name in ("a.md", "b.md", "gone0.md", "gone1.md"):
            self.put(name)
        with self.disappearing(1):
            self.run_pack(vault_changes=True)
        self.assertEqual(self.names(), ["a.md", "b.md", "gone1.md"])
        old = self.pack().read_bytes()
        self.put("gone0.md")
        self.put("new.md")  # otherwise the second try sees the same files as the last copy
        with self.disappearing(2):
            self.assertIn('Cannot read "gone1.md"', self.run_pack(code=1, vault_changes=True))
        self.assertEqual(self.pack().read_bytes(), old)

    def test_locked_file(self):
        self.put("a.md")
        self.run_pack()
        old = self.pack().read_bytes()
        path = self.put("Sub/locked.md")
        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.CreateFileW.restype = ctypes.c_void_p
        handle = kernel.CreateFileW(str(path), 0x80000000, 0, None, 3, 0, None)  # read, shared with nobody
        self.assertNotEqual(handle, ctypes.c_void_p(-1).value)
        try:
            with mock.patch.object(sys.modules[__name__], "snapshot", lambda folder: None):  # it cannot read it either
                self.assertIn('Cannot read "Sub/locked.md"', self.run_pack(code=1))
        finally:
            kernel.CloseHandle(ctypes.c_void_p(handle))
        self.assertEqual(self.pack().read_bytes(), old)
        self.run_pack()
        self.assertEqual(self.names(), ["Sub/locked.md", "a.md"])

    def test_file_changes_while_reading(self):
        path = self.put("a.md", b"12345")
        file = pack_notes.File("a.md", str(path), 5, 0)
        info = os.stat(path)
        later = mock.Mock(st_size=5, st_mtime_ns=info.st_mtime_ns + 100)
        with mock.patch.object(pack_notes.os, "fstat", side_effect=[info, later]):
            with self.assertRaises(pack_notes.ReadTrouble):
                pack_notes.read_file(file)

    def test_unreadable_folder_is_not_skipped(self):
        self.put("a.md")
        self.put("Sub/b.md")
        real = os.scandir

        def scandir(path):
            if str(path).endswith("Sub"):
                raise PermissionError(13, "Permission denied")
            return real(path)
        with mock.patch.object(pack_notes.os, "scandir", scandir):
            self.assertIn('Cannot read "Sub/"', self.run_pack(code=1, vault_changes=True))
        self.assertFalse(self.pack().exists())

    def test_target_not_there(self):
        self.put("a.md")
        self.set_config(to=self.tmp / "not there")
        self.assertIn("not reachable", self.run_pack(code=2))
        self.assertFalse((self.data / "last_copy.json").exists())

    def test_failed_copy_keeps_old_pack(self):
        self.put("a.md")
        self.run_pack()
        old = self.pack().read_bytes()
        self.put("b.md")

        def half(source, target):
            Path(target).write_bytes(b"half")
            raise OSError(28, "No space left on device")
        with mock.patch.object(pack_notes.shutil, "copyfile", half):
            self.assertIn("No space left", self.run_pack(code=1))
        with mock.patch.object(pack_notes.shutil, "copyfile", lambda s, t: Path(t).write_bytes(b"half")):
            self.assertIn("different size", self.run_pack(code=1))
        with open(self.pack(), "rb"):  # in use, so it cannot be replaced
            self.assertIn("Copy failed", self.run_pack(code=1))
        self.assertEqual(self.pack().read_bytes(), old)
        self.assertEqual([p.name for p in self.to.iterdir()], [NAME])
        self.assertIn("Copied", self.run_pack())  # a failed copy is not remembered as done
        self.assertEqual(self.names(), ["a.md", "b.md"])

    def test_damaged_pack_is_not_sent(self):
        self.put("a.md", b"find me")
        real = pack_notes.write_pack

        def damaged(path, files):
            result = real(path, files)
            path.write_bytes(path.read_bytes().replace(b"find me", b"find m3"))
            return result
        with mock.patch.object(pack_notes, "write_pack", damaged):
            self.assertIn("damaged", self.run_pack(code=1))
        self.assertFalse(self.pack().exists())

    def test_extra_field_is_noticed(self):
        self.put("a.md")
        with mock.patch.object(pack_notes.PackEntry, "__init__", autospec=True) as init:
            def with_extra(entry, *args):
                zipfile.ZipInfo.__init__(entry, *args)
                entry.extra = b"\x99\x99\x00\x00"
            init.side_effect = with_extra
            self.assertIn("damaged", self.run_pack(code=1))

    def test_only_one_run(self):
        self.put("a.md")
        self.data.mkdir()
        with open(self.data / "pack_notes.lock", "a") as lock:
            msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            self.assertIn("Already running", self.run_pack(code=1))
        self.run_pack()

    def test_log_stays_small(self):
        self.put("a.md")
        self.data.mkdir()
        log = self.data / "pack_notes.log"
        log.write_text("an old line with some text\n" * 5000)
        self.run_pack()
        self.assertLess(log.stat().st_size, 40_000)
        self.assertIn("Copied: 1 notes", log.read_text("utf-8").splitlines()[-1])

    def test_no_stdout(self):
        self.put("a.md")
        with mock.patch.object(sys, "stdout", None):
            self.assertEqual(pack_notes.main(["--config", str(self.config)]), 0)
        self.assertTrue(self.pack().exists())

    def test_hidden_with_pythonw(self):
        self.put("\U0001F600.md")
        pythonw = Path(sys.executable).with_name("pythonw.exe")
        env = {**os.environ, "NAS_NOTES_DATA": str(self.data)}
        command = [str(pythonw), "-B", str(SCRIPT), "--config", str(self.config)]
        result = subprocess.run(command, env=env, creationflags=subprocess.DETACHED_PROCESS, timeout=30)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(self.names(), ["\U0001F600.md"])
        self.config.unlink()
        result = subprocess.run(command, env=env, creationflags=subprocess.DETACHED_PROCESS, timeout=30)
        self.assertEqual(result.returncode, 1)
        self.assertIn("Config not found", (self.data / "pack_notes.log").read_text("utf-8"))


class SshTests(Base):
    folder = "/volume1/my books/it's \"the\" $HOME `folder`"

    def setUp(self):
        super().setUp()
        fake = self.tmp / "fake_ssh.py"
        fake.write_text(FAKE_SSH, "utf-8")
        self.nas = self.tmp / "nas"
        self.remote = self.nas / "volume1/my books/it's %22the%22 %24HOME %60folder%60"
        self.remote.mkdir(parents=True)
        patch = mock.patch.object(pack_notes, "SSH", [sys.executable, "-X", "utf8", "-B", str(fake)])
        patch.start()
        self.addCleanup(patch.stop)
        self.set_config(to="ssh:user@nas:" + self.folder)
        self.put("a.md", b"# one\r\n\x1a\x00two")
        self.put("b.png", bytes(range(256)) * 2000)

    def pack(self):
        return self.remote / NAME

    def run_ssh(self, mode="ok", code=0, **env):
        with mock.patch.dict(os.environ, {"FAKE_SSH_MODE": mode, "FAKE_SSH_ROOT": str(self.nas), **env}):
            return self.run_pack(code=code)

    def calls(self):
        calls = self.nas / "calls.txt"
        lines = [json.loads(line) for line in calls.read_text("utf-8").splitlines()] if calls.exists() else []
        calls.unlink(missing_ok=True)
        return lines

    def test_copy(self):
        self.assertIn("Copied", self.run_ssh())
        self.assertEqual(self.names(), ["a.md", "b.png"])
        with zipfile.ZipFile(self.pack()) as pack:
            self.assertIsNone(pack.testzip())
        self.assertEqual([p.name for p in self.remote.iterdir()], [NAME])
        calls = self.calls()
        self.assertEqual([c[-1].split()[0] for c in calls], ["test", "cat", "wc", "mv"])
        self.assertTrue(all(c[-2] == "user@nas" for c in calls))
        self.assertEqual(self.run_ssh(), "Nothing changed.\n")
        self.assertEqual(self.calls(), [])  # nothing changed, so the NAS was left alone
        with mock.patch.object(pack_notes, "LOOK_AGAIN", -1):
            self.assertEqual(self.run_ssh(), "Nothing changed.\n")
            self.assertEqual([c[-1].split()[0] for c in self.calls()], ["wc"])
            self.pack().unlink()
            self.assertIn("Copied", self.run_ssh())

    def test_failures_keep_old_pack(self):
        self.run_ssh()
        old = self.pack().read_bytes()
        self.put("c.md")
        self.calls()
        for mode, code, text in (("off", 2, "not reachable"), ("lost", 2, "not reachable"), ("denied", 1, "refused the ssh login"),
                                 ("full", 1, "No space left"), ("short", 1, "different size"), ("no_mv", 1, "Permission denied")):
            with self.subTest(mode):
                self.assertIn(text, self.run_ssh(mode, code))
                self.assertEqual(self.pack().read_bytes(), old)
                calls = self.calls()
                if mode in ("off", "denied"):
                    self.assertEqual(len(calls), 1)  # it stops before it makes a pack
                if mode in ("full", "short", "no_mv"):
                    self.assertEqual([p.name for p in self.remote.iterdir()], [NAME])
        self.assertIn("Copied", self.run_ssh())
        self.assertEqual(self.names(), ["a.md", "c.md", "b.png"])

    def test_folder_not_found(self):
        self.set_config(to="ssh:user@nas:/volume1/other")
        self.assertIn("Folder not found", self.run_ssh(code=1))

    def test_no_ssh_program(self):
        with mock.patch.object(pack_notes, "SSH", [str(self.tmp / "no ssh.exe")]):
            self.assertIn("Cannot start ssh", self.run_ssh(code=1))

    @unittest.skipUnless(os.path.exists(GIT_SH), "no sh on this computer")
    def test_quotes_in_a_real_shell(self):
        remote = self.nas / "it's a $HOME `folder` & more; x"
        remote.mkdir()
        self.set_config(to=f"ssh:user@nas:/{remote.drive[0].lower()}{remote.as_posix()[2:]}/")
        self.run_ssh("real_sh", FAKE_SSH_SH=GIT_SH)
        with zipfile.ZipFile(remote / NAME) as pack:
            self.assertIsNone(pack.testzip())
        self.assertEqual([p.name for p in remote.iterdir()], [NAME])


if __name__ == "__main__":
    unittest.main()
