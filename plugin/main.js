'use strict';

// NAS Notes: gets one pack file (a plain ZIP without compression) from a Jellyfin
// book library and writes the notes in it into this vault. One direction only.

const { Plugin, PluginSettingTab, Setting, Notice, Modal, requestUrl, normalizePath } = require('obsidian');

const TOKEN = 'nas-notes-token';
const DEVICE = 'nas-notes-device';
const MB = 1024 * 1024;
const RANGE = 4 * MB; // the most to get in one request
const TAIL = 256 * 1024; // the ZIP list is at the end of the pack
const OWN = 'Edited on this device'; // not .trash, because an iPad hides that folder

const DEFAULTS = {
  address: '',
  username: '',
  userId: '',
  loginEnded: false,
  bookName: 'Obsidian Notes',
  bookId: '',
  onOpen: true,
  minutes: 10,
  stamp: '', // date and size of the pack after the last complete run
  made: '', // when the laptop made that pack
  updated: 0,
  count: 0, // number of files after the last complete run
  files: {}, // path -> { crc, size, mtime, fsize }
  pending: {}, // path -> { crc, size } of files that are being written now
};

// ---------- small helpers ----------

/** An ending that the user should hear about. `state` is one of the states of getNotes. */
class Problem extends Error {
  constructor(state, message) {
    super(message);
    this.state = state;
  }
}
/** The plugin was unloaded, or the login changed during a run. */
class Stopped extends Error {}
/** The pack on the NAS was replaced during a run. */
class Changed extends Error {}
/** Jellyfin says 404 for the book. */
class NotThere extends Error {}

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function count(n, word) {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function parentOf(path) {
  const i = path.lastIndexOf('/');
  return i < 0 ? '' : path.slice(0, i);
}

/** Header names can have any case, and on a computer a value can be a list. */
function header(response, name) {
  const headers = response.headers || {};
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== name) continue;
    const value = headers[key];
    return String(Array.isArray(value) ? value[0] : value);
  }
  return '';
}

function bodyJson(response) {
  try {
    return response.json;
  } catch (e) {
    return null;
  }
}

/** A wrong address or a proxy can give a web page, also with status 200. */
function isWebPage(response) {
  return /text\/html/i.test(header(response, 'content-type'));
}

/** Makes `https://host/path` of what the user typed. */
function cleanAddress(text) {
  let address = String(text || '').trim();
  if (!address) throw new Problem('error', 'Type the address of your Jellyfin first.');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(address)) address = 'https://' + address;
  let url;
  try {
    url = new URL(address);
  } catch (e) {
    throw new Problem('error', 'This address is not right. Example: https://my-nas.example.com');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new Problem('error', 'The address must start with https:// or http://.');
  }
  // People copy the address from the browser, which ends in /web/#/home
  const path = url.pathname.replace(/\/web(\/(index\.html)?)?$/i, '');
  return (url.origin + path).replace(/\/+$/, '');
}

