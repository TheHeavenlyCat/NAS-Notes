'use strict';

// Tests for plugin/main.js without Obsidian: `obsidian`, the files and the network are fakes.
// Run: node --test tests/plugin.test.js

const test = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const zlib = require('node:zlib');

// ---------- a fake Obsidian ----------

const notices = [];
const modals = [];
let server; // the fake Jellyfin of the test that runs now

const doc = { visibilityState: 'visible', handlers: new Set() };
globalThis.window = globalThis;
globalThis.document = doc;

function setVisible(on) {
  doc.visibilityState = on ? 'visible' : 'hidden';
  for (const handler of [...doc.handlers]) handler();
}

class FakeElement {
  constructor() {
    this.text = '';
    this.children = [];
    this.attributes = {};
    this.events = {};
  }
  setText(text) {
    this.text = text;
  }
  empty() {
    this.children = [];
  }
  createEl(tag, options = {}) {
    const el = new FakeElement();
    el.text = options.text || '';
    el.cls = options.cls;
    this.children.push(el);
    return el;
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
  }
  addEventListener(name, handler) {
    this.events[name] = handler;
  }
}

class FakeControl {
  constructor(kind) {
    this.kind = kind;
    this.inputEl = new FakeElement();
    this.options = {};
  }
  setPlaceholder() {
    return this;
  }
  setValue(value) {
    this.value = value;
    return this;
  }
  getValue() {
    return this.value;
  }
  onChange(handler) {
    this.change = (value) => {
      this.value = value;
      return handler(value);
    };
    return this;
  }
  addOption(value, text) {
    this.options[value] = text;
    return this;
  }
  setButtonText(text) {
    this.text = text;
    return this;
  }
  setCta() {
    return this;
  }
  setWarning() {
    return this;
  }
  setDisabled(value) {
    this.disabled = value;
    return this;
  }
  onClick(handler) {
    this.click = handler;
    return this;
  }
}

class FakeSetting {
  constructor(container) {
    this.controls = [];
    container.children.push(this);
  }
  setName(name) {
    this.name = name;
    return this;
  }
  setDesc(desc) {
    this.desc = desc;
    return this;
  }
  add(kind, build) {
    const control = new FakeControl(kind);
    this.controls.push(control);
    build(control);
    return this;
  }
  addText(build) {
    return this.add('text', build);
  }
  addButton(build) {
    return this.add('button', build);
  }
  addToggle(build) {
    return this.add('toggle', build);
  }
  addDropdown(build) {
    return this.add('dropdown', build);
  }
}

const fakeObsidian = {
  Plugin: class {
    constructor(app, manifest) {
      this.app = app;
      this.manifest = manifest;
      this.cleanups = [];
      this.commands = [];
    }
    async loadData() {
      return this.app.saved ? JSON.parse(this.app.saved) : null;
    }
    async saveData(data) {
      assert.ok(!this.app.savingNow, 'two saves at the same time');
      this.app.savingNow = true;
      this.app.saved = JSON.stringify(data);
      this.app.saves++;
      await new Promise(setImmediate);
      this.app.savingNow = false;
    }
    addRibbonIcon(icon, title, callback) {
      this.ribbon = callback;
    }
    addCommand(command) {
      this.commands.push(command);
    }
    addSettingTab() {}
    addStatusBarItem() {
      throw new Error('there is no status bar on an iPad');
    }
    register(cleanup) {
      this.cleanups.push(cleanup);
    }
    registerDomEvent(target, name, handler) {
      assert.equal(target, doc);
      assert.equal(name, 'visibilitychange');
      doc.handlers.add(handler);
      this.cleanups.push(() => doc.handlers.delete(handler));
    }
    unload() {
      this.onunload();
      for (const cleanup of this.cleanups) cleanup();
    }
  },
  PluginSettingTab: class {
    constructor(app) {
      this.app = app;
      this.containerEl = new FakeElement();
    }
    hide() {}
  },
  Setting: FakeSetting,
  Notice: class {
    constructor(message, duration) {
      this.message = message;
      this.duration = duration;
      this.all = [message];
      this.hidden = false;
      notices.push(this);
    }
    setMessage(message) {
      this.message = message;
      this.all.push(message);
      return this;
    }
    hide() {
      this.hidden = true;
    }
  },
  Modal: class {
    constructor(app) {
      this.app = app;
      this.titleEl = new FakeElement();
      this.contentEl = new FakeElement();
    }
    open() {
      modals.push(this);
      this.onOpen();
    }
    close() {
      this.onClose();
    }
  },
  requestUrl: (options) => server.request(options),
  // The same steps as in Obsidian 1.16
  normalizePath: (p) => (p.replace(/([\\/])+/g, '/').replace(/(^\/+|\/+$)/g, '') || '/').replace(/\u00A0|\u202F/g, ' ').normalize('NFC'),
};

const realLoad = Module._load;
Module._load = function (name, ...rest) {
  return name === 'obsidian' ? fakeObsidian : realLoad.call(this, name, ...rest);
};
const NasNotes = require('../plugin/main.js');
const manifest = require(path.join(__dirname, '../plugin/manifest.json'));

// ---------- fake files ----------

