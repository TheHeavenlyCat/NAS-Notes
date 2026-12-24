"""NAS Notes: packs an Obsidian vault into one file and copies it to the NAS.

    python laptop/pack_notes.py [--config file] [--dry-run] [--force]

The vault is only read, never changed. Exit code: 0 = done or nothing to do,
1 = problem, 2 = target not reachable (NAS off).
"""
import argparse
import json
import msvcrt
import os
import re
import shlex
import shutil
import subprocess
import sys
import time
import traceback
import unicodedata
import zipfile
from collections import Counter, namedtuple
from pathlib import Path

HERE = Path(__file__).resolve().parent
NAME = "Obsidian Notes.mobi"
NOTE_TYPES = {".md", ".canvas", ".base"}
PROGRAM_TYPES = {".exe", ".dll", ".pyc", ".pyd", ".so", ".msi", ".zip", ".7z",
                 ".rar", ".gz", ".tar", ".iso", ".bin"}
KEY_TYPES = {".p12", ".pfx", ".pem", ".key", ".ppk", ".kdbx"}  # private keys, never notes
PROGRAM_FOLDERS = {"node_modules", "__pycache__"}
MAX_BYTES = 2_000_000_000  # above this a ZIP needs zip64, and that is not allowed
MAX_FILES = 65_000
MAX_LOG = 64_000
RETRY_WAIT = 2  # seconds
SSH_TIMEOUT = 3600  # seconds
LOOK_AGAIN = 20 * 3600  # seconds, so once a day: is the pack still on the NAS? Looking wakes its disks.

# The tests set these two through the environment.
DATA = Path(os.environ.get("NAS_NOTES_DATA") or HERE.parent / "data")
SSH = json.loads(os.environ.get("NAS_NOTES_SSH") or '["ssh"]')

File = namedtuple("File", "name path size mtime_ns")  # name = path in the pack


class Problem(Exception):
    """Stops the run. The text is for the user."""
    code = 1


class NotReachable(Problem):
    code = 2


class DataInVault(Problem):
    """The only problem that is not written to the log, because the log would be in the vault."""


class ReadTrouble(Problem):
    """A file in the vault disappeared, is locked or is being written."""


class PackEntry(zipfile.ZipInfo):
    """zipfile sets the UTF-8 flag only for names with accents. We want it always."""
    def _encodeFilenameFlags(self):
        return self.filename.encode("utf-8"), self.flag_bits | 0x800


# Small helpers