/** True when the password would travel over the network without protection. */
function isOpenAddress(text) {
  const match = /^\s*http:\/\/(\[[^\]]*\]|[^/:?#]*)/i.exec(text || '');
  return !!match && !['localhost', '127.0.0.1', '[::1]'].includes(match[1].toLowerCase());
}

/** The place in the vault for a name in the pack, or null when the name is not safe. */
function safePath(name, configDir) {
  const bad = (p) => p.split('/').some((part) => part.trim() === '' || part.startsWith('.'));
  if (/[\\:\u0000-\u001f\u007f]/.test(name) || bad(name)) return null;
  const path = normalizePath(name); // also makes NFC of NFD
  if (bad(path)) return null;
  const low = path.toLowerCase();
  const config = configDir.toLowerCase();
  if (low === config || low.startsWith(config + '/')) return null;
  return path;
}

const NOT_JELLYFIN = 'This is not the address of a Jellyfin server.';
const STARTING = 'Jellyfin is still starting. Try again in a minute.';

// ---------- the pack ----------

function damaged() {
  return new Problem('error', 'The pack on the NAS is damaged. Make it again on the laptop.');
}

/** Finds the end record of the ZIP in the last part of the file. */
function readEnd(tail, total) {
  const view = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  const lowest = Math.max(0, tail.length - 22 - 65535);
  for (let i = tail.length - 22; i >= lowest; i--) {
    if (view.getUint32(i, true) !== 0x06054b50) continue;
    if (view.getUint16(i + 20, true) !== tail.length - i - 22) continue;
    const files = view.getUint16(i + 10, true);
    const size = view.getUint32(i + 12, true);
    const offset = view.getUint32(i + 16, true);
    const oneDisk = view.getUint32(i + 4, true) === 0 && view.getUint16(i + 8, true) === files;
    if (!oneDisk || files === 0xffff || offset + size !== total - tail.length + i) throw damaged();
    let info;
    try {
      info = JSON.parse(new TextDecoder('utf-8').decode(tail.subarray(i + 22)));
    } catch (e) {
      throw damaged();
    }
    if (!info || typeof info.format !== 'number') throw damaged();
    if (info.format !== 1) throw new Problem('error', 'This pack needs a newer version of NAS Notes.');
    return { files, size, offset, made: String(info.made || '') };
  }
  throw damaged();
}

/** Reads the list of the ZIP and checks everything in it. */
function readList(list, end, configDir) {
  const view = new DataView(list.buffer, list.byteOffset, list.byteLength);
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const all = [];
  let at = 0;
  for (let n = 0; n < end.files; n++) {
    if (at + 46 > list.length || view.getUint32(at, true) !== 0x02014b50) throw damaged();
    const flags = view.getUint16(at + 8, true);
    const method = view.getUint16(at + 10, true);
    const time = view.getUint16(at + 12, true);
    const date = view.getUint16(at + 14, true);
    const size = view.getUint32(at + 24, true);
    const nameSize = view.getUint16(at + 28, true);
    const next = at + 46 + nameSize + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    // flag 1 = encrypted, flag 8 = sizes written behind the data
    if (method !== 0 || flags & 9 || view.getUint32(at + 20, true) !== size || next > list.length) throw damaged();
    let name;
    try {
      name = text.decode(list.subarray(at + 46, at + 46 + nameSize));
    } catch (e) {
      throw damaged();
    }
    all.push({ name, nameSize, size, crc: view.getUint32(at + 16, true), mtime: zipTime(date, time), start: view.getUint32(at + 42, true) });
    at = next;
  }
  if (at !== list.length) throw damaged();

  all.sort((a, b) => a.start - b.start);
  const seen = new Set();
  const entries = [];
  let skipped = 0;
  all.forEach((entry, i) => {
    entry.index = i;
    entry.end = i + 1 < all.length ? all[i + 1].start : end.offset;
    if (entry.start + 30 + entry.nameSize + entry.size > entry.end) throw damaged();
    entry.path = safePath(entry.name, configDir);
    if (!entry.path || seen.has(entry.path)) {
      skipped++;
      return;
    }
    seen.add(entry.path);
    entries.push(entry);
  });
  return { entries, skipped, made: end.made };
}

/** The date in a ZIP is local time in steps of 2 seconds. */
function zipTime(date, time) {
  if (!date) return undefined;
  const ms = new Date(1980 + (date >> 9), ((date >> 5) & 15) - 1, date & 31, time >> 11, (time >> 5) & 63, (time & 31) * 2).getTime();
  return ms > 0 ? ms : undefined;
}

/** Takes one file out of its part of the pack, checked. The result has its own memory. */
function unpack(entry, bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 30 || view.getUint32(0, true) !== 0x04034b50) throw damaged();
  const from = 30 + view.getUint16(26, true) + view.getUint16(28, true);
  const data = bytes.slice(from, from + entry.size);
  if (data.length !== entry.size || crc32(data) !== entry.crc) throw damaged();
  return data.buffer;
}

// ---------- the plugin ----------