/** Files in memory. Finds NFC and NFD names alike, as iOS does. */
class FakeAdapter {
  constructor({ capitalsMatter = true } = {}) {
    this.items = new Map();
    this.capitalsMatter = capitalsMatter;
    this.log = [];
    this.clock = 1750000000000;
    this.broken = null;
  }
  key(p) {
    const key = p.normalize('NFC');
    return this.capitalsMatter ? key : key.toLowerCase();
  }
  find(p) {
    return this.items.get(this.key(p));
  }
  parent(p) {
    return p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '';
  }
  /** What the user does on the iPad. */
  put(p, text, mtime) {
    const parts = p.split('/');
    for (let i = 1; i < parts.length; i++) {
      const folder = parts.slice(0, i).join('/');
      if (!this.find(folder)) this.items.set(this.key(folder), { name: folder, type: 'folder', ctime: 1, mtime: 1 });
    }
    this.clock += 5000;
    this.items.set(this.key(p), { name: p, type: 'file', data: Buffer.from(text), ctime: this.clock, mtime: mtime || this.clock });
  }
  text(p) {
    const item = this.find(p);
    return item && item.type === 'file' ? item.data.toString() : undefined;
  }
  names(type = 'file') {
    return [...this.items.values()].filter((item) => item.type === type).map((item) => item.name).sort();
  }
  async stat(p) {
    const item = this.find(p);
    if (!item) return null;
    return { type: item.type, ctime: item.ctime, mtime: item.mtime, size: item.data ? item.data.length : 0 };
  }
  async exists(p, sensitive) {
    const item = this.find(p);
    if (!item) return false;
    return !sensitive || item.name.split('/').pop().normalize('NFC') === p.split('/').pop().normalize('NFC');
  }
  async readBinary(p) {
    const { data } = this.find(p);
    return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
  }
  async writeBinary(p, data, options = {}) {
    assert.ok(data instanceof ArrayBuffer, 'writeBinary needs an ArrayBuffer');
    if (this.broken && this.broken(p)) throw new Error('disk problem');
    const folder = this.parent(p);
    if (folder && (!this.find(folder) || this.find(folder).type !== 'folder')) throw new Error('no folder ' + folder);
    const old = this.find(p);
    if (old && old.type === 'folder') throw new Error('is a folder');
    this.log.push('write ' + p);
    this.clock += 5000;
    this.items.set(this.key(p), { name: old ? old.name : p, type: 'file', data: Buffer.from(data.slice(0)), ctime: old ? old.ctime : this.clock, mtime: options.mtime || this.clock });
    if (this.afterWrite) await this.afterWrite(p);
  }
  async mkdir(p) {
    if (this.find(p)) throw new Error('Directory exists');
    const folder = this.parent(p);
    if (folder && !this.find(folder)) throw new Error('no folder ' + folder);
    this.items.set(this.key(p), { name: p, type: 'folder', ctime: 1, mtime: 1 });
  }
  async remove(p) {
    if (!this.find(p) || this.find(p).type !== 'file') throw new Error('no file ' + p);
    this.log.push('remove ' + p);
    this.items.delete(this.key(p));
  }
  async copy(from, to) {
    const item = this.find(from);
    if (!item || item.type !== 'file' || this.find(to)) throw new Error('copy problem');
    this.log.push(`copy ${from} > ${to}`);
    this.clock += 5000;
    this.items.set(this.key(to), Object.assign({}, item, { name: to, ctime: this.clock, mtime: this.clock }));
  }
  async rename(from, to) {
    const item = this.find(from);
    if (!item || (this.find(to) && this.key(from) !== this.key(to))) throw new Error('rename problem');
    this.log.push(`rename ${from} > ${to}`);
    this.items.delete(this.key(from));
    this.items.set(this.key(to), Object.assign(item, { name: to }));
  }
  async list(p) {
    const inside = [...this.items.values()].filter((item) => this.key(this.parent(item.name)) === this.key(p));
    return {
      files: inside.filter((item) => item.type === 'file').map((item) => item.name),
      folders: inside.filter((item) => item.type === 'folder').map((item) => item.name),
    };
  }
  /** On a computer it fails without `recursive`, on iOS it always removes everything. */
  async rmdir(p, recursive) {
    if (!recursive) throw new Error('Path is a directory');
    this.log.push('rmdir ' + p);
    for (const key of [...this.items.keys()]) if (key === this.key(p) || key.startsWith(this.key(p) + '/')) this.items.delete(key);
  }
}

// ---------- the pack ----------

const DAY = new Date(2026, 11, 24, 15, 20, 0).getTime();

