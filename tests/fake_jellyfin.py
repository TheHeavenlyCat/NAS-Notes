"""A fake Jellyfin 12.4 for tests. It only listens on 127.0.0.1.

It answers the three calls of SPEC.md the way the real server does. The rules come
from the source of jellyfin v12.4 and of ASP.NET Core 10 (the web server in it).

The file can be fetched in two ways, with the same ranges and the same switches:
    /Items/<id>/File      the one the plan uses. Needs no download permission.
    /Items/<id>/Download  the old way. Needs download permission, gives a file name
                          (Content-Disposition) and writes an activity line for every call.

    python tests/fake_jellyfin.py --folder <folder with the pack> --port 8197
        [--user test] [--password-file <file>] [--base /jellyfin] [--control-port 8198]

The password is random. It is written to the password file and never printed. When the
file already exists, its content is used again.

From Python:
    fake = FakeJellyfin(folder)         # port 0 = any free port
    fake.start(); fake.url; fake.user; fake.password
    fake.set(problem="cut", bytes=1000, times=1)
    fake.log; fake.stop()

From JavaScript: POST JSON to <address>/_test/set, for example {"download_allowed": false}.
The answer is the complete state, so {} only reads it. GET <address>/_test/log gives the
list of calls. Both also work on the control address, which stays up while the fake NAS is off.
In the log, "call" is login, items, file, download or null, and "activity" is true when the
real Jellyfin would write a line in its activity log for it.

Switches that stay until you change them:
    offline           true = nothing listens: connection refused (switch back on the control address)
    starting          true = 503 page, as when Jellyfin has just started
    account_disabled  true = login 403, old tokens 401
    download_allowed  false = /Download gives 403. No effect on /File
    admin             true = the account is an administrator (/Download without permission: 400, not 403)
    item_missing      true = not in the list, the file gives 404 (also: account may not see the library)
    delay_ms          wait before every answer
    bytes_per_second  slow line, 0 = full speed

One problem at a time, for single calls:
    problem   hang          the call gets no answer until "release", "reset" or a new problem
              cut           the connection is cut after `bytes` bytes of the answer
              ignore_range  always 200 with the whole file
              bad_gateway   502 with an HTML page from the reverse proxy
              login_page    200 with an HTML page (wrong address, or a proxy with its own login)
              damaged       the right length, but one byte is wrong
              null          no problem
    on        download (default: both /File and /Download), items, login or any
    skip      this many calls go well first (default 0)
    times     this many calls go wrong, then it is over (default null = until changed)
    bytes     for cut (default 1000)

Things to do once:
    withdraw_tokens: true     every token stops working: 401
    new_item_id: true         the book gets another id, the old id gives 404
    replace_with: "<file>"    put this file in the place of the pack, now
    replace_after: 2          ... or after 2 more calls for the file (together with replace_with)
    replace_mtime: <seconds>  its modification time (default: now, but always newer than the old one)
    release: true             let go of hanging calls
    clear_log: true
    reset: true               all switches back to normal (the pack and the tokens stay)
"""

import argparse
import hashlib
import json
import os
import re
import secrets
import select
import socket
import sys
import threading
import time
import uuid
from datetime import timezone
from email.utils import formatdate, parsedate_to_datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qsl, quote, unquote, unquote_plus

PACK_NAME = "Obsidian Notes.mobi"
BOOK_TYPES = (".azw", ".azw3", ".cb7", ".cbr", ".cbt", ".cbz", ".epub", ".mobi", ".pdf")
PROBLEMS = (None, "hang", "cut", "ignore_range", "bad_gateway", "login_page", "damaged")
CALLS = ("download", "items", "login", "any")

SWITCHES = {
    "offline": False, "starting": False, "account_disabled": False, "download_allowed": True,
    "admin": False, "item_missing": False, "delay_ms": 0, "bytes_per_second": 0,
}
PROBLEM = {"problem": None, "on": "download", "skip": 0, "times": None, "bytes": 1000}
ACTIONS = ("withdraw_tokens", "new_item_id", "replace_with", "replace_after", "replace_mtime", "release", "clear_log", "reset")