module.exports = class NasNotesPlugin extends Plugin {
  async onload() {
    this.second = 1000; // tests make this shorter
    this.unloaded = false;
    this.run = null; // the run that is busy now
    this.saving = Promise.resolve();
    this.hides = 0; // how often the app went to the background
    this.lastRun = 0;
    this.told = '';

    this.data = Object.assign({}, DEFAULTS, await this.loadData());
    this.data.files = Object.assign(Object.create(null), this.data.files);
    this.data.pending = Object.assign(Object.create(null), this.data.pending);
    // Not in data.json: when two devices share it, a login on one would end the login on the other.
    this.deviceId = this.app.loadLocalStorage(DEVICE);
    if (!/^[0-9a-f]{32}$/.test(this.deviceId || '')) {
      const random = crypto.getRandomValues(new Uint8Array(16));
      this.deviceId = Array.from(random, (b) => b.toString(16).padStart(2, '0')).join('');
      this.app.saveLocalStorage(DEVICE, this.deviceId);
    }

    // Obsidian on an iPad has no status bar, so there is a button and a command.
    this.addRibbonIcon('refresh-cw', 'Get notes now', () => this.getNotes({ manual: true }));
    this.addCommand({ id: 'get-notes', name: 'Get notes now', callback: () => this.getNotes({ manual: true }) });
    this.tab = new NasNotesTab(this.app, this);
    this.addSettingTab(this.tab);

    this.registerDomEvent(document, 'visibilitychange', () => this.onVisibility());
    this.register(() => window.clearTimeout(this.wakeTimer));
    this.register(() => window.clearInterval(this.timer));
    this.app.workspace.onLayoutReady(() => {
      if (this.unloaded) return;
      this.startTimer();
      if (this.data.onOpen) this.getNotes({ manual: false });
    });
  }

  onunload() {
    this.unloaded = true;
    if (this.run) this.run.stop();
  }

  startTimer() {
    window.clearInterval(this.timer);
    const minutes = Number(this.data.minutes);
    if (minutes > 0) this.timer = window.setInterval(() => this.getNotes({ manual: false }), minutes * 60 * 1000);
  }

  onVisibility() {
    if (document.visibilityState !== 'visible') {
      this.hides++;
      return;
    }
    if (!this.data.onOpen || Date.now() - this.lastRun < 60 * 1000) return;
    // The network of an iPad needs a moment after it wakes up.
    window.clearTimeout(this.wakeTimer);
    this.wakeTimer = window.setTimeout(() => this.getNotes({ manual: false }), this.second);
  }

  /** Saves one after the other, never two at the same time. */
  save() {
    const next = this.saving.catch(() => {}).then(() => (this.unloaded ? undefined : this.saveData(this.data)));
    this.saving = next;
    next.catch(() => {});
    return next;
  }

  // ---------- login ----------

  token() {
    return this.app.secretStorage.getSecret(TOKEN) || '';
  }

  isLoggedIn() {
    return !!(this.data.address && this.data.userId && this.token());
  }

  async login(address, username, password) {
    const base = cleanAddress(address);
    const name = String(username || '').trim();
    if (!name) throw new Error('Type your Jellyfin user name first.');

    const run = this.newRun(true);
    let response;
    try {
      response = await this.ask(run, {
        url: base + '/Users/AuthenticateByName',
        method: 'POST',
        contentType: 'application/json',
        headers: { Authorization: this.authorization('') },
        body: JSON.stringify({ Username: name, Pw: String(password || '') }),
      });
    } catch (e) {
      if (e instanceof Stopped) throw new Error('Stopped.');
      const typed = /^\s*https?:/i.test(address);
      throw new Error('The NAS did not answer. Check the address, and check that the NAS is on.' + (typed ? '' : ' If your Jellyfin has no https, type http:// in front.'));
    }
    if (response.status === 401) throw new Error('The user name or the password is wrong.');
    if (response.status === 403) throw new Error('This Jellyfin account is switched off.');
    if (response.status === 503) throw new Error(STARTING);
    if (response.status >= 500) throw new Error(`Jellyfin does not work now (error ${response.status}). Try again later.`);
    if (response.status === 400 && !isWebPage(response)) throw new Error('Jellyfin did not accept this user name.');
    const answer = response.status === 200 && !isWebPage(response) ? bodyJson(response) : null;
    if (!answer || !answer.AccessToken || !answer.User || !answer.User.Id) throw new Error(NOT_JELLYFIN);

    await this.stopRun();
    try {
      this.app.secretStorage.setSecret(TOKEN, String(answer.AccessToken));
    } catch (e) {
      throw new Error('Obsidian could not save the login on this device.');
    }
    Object.assign(this.data, {
      address: base,
      username: answer.User.Name || name,
      userId: String(answer.User.Id),
      loginEnded: false,
      bookId: '',
      stamp: '',
    });
    this.told = '';
    await this.save();
    this.tab.showStatus();
  }

  async logout() {
    await this.stopRun();
    try {
      this.app.secretStorage.setSecret(TOKEN, '');
    } catch (e) {
      // No safe storage, so there is no token either.
    }
    Object.assign(this.data, { userId: '', loginEnded: false, bookId: '', stamp: '' });
    await this.save();
    this.tab.showStatus();
  }

  async setBookName(name) {
    await this.stopRun();
    Object.assign(this.data, { bookName: name.trim() || DEFAULTS.bookName, bookId: '', stamp: '' });
    await this.save();
  }

  authorization(token) {
    return `MediaBrowser Client="NAS Notes", Device="Obsidian", DeviceId="${this.deviceId}", Version="${this.manifest.version}"` + (token ? `, Token="${token}"` : '');
  }

  // ---------- one run ----------

  newRun(manual) {
    const run = { manual, online: false, stamp: '', whole: null, added: new Set(), changed: new Set(), removed: 0, kept: 0, stay: 0, failed: [], failedInRow: 0, half: new Set(), skipped: 0, notice: null, big: false };
    run.ended = new Promise((resolve, reject) => {
      run.stop = () => {
        run.stopped = true;
        reject(new Stopped('Stopped.'));
      };
    });
    run.ended.catch(() => {});
    return run;
  }

  async stopRun() {
    if (!this.run) return;
    this.run.stop();
    await this.run.finished;
  }

  check(run) {
    if (run.stopped) throw new Stopped('Stopped.');
  }

  async getNotes({ manual = false } = {}) {
    if (this.run || this.unloaded) {
      const message = this.unloaded ? 'NAS Notes is off.' : 'NAS Notes is already getting your notes.';
      if (manual && !this.unloaded) new Notice(message);
      return { state: this.unloaded ? 'error' : 'busy', added: 0, changed: 0, removed: 0, kept: 0, message };
    }
    const run = this.newRun(manual);
    let done;
    run.finished = new Promise((resolve) => (done = resolve));
    this.run = run;
    this.lastRun = Date.now();
    if (manual) run.notice = new Notice('Looking for new notes...', 0);

    let end;
    try {
      end = await this.work(run);
    } catch (e) {
      end = this.explain(run, e);
    }
    if (run.kept) {
      end.message = `${end.message.replace(/\.$/, '')}. Your own version of ${count(run.kept, 'note')} is now in the folder "${OWN}".`;
    }
    if (run.notice) run.notice.hide();
    this.run = null;
    const result = { state: end.state, added: run.added.size, changed: run.changed.size, removed: run.removed, kept: run.kept, message: end.message };
    try {
      if (!run.stopped) this.tell(run, result);
    } catch (e) {
      console.error('NAS Notes:', e);
    }
    done();
    return result;
  }

  /** Makes a state and a message of an error. */
  explain(run, e) {
    if (e instanceof Stopped) return { state: 'error', message: 'Stopped.' };
    if (!(e instanceof Problem)) {
      console.error('NAS Notes:', e);
      return { state: 'error', message: `Something went wrong: ${e && e.message ? e.message : e}` };
    }
    if (e.state === 'login' && this.data.userId) {
      this.data.loginEnded = true;
      this.save();
    }
    const got = run.added.size + run.changed.size;
    return { state: e.state, message: e.message + (got ? ` ${count(got, 'note')} came in, the rest follows next time.` : '') };
  }

  /** An automatic run is quiet, unless there is news. The same problem is told once. */
  tell(run, result) {
    this.tab.showStatus();
    const { state, message } = result;
    if (run.manual) {
      new Notice(message, state === 'updated' || state === 'same' ? 5000 : 10000);
      return;
    }
    if (state === 'updated') new Notice(message, 5000);
    if (state === 'updated' || state === 'same') this.told = '';
    if (state === 'updated' || state === 'same' || state === 'busy') return;
    if (!run.kept) {
      if (state === 'offline' && !run.big) return;
      // With a token but no user the settings got lost, and then the user must hear it.
      if (state === 'login' && !this.data.userId && !this.token()) return;
      if (this.told === state + message) return;
    }
    this.told = state + message;
    new Notice(message, 10000);
  }

  async work(run) {
    if (!this.isLoggedIn()) throw new Problem('login', 'Log in first, in the settings of NAS Notes.');
    for (let round = 0; ; round++) {
      try {
        return await this.round(run);
      } catch (e) {
        if (!(e instanceof Changed)) throw e;
        if (round === 3) throw new Problem('error', 'The pack on the NAS keeps changing. Try again later.');
        run.whole = null;
        await this.pause(run, 1);
      }
    }
  }

  async round(run) {
    const data = this.data;
    await this.openPack(run);
    if (!run.manual && run.dated && data.stamp === run.stamp) return { state: 'same', message: 'Your notes are up to date.' };

    const pack = await this.getList(run);
    run.skipped = pack.skipped;
    if (run.known === undefined) run.known = data.count || Object.keys(data.files).length;
    let blocked;
    try {
      await this.settlePending(run);
      await this.followCapitals(run, pack);
      const wanted = await this.compare(run, pack);
      await this.fetchAll(run, wanted);
      blocked = await this.removeGone(run, pack);
      if (!blocked && !run.failed.length) {
        data.stamp = run.dated ? run.stamp : '';
        data.made = pack.made;
        data.updated = Date.now();
        data.count = Object.keys(data.files).length;
      }
    } finally {
      await this.save();
    }

    if (run.failed.length) {
      return { state: 'error', message: `${count(run.failed.length, 'file')} could not be written or removed, for example "${run.failed[0]}".` };
    }
    if (blocked) return { state: 'blocked', message: blocked };
    const news = [];
    const written = run.added.size + run.changed.size;
    if (written) news.push(`${count(written, 'note')} updated`);
    if (run.removed) news.push(`${count(run.removed, 'note')} removed`);
    let message = news.length ? news.join(', ') : 'Your notes are up to date.';
    if (run.stay) message = `${message.replace(/\.$/, '')}. ${count(run.stay, 'old note')} stay on this device.`;
    if (run.skipped) message += ` (${count(run.skipped, 'file')} with a wrong name skipped)`;
    return { state: news.length ? 'updated' : 'same', message };
  }

  // ---------- network ----------

  /** Waits, but stops at once when the run is stopped. */
  async pause(run, seconds) {
    let timer;
    try {
      await Promise.race([new Promise((resolve) => (timer = window.setTimeout(resolve, seconds * this.second))), run.ended]);
    } finally {
      window.clearTimeout(timer);
    }
  }

  /**
   * One request at a time, with an end when no answer ever comes. iOS freezes the app
   * in the background and cuts the request, so then it is tried again after waking up.
   */
  async ask(run, options, bytes = 0) {
    const limit = 30 + Math.ceil(bytes / (50 * 1024)); // seconds, also for a slow network
    let wakeUps = 0;
    for (let tries = 1; ; tries++) {
      this.check(run);
      const hides = this.hides;
      let timer;
      try {
        // Counts ticks and not the clock: the time that the app was frozen does not count.
        let ticks = 0;
        const tooLong = new Promise((resolve, reject) => {
          timer = window.setInterval(() => ++ticks >= limit && reject(new Error('No answer.')), this.second);
        });
        const response = await Promise.race([requestUrl(Object.assign({ throw: false }, options)), tooLong, run.ended]);
        run.online = true;
        return response;
      } catch (e) {
        if (e instanceof Stopped) throw e;
        const slept = hides !== this.hides || document.visibilityState === 'hidden';
        if (slept && wakeUps < 3) {
          wakeUps++;
          tries--;
          for (let i = 0; i < 30 && document.visibilityState === 'hidden'; i++) await this.pause(run, 1);
        } else if (!run.online || tries >= 2) {
          throw new Problem('offline', 'The NAS did not answer. Is it on?');
        }
        await this.pause(run, 1);
      } finally {
        window.clearInterval(timer);
      }
    }
  }

  async get(run, path, range) {
    const headers = { Authorization: this.authorization(this.token()), 'Cache-Control': 'no-cache' };
    if (range) headers.Range = `bytes=${range[0]}-${range[1] - 1}`;
    const response = await this.ask(run, { url: this.data.address + path, method: 'GET', headers }, range ? range[1] - range[0] : 0);
    const status = response.status;
    if (status === 401) throw new Problem('login', 'Your login has ended. Log in again in the settings of NAS Notes.');
    if (status === 403) throw new Problem('forbidden', 'This Jellyfin account may not read the notes. Check its rights in Jellyfin.');
    if (status === 404) throw new NotThere();
    if (status === 503) throw new Problem('offline', STARTING);
    if (status === 502 || status === 504) throw new Problem('offline', 'Jellyfin did not answer. Is it on?');
    if (status !== 200 && status !== 206 && status !== 416) throw new Problem('error', `Jellyfin answered with error ${status}.`);
    if (isWebPage(response)) throw new Problem('error', NOT_JELLYFIN);
    if (this.data.loginEnded) {
      this.data.loginEnded = false;
      this.save();
    }
    return response;
  }

  missing() {
    return new Problem('missing', `There is no book "${this.data.bookName}" in Jellyfin, or this account may not see it.`);
  }

  async findBook(run) {
    let response;
    try {
      response = await this.get(run, `/Items?userId=${encodeURIComponent(this.data.userId)}&recursive=true&includeItemTypes=Book&limit=2000`);
    } catch (e) {
      throw e instanceof NotThere ? this.missing() : e;
    }
    const answer = bodyJson(response);
    if (!answer || !Array.isArray(answer.Items)) throw new Problem('error', NOT_JELLYFIN);
    const simple = (s) => String(s || '').normalize('NFC').trim().toLowerCase();
    const book = answer.Items.find((item) => item && item.Id && simple(item.Name) === simple(this.data.bookName));
    if (!book) throw this.missing();
    return String(book.Id);
  }

  /** Asks for one byte: that tells the date and the size of the pack. */
  async openPack(run) {
    const known = this.data.bookId;
    if (!known) {
      this.data.bookId = await this.findBook(run);
      this.save();
    }
    let part;
    try {
      part = await this.part(run, 0, 1);
    } catch (e) {
      if (!(e instanceof NotThere)) throw e;
      this.data.bookId = '';
      if (!known) throw this.missing();
      return this.openPack(run); // Jellyfin gave the book a new id
    }
    run.stamp = part.stamp;
    run.dated = part.dated;
    run.total = part.total;
  }

  /** Gets the bytes from start up to end. A server without Range sends the whole pack. */
  async part(run, start, end) {
    const response = await this.get(run, `/Items/${encodeURIComponent(this.data.bookId)}/File`, [start, end]);
    if (response.status === 416) {
      if (start === 0) throw damaged(); // an empty file
      throw new Changed();
    }
    const body = response.arrayBuffer;
    const modified = header(response, 'last-modified');
    let total = body.byteLength;
    if (response.status === 206) {
      const match = /bytes\s+(\d+)-(\d+)\/(\d+)/i.exec(header(response, 'content-range'));
      if (!match || Number(match[1]) !== start) throw new Problem('error', 'Jellyfin gave a strange answer.');
      total = Number(match[3]);
    }
    const answer = { stamp: `${modified} ${total}`, dated: !!modified, total };
    if (response.status === 200) {
      run.whole = body;
    } else {
      answer.bytes = new Uint8Array(body);
    }
    return answer;
  }

  /** Like part(), but the pack must still be the same one as at the start of the run. */
  async range(run, start, end) {
    if (!run.whole) {
      let part;
      try {
        part = await this.part(run, start, end);
      } catch (e) {
        if (!(e instanceof NotThere)) throw e;
        this.data.bookId = '';
        throw new Changed();
      }
      if (part.stamp !== run.stamp) throw new Changed();
      if (part.bytes) {
        if (part.bytes.length !== end - start) throw new Problem('offline', 'The connection to the NAS was cut off.');
        return part.bytes;
      }
    }
    return new Uint8Array(run.whole, start, end - start);
  }

  async getList(run) {
    const from = Math.max(0, run.total - TAIL);
    if (run.total < 22) throw damaged();
    const tail = await this.range(run, from, run.total);
    const end = readEnd(tail, run.total);
    let list;
    if (end.offset >= from) {
      list = tail.subarray(end.offset - from, end.offset - from + end.size);
    } else {
      // The list is bigger than the part that we have, so get the piece in front of it too.
      list = new Uint8Array(end.size);
      list.set(await this.range(run, end.offset, from));
      list.set(tail.subarray(0, end.offset + end.size - from), from - end.offset);
    }
    return readList(list, end, this.app.vault.configDir);
  }

  // ---------- files ----------

  /** True when the user changed the file since we wrote it. Another date alone is no change. */
  async isChanged(path, stat, saved) {
    if (stat.size !== saved.fsize) return true;
    if (stat.mtime === saved.mtime) return false;
    return crc32(new Uint8Array(await this.app.vault.adapter.readBinary(path))) !== saved.crc;
  }

  remember(entry, stat) {
    this.data.files[entry.path] = { crc: entry.crc, size: entry.size, mtime: stat.mtime, fsize: stat.size };
  }

  /**
   * A name that got other capitals on the laptop is one file on some devices and two on
   * others. Rename it here, otherwise the clean-up of the old name could remove the note.
   */
  async followCapitals(run, pack) {
    const { adapter } = this.app.vault;
    const { files } = this.data;
    const inPack = new Set(pack.entries.map((e) => e.path));
    const newNames = new Map();
    for (const { path } of pack.entries) if (!files[path]) newNames.set(path.toLowerCase(), path);
    for (const old of Object.keys(files)) {
      const path = inPack.has(old) ? undefined : newNames.get(old.toLowerCase());
      if (!path) continue;
      this.check(run);
      const before = await adapter.stat(old);
      if (!before) continue;
      if (await adapter.exists(path, true)) {
        const other = await adapter.stat(path);
        const same = other && other.mtime === before.mtime && other.size === before.size && other.ctime === before.ctime;
        if (!same) continue;
      } else {
        try {
          await this.makeFolder(parentOf(path));
          await adapter.rename(old, path);
        } catch (e) {
          delete files[old]; // leave the file alone
          continue;
        }
      }
      files[path] = files[old];
      delete files[old];
      await this.removeEmpty([parentOf(old)]);
    }
  }

  /** iOS can close the app while we write. What we wrote then is ours and no edit of the user. */
  async settlePending(run) {
    const { adapter } = this.app.vault;
    const { files, pending } = this.data;
    for (const path of Object.keys(pending)) {
      this.check(run);
      const { crc, size } = pending[path];
      const stat = await adapter.stat(path);
      if (stat && stat.type === 'file' && stat.size < size) {
        run.half.add(path); // write() looks if it really is the first part of our file
        continue;
      }
      if (stat && stat.type === 'file' && stat.size === size && crc32(new Uint8Array(await adapter.readBinary(path))) === crc) {
        files[path] = { crc, size, mtime: stat.mtime, fsize: stat.size };
      }
      delete pending[path];
    }
  }

  /** Makes the list of files that must come from the NAS. */
  async compare(run, pack) {
    const { adapter } = this.app.vault;
    const { files } = this.data;
    const wanted = [];
    for (const entry of pack.entries) {
      this.check(run);
      const saved = files[entry.path];
      if (saved && saved.crc === entry.crc && saved.size === entry.size && (await adapter.exists(entry.path))) continue;
      const stat = await adapter.stat(entry.path);
      if (stat && stat.type === 'file' && stat.size === entry.size && !(saved && saved.mtime === stat.mtime && saved.fsize === stat.size)) {
        // Not ours or changed here, but maybe with the right content already.
        if (crc32(new Uint8Array(await adapter.readBinary(entry.path))) === entry.crc) {
          this.remember(entry, stat);
          continue;
        }
      }
      wanted.push(entry);
    }
    return wanted;
  }

  /** Gets the files in ranges, in the order of the pack, so the notes come first. */
  async fetchAll(run, wanted) {
    let bytes = 0;
    for (const entry of wanted) bytes += entry.size;
    run.big = wanted.length > 20 || bytes > RANGE;
    if (run.big && !run.notice) run.notice = new Notice('', 0);

    let i = 0;
    while (i < wanted.length) {
      const start = wanted[i].start;
      let n = i + 1;
      while (n < wanted.length && wanted[n].index === wanted[n - 1].index + 1 && wanted[n].end - start <= RANGE) n++;
      if (run.big) run.notice.setMessage(`Getting notes: ${i} of ${wanted.length}`);
      const part = await this.range(run, start, wanted[n - 1].end);
      for (const { path, crc, size } of wanted.slice(i, n)) this.data.pending[path] = { crc, size };
      await this.save();
      try {
        for (; i < n; i++) {
          this.check(run);
          const entry = wanted[i];
          const data = unpack(entry, part.subarray(entry.start - start, entry.end - start));
          try {
            await this.write(run, entry, data);
            delete this.data.pending[entry.path];
            run.failedInRow = 0;
          } catch (e) {
            console.error('NAS Notes:', e);
            run.failed.push(entry.path);
            if (++run.failedInRow >= 10) throw new Problem('error', `Files could not be written, for example "${run.failed[0]}". Is the device full?`);
          }
        }
      } finally {
        await this.save();
      }
    }
  }

  async write(run, entry, data) {
    const { adapter } = this.app.vault;
    const { path } = entry;
    const saved = this.data.files[path];
    const stat = await adapter.stat(path);
    if (stat && stat.type !== 'file') throw new Error('There is a folder with this name.');
    if (stat && (!saved || (await this.isChanged(path, stat, saved))) && !(await this.isHalf(run, path, data))) {
      await this.keepOwn(path);
      run.kept++;
    }
    if (!stat) await this.makeFolder(parentOf(path));
    await adapter.writeBinary(path, data, entry.mtime ? { mtime: entry.mtime } : undefined);
    const written = await adapter.stat(path);
    if (!written || written.size !== entry.size) throw new Error('The file was not written completely.');
    this.remember(entry, written);
    if (!stat) run.added.add(path);
    else if (!run.added.has(path)) run.changed.add(path);
  }

  /** True when the file on the device is only the first part of what we write now. */
  async isHalf(run, path, data) {
    if (!run.half.has(path)) return false;
    const old = new Uint8Array(await this.app.vault.adapter.readBinary(path));
    const now = new Uint8Array(data);
    return old.length < now.length && old.every((byte, i) => byte === now[i]);
  }

  /**
   * Copies the user's own version to a folder that they can see. The date keeps links to the
   * note clear. Not a rename: then Obsidian changes canvases and bookmarks to the new place.
   */
  async keepOwn(path) {
    const { adapter } = this.app.vault;
    const name = path.slice(path.lastIndexOf('/') + 1);
    const dot = name.lastIndexOf('.') > 0 ? name.lastIndexOf('.') : name.length;
    const now = new Date();
    const day = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, '0')).join('-');
    let to;
    for (let n = 1; !to || (await adapter.exists(to)); n++) {
      to = `${OWN}/${name.slice(0, dot)} (${day}${n > 1 ? ' ' + n : ''})${name.slice(dot)}`;
    }
    await this.makeFolder(OWN);
    await adapter.copy(path, to);
    const before = await adapter.stat(path);
    const after = await adapter.stat(to);
    if (!before || !after || before.size !== after.size) throw new Error('Your own version could not be saved.');
  }

  async makeFolder(folder) {
    const { adapter } = this.app.vault;
    if (!folder || (await adapter.exists(folder))) return;
    await this.makeFolder(parentOf(folder));
    await adapter.mkdir(folder);
  }

  /** Removes our files that are no longer in the pack. Returns a message when that is blocked. */
  async removeGone(run, pack) {
    const { adapter, configDir } = this.app.vault;
    const { files } = this.data;
    const inPack = new Set(pack.entries.map((e) => e.path));
    const gone = Object.keys(files).filter((path) => !inPack.has(path));
    if (gone.length > 20 && gone.length > run.known / 2) {
      const answer = run.manual ? await this.askRemove(run, gone.length) : '';
      this.check(run);
      if (answer === 'keep') {
        // From now on they are notes of the user, so there is no need to ask again.
        for (const path of gone) delete files[path];
        run.stay = gone.length;
        return '';
      }
      if (answer !== 'remove') {
        return `${count(gone.length, 'note')} are no longer in the pack. Nothing was removed.` + (run.manual ? '' : ' Use "Get notes now" to decide.');
      }
    }
    const folders = new Set();
    for (const path of gone) {
      this.check(run);
      if (safePath(path, configDir) === path) {
        try {
          const stat = await adapter.stat(path);
          if (stat && stat.type === 'file') {
            if (await this.isChanged(path, stat, files[path])) {
              await this.keepOwn(path);
              run.kept++;
            }
            await adapter.remove(path);
            run.removed++;
          }
        } catch (e) {
          console.error('NAS Notes:', e);
          run.failed.push(path);
          continue;
        }
        folders.add(parentOf(path));
      }
      delete files[path];
    }
    await this.removeEmpty(folders);
    return '';
  }

  /** Removes these folders and the ones above them, only when nothing is left in them. */
  async removeEmpty(folders) {
    const { adapter } = this.app.vault;
    for (let folder of folders) {
      try {
        while (folder && (await adapter.exists(folder))) {
          const inside = await adapter.list(folder);
          if (inside.files.length || inside.folders.length) break;
          // On a computer rmdir only works with true, and on iOS it always acts like true.
          // That is why the folder is checked just before.
          await adapter.rmdir(folder, true);
          folder = parentOf(folder);
        }
      } catch (e) {
        // An empty folder that stays is no problem.
      }
    }
  }

  async askRemove(run, number) {
    const modal = new RemoveModal(this.app, number);
    try {
      return await Promise.race([modal.ask(), run.ended]);
    } finally {
      if (!modal.closed) modal.close();
    }
  }
};