/** Writes a ZIP without compression, exactly like the packer. files: [name, content, options] */
function makePack(files, { made = '2026-12-24T15:20:00Z', comment, endFiles } = {}) {
  const parts = [];
  const list = [];
  let offset = 0;
  for (const [name, content, options = {}] of files) {
    const data = Buffer.from(content);
    const nameBytes = Buffer.from(name);
    const crc = options.crc === undefined ? zlib.crc32(data) : options.crc;
    const when = new Date(options.mtime || DAY);
    const time = (when.getHours() << 11) | (when.getMinutes() << 5) | (when.getSeconds() >> 1);
    const date = ((when.getFullYear() - 1980) << 9) | ((when.getMonth() + 1) << 5) | when.getDate();
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(options.method || 0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x800, 8);
    central.writeUInt16LE(options.method || 0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(options.size === undefined ? data.length : options.size, 20);
    central.writeUInt32LE(options.size === undefined ? data.length : options.size, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    parts.push(local, nameBytes, data);
    list.push(central, nameBytes);
    offset += 30 + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(list);
  const text = Buffer.from(comment === undefined ? JSON.stringify({ format: 1, made, files: files.length }) : comment);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(endFiles === undefined ? files.length : endFiles, 8);
  end.writeUInt16LE(endFiles === undefined ? files.length : endFiles, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(text.length, 20);
  return Buffer.concat([...parts, directory, end, text]);
}

/** n small notes: folder/note 0.md and so on. */
function manyNotes(n, folder = 'many') {
  return Array.from({ length: n }, (_, i) => [`${folder}/note ${i}.md`, `text ${i} of ${folder}`]);
}

// ---------- a fake Jellyfin ----------

class FakeServer {
  constructor(files) {
    this.base = 'https://nas.test/jellyfin';
    this.id = 'book1';
    this.token = 'token-1';
    this.clock = Date.UTC(2026, 11, 24, 14, 0, 0);
    this.requests = [];
    this.busy = 0;
    this.headerCase = (name) => name;
    this.ranges = true;
    this.setFiles(files);
  }
  setFiles(files, options) {
    this.setPack(makePack(files, options));
  }
  setPack(pack) {
    this.pack = pack;
    this.clock += 60000;
    this.modified = new Date(this.clock).toUTCString();
  }
  answer(status, body = '', headers = {}) {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    const named = {};
    for (const [name, value] of Object.entries(headers)) named[this.headerCase(name)] = value;
    return {
      status,
      headers: named,
      arrayBuffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      get text() {
        return bytes.toString();
      },
      get json() {
        return JSON.parse(bytes.toString());
      },
    };
  }
  /** The web page that Jellyfin gives for a wrong path, or while it is starting. */
  page(status) {
    return this.answer(status, '<!DOCTYPE html><html>Jellyfin</html>', { 'Content-Type': 'text/html; charset=utf-8', 'Last-Modified': this.modified });
  }
  /** Ranges that were asked for, without the first byte and the list at the end. */
  data() {
    return this.requests.filter((r) => r.range && r.range[1] > 0 && r.range[1] < this.listStart());
  }
  listStart() {
    return this.pack.readUInt32LE(this.pack.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6])) + 16);
  }
  async request(options) {
    assert.equal(options.throw, false, 'throw: false is needed');
    this.busy++;
    assert.equal(this.busy, 1, 'more than one request at the same time');
    try {
      await new Promise(setImmediate);
      const headers = options.headers;
      const range = /^bytes=(\d+)-(\d+)$/.exec(headers.Range || '');
      const entry = { url: options.url, method: options.method, headers, range: range && [Number(range[1]), Number(range[2])] };
      this.requests.push(entry);
      if (this.hook) {
        const early = await this.hook(entry, this.requests.length);
        if (early) return early;
      }
      return this.reply(options, entry);
    } finally {
      this.busy--;
    }
  }
  reply(options, entry) {
    const { url, headers } = options;
    assert.ok(!/token/i.test(url), 'no token in a URL');
    assert.match(headers.Authorization, /^MediaBrowser Client="NAS Notes", Device="Obsidian", DeviceId="[0-9a-f]{32}", Version="1\.0\.0"/);
    assert.ok(!url.includes('/Download'), 'Download fills the activity log');
    if (this.starting) return this.page(503);
    if (!url.startsWith(this.base)) return this.page(200);
    const where = url.slice(this.base.length);
    if (where === '/Users/AuthenticateByName') {
      assert.equal(options.method, 'POST');
      assert.equal(options.contentType, 'application/json');
      const { Username, Pw } = JSON.parse(options.body);
      if (Username === 'nobody') return this.answer(400);
      if (Username === 'off') return this.answer(403);
      if (Username !== 'reader' || Pw !== 'test-password') return this.answer(401);
      return this.answer(200, { AccessToken: this.token, User: { Id: 'user1', Name: 'reader' } });
    }
    assert.equal(options.method, 'GET');
    assert.equal(headers['Cache-Control'], 'no-cache');
    if (!headers.Authorization.endsWith(`, Token="${this.token}"`)) return this.answer(401);
    if (where.startsWith('/Items?')) {
      const query = new URL(url).searchParams;
      assert.equal(query.get('userId'), 'user1');
      assert.equal(query.get('includeItemTypes'), 'Book');
      const Items = [{ Id: 'other', Name: 'A novel', Type: 'Book' }];
      if (this.id) Items.push({ Id: this.id, Name: 'Obsidian Notes', Type: 'Book' });
      return this.answer(200, { Items, TotalRecordCount: Items.length });
    }
    if (where !== `/Items/${this.id}/File`) return this.answer(404);
    if (this.noAccess) return this.answer(403);
    const about = { 'Last-Modified': this.modified, 'Accept-Ranges': 'bytes' };
    if (!this.ranges) return this.answer(200, this.pack, about);
    const [from, to] = entry.range;
    if (from >= this.pack.length) return this.answer(416);
    const last = Math.min(to, this.pack.length - 1);
    return this.answer(206, this.pack.subarray(from, last + 1), Object.assign(about, { 'Content-Range': `bytes ${from}-${last}/${this.pack.length}` }));
  }
}

// ---------- start a test ----------

function makeApp(adapter) {
  const secrets = new Map();
  const local = new Map();
  return {
    local,
    loadLocalStorage: (key) => (local.has(key) ? local.get(key) : null),
    saveLocalStorage: (key, value) => local.set(key, value),
    saved: null,
    saves: 0,
    secrets,
    vault: { adapter, configDir: '.obsidian' },
    workspace: { onLayoutReady: () => {} },
    secretStorage: {
      setSecret: (id, value) => {
        assert.match(id, /^[a-z0-9-]+$/);
        secrets.set(id, value);
      },
      getSecret: (id) => (secrets.has(id) ? secrets.get(id) : null),
    },
  };
}

const started = [];

/** A new plugin object, as after a restart of Obsidian. */
async function start(app) {
  const plugin = new NasNotes(app, manifest);
  await plugin.onload();
  plugin.second = 2; // a "second" of waiting is 2 ms in the tests
  started.push(plugin);
  return plugin;
}

async function setup(files, options = {}) {
  server = new FakeServer(files);
  const adapter = new FakeAdapter(options);
  const app = makeApp(adapter);
  const plugin = await start(app);
  if (options.login !== false) await plugin.login('nas.test/jellyfin/', 'reader', 'test-password');
  server.requests = [];
  notices.length = 0;
  modals.length = 0;
  return { app, adapter, plugin };
}

function pick(result) {
  const { state, added, changed, removed, kept } = result;
  return { state, added, changed, removed, kept };
}

function is(state, added = 0, changed = 0, removed = 0, kept = 0) {
  return { state, added, changed, removed, kept };
}

const auto = { manual: false };
const manual = { manual: true };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const realError = console.error;

test.beforeEach(() => {
  console.error = () => {};
  doc.visibilityState = 'visible';
});

test.afterEach(() => {
  console.error = realError;
  for (const plugin of started.splice(0)) plugin.unload();
  assert.equal(doc.handlers.size, 0);
});

const THREE = [
  ['a.md', 'note a'],
  ['folder/b.md', 'note b'],
  ['folder/deep/c.png', 'picture c'],
];

// ---------- login ----------

test('login ok: the token goes to the secret storage, the password nowhere', async () => {
  const { app, plugin } = await setup(THREE);
  assert.equal(plugin.data.address, 'https://nas.test/jellyfin');
  assert.equal(app.secrets.get('nas-notes-token'), 'token-1');
  assert.ok(plugin.isLoggedIn());
  assert.ok(!app.saved.includes('test-password'));
  assert.ok(!app.saved.includes('token-1'));
});

test('wrong login gives a clear message and keeps nothing', async () => {
  const { app, plugin } = await setup(THREE, { login: false });
  await assert.rejects(plugin.login('https://nas.test/jellyfin', 'reader', 'wrong'), /user name or the password is wrong/);
  await assert.rejects(plugin.login('https://nas.test/other', 'reader', 'test-password'), /not the address of a Jellyfin server/);
  await assert.rejects(plugin.login('https://nas.test/jellyfin', 'nobody', 'x'), /did not accept this user name/);
  await assert.rejects(plugin.login('https://nas.test/jellyfin', 'off', 'x'), /switched off/);
  server.starting = true;
  await assert.rejects(plugin.login('https://nas.test/jellyfin', 'reader', 'test-password'), /still starting/);
  server.starting = false;
  await assert.rejects(plugin.login('', 'reader', 'x'), /address/);
  await assert.rejects(plugin.login('ftp://nas.test', 'reader', 'x'), /https/);
  await assert.rejects(plugin.login('https://nas.test/jellyfin', ' ', 'x'), /user name/);
  server.hook = () => {
    throw new Error('net::ERR');
  };
  await assert.rejects(plugin.login('nas.test/jellyfin', 'reader', 'x'), /did not answer.*http:\/\//);
  assert.equal(app.secrets.size, 0);
  assert.ok(!plugin.isLoggedIn());
});

test('the address is cleaned up', async () => {
  const { plugin } = await setup(THREE, { login: false });
  for (const typed of ['nas.test/jellyfin', ' https://nas.test/jellyfin// ', 'HTTPS://NAS.test/jellyfin/web/index.html#/home', 'https://nas.test/jellyfin/web/#/home', 'https://nas.test/jellyfin?x=1']) {
    await plugin.login(typed, 'reader', 'test-password');
    assert.equal(plugin.data.address, 'https://nas.test/jellyfin', typed);
  }
  server.base = 'http://localhost:8096';
  await plugin.login('http://localhost:8096/', 'reader', 'test-password');
  assert.equal(plugin.data.address, 'http://localhost:8096');
});

test('without a login: state login, no request; logout forgets the token', async () => {
  const { app, plugin } = await setup(THREE);
  await plugin.logout();
  assert.equal(app.secrets.get('nas-notes-token'), '');
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('login'));
  assert.equal(notices.length, 0);
  assert.deepEqual(pick(await plugin.getNotes(manual)), is('login'));
  assert.equal(server.requests.length, 0);
});

// ---------- normal runs ----------

test('first run writes everything, with the dates of the pack', async () => {
  const { adapter, plugin } = await setup([['a.md', 'note a', { mtime: DAY - 86400000 }], ...THREE.slice(1)]);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 3));
  assert.deepEqual(adapter.names(), ['a.md', 'folder/b.md', 'folder/deep/c.png']);
  assert.equal(adapter.text('folder/b.md'), 'note b');
  assert.equal((await adapter.stat('a.md')).mtime, DAY - 86400000);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].message, '3 notes updated');
  assert.equal(server.data().length, 1, 'neighbours come together');
  assert.equal(plugin.data.made, '2026-12-24T15:20:00Z');
});