def log(line):
    """Adds a line to a log file that stays small. A log problem never stops the run."""
    try:
        path = DATA / "pack_notes.log"
        DATA.mkdir(parents=True, exist_ok=True)
        if path.exists() and path.stat().st_size > MAX_LOG:
            old = path.read_text("utf-8", errors="replace").splitlines()
            path.write_text("\n".join(old[-300:])[-MAX_LOG // 2:] + "\n", "utf-8")
        with open(path, "a", encoding="utf-8", errors="replace") as f:
            f.write(time.strftime("%Y-%m-%d %H:%M:%S ") + line + "\n")
    except OSError:
        pass


def show(line):
    """Prints a line. Under pythonw there is no console and stdout is None."""
    try:
        print(line, flush=True)
    except (OSError, ValueError):
        pass


def long_path(path):
    """Full path in the form that allows more than 260 characters."""
    path = os.path.abspath(path)
    if path.startswith("\\\\?\\"):
        return path
    if path.startswith("\\\\"):
        return "\\\\?\\UNC\\" + path[2:]
    return "\\\\?\\" + path


def same_text(path):
    """One spelling for a path inside the vault, to compare it."""
    return unicodedata.normalize("NFC", path.replace("\\", "/")).strip("/").lower()


def remove(path):
    try:
        os.remove(path)
    except OSError:
        pass


def megabytes(size):
    return f"{size / 1_000_000:.1f} MB"


def inside(folder, vault):
    """True when the folder is the vault or lies in it, also through a link or other drive letter."""
    folder = os.path.realpath(folder)
    while True:
        try:
            if os.path.samefile(folder, vault):
                return True
        except OSError:
            pass
        parent = os.path.dirname(folder)
        if parent == folder:
            return False
        folder = parent


def inside_by_name(folder, vault):
    """The same by name only, so it does not touch the network."""
    folder = os.path.normcase(os.path.abspath(folder))
    vault = os.path.normcase(os.path.abspath(vault))
    return folder == vault or folder.startswith(vault.rstrip("\\") + "\\")


# Config and memory

def read_config(path):
    try:
        config = json.loads(Path(path).read_text("utf-8-sig"))
    except FileNotFoundError:
        raise Problem(f"Config not found: {path}. Copy config.example.json to config.json and fill it in.")
    except (OSError, UnicodeDecodeError) as e:
        raise Problem(f"Cannot read the config: {e}")
    except json.JSONDecodeError as e:
        raise Problem(f"The config has a mistake in line {e.lineno}. Use / in paths, not \\.")
    if not isinstance(config, dict):
        raise Problem("The config must look like config.example.json.")
    vault, to, leave_out = config.get("vault"), config.get("to"), config.get("leave_out", [])
    if not isinstance(vault, str) or not os.path.isabs(vault):
        raise Problem('"vault" in the config must be a full path.')
    if not isinstance(to, str) or not (to.startswith("ssh:") or os.path.isabs(to)):
        raise Problem('"to" in the config must be a full path or ssh:user@host:/folder.')
    if not isinstance(leave_out, list) or not all(isinstance(x, str) for x in leave_out):
        raise Problem('"leave_out" in the config must be a list of paths.')
    return vault, to, leave_out


def split_ssh(to):
    """ssh:user@host:/folder -> (user@host, /folder)"""
    match = re.fullmatch(r"ssh:([A-Za-z0-9_][A-Za-z0-9_.@-]*):(/[^\x00-\x1f]*)", to)
    if not match:
        raise Problem('"to" in the config must look like ssh:user@host:/folder.')
    return match.group(1), match.group(2)


def read_memory():
    """What was in the last successful copy, per target."""
    try:
        memory = json.loads((DATA / "last_copy.json").read_text("utf-8"))
        return memory if isinstance(memory, dict) else {}
    except (OSError, ValueError):
        return {}


def save_memory(memory):
    path = DATA / "last_copy.json"
    new = DATA / "last_copy.json.new"
    new.write_text(json.dumps(memory, ensure_ascii=False), "utf-8")
    os.replace(new, path)


# Reading the vault

def scan(vault, leave_out):
    """Returns the files for the pack in the right order, and a count of what was left out."""
    unwanted = {same_text(x) for x in leave_out} - {""}
    found, left = [], Counter()

    def walk(folder, prefix):
        try:
            entries = list(os.scandir(folder))
            if prefix and any(e.name.lower() == "pyvenv.cfg" for e in entries):
                left["program folders"] += 1
                return
            for entry in entries:
                look_at(entry, prefix + entry.name)
        except OSError as e:
            raise ReadTrouble(f'Cannot read "{prefix or vault}": {e.strerror}.')

    def look_at(entry, name):
        ext = os.path.splitext(entry.name)[1].lower()
        if entry.name.startswith("."):
            left["hidden"] += 1
        elif same_text(name) in unwanted:
            left["from leave_out"] += 1
        elif entry.is_symlink() or entry.is_junction():
            left["links"] += 1  # could point outside the vault or in a circle
        elif entry.is_dir():
            if entry.name.lower() in PROGRAM_FOLDERS:
                left["program folders"] += 1
            else:
                walk(entry.path, name + "/")
        elif ext in PROGRAM_TYPES:
            left["programs and archives"] += 1
        elif ext in KEY_TYPES:
            left["key files"] += 1
        elif ext in ("", "."):
            left["without extension"] += 1
        elif not can_encode(name):
            left["with a broken name"] += 1
        else:
            info = os.stat(entry.path)
            found.append(File(name, entry.path, info.st_size, info.st_mtime_ns))

    walk(long_path(vault), "")
    files = [f._replace(name=n) for f, n in zip(found, pack_names([f.name for f in found]))]
    notes = [f for f in files if is_note(f)]
    others = [f for f in files if not is_note(f)]
    notes.sort(key=lambda f: f.name)
    others.sort(key=lambda f: (f.size, f.name))
    return notes + others, len(notes), left


def can_encode(name):
    try:
        name.encode("utf-8")
        return True
    except UnicodeEncodeError:
        return False


def is_note(file):
    return os.path.splitext(file.name)[1].lower() in NOTE_TYPES


def pack_names(names):
    """Names in NFC. When two become equal, the second one gets " (2)", so no note is lost."""
    result, taken = {}, set()
    # Names that already are NFC keep their name.
    for name in sorted(names, key=lambda n: (unicodedata.normalize("NFC", n) != n, n)):
        new = unicodedata.normalize("NFC", name)
        base, ext = os.path.splitext(new)
        number = 2
        while new.lower() in taken:
            new = f"{base} ({number}){ext}"
            number += 1
        taken.add(new.lower())
        result[name] = new
    return [result[name] for name in names]


def read_file(file):
    """The whole file and its size and time at that moment."""
    try:
        with open(file.path, "rb") as f:
            before = os.fstat(f.fileno())
            data = f.read()
            after = os.fstat(f.fileno())
    except OSError as e:
        raise ReadTrouble(f'Cannot read "{file.name}": {e.strerror}. Is it open in another program?')
    if len(data) != before.st_size or (before.st_size, before.st_mtime_ns) != (after.st_size, after.st_mtime_ns):
        raise ReadTrouble(f'"{file.name}" is being changed by another program.')
    return data, file._replace(size=len(data), mtime_ns=before.st_mtime_ns)


# The pack

def zip_date(mtime_ns):
    """Local time. A ZIP can only hold the years 1980 to 2107."""
    lowest, highest = 315_619_200, 4_354_646_400  # 1980-01-02 and 2107-12-30
    return time.localtime(min(max(mtime_ns // 1_000_000_000, lowest), highest))[:6]


def write_pack(path, files):
    """Writes the pack and returns the files as they were when they were read."""
    packed = []
    with zipfile.ZipFile(path, "w", zipfile.ZIP_STORED, allowZip64=False) as pack:
        for file in files:
            data, file = read_file(file)
            pack.writestr(PackEntry(file.name, zip_date(file.mtime_ns)), data)
            packed.append(file)
        comment = {"format": 1, "made": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "files": len(packed)}
        pack.comment = json.dumps(comment, separators=(",", ":")).encode()
    return packed


def check_pack(path, files):
    """Reads the pack back. The plugin needs every entry to follow directly after the one before."""
    try:
        with zipfile.ZipFile(path) as pack:
            position = 0
            good = len(pack.infolist()) == len(files) == json.loads(pack.comment)["files"]
            for info, file in zip(pack.infolist(), files):
                good = good and (info.filename, info.file_size, info.compress_type, info.header_offset) == (
                    file.name, file.size, zipfile.ZIP_STORED, position)
                position += 30 + len(info.filename.encode("utf-8")) + info.file_size
            good = good and position == pack.start_dir and pack.testzip() is None
    except (zipfile.BadZipFile, ValueError):
        good = False
    if not good:
        raise Problem("The new pack is damaged. Nothing was copied, the old pack stays.")


# Copying to the target

def check_folder(folder, vault):
    if not os.path.isdir(folder):
        raise NotReachable(f"Target not reachable: {folder}. Is the NAS on? The old pack stays.")
    if inside(folder, vault):
        raise Problem("The target is inside the vault. Choose another folder.")


def send_to_folder(pack, folder):
    final = os.path.join(long_path(folder), NAME)
    part = final + ".part"
    try:
        shutil.copyfile(pack, part)
        if os.path.getsize(part) != os.path.getsize(pack):
            raise Problem("The copy has a different size. The old pack stays.")
        os.replace(part, final)
    except OSError as e:
        if not os.path.isdir(folder):
            raise NotReachable("The target went away while copying. The old pack stays.")
        raise Problem(f"Copy failed: {e.strerror}. The old pack stays.")
    finally:
        remove(part)


def ssh(host, command, stdin=subprocess.DEVNULL):
    """Runs one command on the NAS."""
    options = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=5", "-o", "ServerAliveInterval=15"]
    try:
        result = subprocess.run([*SSH, *options, host, command], stdin=stdin, capture_output=True,
                                timeout=SSH_TIMEOUT, creationflags=subprocess.CREATE_NO_WINDOW)
    except subprocess.TimeoutExpired:
        raise NotReachable("The NAS does not answer. The old pack stays.")
    except OSError as e:
        raise Problem(f"Cannot start ssh: {e.strerror}.")
    if result.returncode == 255:  # 255 is an error of ssh itself
        error = last_line(result.stderr)
        if "denied" in error.lower() or "verification failed" in error.lower():
            raise Problem(f"The NAS refused the ssh login: {error}")
        raise NotReachable("NAS not reachable. The old pack stays.")
    return result


def last_line(output):
    lines = output.decode("utf-8", errors="replace").split("\n")
    return next((line.strip()[:200] for line in reversed(lines) if line.strip()), "no reason given")


def check_ssh(host, folder):
    if ssh(host, f"test -d {shlex.quote(folder)}").returncode != 0:
        raise Problem(f"Folder not found on the NAS: {folder}")


def send_by_ssh(pack, host, folder):
    final = shlex.quote(folder.rstrip("/") + "/" + NAME)
    part = shlex.quote(folder.rstrip("/") + "/" + NAME + ".part")
    try:
        with open(pack, "rb") as f:
            result = ssh(host, f"cat > {part}", f)
        if result.returncode != 0:
            raise Problem(f"Copy failed: {last_line(result.stderr)}. The old pack stays.")
        size = last_line(ssh(host, f"wc -c < {part}").stdout)
        if size != str(os.path.getsize(pack)):
            raise Problem("The copy has a different size. The old pack stays.")
        result = ssh(host, f"mv -f {part} {final}")
        if result.returncode != 0:
            raise Problem(f"Copy failed: {last_line(result.stderr)}. The old pack stays.")
    except NotReachable:
        raise
    except Problem:
        try:
            ssh(host, f"rm -f {part}")
        except Problem:
            pass
        raise


def still_there(host, folder, size):
    """Is the pack of last time still on the target? None when the target cannot be reached."""
    try:
        if host:
            result = ssh(host, f"wc -c < {shlex.quote(folder.rstrip('/') + '/' + NAME)}")
            return result.returncode == 0 and last_line(result.stdout) == str(size)
        if not os.path.isdir(folder):
            return None
        pack = os.path.join(long_path(folder), NAME)
        return os.path.isfile(pack) and os.path.getsize(pack) == size
    except (Problem, OSError):
        return None


# The run

def run(args):
    """Does everything and returns the lines for the user."""
    vault, to, leave_out = read_config(args.config)
    host, folder = split_ssh(to) if to.startswith("ssh:") else (None, os.path.abspath(to))
    if not os.path.isdir(vault):
        raise Problem(f"Vault not found: {vault}")
    if host is None and inside_by_name(folder, vault):
        raise Problem("The target is inside the vault. Choose another folder.")
    if inside(DATA, vault):
        raise DataInVault("The data folder is inside the vault. Move the project out of the vault.")
    lock = None if args.dry_run else take_lock()
    try:
        return run_twice(args, vault, leave_out, host, folder)
    finally:
        if lock:
            lock.close()  # this also releases the lock


def take_lock():
    """Two runs at the same time would write the same pack."""
    DATA.mkdir(parents=True, exist_ok=True)
    lock = open(DATA / "pack_notes.lock", "a")
    try:
        msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        lock.close()
        raise Problem("Already running.")
    return lock


def run_twice(args, vault, leave_out, host, folder):
    """A second try only when a file could not be read, for example because it just disappeared."""
    target = f"ssh:{host}:{folder}" if host else os.path.normcase(folder)
    pack = DATA / "new_pack.tmp"  # not NAME, because the target could be this folder
    for last_try in (False, True):
        try:
            return run_once(args, vault, leave_out, host, folder, target, pack)
        except ReadTrouble:
            if last_try:
                raise
            time.sleep(RETRY_WAIT)  # then look at the vault again from the start
        finally:
            if not args.dry_run:
                remove(pack)


def run_once(args, vault, leave_out, host, folder, target, pack):
    memory = read_memory()
    last = memory.get(target) or {}
    files, notes, left = scan(vault, leave_out)
    size = sum(f.size for f in files)
    if notes == 0:
        raise Problem("No notes found in the vault. Nothing was copied.")
    if notes * 2 < last.get("notes", 0) and not args.force:
        raise Problem(f"Only {notes} notes found, last time {last['notes']}. Nothing was copied. "
                      "Use --force if this is right.")
    if size > MAX_BYTES or len(files) > MAX_FILES:
        raise Problem(f"Too much for one pack: {len(files)} files, {megabytes(size)}. Use leave_out in the config.")
    counts = f"{notes} notes and {len(files) - notes} other files, {megabytes(size)}"
    left_line = "Left out: " + (", ".join(f"{n} {what}" for what, n in left.most_common()) or "nothing") + "."

    if args.dry_run:
        for file in files:
            read_file(file)
        types = Counter(os.path.splitext(f.name)[1].lower() for f in files)
        return [f"Test only, nothing was copied: {counts}.", left_line,
                "Types: " + ", ".join(f"{ext} {n}" for ext, n in types.most_common()) + "."]
    if last.get("files") == {f.name: [f.size, f.mtime_ns] for f in files} and not args.force:
        if abs(time.time() - last.get("seen", 0)) < LOOK_AGAIN:
            return ["Nothing changed."]
        there = still_there(host, folder, last.get("pack"))
        if there:
            last["seen"] = time.time()
            save_memory(memory)
        if there or there is None:
            return ["Nothing changed."]
        # The pack is gone from the target or not complete, so copy it again.

    # Look for the target first, so a NAS that is off costs no work.
    if host:
        check_ssh(host, folder)
    else:
        check_folder(folder, vault)
    files = write_pack(pack, files)
    check_pack(pack, files)
    pack_size = os.path.getsize(pack)
    if host:
        send_by_ssh(pack, host, folder)
    else:
        send_to_folder(pack, folder)
    memory[target] = {"notes": notes, "pack": pack_size, "seen": time.time(),
                      "files": {f.name: [f.size, f.mtime_ns] for f in files}}
    save_memory(memory)
    return [f"Copied: {counts}.", left_line]


def main(argv=None):
    if sys.stdout is not None and hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(errors="replace")  # a console may not know every character
    parser = argparse.ArgumentParser(description="Packs the notes into one file and copies it to the NAS.")
    parser.add_argument("--config", default=str(HERE / "config.json"), help="other config file")
    parser.add_argument("--dry-run", action="store_true", help="only read and count, copy nothing")
    parser.add_argument("--force", action="store_true", help="copy also when nothing or very much changed")
    try:
        args = parser.parse_args(argv)
    except SystemExit as e:
        return 1 if e.code else 0  # argparse uses 2, but here 2 means "not reachable"

    write_log = not args.dry_run
    try:
        lines, code = run(args), 0
    except Problem as e:
        lines, code = [str(e)], e.code
        write_log = write_log and not isinstance(e, DataInVault)
    except Exception as e:
        lines, code = [f"Unexpected problem: {type(e).__name__}: {e}"], 1
        if write_log:
            log(traceback.format_exc())
    for line in lines:
        show(line)
    if write_log:
        log(" ".join(lines))
    return code


if __name__ == "__main__":
    sys.exit(main())