BAD_GATEWAY = b"<!DOCTYPE html>\n<html><head><title>502 Bad Gateway</title></head><body><h1>502 Bad Gateway</h1></body></html>\n"
WEB_PAGE = b"<!DOCTYPE html>\n<html><head><title>Jellyfin</title></head><body>The web page of Jellyfin.</body></html>\n"
STARTING = b"<!DOCTYPE html>\n<html><body>Jellyfin Server is loading. Please try again shortly.</body></html>\n"


def header_parts(header):
    """AuthorizationContext.GetAuthorization + GetParts: the parts of 'MediaBrowser Client="..", ..'.
    Quotes have no escape character. Values are URL-decoded, so a + becomes a space."""
    name, space, text = (header or "").partition(" ")
    if not space or name.lower() != "mediabrowser":
        return {}
    result, quoted, start, key = {}, False, 0, ""
    for i, char in enumerate(text):
        if char == '"':
            quoted = not quoted
        elif char == "," and not quoted:
            if start < i:
                result[key] = unquote_plus(text[start:i].strip('"'))
                key = ""
            start = i + 1
        elif char == "=" and not quoted:
            key = text[start:i].strip()
            start = i + 1
    if start < len(text):
        result[key] = unquote_plus(text[start:].strip('"'))
    return result


def parse_range(values, length):
    """RangeHelper.ParseRange. Returns None (send the whole file), "bad" (416) or (first, last).
    A range that is written wrong is ignored: only a range outside the file gives 416."""
    if not values or not values[0]:
        return None
    if len(values) > 1 or "," in values[0]:
        return None
    match = re.fullmatch(r"\s*[^\s=]+\s*=\s*([0-9]{0,19})\s*-\s*([0-9]{0,19})\s*", values[0])
    if not match or not any(match.groups()):
        return None
    first, last = (int(v) if v else None for v in match.groups())
    if max(first or 0, last or 0) >= 2 ** 63 or (first is not None and last is not None and first > last):
        return None
    if length == 0:
        return "bad"
    if first is None:
        return "bad" if last == 0 else (max(0, length - last), length - 1)
    if first >= length:
        return "bad"
    return first, length - 1 if last is None else min(last, length - 1)


def read_date(value):
    try:
        date = parsedate_to_datetime(value)
        return int((date if date.tzinfo else date.replace(tzinfo=timezone.utc)).timestamp())
    except (TypeError, ValueError, IndexError):
        return None


def read_guid(value):
    """A Guid from the address, as 32 hex digits, or None."""
    text = value.strip("{}()")
    if re.fullmatch(r"[0-9a-fA-F]{32}|[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", text):
        return uuid.UUID(text).hex
    return None


class Server(ThreadingHTTPServer):
    daemon_threads = True
    block_on_close = False
    allow_reuse_address = os.name != "nt"  # on Windows this would let two servers share a port

    def __init__(self, port, fake, control):
        self.fake, self.control = fake, control
        super().__init__(("127.0.0.1", port), Handler)

    def server_bind(self):
        # The normal version looks up the computer name on the network.
        if self.allow_reuse_address:
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        self.socket.bind(self.server_address)
        self.server_address = self.socket.getsockname()
        self.server_name, self.server_port = "127.0.0.1", self.server_address[1]

    def handle_error(self, request, client_address):
        error = sys.exc_info()[1]
        if not isinstance(error, (ConnectionError, TimeoutError)):
            self.fake.errors.append("%s: %s" % (type(error).__name__, error))