test('nothing changed: an automatic run asks for one byte and is quiet', async () => {
  const { app, plugin } = await setup(THREE);
  await plugin.getNotes(auto);
  server.requests = [];
  notices.length = 0;
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('same'));
  assert.deepEqual(server.requests.map((r) => r.range), [[0, 0]]);
  assert.equal(notices.length, 0);

  const later = await start(app); // also after a restart
  assert.deepEqual(pick(await later.getNotes(auto)), is('same'));
  assert.deepEqual(pick(await later.getNotes(manual)), is('same'));
  assert.equal(server.data().length, 0);
  assert.equal(notices.at(-1).message, 'Your notes are up to date.');
});

test('one changed, one new, one removed, and empty folders go away', async () => {
  const { adapter, plugin } = await setup([...THREE, ['old/deep/x.md', 'x']]);
  await plugin.getNotes(auto);
  server.requests = [];
  server.setFiles([['a.md', 'note a, longer now'], THREE[1], ['folder/new.md', 'new'], THREE[2]]);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 1, 1, 1));
  assert.equal(adapter.text('a.md'), 'note a, longer now');
  assert.equal(adapter.text('folder/new.md'), 'new');
  assert.deepEqual(adapter.names('folder'), ['folder', 'folder/deep']);
  assert.equal(server.data().length, 2, 'the files between them are not asked for');
  assert.equal(notices.at(-1).message, '2 notes updated, 1 note removed');
});

test('a note that is gone from the iPad comes back with a manual run', async () => {
  const { adapter, plugin } = await setup(THREE);
  await plugin.getNotes(auto);
  await adapter.remove('a.md');
  assert.deepEqual(pick(await plugin.getNotes(manual)), is('updated', 1));
  assert.equal(adapter.text('a.md'), 'note a');
});

// ---------- files of the user ----------

const today = new Date();
const day = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
const own = (name, end = '.md') => `Edited on this device/${name} (${day})${end}`;

test('a note edited on the iPad moves to a folder that you can see before it is replaced', async () => {
  const { adapter, plugin } = await setup(THREE);
  await plugin.getNotes(auto);
  adapter.put('a.md', 'my own words');
  adapter.log = [];
  assert.deepEqual(pick(await plugin.getNotes(manual)), is('same'), 'it stays as long as the laptop has no new version');
  assert.equal(adapter.text('a.md'), 'my own words');

  server.setFiles([['a.md', 'from the laptop'], ...THREE.slice(1)]);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 0, 1, 0, 1));
  assert.deepEqual(adapter.log, [`copy a.md > ${own('a')}`, 'write a.md']);
  assert.equal(adapter.text('a.md'), 'from the laptop');
  assert.equal(adapter.text(own('a')), 'my own words');

  adapter.put('a.md', 'my second words');
  server.setFiles([['a.md', 'again from the laptop'], ...THREE.slice(1)]);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 0, 1, 0, 1));
  assert.equal(adapter.text(own('a')), 'my own words', 'the first one stays');
  assert.equal(adapter.text(`Edited on this device/a (${day} 2).md`), 'my second words');
});

test('an edited note that is gone from the pack is kept, another date alone is no edit', async () => {
  const { adapter, plugin } = await setup([...THREE, ['x.md', 'x'], ['y.md', 'y']]);
  await plugin.getNotes(auto);
  adapter.put('x.md', 'edited');
  adapter.put('y.md', 'y', 12345000);
  server.setFiles(THREE);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 0, 0, 2, 1));
  assert.deepEqual(adapter.names(), [own('x'), 'a.md', 'folder/b.md', 'folder/deep/c.png']);
});

test('unknown files: same content is taken over, other content is kept, the rest is never touched', async () => {
  const { adapter, plugin } = await setup(THREE);
  adapter.put('a.md', 'note a');
  adapter.put('folder/b.md', 'something else');
  adapter.put('mine.md', 'mine');
  adapter.put('folder/mine too.md', 'mine too');
  adapter.put('.obsidian/app.json', '{}');
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 1, 1, 0, 1));
  assert.ok(!adapter.log.includes('write a.md'));
  assert.equal(adapter.text(own('b')), 'something else');

  server.setFiles([['z.md', 'z']]);
  adapter.log = [];
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 1, 0, 3));
  assert.deepEqual(adapter.names(), ['.obsidian/app.json', own('b'), 'folder/mine too.md', 'mine.md', 'z.md']);
  assert.equal(adapter.text('mine.md'), 'mine');
});

test('the user always hears where their own version went, also when the run stops', async () => {
  const big = Buffer.alloc(3 * 1024 * 1024, 'p');
  const { adapter, plugin } = await setup([['a.md', big], ['b.md', big], ['c.md', big]]);
  await plugin.getNotes(auto);
  adapter.put('a.md', 'my own words');
  server.setFiles([['a.md', Buffer.concat([big, Buffer.from('1')])], ['b.md', Buffer.concat([big, Buffer.from('2')])], ['c.md', big]]);
  notices.length = 0;
  const before = server.data().length;
  server.hook = (entry) => {
    if (server.data().length > before + 1 && server.data().includes(entry)) throw new Error('net::ERR');
  };
  const result = await plugin.getNotes(auto);
  assert.deepEqual(pick(result), is('offline', 0, 1, 0, 1));
  assert.match(result.message, /Your own version of 1 note is now in the folder "Edited on this device"\.$/);
  assert.ok(notices.some((n) => /Edited on this device/.test(n.message)));
  assert.equal(adapter.text(own('a')), 'my own words');
  server.hook = null;

  // The same with a small run, where a NAS that goes off is normally no news.
  const small = await setup(THREE);
  await small.plugin.getNotes(auto);
  small.adapter.put('a.md', 'my own words');
  server.setFiles([['a.md', 'new a'], THREE[1], ['folder/deep/c.png', 'new c']]);
  notices.length = 0;
  const start = server.data().length;
  server.hook = (entry) => {
    if (server.data().length > start + 1 && server.data().includes(entry)) throw new Error('net::ERR');
  };
  assert.deepEqual(pick(await small.plugin.getNotes(auto)), is('offline', 0, 1, 0, 1));
  assert.ok(notices.some((n) => /Edited on this device/.test(n.message)));
  server.hook = null;

  const two = await setup([...manyNotes(30), ['mine.md', 'x']]);
  await two.plugin.getNotes(auto);
  two.adapter.put('mine.md', 'my own words');
  server.setFiles([['mine.md', 'laptop']]);
  notices.length = 0;
  const blocked = await two.plugin.getNotes(auto);
  assert.deepEqual(pick(blocked), is('blocked', 0, 1, 0, 1));
  assert.ok(notices.some((n) => /Nothing was removed.*Edited on this device/.test(n.message)));
});

test('an own version that cannot be copied is never overwritten or removed', async () => {
  const { adapter, plugin } = await setup([...THREE, ['x.md', 'x']]);
  await plugin.getNotes(auto);
  adapter.put('a.md', 'my own words');
  adapter.put('x.md', 'also mine');
  server.setFiles([['a.md', 'from the laptop'], ...THREE.slice(1)]);
  adapter.copy = async () => {
    throw new Error('disk full');
  };
  assert.equal((await plugin.getNotes(auto)).state, 'error');
  assert.equal(adapter.text('a.md'), 'my own words');
  assert.equal(adapter.text('x.md'), 'also mine');
  adapter.copy = async () => {}; // says yes, does nothing
  assert.equal((await plugin.getNotes(auto)).state, 'error');
  assert.equal(adapter.text('a.md'), 'my own words');
  assert.equal(adapter.text('x.md'), 'also mine');
});

