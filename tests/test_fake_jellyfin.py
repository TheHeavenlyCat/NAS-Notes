"""Tests for fake_jellyfin.py and make_pack.py. From the project folder:

    python -X utf8 -B -m unittest tests.test_fake_jellyfin
"""

import http.client
import json
import os
import re
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unicodedata
import unittest
import zipfile
import zlib
from email.utils import formatdate
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import fake_jellyfin  # noqa: E402
import make_pack  # noqa: E402
from fake_jellyfin import FakeJellyfin, header_parts, parse_range  # noqa: E402

AUTH = 'MediaBrowser Client="NAS Notes", Device="Obsidian", DeviceId="%s", Version="1.0.0"'


class Answer:
    def __init__(self, response, body):
        self.status, self.headers, self.body = response.status, response.headers, body

    @property
    def json(self):
        return json.loads(self.body)


class Client:
    """The smallest client that follows the plan. One new connection for every call."""
    way = "File"

    def __init__(self, fake, device="device-1"):
        self.fake, self.device, self.token = fake, device, None

    def call(self, method, path, body=None, headers=None, timeout=5, port=None):
        auth = AUTH % self.device + (', Token="%s"' % self.token if self.token else "")
        connection = http.client.HTTPConnection("127.0.0.1", port or self.fake.port, timeout=timeout)
        try:
            connection.request(method, path, body, {"Authorization": auth, **(headers or {})})
            response = connection.getresponse()
            return Answer(response, response.read())
        finally:
            connection.close()

    def login(self, user=None, password=None):
        body = json.dumps({"Username": user or self.fake.user, "Pw": self.fake.password if password is None else password})
        answer = self.call("POST", self.fake.base + "/Users/AuthenticateByName", body, {"Content-Type": "application/json"})
        if answer.status == 200:
            self.token, self.user_id = answer.json["AccessToken"], answer.json["User"]["Id"]
        return answer

    def items(self):
        return self.call("GET", "%s/Items?userId=%s&recursive=true&includeItemTypes=Book&limit=2000" % (self.fake.base, self.user_id))

    def find(self):
        self.item = next(i["Id"] for i in self.items().json["Items"] if i["Name"] == "Obsidian Notes")
        return self.item

    def get(self, wanted=None, method="GET", item=None, **headers):
        extra = {name.replace("_", "-"): value for name, value in headers.items()}
        if wanted:
            extra["Range"] = wanted
        return self.call(method, "%s/Items/%s/%s" % (self.fake.base, item or self.item, self.way), headers=extra)


class PackTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.result = make_pack.make_example(cls.temp.name)

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def test_format(self):
        for version, info in self.result.items():
            data = Path(info["pack"]).read_bytes()
            with zipfile.ZipFile(info["pack"]) as pack:
                self.assertIsNone(pack.testzip())
                entries = pack.infolist()
                self.assertEqual(json.loads(pack.comment), {"format": 1, "made": info["made"], "files": len(entries)})
                self.assertEqual({e.filename for e in entries}, set(info["files"]))
                ends = [e.header_offset for e in entries[1:]] + [pack.start_dir]
                self.assertEqual(entries[0].header_offset, 0)
                for entry, end in zip(entries, ends):
                    raw = entry.filename.encode("utf-8")
                    self.assertFalse(entry.is_dir())
                    self.assertEqual(entry.filename, unicodedata.normalize("NFC", entry.filename))
                    head = struct.unpack_from("<4sHHHHHIIIHH", data, entry.header_offset)
                    self.assertEqual(head[0], b"PK\x03\x04")
                    self.assertEqual((head[2], head[3]), (0x0800, 0), "only bit 11, method 0")
                    self.assertEqual(head[6:], (entry.CRC, entry.file_size, entry.file_size, len(raw), 0))
                    self.assertEqual((entry.flag_bits, entry.compress_type, entry.extra, entry.comment), (0x0800, 0, b"", b""))
                    # The rule the plugin depends on: an entry is exactly the bytes up to the next one.
                    self.assertEqual(entry.header_offset + 30 + len(raw) + entry.file_size, end)
                    want = time.localtime(info["files"][entry.filename]["mtime"])
                    self.assertEqual(entry.date_time, (*want[:5], want.tm_sec // 2 * 2))

    def test_order(self):
        for info in self.result.values():
            with zipfile.ZipFile(info["pack"]) as pack:
                entries = pack.infolist()
            notes = [e.filename for e in entries if e.filename.endswith((".md", ".canvas", ".base"))]
            self.assertEqual([e.filename for e in entries][:len(notes)], sorted(notes))
            sizes = [e.file_size for e in entries[len(notes):]]
            self.assertEqual(sizes, sorted(sizes))

    def test_content_and_left_out(self):
        files = self.result["one"]["files"]
        with zipfile.ZipFile(self.result["one"]["pack"]) as pack:
            for name, (data, _) in make_pack.example_files().items():
                nfc = unicodedata.normalize("NFC", name)
                if data == b"left out\n":
                    self.assertNotIn(nfc, files)
                else:
                    self.assertEqual(pack.read(nfc), data)
        self.assertEqual(files["Big note.md"]["size"], 6 * 1024 * 1024)
        self.assertEqual(files["Empty.md"], {"size": 0, "crc": 0, "mtime": files["Empty.md"]["mtime"]})
        self.assertIn("R\u00e9sum\u00e9.md", files)
        self.assertIn("Emoji \U0001f431 note.md", files)

    def test_versions(self):
        self.assertEqual(self.result["next"]["from_one"], {
            "added": ["New/New note.md", "New/new picture.png"],
            "changed": ["Daily/2026-11-03.md", "Empty.md", "Images/red square.png", "Start.md"],
            "removed": ["Daily/2026-11-30.md", "Files/Example.pdf", "Old folder/Sub/only here.md", "Old folder/also gone.md"],
        })
        one, new = self.result["one"]["files"], self.result["next"]["files"]
        self.assertEqual(one["Start.md"]["size"], new["Start.md"]["size"])
        self.assertNotEqual(one["Windows lines.md"]["mtime"], new["Windows lines.md"]["mtime"])
        removed = len(self.result["few"]["from_one"]["removed"])
        self.assertTrue(removed > 20 and removed > len(one) / 2)

    def test_same_every_time_and_safe(self):
        with tempfile.TemporaryDirectory() as folder:
            again = make_pack.make_example(folder, ("one",))
            self.assertEqual(Path(again["one"]["pack"]).read_bytes(), Path(self.result["one"]["pack"]).read_bytes())
            with self.assertRaises(FileExistsError):
                make_pack.make_vault(again["one"]["vault"])
            with self.assertRaises(ValueError):
                make_pack.make_pack(again["one"]["vault"], Path(again["one"]["vault"], "x.mobi"))


class RulesTest(unittest.TestCase):
    def test_header(self):
        self.assertEqual(header_parts(AUTH % "abc" + ', Token="t1"'),
                         {"Client": "NAS Notes", "Device": "Obsidian", "DeviceId": "abc", "Version": "1.0.0", "Token": "t1"})
        self.assertEqual(header_parts('mediabrowser Token="t", Client=plain'), {"Token": "t", "Client": "plain"})
        self.assertEqual(header_parts('MediaBrowser Device="a, b=c", Token="t"'), {"Device": "a, b=c", "Token": "t"})
        self.assertEqual(header_parts('MediaBrowser Device="a+b%2Bc%C3%A9"'), {"Device": "a b+c\u00e9"})
        self.assertEqual(header_parts('MediaBrowser Device="a\\"b", Token="t"').get("Token"), None, "no escape character")
        for wrong in (None, "", "MediaBrowser", 'Emby Token="t"', 'Bearer t'):
            self.assertEqual(header_parts(wrong), {})

    def test_range(self):
        for text, want in {
            "bytes=0-0": (0, 0), "bytes=5-": (5, 99), "bytes=90-500": (90, 99), "bytes=-10": (90, 99), "bytes=-500": (0, 99),
            "bytes = 1 - 2": (1, 2), "bytes=100-": "bad", "bytes=100-200": "bad", "bytes=-0": "bad",
            "bytes=5-2": None, "bytes=": None, "bytes=-": None, "bytes=a-b": None, "0-5": None, "": None,
            "bytes=0-1,5-6": None, "bytes=0-1,": None, "bytes=99999999999999999999-": None,
        }.items():
            self.assertEqual(parse_range([text], 100), want, text)
        self.assertEqual(parse_range(["bytes=0-0"], 0), "bad")
        self.assertIsNone(parse_range(["bytes=0-0", "bytes=1-1"], 100))
        self.assertIsNone(parse_range(None, 100))


class ServerCase(unittest.TestCase):
    base, way = "", "File"

    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.example = make_pack.make_example(Path(cls.temp.name, "example"))

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def setUp(self):
        self.library = Path(tempfile.mkdtemp(dir=self.temp.name))
        self.pack = self.library / make_pack.PACK_NAME
        self.pack.write_bytes(self.read("one"))
        os.utime(self.pack, (1780000000.7, 1780000000.7))
        self.fake = FakeJellyfin(self.library, base=self.base).start()
        self.addCleanup(self.fake.stop)
        self.client = Client(self.fake)
        self.client.way = self.way

    def tearDown(self):
        self.assertEqual(self.fake.errors, [])

    def read(self, version):
        return Path(self.example[version]["pack"]).read_bytes()

    def ready(self):
        self.assertEqual(self.client.login().status, 200)
        self.client.find()
        return self.client

    def post(self, change, port=None, headers=None):
        return self.client.call("POST", "/_test/set", json.dumps(change), headers, port=port)


class LoginTest(ServerCase):
    def test_login(self):
        answer = self.client.login()
        self.assertEqual(answer.status, 200)
        self.assertRegex(answer.json["AccessToken"], "^[0-9a-f]{32}$")
        self.assertRegex(answer.json["User"]["Id"], "^[0-9a-f]{32}$")
        self.assertEqual(answer.json["User"]["Name"], "test")
        self.assertEqual(self.client.login(user="TEST").status, 200)

    def test_wrong(self):
        for user, password in ((None, "wrong"), (None, ""), ("nobody", None)):
            answer = self.client.login(user, password)
            self.assertEqual((answer.status, answer.headers["Content-Type"], answer.body),
                             (401, "text/plain", b"Error processing request."))
        self.assertEqual(self.client.login(user=" ").status, 400)

    def test_wrong_request(self):
        path, good = "/Users/AuthenticateByName", json.dumps({"Username": "test", "Pw": self.fake.password})
        kind = {"Content-Type": "application/json"}
        self.assertEqual(self.client.call("POST", path, good).status, 415)
        self.assertEqual(self.client.call("POST", path, "{", kind).status, 400)
        self.assertEqual(self.client.call("GET", path).status, 405)
        self.assertEqual(self.client.call("POST", path, good, {**kind, "Authorization": 'MediaBrowser Client="a", Device="b", Version="1"'}).status, 400)
        self.assertEqual(self.client.call("POST", path, good, {**kind, "Authorization": ""}).status, 400)

    def test_disabled(self):
        client = self.ready()
        self.fake.set(account_disabled=True)
        self.assertEqual(client.get("bytes=0-0").status, 401)
        self.assertEqual(client.login().status, 403)

    def test_tokens(self):
        first, other = self.ready(), Client(self.fake, "device-2")
        old = first.token
        other.login()
        self.assertEqual(first.items().status, 200)
        first.login()  # the same device again: the first token stops
        new, first.token = first.token, old
        self.assertEqual(first.items().status, 401)
        first.token = new
        self.assertEqual(first.items().status, 200)
        self.fake.set(withdraw_tokens=True)
        for client in (first, other):
            answer = client.items()
            self.assertEqual((answer.status, answer.body), (401, b""))
        self.assertEqual(self.fake.log[-1]["token"], "old")
        self.assertEqual(first.login().status, 200, "an old token in the header does not stop a login")
        self.assertEqual(first.items().status, 200)

    def test_old_headers(self):
        client = self.ready()
        headers = {"Authorization": "", "X-Emby-Token": client.token}
        self.assertEqual(client.call("GET", "/Items", headers=headers).status, 401)
        self.assertEqual(self.fake.log[-1]["old_headers"], ["X-Emby-Token"])
        self.assertEqual(client.call("GET", "/Items?ApiKey=" + client.token, headers={"Authorization": ""}).status, 200)
        self.assertTrue(self.fake.log[-1]["token_in_address"])
        self.assertNotIn(client.token, json.dumps(self.fake.log))


class ItemsTest(ServerCase):
    def test_items(self):
        self.client.login()
        result = self.client.items().json
        self.assertEqual(result["TotalRecordCount"], 1)
        self.assertEqual((result["Items"][0]["Name"], result["Items"][0]["Type"]), ("Obsidian Notes", "Book"))
        self.assertRegex(result["Items"][0]["Id"], "^[0-9a-f]{32}$")
        (self.library / "Obsidian Notes.mobi.part").write_bytes(b"x")
        (self.library / "Other.epub").write_bytes(b"x")
        self.assertEqual({i["Name"] for i in self.client.items().json["Items"]}, {"Obsidian Notes", "Other"})
        self.assertEqual(self.client.call("GET", "/items?RECURSIVE=true&includeitemtypes=Movie").json["Items"], [])
        self.assertEqual(self.client.call("GET", "/Items").json["Items"][0]["Type"], "CollectionFolder")
        limited = self.client.call("GET", "/Items?recursive=true&limit=1").json
        self.assertEqual((len(limited["Items"]), limited["TotalRecordCount"]), (1, 2))

    def test_book_in_its_own_folder_gets_the_folder_name(self):
        (self.library / "Sub").mkdir()
        self.pack.rename(self.library / "Sub" / self.pack.name)
        self.client.login()
        self.assertEqual([i["Name"] for i in self.client.items().json["Items"]], ["Sub"])

    def test_refused(self):
        self.client.user_id = "0" * 31 + "1"
        self.assertEqual(self.client.items().status, 401)
        self.client.login()
        self.client.user_id = "0" * 31 + "1"
        self.assertEqual(self.client.items().status, 403)
        self.client.user_id = "abc"
        self.assertEqual(self.client.items().status, 400)

    def test_id(self):
        client = self.ready()
        old = client.item
        self.fake.set(replace_with=self.example["next"]["pack"])
        self.assertEqual(client.find(), old, "the id stays when the file is replaced")
        self.fake.set(new_item_id=True)
        answer = client.get("bytes=0-0")
        self.assertEqual((answer.status, answer.json["status"]), (404, 404))
        self.assertNotEqual(client.find(), old)
        self.assertEqual(client.get("bytes=0-0").status, 206)


class FileTest(ServerCase):
    name_header = None

    def test_ranges(self):
        client, data = self.ready(), self.pack.read_bytes()
        size = len(data)
        whole = client.get()
        self.assertEqual((whole.status, whole.body), (200, data))
        for name, value in {"Accept-Ranges": "bytes", "Content-Type": "application/x-mobipocket-ebook", "Content-Length": str(size),
                            "Last-Modified": formatdate(1780000000, usegmt=True), "Content-Range": None, "ETag": None,
                            "Content-Disposition": self.name_header}.items():
            self.assertEqual(whole.headers[name], value, name)
        for wanted, first, last in (("bytes=0-0", 0, 0), ("bytes=100-299", 100, 299), ("bytes=-256", size - 256, size - 1),
                                    ("bytes=%d-" % (size - 5), size - 5, size - 1), ("bytes=%d-%d" % (size - 5, size + 100), size - 5, size - 1)):
            part = client.get(wanted)
            self.assertEqual((part.status, part.headers["Content-Range"]), (206, "bytes %d-%d/%d" % (first, last, size)))
            self.assertEqual(part.body, data[first:last + 1])
            self.assertEqual(part.headers["Last-Modified"], whole.headers["Last-Modified"])
        bad = client.get("bytes=%d-" % size)
        self.assertEqual((bad.status, bad.headers["Content-Range"], bad.body), (416, "bytes */%d" % size, b""))
        for ignored in ("bytes=5-2", "bytes=x", "bytes=0-1,4-5"):
            answer = client.get(ignored)
            self.assertEqual((answer.status, len(answer.body)), (200, size), ignored)

    def test_dates(self):
        client = self.ready()
        same, older = formatdate(1780000000, usegmt=True), formatdate(1779999999, usegmt=True)
        answer = client.get(If_Modified_Since=same)
        self.assertEqual((answer.status, answer.body, answer.headers["Last-Modified"]), (304, b"", same))
        self.assertEqual(client.get("bytes=0-0", If_Modified_Since=older).status, 206)
        self.assertEqual(client.get("bytes=0-0", If_Range=same).status, 206)
        self.assertEqual(client.get("bytes=0-0", If_Range=older).status, 200)
        self.assertEqual(client.get("bytes=0-0", If_Unmodified_Since=older).status, 412)
        self.assertEqual(client.get("bytes=0-0", If_Modified_Since="nonsense").status, 206)

    def test_errors(self):
        client = self.ready()
        head = client.get(method="HEAD")
        self.assertEqual((head.status, head.headers["Allow"]), (405, "GET"))
        self.assertEqual(client.get(item="f" * 32).status, 404)
        self.assertEqual(client.get(item="not-an-id").status, 400)
        self.assertEqual(client.get(item="0" * 32).status, 400)
        self.assertEqual(client.call("GET", "/Something").status, 404)
        client.token = None
        self.assertEqual(client.get().status, 401)

    def test_plan_from_start_to_end(self):
        """Reads the pack as the plugin must do it, with only ranges, and compares it with the vault."""
        client = self.ready()
        total = int(client.get("bytes=0-0").headers["Content-Range"].split("/")[1])
        tail = client.get("bytes=-%d" % min(total, 256 * 1024)).body
        end = tail.rindex(b"PK\x05\x06")
        count, size, start, comment = struct.unpack_from("<HIIH", tail, end + 10)
        self.assertEqual(end + 22 + comment, len(tail))
        place, entries = start - (total - len(tail)), []
        for _ in range(count):
            crc, length, _, name = struct.unpack_from("<IIIH", tail, place + 16)
            offset = struct.unpack_from("<I", tail, place + 42)[0]
            entries.append((tail[place + 46:place + 46 + name].decode(), crc, length, offset))
            place += 46 + name
        self.assertEqual(place, start - (total - len(tail)) + size)
        wanted = self.example["one"]["files"]
        self.assertEqual(len(entries), len(wanted))
        for (name, crc, length, offset), next_offset in zip(entries, [e[3] for e in entries[1:]] + [start]):
            data = client.get("bytes=%d-%d" % (offset, next_offset - 1)).body[-length:] if length else b""
            self.assertEqual((zlib.crc32(data), len(data)), (crc, wanted[name]["size"]), name)


class DownloadTest(FileTest):
    """The same tests with the old way."""
    way = "Download"
    name_header = "attachment; filename=\"Obsidian Notes.mobi\"; filename*=UTF-8''Obsidian%20Notes.mobi"


class ProblemTest(ServerCase):
    def test_offline(self):
        client = self.ready()
        port = self.fake.port
        self.assertEqual(self.post({"offline": True}).json["offline"], True)
        with self.assertRaises(OSError):
            client.get("bytes=0-0")
        self.assertEqual(self.post({}, self.fake.control_port).json["offline"], True)
        self.assertEqual(client.call("GET", "/Items", port=self.fake.control_port).status, 404)
        self.post({"offline": False}, self.fake.control_port)
        self.assertEqual(self.fake.port, port)
        self.assertEqual(client.get("bytes=0-0").status, 206, "the login still works")

    def test_offline_cuts_open_connections(self):
        connection = http.client.HTTPConnection("127.0.0.1", self.fake.port, timeout=5)
        connection.request("GET", "/x")
        connection.getresponse().read()
        self.fake.set(offline=True)
        connection.auto_open = 0
        with self.assertRaises((OSError, http.client.HTTPException)):
            connection.request("GET", "/x")
            connection.getresponse()
        connection.close()

    def test_hang(self):
        client = self.ready()
        self.fake.set(problem="hang", times=1)
        with self.assertRaises(TimeoutError):
            client.call("GET", "/Items/%s/%s" % (client.item, self.way), timeout=0.3)
        self.assertEqual(client.get("bytes=0-0").status, 206)
        self.fake.set(problem="hang")
        result = []

        def wait():
            try:
                client.get("bytes=0-0")
            except (OSError, http.client.HTTPException) as error:
                result.append(error)
        thread = threading.Thread(target=wait)
        thread.start()
        while self.fake.log[-1]["problem"] != "hang" or self.fake.log[-1].get("ms"):
            time.sleep(0.01)
        self.assertIsNone(self.fake.log[-1]["status"])
        self.fake.set(release=True, problem=None)
        thread.join(5)
        self.assertEqual(len(result), 1)

    def test_ignore_range(self):
        client = self.ready()
        self.fake.set(problem="ignore_range")
        answer = client.get("bytes=0-0")
        self.assertEqual((answer.status, answer.headers["Content-Range"]), (200, None))
        self.assertEqual(answer.body, self.pack.read_bytes())

    def test_permission(self):
        client = self.ready()

        def both():
            result = []
            for client.way in ("Download", "File"):
                result.append(client.get("bytes=0-0").status)
            return result
        self.assertEqual(both(), [206, 206])
        self.post({"download_allowed": False})
        self.assertEqual(both(), [403, 206], "the permission has no effect on /File")
        self.assertEqual(client.items().status, 200)
        self.post({"admin": True})
        self.assertEqual(both(), [400, 206])
        self.post({"item_missing": True})
        self.assertEqual(both(), [404, 404])
        self.post({"reset": True, "withdraw_tokens": True})
        self.assertEqual(both(), [401, 401])

    def test_missing(self):
        client = self.ready()
        self.fake.set(item_missing=True)
        self.assertEqual(client.items().json, {"Items": [], "TotalRecordCount": 0, "StartIndex": 0})
        self.assertEqual(client.get().status, 404)
        self.fake.set(item_missing=False)
        self.pack.unlink()
        self.assertEqual(client.get().status, 404)

    def test_replace_in_the_middle(self):
        client = self.ready()
        self.post({"replace_with": self.example["next"]["pack"], "replace_after": 2})
        answers = [client.get("bytes=0-9") for _ in range(4)]
        dates = [a.headers["Last-Modified"] for a in answers]
        self.assertEqual(dates[0], dates[1])
        self.assertEqual(dates[2], dates[3])
        self.assertNotEqual(dates[1], dates[2])
        self.assertEqual(self.pack.read_bytes(), self.read("next"))
        self.assertEqual([p.name for p in self.library.iterdir()], [self.pack.name])
        self.fake.set(replace_with=self.example["few"]["pack"], replace_mtime=1700000000)
        self.assertEqual(client.get("bytes=0-0").headers["Last-Modified"], formatdate(1700000000, usegmt=True))

    def test_cut(self):
        client = self.ready()
        self.fake.set(problem="cut", bytes=1000, skip=1, times=1)
        self.assertEqual(len(client.get("bytes=0-4999").body), 5000)
        with self.assertRaises(http.client.IncompleteRead) as caught:
            client.get("bytes=0-4999")
        self.assertEqual((len(caught.exception.partial), caught.exception.expected), (1000, 4000))
        self.assertEqual(len(client.get("bytes=0-4999").body), 5000)
        self.assertEqual([c["sent"] for c in self.fake.log[-3:]], [5000, 1000, 5000])

    def test_damaged(self):
        client = self.ready()
        good = client.get("bytes=0-99").body
        self.fake.set(problem="damaged", times=1)
        bad = client.get("bytes=0-99").body
        self.assertEqual((len(bad), sum(a != b for a, b in zip(good, bad))), (100, 1))

    def test_slow(self):
        client = self.ready()
        self.fake.set(bytes_per_second=100000)
        start = time.monotonic()
        self.assertEqual(len(client.get("bytes=0-49999").body), 50000)
        self.assertGreater(time.monotonic() - start, 0.45)
        self.fake.set(bytes_per_second=0, delay_ms=200)
        start = time.monotonic()
        client.get("bytes=0-0")
        self.assertGreater(time.monotonic() - start, 0.19)

    def test_pages(self):
        client = self.ready()
        self.fake.set(problem="bad_gateway", on="any")
        for answer in (client.get(), client.items(), client.login()):
            self.assertEqual((answer.status, answer.headers["Content-Type"]), (502, "text/html"))
            self.assertIn(b"<html>", answer.body)
        self.fake.set(problem="login_page", on="items")
        self.assertEqual((client.items().status, client.items().headers["Content-Type"]), (200, "text/html"))
        self.assertEqual(client.get("bytes=0-0").status, 206)
        self.fake.set(problem=None, starting=True)
        self.assertEqual((client.items().status, client.items().headers["Retry-After"]), (503, "005"))

    def test_wrong_switches(self):
        for change in ({"nonsense": 1}, {"offline": "yes"}, {"problem": "x"}, {"delay_ms": -1}, {"times": 0}, {"replace_after": 1},
                       {"replace_with": "does-not-exist"}, {"_keep": 1}, []):
            self.assertEqual(self.post(change).status, 400, change)
        self.assertEqual(self.post({"offline": True}, headers={"Origin": "https://example.org"}).status, 403)
        self.assertFalse(self.fake.state["offline"])

    def test_log(self):
        client = self.ready()
        client.login(password="wrong")
        client.get("bytes=0-0", Cache_Control="no-cache")
        client.call("GET", "/Items?x=" + fake_jellyfin.quote(self.fake.password))
        answer = client.call("GET", "/_test/log")
        text, log = answer.body.decode("utf-8"), answer.json
        self.assertEqual([(c["method"], c["range"], c["status"]) for c in log],
                         [("POST", None, 200), ("GET", None, 200), ("POST", None, 401), ("GET", "bytes=0-0", 206), ("GET", None, 200)])
        self.assertEqual((log[3]["cache_control"], log[3]["sent"], log[3]["token"]), ("no-cache", 1, "ok"))
        for secret in (self.fake.password, json.dumps(self.fake.password)[1:-1], fake_jellyfin.quote(self.fake.password), client.token):
            self.assertNotIn(secret, text)
        self.post({"clear_log": True})
        self.assertEqual(client.call("GET", "/_test/log").json, [])

    def test_activity(self):
        """Which calls write a line in the activity log of the real Jellyfin."""
        client = self.ready()
        client.login(password="wrong")
        client.login(user="nobody")
        for client.way in ("File", "Download"):
            client.get("bytes=0-0")
            client.get("bytes=999999999-")
            client.get(If_Modified_Since=formatdate(1780000000, usegmt=True))
            client.get(item="f" * 32)
        client.call("GET", "/Something")
        self.assertEqual([(c["call"], c["status"], c["activity"]) for c in client.call("GET", "/_test/log").json], [
            ("login", 200, True), ("items", 200, False), ("login", 401, True), ("login", 401, False),
            ("file", 206, False), ("file", 416, False), ("file", 304, False), ("file", 404, False),
            ("download", 206, True), ("download", 416, True), ("download", 304, True), ("download", 404, False),
            (None, 404, False)])

    def test_only_this_computer(self):
        for server in (self.fake.main, self.fake.control):
            self.assertEqual(server.socket.getsockname()[0], "127.0.0.1")
        with self.assertRaises(OSError):  # two servers cannot share a port by accident
            FakeJellyfin(self.library, port=self.fake.port, control_port=0).start()


class DownloadProblemTest(ProblemTest):
    """The same problems with the old way."""
    way = "Download"


class BaseTest(ServerCase):
    base = "/jellyfin"

    def test_base(self):
        client = self.ready()
        self.assertEqual(client.get("bytes=0-0").status, 206)
        self.assertEqual(client.call("GET", "/JELLYFIN/Items").status, 200)
        # Without the path in front every call goes to the web page. A client that follows this gets 200 with HTML.
        for method, path in (("POST", "/Users/AuthenticateByName"), ("GET", "/Items")):
            answer = client.call(method, path)
            self.assertEqual((answer.status, answer.headers["Location"].lstrip("./")), (302, "jellyfin/web/"))
        page = client.call("GET", "/jellyfin/web/")
        self.assertEqual((page.status, page.headers["Content-Type"]), (200, "text/html"))


class CommandTest(ServerCase):
    def test_command(self):
        with socket.socket() as one, socket.socket() as two:
            one.bind(("127.0.0.1", 0))
            two.bind(("127.0.0.1", 0))
            port, control = one.getsockname()[1], two.getsockname()[1]
        secret = Path(self.temp.name, "password.txt")
        process = subprocess.Popen(
            [sys.executable, "-X", "utf8", "-B", str(HERE / "fake_jellyfin.py"), "--folder", str(self.library), "--port", str(port),
             "--control-port", str(control), "--password-file", str(secret), "--base", "/jellyfin"],
            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, encoding="utf-8")
        try:
            lines = [process.stdout.readline() for _ in range(4)]
            self.assertIn("http://127.0.0.1:%d/jellyfin" % port, lines[0])
            password = secret.read_text(encoding="utf-8")
            self.assertGreater(len(password), 20)

            class Outside:
                base, user = "/jellyfin", "test"
            Outside.port, Outside.password = port, password
            client = Client(Outside)
            self.assertEqual(client.login().status, 200)
            client.find()
            self.assertEqual(client.get("bytes=0-0").status, 206)
            self.assertEqual(client.call("POST", "/_test/set", '{"item_missing":true}', port=control).status, 200)
            self.assertEqual(client.get("bytes=0-0").status, 404)
        finally:
            process.kill()
            rest = process.communicate()[0]
        self.assertNotIn(password, "".join(lines) + rest)
        self.assertIsNone(re.search("Traceback", rest))


if __name__ == "__main__":
    unittest.main()