// ---------- windows ----------

class RemoveModal extends Modal {
  constructor(app, number) {
    super(app);
    this.number = number;
    this.choice = '';
  }

  ask() {
    return new Promise((resolve) => {
      this.answer = resolve;
      this.open();
    });
  }

  onOpen() {
    this.titleEl.setText('Remove many notes?');
    this.contentEl.createEl('p', { text: `${this.number} notes are no longer in the pack on the NAS. Remove them from this device too?` });
    new Setting(this.contentEl)
      .addButton((button) => button.setButtonText('Keep them').onClick(() => this.choose('keep')))
      .addButton((button) =>
        button
          .setButtonText('Remove')
          .setWarning()
          .onClick(() => this.choose('remove'))
      );
  }

  choose(choice) {
    this.choice = choice;
    this.close();
  }

  onClose() {
    this.closed = true;
    this.contentEl.empty();
    this.answer(this.choice); // empty after the cross: ask again next time
  }
}

class NasNotesTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl, plugin } = this;
    const { data } = plugin;
    containerEl.empty();
    let address = data.address;
    let username = data.username;
    let password = '';

    const plain = (text) => {
      // No automatic capitals and corrections from the keyboard of the iPad.
      text.inputEl.setAttribute('autocapitalize', 'none');
      text.inputEl.setAttribute('autocorrect', 'off');
      text.inputEl.setAttribute('spellcheck', 'false');
      return text;
    };

    new Setting(containerEl)
      .setName('Address')
      .setDesc('The address of your Jellyfin.')
      .addText((text) =>
        plain(text)
          .setPlaceholder('https://my-nas.example.com')
          .setValue(address)
          .onChange((value) => {
            address = value;
            showWarning();
          })
      );
    const warning = containerEl.createEl('p', { cls: 'mod-warning' });
    const showWarning = () => {
      warning.setText(isOpenAddress(address) ? 'This address starts with http://. Others on the network can read your password and your notes. Use https:// when you can.' : '');
    };
    showWarning();

    new Setting(containerEl).setName('User name').addText((text) =>
      plain(text)
        .setValue(username)
        .onChange((value) => (username = value))
    );

    let loginButton;
    const login = async () => {
      loginButton.setDisabled(true).setButtonText('Logging in...');
      try {
        await plugin.login(address, username, password);
        this.display();
        plugin.getNotes({ manual: true });
      } catch (e) {
        new Notice(e.message, 10000);
        loginButton.setDisabled(false).setButtonText('Log in');
      }
    };
    new Setting(containerEl)
      .setName('Password')
      .setDesc('Only used to log in. It is not saved.')
      .addText((text) => {
        plain(text).onChange((value) => (password = value));
        text.inputEl.type = 'password';
        text.inputEl.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' && !event.isComposing) login();
        });
      })
      .addButton((button) => {
        loginButton = button.setButtonText('Log in').setCta().onClick(login);
      });

    this.status = new Setting(containerEl)
      .setName('Status')
      .addButton((button) => button.setButtonText('Get notes now').onClick(() => plugin.getNotes({ manual: true })));
    if (plugin.isLoggedIn()) {
      this.status.addButton((button) =>
        button.setButtonText('Log out').onClick(async () => {
          await plugin.logout();
          this.display();
        })
      );
    }
    this.showStatus();

    new Setting(containerEl)
      .setName('Get notes when Obsidian opens')
      .setDesc('Also when you come back to Obsidian.')
      .addToggle((toggle) =>
        toggle.setValue(data.onOpen).onChange(async (value) => {
          data.onOpen = value;
          await plugin.save();
        })
      );

    new Setting(containerEl)
      .setName('Get notes while Obsidian is open')
      .addDropdown((dropdown) => {
        const choices = new Set([0, 5, 10, 30, 60, Number(data.minutes) || 0]);
        for (const minutes of [...choices].sort((a, b) => a - b)) {
          dropdown.addOption(String(minutes), minutes ? `Every ${minutes} minutes` : 'Off');
        }
        dropdown.setValue(String(Number(data.minutes) || 0)).onChange(async (value) => {
          data.minutes = Number(value);
          plugin.startTimer();
          await plugin.save();
        });
      });

    new Setting(containerEl)
      .setName('Book name')
      .setDesc('The name of the pack in Jellyfin.')
      .addText((text) => {
        plain(text).setPlaceholder(DEFAULTS.bookName).setValue(data.bookName);
        // Only when the user is ready, not after every letter.
        text.inputEl.addEventListener('change', () => plugin.setBookName(text.getValue()));
      });
  }

  /** Only changes the text, so nothing that the user is typing gets lost. */
  showStatus() {
    if (!this.status) return;
    const { data } = this.plugin;
    const lines = [];
    if (!this.plugin.isLoggedIn()) lines.push('Not logged in.');
    else if (data.loginEnded) lines.push('Your login has ended. Log in again.');
    else lines.push(`Logged in as ${data.username}.`);
    if (data.updated) lines.push(`Notes last updated: ${new Date(data.updated).toLocaleString()}.`);
    const made = new Date(data.made);
    if (data.made && !isNaN(made)) lines.push(`Pack made: ${made.toLocaleString()}.`);
    this.status.setDesc(lines.join(' '));
  }

  hide() {
    this.status = null;
    super.hide();
  }
}