test('iOS closes the app while writing: our own files are not taken for edits', async () => {
  const big = Buffer.alloc(6 * 1024 * 1024, 'abc');
  const { app, adapter, plugin } = await setup([['a.md', 'one'], ['b.md', 'two'], ['big.pdf', big]]);
  // Everything is written, but the last save never came. big.pdf is only half there.
  const states = [];
  server.hook = () => {};
  adapter.afterWrite = async () => states.push(app.saved);
  await plugin.getNotes(auto);
  adapter.afterWrite = null;
  adapter.put('big.pdf', big.subarray(0, 2 * 1024 * 1024));
  app.saved = states[1];
  assert.deepEqual(Object.keys(JSON.parse(app.saved).pending), ['a.md', 'b.md']);
  const state = JSON.parse(app.saved);
  state.pending['big.pdf'] = { crc: zlib.crc32(big), size: big.length };
  app.saved = JSON.stringify(state);

  server.setFiles([['a.md', 'one, but newer'], ['big.pdf', big]]); // b.md is gone
  const later = await start(app);
  assert.deepEqual(pick(await later.getNotes(auto)), is('updated', 0, 2, 1, 0));
  assert.deepEqual(adapter.names(), ['a.md', 'big.pdf'], 'nothing in "Edited on this device"');
  assert.equal(adapter.find('big.pdf').data.length, big.length);
  assert.deepEqual(JSON.parse(app.saved).pending, {});
});

test('a half file that the user changed after that is still kept', async () => {
  const big = Buffer.alloc(6 * 1024 * 1024, 'abc');
  const { app, adapter } = await setup([['big.pdf', big]]);
  adapter.put('big.pdf', 'something of mine');
  app.saved = JSON.stringify(Object.assign(JSON.parse(app.saved), { pending: { 'big.pdf': { crc: zlib.crc32(big), size: big.length } } }));
  assert.deepEqual(pick(await (await start(app)).getNotes(auto)), is('updated', 0, 1, 0, 1));
  assert.equal(adapter.text(own('big', '.pdf')), 'something of mine');
});

test('lost settings with a saved login: the user hears it', async () => {
  const { app } = await setup(THREE);
  app.saved = null;
  assert.equal((await (await start(app)).getNotes(auto)).state, 'login');
  assert.ok(notices.some((n) => /Log in first/.test(n.message)));
});

test('the device id is not in data.json, and stays the same after a restart', async () => {
  const { app, plugin } = await setup(THREE);
  await plugin.getNotes(auto);
  assert.match(plugin.deviceId, /^[0-9a-f]{32}$/);
  assert.ok(!app.saved.includes(plugin.deviceId));
  assert.equal((await start(app)).deviceId, plugin.deviceId);
});

test('a lost data.json costs nothing: the same notes are taken over again', async () => {
  const { app, adapter, plugin } = await setup(THREE);
  await plugin.getNotes(auto);
  app.saved = null;
  adapter.log = [];
  const later = await start(app);
  await later.login('https://nas.test/jellyfin', 'reader', 'test-password');
  assert.deepEqual(pick(await later.getNotes(auto)), is('same'));
  assert.deepEqual(adapter.log, []);
});

test('other capitals in a name never remove the note', async () => {
  for (const capitalsMatter of [true, false]) {
    const { adapter, plugin } = await setup([['Folder/Note.md', 'text'], ['Plan.md', 'plan'], ['z.md', 'z']], { capitalsMatter });
    await plugin.getNotes(auto);
    server.setFiles([['folder/Note.md', 'text'], ['plan.md', 'plan'], ['z.md', 'z']]);
    assert.equal((await plugin.getNotes(auto)).removed, 0);
    assert.equal(adapter.text('folder/Note.md'), 'text');
    assert.equal(adapter.text('plan.md'), 'plan');
    assert.equal(adapter.names().length, 3);
    assert.ok(adapter.names().includes('plan.md'));
    server.setFiles([['z.md', 'z']]);
    assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 0, 0, 2));
    assert.deepEqual(adapter.names(), ['z.md']);
  }
});

// ---------- interruptions ----------

const bigText = (letter, mb) => Buffer.alloc(mb * 1024 * 1024, letter);
const BIG = [['one.md', '1'], ['two.md', '2'], ['x.pdf', bigText('x', 2.5)], ['y.pdf', bigText('y', 2.5)], ['z.pdf', bigText('z', 2.5)]];

test('interrupted halfway: the next run goes on where it stopped', async () => {
  const { app, adapter, plugin } = await setup(BIG);
  server.hook = (entry) => {
    if (server.data().length >= 2 && server.data().includes(entry)) throw new Error('net::ERR');
  };
  const first = await plugin.getNotes(auto);
  assert.deepEqual(pick(first), is('offline', 3));
  assert.match(first.message, /3 notes came in/);
  assert.deepEqual(adapter.names(), ['one.md', 'two.md', 'x.pdf']);

  server.hook = null;
  server.requests = [];
  const later = await start(app);
  assert.deepEqual(pick(await later.getNotes(auto)), is('updated', 2));
  assert.equal(server.data().length, 2);
  assert.equal(adapter.names().length, 5);
  assert.deepEqual(pick(await later.getNotes(auto)), is('same'));
});

test('iOS closes the app without a word: what came in is saved after every range', async () => {
  const { app, plugin } = await setup(BIG);
  const saved = [];
  server.hook = (entry) => {
    if (server.data().includes(entry)) saved.push(Object.keys(JSON.parse(app.saved).files).length);
  };
  await plugin.getNotes(auto);
  assert.deepEqual(saved, [0, 3, 4]);
});

test('one lost request in the middle is tried again', async () => {
  const { plugin } = await setup(BIG);
  let failed = false;
  server.hook = (entry) => {
    if (failed || !server.data().includes(entry)) return;
    failed = true;
    throw new Error('net::ERR');
  };
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 5));
  assert.ok(failed);
});

test('the app goes to the background during a request: goes on after waking up', async () => {
  const { plugin } = await setup(THREE);
  let cut = 0;
  server.hook = async () => {
    if (cut++ > 0) return;
    setVisible(false);
    setTimeout(() => setVisible(true), 20);
    throw new Error('The network connection was lost.');
  };
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 3));
});

test('a request that never ends gives offline', async () => {
  const { plugin } = await setup(THREE);
  const real = server.request;
  server.request = () => new Promise(() => {});
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('offline'));
  server.request = real;
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 3));
});

test('pack replaced during a run: starts again and ends with the new pack', async () => {
  const { adapter, plugin } = await setup(BIG);
  let replaced = false;
  server.hook = (entry) => {
    if (replaced || server.data().length !== 2 || !server.data().includes(entry)) return;
    replaced = true;
    server.setFiles([['one.md', '1 new'], ...BIG.slice(1)]);
  };
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 5));
  assert.ok(replaced);
  assert.equal(adapter.text('one.md'), '1 new');
  assert.equal(adapter.names().length, 5);
});