class FakeJellyfin:
    def __init__(self, folder, port=0, user="test", password=None, base="", control_port=None):
        self.folder = Path(folder).resolve()
        if not self.folder.is_dir():
            raise FileNotFoundError(self.folder)
        self.pack = self.folder / PACK_NAME
        self.user = user
        # Quotes, accents and signs in it, so a client that writes JSON or UTF-8 wrong is found.
        self.password = password or secrets.token_urlsafe(12) + ' "\\\u00e9\u20ac+%& ' + secrets.token_urlsafe(6)
        self.base = "/" + base.strip("/") if base.strip("/") else ""
        self.port = port
        self.control_port = control_port if control_port is not None else (port + 1 if port else 0)
        self.user_id, self.server_id = uuid.uuid4().hex, uuid.uuid4().hex
        self.state = {**SWITCHES, **PROBLEM}
        self.log, self.errors = [], []
        self.tokens, self.old_tokens = {}, set()  # token -> device id
        self.moves = 0             # goes up when the item gets a new id
        self.replacement = None    # [calls for the file to go, bytes, mtime]
        self.lock = threading.RLock()
        self.released = threading.Condition(self.lock)
        self.release_count = 0
        self.connections = set()
        self.main = self.control = None

    # ------------------------------------------------ start and stop

    @property
    def url(self):
        return "http://127.0.0.1:%d%s" % (self.port, self.base)

    @property
    def control_url(self):
        return "http://127.0.0.1:%d" % self.control_port

    def _listen(self, port, control):
        server = Server(port, self, control)
        threading.Thread(target=server.serve_forever, args=(0.1,), daemon=True).start()
        return server

    def _close(self, server, keep=None):
        server.shutdown()
        server.server_close()
        with self.lock:
            gone = [c for c in self.connections if c.server is server and c is not keep]
        for handler in gone:
            handler.hang_up()

    def start(self):
        if self.main is None:
            self.main = self._listen(self.port, False)
            self.port = self.main.server_port
        if self.control is None:
            self.control = self._listen(self.control_port, True)
            self.control_port = self.control.server_port
        return self

    def stop(self):
        self.set(release=True)
        main, control, self.main, self.control = self.main, self.control, None, None
        for server in (main, control):
            if server:
                self._close(server)

    def __enter__(self):
        return self.start()

    def __exit__(self, *_):
        self.stop()

    # ------------------------------------------------ switches

    def set(self, _keep=None, **change):
        """Changes switches and does the things to do once. Returns the state."""
        for key, value in change.items():
            if key not in self.state and key not in ACTIONS:
                raise ValueError("unknown switch: %s" % key)
            default = SWITCHES.get(key, False if key in ("withdraw_tokens", "new_item_id", "release", "clear_log", "reset") else None)
            if isinstance(default, bool) and not isinstance(value, bool):
                raise ValueError("%s must be true or false" % key)
            if key in ("delay_ms", "bytes_per_second", "skip", "bytes", "replace_after") and (type(value) is not int or value < 0):
                raise ValueError("%s must be a whole number" % key)
        if change.get("times") is not None and (type(change["times"]) is not int or change["times"] < 1):
            raise ValueError("times must be 1 or more, or null")
        if change.get("problem") not in PROBLEMS or change.get("on", "any") not in CALLS:
            raise ValueError("unknown problem or call")
        if ("replace_after" in change or "replace_mtime" in change) and not change.get("replace_with"):
            raise ValueError("replace_after and replace_mtime need replace_with")
        new_pack = Path(change["replace_with"]).read_bytes() if change.get("replace_with") else None

        with self.lock:
            if change.get("reset"):
                self.state.update({**SWITCHES, **PROBLEM})
                self.replacement = None
            if "problem" in change:
                self.state.update(PROBLEM)
            self.state.update({k: v for k, v in change.items() if k in self.state})
            if change.get("reset") or change.get("release") or "problem" in change:
                self.release_count += 1
                self.released.notify_all()
            if change.get("withdraw_tokens"):
                self.old_tokens.update(self.tokens)
                self.tokens.clear()
            if change.get("new_item_id"):
                self.moves += 1
            if change.get("clear_log"):
                self.log.clear()
            if new_pack is not None:
                self.replacement = [change.get("replace_after", 0), new_pack, change.get("replace_mtime")]
                if not self.replacement[0]:
                    self._replace_now()
            offline = self.state["offline"]
            main = self.main
            running = self.control is not None

        if offline and main:
            self.main = None
            self._close(main, _keep)
        elif not offline and running and not main:
            self.main = self._listen(self.port, False)
        return self.info()

    def info(self):
        with self.lock:
            books = [{"id": b["id"], "name": b["name"]} for b in self.books()]
            return {**self.state, "waiting_replacement": self.replacement[0] if self.replacement else None,
                    "books": books, "tokens": len(self.tokens), "calls": len(self.log), "errors": list(self.errors)}

    def _replace_now(self):
        """As the laptop script does it: first .part, then rename."""
        _, data, mtime = self.replacement
        self.replacement = None
        if mtime is None:
            mtime = time.time()
            if self.pack.exists():
                mtime = max(mtime, int(self.pack.stat().st_mtime) + 1)
        part = self.pack.with_name(self.pack.name + ".part")
        part.write_bytes(data)
        os.utime(part, (mtime, mtime))
        os.replace(part, self.pack)

    def take_problem(self, call):
        """The problem for this call, or None. Counts skip and times."""
        with self.lock:
            state = self.state
            if not state["problem"] or state["on"] not in (call, "any"):
                return None
            if state["skip"]:
                state["skip"] -= 1
                return None
            problem = state["problem"]
            if state["times"] is not None:
                state["times"] -= 1
                if not state["times"]:
                    state.update(problem=None, times=None)
            return problem

    # ------------------------------------------------ the library

    def books(self):
        """BookResolver. Note: a folder in the library with exactly one book in it IS the book,
        and then the book gets the name of the folder, not of the file."""
        if self.state["item_missing"]:
            return []
        found = []

        def look(folder, top):
            children = [c for c in sorted(folder.iterdir()) if not c.name.startswith(".")]
            files = [c for c in children if c.is_file() and c.suffix.lower() in BOOK_TYPES]
            if not top and len(files) == 1:
                found.append((files[0], folder.name))
                return
            found.extend((f, f.stem) for f in files)
            for child in children:
                if child.is_dir():
                    look(child, False)
        look(self.folder, True)
        return [{"id": self.item_id(path), "name": name, "path": path} for path, name in found]

    def item_id(self, path):
        """LibraryManager.GetNewItemId: made from the type and the path only. So the id stays
        when the file is replaced, and changes when the library folder gets another path."""
        library = "/notes%s/" % (self.moves or "")
        key = "MediaBrowser.Controller.Entities.Book" + library + path.relative_to(self.folder).as_posix()
        return uuid.UUID(bytes_le=hashlib.md5(key.encode("utf-16-le")).digest()).hex

    def new_token(self, device_id):
        """SessionManager.GetAuthorizationToken: an older login of the same device stops working."""
        with self.lock:
            for token in [t for t, d in self.tokens.items() if d == device_id]:
                del self.tokens[token]
                self.old_tokens.add(token)
            token = secrets.token_hex(16)
            self.tokens[token] = device_id
            return token


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    timeout = 60
    disable_nagle_algorithm = True

    # ------------------------------------------------ connection

    def setup(self):
        super().setup()
        self.fake = self.server.fake
        with self.fake.lock:
            self.fake.connections.add(self)

    def finish(self):
        with self.fake.lock:
            self.fake.connections.discard(self)
        try:
            super().finish()
        except (OSError, ValueError):
            pass

    def hang_up(self):
        self.close_connection = True
        try:
            self.connection.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass

    def version_string(self):
        return "Kestrel"

    def log_message(self, *_):
        pass  # nothing on the screen

    # ------------------------------------------------ answers

    def send(self, status, body=b"", kind=None, headers=(), length=None):
        """length: only for answers that must say another length than the body has."""
        if self.problem == "damaged" and body:
            body = bytearray(body)
            body[len(body) // 2] ^= 0xFF
        self.entry["status"] = status
        self.send_response(status)
        if kind:
            self.send_header("Content-Type", kind)
        for name, value in headers:
            self.send_header(name, value)
        if status != 304:
            self.send_header("Content-Length", str(len(body) if length is None else length))
        self.end_headers()
        if self.command == "HEAD":
            return
        if self.problem == "cut":
            self.write(body[:self.cut_at])
            self.hang_up()
        else:
            self.write(body)

    def write(self, body):
        view, speed = memoryview(body), self.fake.state["bytes_per_second"]
        step = max(1, speed // 20) if speed else 256 * 1024
        for start in range(0, len(view), step):
            part = view[start:start + step]
            if speed:
                time.sleep(len(part) / speed)
            self.wfile.write(part)
            self.entry["sent"] += len(part)

    def send_json(self, status, value, kind="application/json; charset=utf-8"):
        self.send(status, json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode(), kind)

    def send_error_text(self, status):
        """ExceptionMiddleware: the reason is only in the log of the server."""
        self.send(status, b"Error processing request.", "text/plain")

    def send_problem(self, status, title):
        self.send_json(status, {"title": title, "status": status, "traceId": "00-" + secrets.token_hex(16)},
                       "application/problem+json; charset=utf-8")

    # ------------------------------------------------ every call

    def do_GET(self):
        fake, started = self.fake, time.monotonic()
        self.problem, self.cut_at = None, 0
        self.entry = {"status": None, "sent": 0}
        path, _, query = self.path.partition("?")
        path = unquote(path)
        try:
            size = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            size = 0
        body = self.rfile.read(size) if size > 0 else b""

        if path.startswith("/_test/"):
            return self.test_call(path, body)
        if self.server.control:
            return self.send(404)

        self.query = {k.lower(): v for k, v in parse_qsl(query, keep_blank_values=True)}
        self.log_call(path, query)
        if fake.state["delay_ms"]:
            time.sleep(fake.state["delay_ms"] / 1000)
        try:
            self.route(path, body)
        finally:
            self.entry["ms"] = round((time.monotonic() - started) * 1000)

    do_POST = do_HEAD = do_PUT = do_DELETE = do_PATCH = do_OPTIONS = do_GET

    def log_call(self, path, query):
        """The log never holds the password or a token."""
        auth = header_parts(self.headers.get("Authorization"))
        token = auth.get("Token") or self.query.get("apikey") or ""
        with self.fake.lock:
            known = "none" if not token else "ok" if token in self.fake.tokens else "old" if token in self.fake.old_tokens else "unknown"
            hidden = [self.fake.password, token, *self.fake.tokens, *self.fake.old_tokens]
        text = path + ("?" + query if query else "")
        for secret in hidden:
            for form in {secret, quote(secret), quote(secret, safe=""), quote(secret).replace("%20", "+")}:
                if form:
                    text = text.replace(form, "***")
        self.entry.update({
            "method": self.command, "path": text, "range": self.headers.get("Range"), "token": known,
            "token_in_address": "apikey" in self.query or "api_key" in self.query,
            "old_headers": [h for h in ("X-Emby-Token", "X-MediaBrowser-Token", "X-Emby-Authorization") if h in self.headers],
            "cache_control": self.headers.get("Cache-Control"), "problem": None, "call": None, "activity": False,
        })
        with self.fake.lock:
            self.entry["n"] = len(self.fake.log) + 1
            self.fake.log.append(self.entry)

    def route(self, path, body):
        fake = self.fake
        if fake.state["starting"]:
            return self.send(503, STARTING, "text/html", [("Retry-After", "005")])

        # BaseUrlRedirectionMiddleware: every address without the path in front goes to the web page.
        low, base = path.lower(), fake.base.lower()
        if low in (base, base + "/") or not low.startswith(base):
            up = "../" * (path.count("/") - 1)
            return self.send(302, headers=[("Location", (up + fake.base.lstrip("/") + "/web/").lstrip("/") if fake.base else "web/")])
        low = low[len(base):]
        path = path[len(base):]

        file = re.fullmatch(r"/items/([^/]+)/(file|download)/?", low)
        for match, method, call in ((low.rstrip("/") == "/users/authenticatebyname", "POST", "login"),
                                    (low.rstrip("/") == "/items", "GET", "items"),
                                    (file, "GET", "download")):
            if match:
                break
        else:
            if low.startswith("/web/") and self.command == "GET":
                return self.send(200, WEB_PAGE, "text/html")
            return self.send(404)

        self.entry["call"] = file.group(2) if file else call
        self.cut_at = fake.state["bytes"]
        self.problem = self.entry["problem"] = fake.take_problem(call)
        if self.problem == "hang":
            return self.hang()
        if self.problem == "bad_gateway":
            return self.send(502, BAD_GATEWAY, "text/html")
        if self.problem == "login_page":
            return self.send(200, WEB_PAGE, "text/html")
        if self.command != method:
            return self.send(405, headers=[("Allow", method)])  # HEAD too

        if call == "login":
            return self.login(body)
        # AuthService: no token, unknown token or disabled account. The answer is empty.
        if self.entry["token"] != "ok" or fake.state["account_disabled"]:
            return self.send(401)
        if call == "items":
            return self.items()
        return self.file(file.group(1), file.group(2) == "download")

    def hang(self):
        """No answer. Stops when the test says so or when the client goes away."""
        fake = self.fake
        with fake.lock:
            count = fake.release_count
            while fake.release_count == count:
                fake.released.wait(0.1)
                if select.select([self.connection], [], [], 0)[0]:
                    try:
                        if not self.connection.recv(1, socket.MSG_PEEK):
                            break
                    except OSError:
                        break
        self.hang_up()

    # ------------------------------------------------ the three calls

    def login(self, body):
        """UserController.AuthenticateUserByName."""
        fake = self.fake
        if "json" not in (self.headers.get("Content-Type") or "").lower():
            return self.send_problem(415, "Unsupported Media Type")
        try:
            data = {str(k).lower(): v for k, v in json.loads(body.decode("utf-8")).items()}
        except (ValueError, AttributeError):
            return self.send_problem(400, "One or more validation errors occurred.")
        parts = header_parts(self.headers.get("Authorization"))
        name, password = data.get("username") or "", data.get("pw") or ""
        if not all(parts.get(k) for k in ("Client", "Device", "DeviceId", "Version")) or not str(name).strip():
            return self.send_error_text(400)
        known = str(name).upper() == fake.user.upper()
        if known and fake.state["account_disabled"]:
            return self.send_error_text(403)
        self.entry["activity"] = known  # a login and a wrong password, but not an unknown name
        if not known or not secrets.compare_digest(str(password).encode("utf-8", "replace"), fake.password.encode()):
            return self.send_error_text(401)
        token = fake.new_token(parts["DeviceId"])
        self.send_json(200, {
            "User": {
                "Name": fake.user, "ServerId": fake.server_id, "Id": fake.user_id, "HasPassword": True,
                "HasConfiguredPassword": True, "HasConfiguredEasyPassword": False, "EnableAutoLogin": False,
                "Policy": {"IsAdministrator": fake.state["admin"], "IsDisabled": False, "EnableAllFolders": True,
                           "EnableContentDownloading": fake.state["download_allowed"], "EnableRemoteAccess": True},
            },
            "SessionInfo": {"Id": secrets.token_hex(16), "UserId": fake.user_id, "UserName": fake.user, "Client": parts["Client"],
                            "DeviceName": parts["Device"], "DeviceId": parts["DeviceId"], "ApplicationVersion": parts["Version"]},
            "AccessToken": token, "ServerId": fake.server_id,
        })

    def items(self):
        """ItemsController.GetItems, only the parts that the plan uses."""
        fake, query = self.fake, self.query
        if query.get("userid"):
            asked = read_guid(query["userid"])
            if asked is None:
                return self.send_problem(400, "One or more validation errors occurred.")
            if asked != fake.user_id and int(asked, 16):
                return self.send_error_text(404 if fake.state["admin"] else 403)
        try:
            start, limit = int(query.get("startindex") or 0), int(query.get("limit") or 0)
        except ValueError:
            return self.send_problem(400, "One or more validation errors occurred.")
        types = [t.strip().lower() for t in query.get("includeitemtypes", "").split(",") if t.strip()]
        found = []
        if query.get("recursive", "").lower() == "true":
            if not types or "book" in types:
                with fake.lock:
                    found = [self.book(b) for b in fake.books()]
        elif not types:
            found = [{"Name": "Notes", "ServerId": fake.server_id, "Id": hashlib.md5(b"library").hexdigest(),
                      "IsFolder": True, "Type": "CollectionFolder", "CollectionType": "books"}]
        shown = found[start:start + limit] if limit else found[start:]
        self.send_json(200, {"Items": shown, "TotalRecordCount": len(found), "StartIndex": start})

    def book(self, book):
        return {
            "Name": book["name"], "ServerId": self.fake.server_id, "Id": book["id"], "IsFolder": False, "Type": "Book",
            "UserData": {"PlaybackPositionTicks": 0, "PlayCount": 0, "IsFavorite": False, "Played": False,
                         "Key": str(uuid.UUID(book["id"])), "ItemId": book["id"]},
            "SeriesName": book["path"].parent.name, "ImageTags": {}, "BackdropImageTags": [], "ImageBlurHashes": {},
            "LocationType": "FileSystem", "MediaType": "Book",
        }

    def file(self, asked, download):
        """LibraryController.GetFile and GetDownload + FileResultHelper.SetHeadersAndLog."""
        fake = self.fake
        refused = download and not fake.state["download_allowed"]
        # The Download policy lets an administrator through. The next check then fails with 400.
        if refused and not fake.state["admin"]:
            return self.send(403)
        item_id = read_guid(asked)
        if item_id is None:
            return self.send_problem(400, "One or more validation errors occurred.")
        if not int(item_id, 16):
            return self.send_error_text(400)

        with fake.lock:
            if fake.replacement:
                if fake.replacement[0]:
                    fake.replacement[0] -= 1
                else:
                    fake._replace_now()
            path = next((b["path"] for b in fake.books() if b["id"] == item_id), None)
            if path is None:
                return self.send_problem(404, "Not Found")
            if refused:
                return self.send_error_text(400)
            self.entry["activity"] = download  # also for a small range, a 304 and a 416
            with open(path, "rb") as file:
                info = os.fstat(file.fileno())
                status, first, count, headers = self.choose(info.st_size, int(info.st_mtime))
                file.seek(first)
                body = file.read(count)
        if status in (304, 412):
            return self.send(status, headers=headers)
        if download:
            headers.append(("Content-Disposition", "attachment; filename=\"%s\"; filename*=UTF-8''%s"
                            % (path.name.encode("ascii", "replace").decode().replace("?", "_"), quote(path.name))))
        kind = "application/x-mobipocket-ebook" if path.suffix.lower() == ".mobi" else "application/octet-stream"
        self.send(status, body, kind, headers)

    def choose(self, size, modified):
        """Returns (status, first byte, number of bytes, headers). There is no ETag."""
        headers = [("Last-Modified", formatdate(modified, usegmt=True))]
        now, since = int(time.time()), read_date(self.headers.get("If-Modified-Since"))
        until, state = read_date(self.headers.get("If-Unmodified-Since")), 0
        if since is not None and since <= now:
            state = max(state, 2 if since < modified else 1)
        if until is not None and until <= now:
            state = max(state, 2 if until >= modified else 3)
        if state in (1, 3):
            return (304 if state == 1 else 412), 0, 0, headers

        headers.append(("Accept-Ranges", "bytes"))
        wanted = None if self.problem == "ignore_range" else parse_range(self.headers.get_all("Range"), size)
        if_range = read_date(self.headers.get("If-Range"))
        if if_range is not None and modified > if_range:
            wanted = None
        if wanted is None:
            return 200, 0, size, headers
        if wanted == "bad":
            headers.append(("Content-Range", "bytes */%d" % size))
            return 416, 0, 0, headers
        headers.append(("Content-Range", "bytes %d-%d/%d" % (*wanted, size)))
        return 206, wanted[0], wanted[1] - wanted[0] + 1, headers

    # ------------------------------------------------ switches over HTTP

    def test_call(self, path, body):
        fake = self.fake
        # A web page in a browser on this computer must not be able to use the switches.
        host = (self.headers.get("Host") or "").rsplit(":", 1)[0]
        if host not in ("127.0.0.1", "localhost") or self.headers.get("Origin", "app://obsidian.md") != "app://obsidian.md":
            return self.send(403)
        if path == "/_test/log" and self.command == "GET":
            with fake.lock:
                calls = [dict(c) for c in fake.log]
            return self.send_json(200, calls)
        if path == "/_test/set" and self.command == "POST":
            try:
                change = json.loads(body or b"{}")
                if not isinstance(change, dict) or "_keep" in change:
                    raise ValueError("send a JSON object")
                state = fake.set(_keep=self, **change)
            except (ValueError, TypeError, OSError) as error:
                return self.send_json(400, {"error": str(error)})
            if self.server is not fake.main and not self.server.control:
                self.close_connection = True  # the fake NAS is off now
            return self.send_json(200, state)
        return self.send(404)


def main():
    parser = argparse.ArgumentParser(description="A fake Jellyfin 12.4 on 127.0.0.1, only for tests.")
    parser.add_argument("--folder", required=True, help="the folder with the pack")
    parser.add_argument("--port", type=int, default=8197)
    parser.add_argument("--control-port", type=int, help="default: port + 1")
    parser.add_argument("--user", default="test")
    parser.add_argument("--password-file", default=str(Path(__file__).resolve().parent.parent / "data" / "fake-jellyfin-password.txt"))
    parser.add_argument("--base", default="", help="path in front, for example /jellyfin")
    args = parser.parse_args()

    file = Path(args.password_file)
    password = file.read_text(encoding="utf-8").strip() if file.exists() else None
    fake = FakeJellyfin(args.folder, args.port, args.user, password, args.base, args.control_port)
    if not password:
        file.write_text(fake.password, encoding="utf-8")
    fake.start()
    print("Address:       %s" % fake.url)
    print("User:          %s" % fake.user)
    print("Password file: %s" % file.resolve())
    print("Switches:      %s/_test/set" % fake.control_url, flush=True)
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        fake.stop()


if __name__ == "__main__":
    main()