test('a pack that keeps changing stops after 3 new starts', async () => {
  const { adapter, plugin } = await setup(THREE);
  server.hook = (entry) => {
    if (entry.range && entry.range[1] > 0) server.setPack(server.pack);
  };
  const result = await plugin.getNotes(manual);
  assert.equal(result.state, 'error');
  assert.match(result.message, /keeps changing/);
  assert.equal(server.requests.filter((r) => r.range && r.range[1] === 0).length, 4);
  assert.deepEqual(adapter.names(), []);
});

test('two runs at the same time: the second is busy', async () => {
  const { plugin } = await setup(THREE);
  const first = plugin.getNotes(auto);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('busy'));
  assert.equal(notices.length, 0);
  assert.deepEqual(pick(await plugin.getNotes(manual)), is('busy'));
  assert.deepEqual(pick(await first), is('updated', 3));
});

test('unload during a request and during writing stops cleanly', async () => {
  const { app, adapter, plugin } = await setup(THREE);
  server.hook = (entry) => {
    if (server.data().includes(entry)) plugin.unload();
  };
  const result = await plugin.getNotes(manual);
  assert.equal(result.state, 'error');
  assert.deepEqual(adapter.names(), []);
  assert.ok(notices.every((n) => n.hidden), 'no notice stays');
  assert.equal((await plugin.getNotes(auto)).state, 'error');

  server.hook = null;
  const second = await start(app);
  let saves;
  adapter.afterWrite = () => {
    second.unload();
    saves = app.saves;
  };
  await second.getNotes(auto);
  assert.deepEqual(adapter.names(), ['a.md']);
  await sleep(20);
  assert.equal(app.saves, saves, 'nothing is saved after unloading');

  adapter.afterWrite = null;
  const third = await start(app);
  assert.deepEqual(pick(await third.getNotes(auto)), is('updated', 2));
  assert.equal(adapter.names().length, 3);
});

// ---------- problems of the server ----------

test('a server that ignores Range sends the pack once', async () => {
  const { adapter, plugin } = await setup(BIG);
  server.ranges = false;
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 5));
  assert.equal(adapter.find('y.pdf').data.length, 2.5 * 1024 * 1024);
  assert.equal(server.requests.length, 2, 'the list of books and one download');
});

test('a server that stops doing Range halfway', async () => {
  const { plugin } = await setup(BIG);
  server.hook = (entry) => {
    if (server.data().includes(entry)) server.ranges = false;
  };
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 5));
});

test('401: login has ended, told once, and fine again after a new login', async () => {
  const { app, plugin } = await setup(THREE);
  await plugin.getNotes(auto);
  notices.length = 0;
  server.token = 'token-2';
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('login'));
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('login'));
  assert.equal(notices.length, 1);
  assert.match(notices[0].message, /Log in again/);
  await plugin.login('https://nas.test/jellyfin', 'reader', 'test-password');
  assert.equal(app.secrets.get('nas-notes-token'), 'token-2');
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('same'));
});

test('403: forbidden', async () => {
  const { plugin } = await setup(THREE);
  server.noAccess = true;
  const result = await plugin.getNotes(manual);
  assert.deepEqual(pick(result), is('forbidden'));
  assert.match(result.message, /may not read/);
});

test('404 with a new id: looks again; no book at all: missing', async () => {
  const { app, plugin } = await setup(THREE);
  await plugin.getNotes(auto);
  server.id = 'book2';
  server.setFiles([...THREE, ['d.md', 'd']]);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 1));
  await sleep(5);
  assert.equal(JSON.parse(app.saved).bookId, 'book2');
  server.id = '';
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('missing'));
  server.id = 'book3';
  await plugin.setBookName('Other name');
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('missing'));
});

test('404 in the middle of a run: finds the new id and goes on', async () => {
  const { plugin } = await setup(BIG);
  server.hook = (entry) => {
    if (server.data().length === 2 && server.data().includes(entry)) server.id = 'book2';
  };
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 5));
});

test('NAS off: quiet when automatic, an answer when manual', async () => {
  const { plugin } = await setup(THREE);
  server.hook = () => {
    throw new Error('net::ERR_CONNECTION_TIMED_OUT');
  };
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('offline'));
  assert.equal(notices.length, 0);
  assert.deepEqual(pick(await plugin.getNotes(manual)), is('offline'));
  assert.match(notices.at(-1).message, /did not answer/);
  assert.ok(notices.slice(0, -1).every((n) => n.hidden));
  server.hook = () => server.answer(502);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('offline'));
  server.hook = () => server.answer(500);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('error'));
  server.hook = () => server.answer(200, '<html>login page</html>');
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('error'));
});

test('a web page is never taken for a list of books or a file', async () => {
  const { adapter, plugin } = await setup(THREE);
  await plugin.getNotes(auto);
  const names = adapter.names();
  server.setFiles([['a.md', 'new a']]);
  server.starting = true;
  const starting = await plugin.getNotes(manual);
  assert.deepEqual(pick(starting), is('offline'));
  assert.match(starting.message, /still starting/);
  server.starting = false;
  for (const part of ['/Items?', '/File']) {
    plugin.data.bookId = '';
    server.hook = (entry) => (entry.url.includes(part) ? server.page(200) : undefined);
    const result = await plugin.getNotes(manual);
    assert.deepEqual(pick(result), is('error'), part);
    assert.match(result.message, /not the address of a Jellyfin server/, part);
  }
  server.hook = (entry) => (server.data().includes(entry) ? server.page(200) : undefined);
  assert.equal((await plugin.getNotes(auto)).state, 'error');
  assert.deepEqual(adapter.names(), names);
  assert.equal(adapter.text('a.md'), 'note a');
  server.hook = null;
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 0, 1, 2));
});

test('response headers in other case, also as a list', async () => {
  for (const headerCase of [(n) => n.toLowerCase(), (n) => n.toUpperCase()]) {
    const { plugin } = await setup(THREE);
    server.headerCase = headerCase;
    assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 3));
    assert.deepEqual(pick(await plugin.getNotes(auto)), is('same'));
  }
  const { plugin } = await setup(THREE);
  const reply = server.reply;
  server.reply = function (...args) {
    const response = reply.apply(this, args);
    for (const key of Object.keys(response.headers)) response.headers[key] = [response.headers[key]];
    return response;
  };
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 3));
});

test('an answer with other bytes than asked for is never used', async () => {
  const wrong = {
    'other place': (entry) => server.reply({ url: entry.url, method: 'GET', headers: entry.headers }, { range: [entry.range[0] + 1, entry.range[1] + 1] }),
    'too short': (entry) => server.reply({ url: entry.url, method: 'GET', headers: entry.headers }, { range: [entry.range[0], entry.range[1] - 1] }),
  };
  for (const [name, answer] of Object.entries(wrong)) {
    const { adapter, plugin } = await setup(THREE);
    server.hook = (entry) => (server.data().includes(entry) ? answer(entry) : undefined);
    const { state, message } = await plugin.getNotes(auto);
    assert.match(`${state}: ${message}`, name === 'too short' ? /^offline: .*cut off/ : /^error: .*strange answer/, name);
    assert.deepEqual(adapter.names(), [], name);
  }
});

// ---------- damaged packs ----------

test('a damaged pack is refused as a whole', async () => {
  const good = makePack(THREE);
  const listAt = good.lastIndexOf(Buffer.from([0x50, 0x4b, 1, 2]));
  const badList = Buffer.from(good);
  badList[listAt] = 0;
  const packs = {
    'cut off': good.subarray(0, good.length - 40),
    'no zip': Buffer.from('<html>this is not a pack at all</html>'),
    'very short': Buffer.from('PK'),
    'empty': Buffer.alloc(0),
    'broken list': badList,
    'junk in front': Buffer.concat([Buffer.from('junk'), good]),
    'compressed': makePack([['a.md', 'note a'], ['b.md', 'b', { method: 8 }]]),
    'size too big': makePack([['a.md', 'note a'], ['b.md', 'b', { size: 5000 }]]),
    'wrong count': makePack(THREE, { endFiles: 2 }),
    'no comment': makePack(THREE, { comment: '' }),
    'other comment': makePack(THREE, { comment: '{"x":1}' }),
  };
  for (const [name, pack] of Object.entries(packs)) {
    const { adapter, plugin } = await setup(THREE);
    adapter.put('mine.md', 'mine');
    server.setPack(pack);
    const result = await plugin.getNotes(auto);
    assert.deepEqual(pick(result), is('error'), name);
    assert.match(result.message, /damaged/, name);
    assert.deepEqual(adapter.names(), ['mine.md'], name);
  }
  const { plugin } = await setup(THREE);
  server.setFiles(THREE, { comment: '{"format":2}' });
  assert.match((await plugin.getNotes(auto)).message, /newer version/);
});

test('wrong CRC: the bad file is not written and nothing is removed', async () => {
  const { adapter, plugin } = await setup(THREE);
  await plugin.getNotes(auto);
  server.setFiles([['a.md', 'new a'], ['folder/b.md', 'bad', { crc: 123 }]]);
  const result = await plugin.getNotes(auto);
  assert.deepEqual(pick(result), is('error', 0, 1));
  assert.match(result.message, /damaged/);
  assert.equal(adapter.text('a.md'), 'new a');
  assert.equal(adapter.text('folder/b.md'), 'note b');
  assert.equal(adapter.text('folder/deep/c.png'), 'picture c');
  server.setFiles([['a.md', 'new a'], ['folder/b.md', 'good now']]);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 0, 1, 1));
});

test('unsafe names are skipped, the rest comes in', async () => {
  const names = ['../x.md', '/x.md', 'a/../../x.md', './x.md', 'a//x.md', 'a/ /x.md', '.obsidian/x.json', '.OBSIDIAN/x.json', 'sub/.hidden/x.md', '.x.md', 'a\\b.md', '..\\x.md', 'C:x.md', 'C:/x.md', 'folder/', 'nul\0.md', ''];
  const { adapter, plugin } = await setup([['a.md', 'a'], ...names.map((name) => [name, 'bad']), ['b.md', 'b']]);
  const result = await plugin.getNotes(manual);
  assert.deepEqual(pick(result), is('updated', 2));
  assert.match(result.message, /17 files with a wrong name skipped/);
  assert.deepEqual(adapter.names(), ['a.md', 'b.md']);

  const other = await setup([['settings/x.md', 'bad'], ['Settings/y.md', 'bad'], ['settings 2/z.md', 'fine']]);
  other.app.vault.configDir = 'settings';
  assert.deepEqual(pick(await other.plugin.getNotes(auto)), is('updated', 1));
});

// ---------- many removals ----------

test('big removal: an automatic run removes nothing, also not the next time', async () => {
  const { adapter, plugin } = await setup([...manyNotes(30), ['keep.md', 'keep']]);
  await plugin.getNotes(auto);
  notices.length = 0;
  // All notes moved to another folder: there are as many new files as old ones.
  server.setFiles([...manyNotes(30, 'moved'), ['keep.md', 'keep']]);
  for (let i = 0; i < 3; i++) assert.equal((await plugin.getNotes(auto)).state, 'blocked');
  assert.equal(adapter.names().length, 61);
  assert.equal(modals.length, 0);
  assert.equal(notices.filter((n) => /Nothing was removed/.test(n.message)).length, 1, 'told once');
});

test('big removal: a manual run asks first', async () => {
  const { adapter, plugin } = await setup([...manyNotes(30), ['keep.md', 'keep']]);
  await plugin.getNotes(auto);
  server.setFiles([['keep.md', 'keep']]);

  const answer = async (choice) => {
    const running = plugin.getNotes(manual);
    while (!modals.length) await sleep(1);
    const modal = modals.pop();
    assert.match(modal.contentEl.children[0].text, /30 notes/);
    const button = modal.contentEl.children[1].controls.find((c) => c.text === choice);
    if (button) button.click();
    else modal.close(); // the cross in the corner
    return running;
  };
  assert.deepEqual(pick(await answer('cross')), is('blocked'));
  assert.equal(adapter.names().length, 31);
  assert.deepEqual(pick(await answer('Remove')), is('updated', 0, 0, 30));
  assert.deepEqual(adapter.names(), ['keep.md']);
  assert.deepEqual(adapter.names('folder'), []);
});

test('big removal: "Keep them" is remembered and the notes belong to the user from then on', async () => {
  const { app, adapter, plugin } = await setup([...manyNotes(30), ['keep.md', 'keep']]);
  await plugin.getNotes(auto);
  server.setFiles([['keep.md', 'keep']]);
  const running = plugin.getNotes(manual);
  while (!modals.length) await sleep(1);
  modals.pop().contentEl.children[1].controls.find((c) => c.text === 'Keep them').click();
  const result = await running;
  assert.deepEqual(pick(result), is('same'));
  assert.match(result.message, /up to date\. 30 old notes stay on this device\.$/);
  const later = await start(app);
  assert.equal((await later.getNotes(manual)).state, 'same');
  server.setFiles([['keep.md', 'new']]);
  assert.deepEqual(pick(await later.getNotes(auto)), is('updated', 0, 1));
  assert.equal(modals.length, 0, 'no second question');
  assert.equal(adapter.names().length, 31);
});

test('unload while the question is open removes nothing', async () => {
  const { adapter, plugin } = await setup(manyNotes(30));
  await plugin.getNotes(auto);
  server.setFiles([]);
  const running = plugin.getNotes(manual);
  while (!modals.length) await sleep(1);
  plugin.unload();
  assert.equal((await running).state, 'error');
  assert.equal(adapter.names().length, 30);
});

test('20 removals, or less than half, are fine without a question', async () => {
  let { plugin } = await setup(manyNotes(20));
  await plugin.getNotes(auto);
  server.setFiles([['a.md', 'a']]);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 1, 0, 20));
  ({ plugin } = await setup(manyNotes(60)));
  await plugin.getNotes(auto);
  server.setFiles(manyNotes(30));
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 0, 0, 30));
});

// ---------- names and sizes ----------

test('names with accents, emoji and spaces; NFD becomes NFC', async () => {
  const names = ['Caf\u00e9/r\u00e9sum\u00e9 \u00fcber.md', '\ud83d\udcda Boeken/\ud83d\ude80 plan.md', 'with  two spaces/a b.md', '\u0627\u0644\u0639\u0631\u0628\u064a\u0629.md', '100% #1 [x] & (y).md', '__proto__'];
  const { adapter, plugin } = await setup([...names.map((name) => [name, 'text of ' + name]), ['nfd/e\u0301.md', 'nfd']]);
  adapter.put('Cafe\u0301/other.md', 'a folder that the iPad wrote in NFD');
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 7));
  for (const name of names) assert.equal(adapter.text(name), 'text of ' + name);
  assert.ok(Object.keys(plugin.data.files).includes('nfd/\u00e9.md'));
  assert.deepEqual(pick(await plugin.getNotes(manual)), is('same'));
  assert.equal(adapter.names('folder').filter((n) => n.startsWith('Caf')).length, 1);
});

test('two names that become the same path: only the first one counts', async () => {
  const { adapter, plugin } = await setup([['a b.md', 'first'], ['a\u00a0b.md', 'second']]);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 1));
  assert.equal(adapter.text('a b.md'), 'first');
  assert.deepEqual(pick(await plugin.getNotes(manual)), is('same'));
});

test('empty files and an empty pack', async () => {
  const { adapter, plugin } = await setup([['empty.md', ''], ['a.md', 'a'], ['also empty.md', '']]);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 3));
  assert.equal(adapter.text('empty.md'), '');
  assert.deepEqual(pick(await plugin.getNotes(manual)), is('same'));
  server.setFiles([]);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 0, 0, 3));
});

test('ranges are at most 4 MB, a bigger file comes alone, notes come first', async () => {
  const MB = 1024 * 1024;
  const { adapter, plugin } = await setup([['a.md', 'a'], ['b.md', 'b'], ['c.pdf', bigText('c', 1.5)], ['d.pdf', bigText('d', 3)], ['e.pdf', bigText('e', 5)]]);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 5));
  const sizes = server.data().map((r) => r.range[1] - r.range[0] + 1);
  assert.equal(sizes.length, 3);
  assert.ok(sizes[0] <= 4 * MB && sizes[1] <= 4 * MB && sizes[2] > 5 * MB && sizes[2] < 5.1 * MB, String(sizes));
  assert.equal(adapter.log[0], 'write a.md');
  assert.equal(adapter.find('e.pdf').data.length, 5 * MB);
  const progress = notices.find((n) => n.all.some((m) => /^Getting notes: \d+ of 5$/.test(m)));
  assert.ok(progress && progress.hidden, 'progress is shown in one notice and goes away');
});

test('a ZIP list bigger than 256 KB', async () => {
  const files = manyNotes(2500, 'a folder with quite a long name to make the list of the pack bigger than it usually is');
  const { adapter, plugin } = await setup(files);
  assert.ok(server.pack.length - server.listStart() > 256 * 1024);
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 2500));
  assert.equal(adapter.names().length, 2500);
  assert.equal(notices.filter((n) => n.duration === 0).length, 1);
});

test('a file that cannot be written does not stop the others and is tried again', async () => {
  const { adapter, plugin } = await setup(THREE);
  adapter.broken = (p) => p === 'a.md';
  const result = await plugin.getNotes(auto);
  assert.deepEqual(pick(result), is('error', 2));
  assert.match(result.message, /1 file could not be written.*"a\.md"/);
  adapter.broken = null;
  assert.deepEqual(pick(await plugin.getNotes(auto)), is('updated', 1));

  const full = await setup(manyNotes(50));
  full.adapter.broken = () => true;
  assert.match((await full.plugin.getNotes(auto)).message, /Is the device full/);
});

test('many files that cannot be written, but not all: the ones after them still come in', async () => {
  const { adapter, plugin } = await setup(manyNotes(50));
  let n = 0;
  adapter.broken = () => n++ % 3 === 0;
  const result = await plugin.getNotes(auto);
  assert.equal(result.state, 'error');
  assert.equal(result.added, 33);
  assert.match(result.message, /17 files could not be written/);
});

// ---------- when it runs, and the settings page ----------

test('runs at the start, when the app comes back, and by button and command', async () => {
  const { app } = await setup(THREE);
  let ready;
  app.workspace.onLayoutReady = (callback) => (ready = callback);
  const plugin = await start(app);
  const runs = [];
  plugin.getNotes = async (options) => runs.push(options.manual);
  ready();
  assert.deepEqual(runs, [false]);
  plugin.lastRun = Date.now() - 30 * 1000;
  setVisible(false);
  setVisible(true);
  await sleep(20);
  assert.equal(runs.length, 1, 'not more than once a minute');
  plugin.lastRun = Date.now() - 61 * 1000;
  setVisible(false);
  setVisible(true);
  await sleep(20);
  assert.deepEqual(runs, [false, false]);
  plugin.ribbon();
  assert.equal(plugin.commands[0].name, 'Get notes now');
  plugin.commands[0].callback();
  assert.deepEqual(runs, [false, false, true, true]);

  plugin.data.onOpen = false;
  ready();
  setVisible(true);
  await sleep(20);
  assert.equal(runs.length, 4);
  plugin.data.minutes = 0.0002; // 12 ms
  plugin.startTimer();
  await sleep(100);
  assert.ok(runs.length > 5);
  plugin.unload();
  const after = runs.length;
  await sleep(50);
  assert.equal(runs.length, after, 'the timer stops with the plugin');
});

test('settings page: log in, warning for http, status, log out', async () => {
  const { app, plugin } = await setup(THREE, { login: false });
  const { tab } = plugin;
  const row = (name) => tab.containerEl.children.find((c) => c.name === name);
  const button = (name, text) => row(name).controls.find((c) => c.text === text);
  tab.display();
  assert.equal(row('Status').desc, 'Not logged in.');
  assert.equal(button('Status', 'Log out'), undefined);
  assert.equal(row('Password').controls[0].inputEl.type, 'password');

  const warning = tab.containerEl.children.find((c) => c.cls === 'mod-warning');
  row('Address').controls[0].change('http://192.168.1.5:8096');
  assert.match(warning.text, /http:\/\//);
  for (const fine of ['http://localhost:8096', 'https://nas.test', 'nas.test/jellyfin']) {
    row('Address').controls[0].change(fine);
    assert.equal(warning.text, '');
  }
  row('User name').controls[0].change('reader');
  row('Password').controls[0].change('wrong');
  await button('Password', 'Log in').click();
  assert.match(notices.at(-1).message, /password is wrong/);
  assert.equal(button('Password', 'Log in').disabled, false);
  row('Password').controls[0].change('test-password');
  await button('Password', 'Log in').click();
  assert.match(row('Status').desc, /^Logged in as reader\./);
  while (plugin.run) await sleep(1);
  assert.equal(Object.keys(plugin.data.files).length, 3, 'the notes come in right after the login');
  await button('Status', 'Get notes now').click();
  assert.match(row('Status').desc, /Notes last updated: .* Pack made: /);

  await row('Get notes when Obsidian opens').controls[0].change(false);
  await row('Get notes while Obsidian is open').controls[0].change('0');
  const saved = JSON.parse(app.saved);
  assert.equal(saved.onOpen, false);
  assert.equal(saved.minutes, 0);
  assert.ok(!app.saved.includes('test-password'));
  await button('Status', 'Log out').click();
  assert.equal(button('Status', 'Log out'), undefined);
  tab.hide();
  tab.showStatus();
});
