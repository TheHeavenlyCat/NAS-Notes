'use strict';
// Runs our plugin inside the real Obsidian app, in a second copy with its own
// temporary profile and vault. The user's own Obsidian is never touched.
// How to run it: see README.md in this folder.

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFileSync } = require('child_process');

const PLUGIN_ID = 'nas-notes';
// Same upper and lower case as in the registry entry for obsidian:// links.
// With another spelling Obsidian would write its own path there again.
const OBSIDIAN = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Obsidian', 'Obsidian.exe');
const USER_PROFILE = path.join(process.env.APPDATA || '', 'obsidian');
const MARKER = 'made-by-real-obsidian-test';
const IPAD = { landscape: [1080, 810], portrait: [810, 1080] };

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(what, test, seconds = 30, pause = 250) {
  const end = Date.now() + seconds * 1000;
  let last = '';
  while (Date.now() < end) {
    try {
      const value = await test();
      if (value) return value;
    } catch (error) {
      if (error.closed) throw error;
      last = ' (' + error.message + ')';
    }
    await sleep(pause);
  }
  throw new Error('Waited ' + seconds + ' s for: ' + what + last);
}

// ---------- processes ----------

// Every running Obsidian process: { id, parent, created, command }.
function listObsidian() {
  const script = "Get-CimInstance Win32_Process -Filter \"Name='Obsidian.exe'\" | ForEach-Object { " +
    "[pscustomobject]@{ id = $_.ProcessId; parent = $_.ParentProcessId; " +
    "created = $_.CreationDate.ToString('o'); command = [string]$_.CommandLine } } | ConvertTo-Json -Compress";
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true }).trim();
  return out ? [].concat(JSON.parse(out)) : [];
}

const usesProfile = (proc, profile) => proc.command.toLowerCase().includes(profile.toLowerCase());
const nameOf = (proc) => proc.id + ' ' + proc.created;

// The processes that are not ours, as sorted "id time" lines.
function otherProcesses(profile, mainId) {
  return listObsidian()
    .filter((p) => !usesProfile(p, profile) && p.id !== mainId && p.parent !== mainId)
    .map(nameOf).sort();
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

// ---------- DevTools connection ----------

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let text = '';
      res.on('data', (part) => { text += part; });
      res.on('end', () => { try { resolve(JSON.parse(text)); } catch (error) { reject(error); } });
    }).on('error', reject);
  });
}

function connect(url, onEvent) {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const waiting = new Map();
    let next = 1;
    const closed = () => Object.assign(new Error('The connection to Obsidian was closed'), { closed: true });
    const send = (method, params = {}, seconds = 60, sessionId = undefined) => new Promise((ok, fail) => {
      if (socket.readyState !== WebSocket.OPEN) return fail(closed());
      const id = next++;
      const timer = setTimeout(() => {
        waiting.delete(id);
        fail(new Error(method + ' gave no answer in ' + seconds + ' s'));
      }, seconds * 1000);
      waiting.set(id, { ok, fail, timer });
      socket.send(JSON.stringify({ id, method, params, sessionId }));
    });
    socket.onopen = () => resolve({ send, close: () => socket.close() });
    socket.onerror = () => reject(new Error('Could not connect to ' + url));
    socket.onclose = () => {
      for (const { fail, timer } of waiting.values()) {
        clearTimeout(timer);
        fail(closed());
      }
      waiting.clear();
    };
    socket.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (!message.id) return onEvent(message);
      const entry = waiting.get(message.id);
      if (!entry) return;
      waiting.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.fail(new Error(message.error.message));
      else entry.ok(message.result);
    };
  });
}

// Runs in the page before anything else, while the window is still hidden.
// Obsidian shows its window with show(), and that takes the keyboard away from
// what the user is doing. In our own test process the window is shown without
// that: small, transparent, not in the taskbar, and clicks go through it. (A
// window that is not shown at all does not draw, so no screenshots.)
const OUT_OF_THE_WAY = `try {
  if (window === window.top) require('@electron/remote').require('vm').runInThisContext(
    "{ const { prototype } = process.mainModule.require('electron').BrowserWindow;" +
    "const showInactive = prototype.realShowInactive = prototype.realShowInactive || prototype.showInactive;" +
    "prototype.show = prototype.showInactive = function () {" +
    "  this.setOpacity(0); this.setIgnoreMouseEvents(true); this.setSkipTaskbar(true); showInactive.call(this); };" +
    "prototype.focus = function () {}; }");
} catch (error) { console.error('OUT_OF_THE_WAY', error); }`;

// Connects to the app and catches its window before it is shown.
async function connectToApp(obs) {
  const version = await waitFor('the DevTools port', () => obs.exited
    ? 'gone' : getJson('http://127.0.0.1:' + obs.port + '/json/version'), 30, 20);
  if (version === 'gone') throw new Error('The second Obsidian stopped at once (exit code ' + obs.exitCode + ')');
  const collect = collectErrors(obs.errors);
  let found;
  const page = new Promise((resolve) => { found = resolve; });
  const browser = await connect(version.webSocketDebuggerUrl, (event) => {
    if (event.method === 'Target.attachedToTarget') {
      const { sessionId, targetInfo } = event.params;
      if (targetInfo.type === 'page') found(sessionId);
      else browser.send('Runtime.runIfWaitingForDebugger', {}, 10, sessionId).catch(() => {});
    } else if (event.sessionId === obs.session) collect(event);
  });
  obs.cdp = {
    send: (method, params, seconds) => browser.send(method, params, seconds, obs.session),
    close: browser.close,
  };
  await browser.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
  obs.session = await Promise.race([page, sleep(30000)]);
  if (!obs.session) throw new Error('Obsidian opened no window');
  await obs.cdp.send('Page.enable');
  await obs.cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: OUT_OF_THE_WAY });
  await obs.cdp.send('Runtime.enable');
  await obs.cdp.send('Log.enable');
  await obs.cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await obs.cdp.send('Runtime.runIfWaitingForDebugger');
  // When we were a moment late, the page was already there: run it now too.
  await obs.cdp.send('Runtime.evaluate', { expression: OUT_OF_THE_WAY });
}

// Collects errors from the console, uncaught errors and failed loads.
function collectErrors(errors) {
  return ({ method, params }) => {
    if (method === 'Runtime.consoleAPICalled' && params.type === 'error') {
      errors.push('console: ' + params.args.map((a) => a.description || a.value || a.type).join(' '));
    } else if (method === 'Runtime.exceptionThrown') {
      const d = params.exceptionDetails;
      errors.push('uncaught: ' + ((d.exception && d.exception.description) || d.text));
    } else if (method === 'Log.entryAdded' && params.entry.level === 'error') {
      errors.push('log: ' + params.entry.text + (params.entry.url ? ' ' + params.entry.url : ''));
    }
  };
}

// ---------- the small functions ----------

// Starts a second Obsidian with its own profile and an empty vault.
async function start({ temp, log = () => {} }) {
  temp = path.resolve(temp);
  const profile = path.join(temp, 'profile');
  const vault = path.join(temp, 'vault');
  if (listObsidian().some((p) => usesProfile(p, profile))) {
    throw new Error('Another Obsidian test is still running in ' + temp + '. If not, run this with --clean first.');
  }
  if (fs.existsSync(temp)) {
    if (!fs.existsSync(path.join(temp, MARKER))) throw new Error('This folder is not from this test: ' + temp);
    fs.rmSync(temp, { recursive: true, force: true });
  }
  fs.mkdirSync(profile, { recursive: true });
  fs.mkdirSync(vault);
  fs.writeFileSync(path.join(temp, MARKER), '');

  // The same app version as the user has. Nothing else is taken from there.
  const packages = fs.existsSync(USER_PROFILE)
    ? fs.readdirSync(USER_PROFILE).filter((n) => /^obsidian-[\d.]+\.asar$/.test(n)) : [];
  packages.sort((a, b) => a.localeCompare(b, 'en', { numeric: true }));
  if (packages.length) {
    const newest = packages[packages.length - 1];
    fs.copyFileSync(path.join(USER_PROFILE, newest), path.join(profile, newest));
  }

  const vaultId = crypto.randomBytes(8).toString('hex');
  fs.writeFileSync(path.join(profile, 'obsidian.json'), JSON.stringify({
    vaults: { [vaultId]: { path: vault, ts: Date.now(), open: true } },
    updateDisabled: true,
  }));
  fs.writeFileSync(path.join(profile, vaultId + '.json'), JSON.stringify({
    x: 0, y: 0, width: 300, height: 200, isMaximized: false, devTools: false, zoom: 0,
  }));

  const before = otherProcesses(profile, -1);
  const port = await freePort();
  const child = spawn(OBSIDIAN, [
    '--user-data-dir=' + profile,
    '--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=' + port,
    // Only this computer can be reached: no NAS, no updates, no internet.
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1 , EXCLUDE localhost',
    '--no-proxy-server',
    // Keep drawing while the window is hidden.
    '--disable-features=CalculateNativeWinOcclusion',
    '--disable-backgrounding-occluded-windows',
    '--disable-renderer-backgrounding',
    '--mute-audio',
  ], { windowsHide: true, stdio: 'ignore' });
  const obs = { temp, profile, vault, port, child, before, errors: [], exited: false };
  child.once('exit', (code) => { obs.exited = true; obs.exitCode = code; });
  child.once('error', (error) => { obs.exited = true; obs.exitCode = error.message; });
  try {
    try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* not important */ }
    await connectToApp(obs);
    await waitUntilLoaded(obs);
    obs.proof = await checkSeparate(obs);
    log('Second Obsidian ' + obs.proof.version + ' runs on its own: process ' + child.pid +
      ', other Obsidian processes unchanged: ' + (before.length || 'none were open'));
    return obs;
  } catch (error) {
    await stop(obs).catch(() => {});
    throw error;
  }
}

// Proves that this is a separate process with its own profile. Throws if not.
async function checkSeparate(obs) {
  const all = listObsidian();
  const main = all.find((p) => p.id === obs.child.pid);
  const own = all.filter((p) => usesProfile(p, obs.profile));
  const others = otherProcesses(obs.profile, obs.child.pid);
  const inside = await evaluate(obs, () => {
    const { remote } = window.electron;
    const win = remote.getCurrentWindow();
    return {
      profile: remote.app.getPath('userData'),
      mainProcess: remote.process.pid,
      vault: window.app.vault.adapter.basePath,
      version: remote.app.getVersion(),
      visible: win.isVisible(),
      focused: win.isFocused(),
    };
  });
  const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  const problems = [];
  if (obs.exited || !main) problems.push('our main process is not running');
  if (inside.mainProcess !== obs.child.pid) problems.push('we talk to another process');
  if (!same(inside.profile, obs.profile)) problems.push('the app uses the profile ' + inside.profile);
  if (!same(inside.vault, obs.vault)) problems.push('the app opened another vault');
  if (JSON.stringify(others) !== JSON.stringify(obs.before)) problems.push('the other Obsidian processes changed');
  if (problems.length) throw new Error('Not separate: ' + problems.join(', '));
  return { ...inside, own: own.map((p) => p.id), others };
}

async function waitUntilLoaded(obs) {
  await waitFor('the vault to load', () => evaluate(obs, () =>
    !!(window.app && window.app.workspace && window.app.workspace.layoutReady && window.app.metadataCache.initialized)), 60);
}

// Runs a function inside Obsidian. Arguments and result must fit in JSON.
async function evaluate(obs, fn, ...args) {
  return evaluateFor(obs, 60, fn, ...args);
}

async function evaluateFor(obs, seconds, fn, ...args) {
  const { result, exceptionDetails } = await obs.cdp.send('Runtime.evaluate', {
    expression: '(' + fn + ')(...' + JSON.stringify(args) + ')',
    awaitPromise: true,
    returnByValue: true,
  }, seconds);
  if (exceptionDetails) {
    const e = exceptionDetails.exception;
    throw new Error('In Obsidian: ' + ((e && (e.description || e.value)) || exceptionDetails.text));
  }
  return result.value;
}

async function screenshot(obs, file) {
  await sleep(500);
  const { data } = await obs.cdp.send('Page.captureScreenshot', { format: 'png' }, 20);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  return file;
}

async function setSize(obs, [width, height]) {
  await obs.cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
  await obs.cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
}

// Obsidian's own mobile mode in iPad size. This loads the page again.
async function useMobile(obs) {
  await setSize(obs, IPAD.landscape);
  const there = await evaluate(obs, () => {
    if (typeof window.app.emulateMobile !== 'function') return false;
    window.oldPage = true;
    setTimeout(() => window.app.emulateMobile(true), 50);
    return true;
  });
  if (!there) return { mobile: false, tablet: false };
  await waitFor('mobile mode', () => evaluate(obs, () => !window.oldPage && !!window.app));
  await waitUntilLoaded(obs);
  return evaluate(obs, () => ({
    mobile: window.app.isMobile === true,
    tablet: document.body.classList.contains('is-tablet'),
  }));
}

// Allows community plugins in the test vault, copies our plugin and turns it on.
async function installPlugin(obs, folder) {
  const target = path.join(obs.vault, '.obsidian', 'plugins', PLUGIN_ID);
  fs.mkdirSync(target, { recursive: true });
  for (const name of ['main.js', 'manifest.json', 'styles.css']) {
    const from = path.join(folder, name);
    if (fs.existsSync(from)) fs.copyFileSync(from, path.join(target, name));
  }
  return evaluate(obs, async (id) => {
    const { plugins } = window.app;
    await plugins.setEnable(true);
    await plugins.loadManifests();
    const on = await plugins.enablePluginAndSave(id);
    const plugin = plugins.plugins[id];
    if (!on || !plugin) throw new Error('Obsidian did not turn the plugin on');
    return plugin.manifest.version;
  }, PLUGIN_ID);
}

// Ends every Obsidian with our temporary profile (only this test starts those)
// and removes the temporary folder.
async function clean(temp) {
  const left = () => listObsidian().filter((p) => usesProfile(p, path.join(temp, 'profile')));
  for (const proc of left()) {
    try { process.kill(proc.id); } catch { /* already gone */ }
  }
  await waitFor('our processes to end', () => left().length === 0, 10);
  if (fs.existsSync(path.join(temp, MARKER))) {
    fs.rmSync(temp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

// Ends only the processes that we started and removes the temporary folders.
async function stop(obs) {
  if (!obs.exited && obs.cdp) {
    await evaluateFor(obs, 3, (id) => {
      const { app, process: main } = window.electron.remote;
      if (main.pid === id) setTimeout(() => app.quit(), 50);
    }, obs.child.pid).catch(() => {});
    await waitFor('Obsidian to close', () => obs.exited, 8).catch(() => {});
  }
  if (obs.cdp) obs.cdp.close();
  await clean(obs.temp);
  const others = otherProcesses(obs.profile, obs.child.pid);
  return { othersSame: JSON.stringify(others) === JSON.stringify(obs.before), others };
}

// ---------- comparing with the originals ----------

const SKIP_FOLDERS = ['node_modules', '__pycache__'];
const SKIP_TYPES = ['exe', 'dll', 'pyc', 'pyd', 'so', 'msi', 'zip', '7z', 'rar', 'gz', 'tar', 'iso', 'bin'];
const IMAGES = ['png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'bmp', 'avif'];
const typeOf = (file) => path.posix.extname(file).slice(1).toLowerCase();
const nameOnly = (file) => path.posix.basename(file).toLowerCase();

// The files that should be on the iPad: Map of path -> { file, hash, mtime }.
// Follows "What is left out by the packer" in SPEC.md.
function readOriginals(folder, leaveOut = []) {
  const result = new Map();
  const walk = (dir, inside) => {
    const items = fs.readdirSync(dir, { withFileTypes: true });
    if (items.some((i) => i.name === 'pyvenv.cfg')) return;
    for (const item of items) {
      const name = inside + item.name;
      const file = path.join(dir, item.name);
      if (item.name.startsWith('.') || leaveOut.includes(name)) continue;
      if (item.isDirectory()) {
        if (!SKIP_FOLDERS.includes(item.name)) walk(file, name + '/');
      } else if (item.isFile() && typeOf(name) && !SKIP_TYPES.includes(typeOf(name))) {
        result.set(name.normalize('NFC'), describe(file));
      }
    }
  };
  walk(folder, '');
  return result;
}

// Everything in the test vault, except what belongs to Obsidian itself.
function readVault(folder) {
  const files = new Map();
  const empty = [];
  const walk = (dir, inside) => {
    const items = fs.readdirSync(dir, { withFileTypes: true });
    if (inside && !items.length) empty.push(inside);
    for (const item of items) {
      if (!inside && ['.obsidian', '.trash'].includes(item.name)) continue;
      const file = path.join(dir, item.name);
      if (item.isDirectory()) walk(file, inside + item.name + '/');
      else files.set(inside + item.name, describe(file));
    }
  };
  walk(folder, '');
  return { files, empty };
}

function describe(file) {
  const hash = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  return { file, hash, mtime: fs.statSync(file).mtimeMs };
}

// When you leave a canvas, Obsidian saves it once in its own layout (other line
// breaks, same data). It does that without our plugin too.
function sameCanvas(a, b) {
  const data = ({ file }) => JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')));
  try { return data(a) === data(b); } catch { return false; }
}

// `opened` are the files that the test opened before.
function compare(expected, vault, opened = []) {
  const { files, empty } = readVault(vault);
  const resaved = opened.filter((n) => typeOf(n) === 'canvas' && expected.has(n) && files.has(n) &&
    files.get(n).hash !== expected.get(n).hash && sameCanvas(files.get(n), expected.get(n)));
  const names = [...expected.keys()].filter((n) => !resaved.includes(n));
  return {
    same: names.filter((n) => files.has(n) && files.get(n).hash === expected.get(n).hash).length,
    missing: names.filter((n) => !files.has(n)),
    different: names.filter((n) => files.has(n) && files.get(n).hash !== expected.get(n).hash),
    extra: [...files.keys()].filter((n) => !expected.has(n)),
    empty,
    resaved,
    // A ZIP keeps times in steps of 2 seconds.
    wrongTime: names.filter((n) => files.has(n) && Math.abs(files.get(n).mtime - expected.get(n).mtime) > 2000),
  };
}

// Our own list of links in the originals: { note, target, image }. Only links
// to a file that exists; everything between code signs is skipped.
function findLinks(expected) {
  const byName = new Set([...expected.keys()].map(nameOnly));
  const links = [];
  for (const [note, { file }] of expected) {
    if (typeOf(note) !== 'md') continue;
    const text = fs.readFileSync(file, 'utf8')
      .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '')
      .replace(/^[ \t>]*(```|~~~)[\s\S]*?^[ \t>]*\1/gm, '').replace(/(`+)[^`][\s\S]*?\1/g, '')
      .replace(/%%[\s\S]*?%%/g, '').replace(/<!--[\s\S]*?-->/g, '');
    for (const [, embed, inside] of text.matchAll(/(!?)\[\[([^\[\]\n]+)\]\]/g)) {
      const target = inside.split('|')[0].replace(/\\$/, '').split('#')[0].trim().normalize('NFC');
      const name = target && nameOnly(target);
      if (!name || !(byName.has(name) || byName.has(name + '.md'))) continue;
      links.push({ note, target, image: !!embed && IMAGES.includes(typeOf(target)) });
    }
  }
  return links;
}

// ---------- the scenario ----------

async function getNotes(obs, manual) {
  const begin = Date.now();
  const answer = await evaluateFor(obs, 900, async (id, manual) => {
    const plugin = window.app.plugins.plugins[id];
    for (let i = 0; ; i++) {
      const result = await plugin.getNotes({ manual });
      if (result.state !== 'busy' || i > 300) return result;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }, PLUGIN_ID, manual);
  answer.seconds = (Date.now() - begin) / 1000;
  return answer;
}

const showAnswer = (a) => `${a.state}, added ${a.added}, changed ${a.changed}, removed ${a.removed}, ` +
  `kept ${a.kept}, ${a.seconds.toFixed(1)} s, "${a.message}"`;

// Waits until Obsidian has put every note in its index.
function waitForIndex(obs, notes) {
  return waitFor('the index', () => evaluate(obs, (notes) => {
    const { metadataCache: cache, vault } = window.app;
    return notes.every((n) => {
      const file = vault.getFileByPath(n);
      return file && cache.getFileCache(file) && cache.resolvedLinks[n];
    });
  }, notes), 180);
}

function checkLinks(obs, links) {
  return evaluate(obs, (links) => {
    const { metadataCache: cache } = window.app;
    const bad = links.filter(({ note, target }) => {
      const found = cache.getFirstLinkpathDest(target, note);
      const wanted = target.split('/').pop().toLowerCase();
      return !found || !(cache.resolvedLinks[note] || {})[found.path] ||
        ![wanted, wanted + '.md'].includes(found.name.toLowerCase());
    });
    return bad.map((l) => l.note + ' -> ' + l.target);
  }, links);
}

// A word that is in a few notes, and the notes where it must be found.
function chooseWord(expected, word) {
  const texts = [...expected].filter(([n]) => typeOf(n) === 'md')
    .map(([n, { file }]) => [n, fs.readFileSync(file, 'utf8').toLowerCase()]);
  const notesWith = (w) => texts.filter(([, text]) => text.includes(w)).map(([n]) => n);
  if (word) return { word, notes: notesWith(word.toLowerCase()) };
  const counts = new Map();
  for (const [, text] of texts) {
    if (text.length > 200000) continue;
    for (const w of new Set(text.match(/[a-z]{5,}/g))) counts.set(w, (counts.get(w) || 0) + 1);
  }
  const few = [...counts].filter(([, n]) => n <= 20).sort((a, b) => b[1] - a[1])[0];
  return few ? { word: few[0], notes: notesWith(few[0]) } : { word: '', notes: [] };
}

// Uses Obsidian's own search panel and returns the paths it found.
async function search(obs, word) {
  await evaluate(obs, (word) => {
    window.app.internalPlugins.getPluginById('global-search').instance.openGlobalSearch('"' + word + '"');
  }, word);
  let last = '';
  let calm = 0;
  return waitFor('the search', async () => {
    const found = await evaluate(obs, () => {
      const leaf = window.app.workspace.getLeavesOfType('search')[0];
      return [...leaf.view.dom.resultDomLookup.keys()].map((f) => f.path).sort();
    });
    calm = JSON.stringify(found) === last ? calm + 1 : 0;
    last = JSON.stringify(found);
    return calm >= 6 && found;
  }, 60);
}

// Opens a note for reading and tells how many of its pictures are visible.
async function openNote(obs, file) {
  await evaluate(obs, async (file) => {
    const { workspace, vault } = window.app;
    if (workspace.leftSplit) workspace.leftSplit.collapse();
    const leaf = workspace.getLeaf(false);
    await leaf.openFile(vault.getFileByPath(file), { state: { mode: 'preview' } });
  }, file);
  await sleep(1500);
  return evaluate(obs, () => {
    const { view } = window.app.workspace.getMostRecentLeaf();
    // The editor behind the reading view has the same pictures, but hidden.
    const pictures = [...view.containerEl.querySelectorAll('.internal-embed img')].filter((p) => p.getClientRects().length);
    return { file: view.file && view.file.path, type: view.getViewType(),
      pictures: pictures.length, visible: pictures.filter((p) => p.complete && p.naturalWidth > 0).length };
  });
}

// The complete test. Returns { ok, checks, shots, errors, othersSame }.
async function runScenario(options) {
  const { address, user, passwordFile, originals, plugin, shots, temp, pack, changedPack, changedOriginals,
    leaveOut = [], word = '', log = console.log } = options;
  const checks = [];
  const pictures = [];
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok: !!ok, detail });
    log((ok ? 'ok    ' : 'FAIL  ') + name + (detail ? ': ' + detail : ''));
  };
  // At most a few names, never the content of a note.
  const some = (list) => list.length + (list.length ? ' (' + list.slice(0, 5).join(', ') + ')' : '');
  const shoot = async (obs, name) => {
    const number = String(pictures.length + 1).padStart(2, '0');
    pictures.push(await screenshot(obs, path.join(shots, number + '-' + name + '.png')));
  };

  const checkFiles = async (obs, expected, when, opened) => {
    const c = compare(expected, obs.vault, opened);
    check(when + ': every file is the same (SHA-256)', c.same + c.resaved.length === expected.size && !c.extra.length && !c.empty.length,
      `${c.same} of ${expected.size} the same, missing ${some(c.missing)}, different ${some(c.different)}, ` +
      `extra ${some(c.extra)}, empty folders ${some(c.empty)}` +
      (c.resaved.length ? `, opened canvas that Obsidian saved again with the same data ${some(c.resaved)}` : ''));
    check(when + ': the files have their own dates', !c.wrongTime.length, 'wrong ' + some(c.wrongTime));
    // A missing note is reported above, do not wait for it here.
    const notes = [...expected.keys()].filter((n) => typeOf(n) === 'md' && !c.missing.includes(n));
    await waitForIndex(obs, notes).then(
      () => check(when + ': all notes are in the index', true, String(notes.length)),
      (error) => check(when + ': all notes are in the index', false, error.message));
    const links = findLinks(expected);
    const bad = await checkLinks(obs, links);
    check(when + ': links and embeds are resolved', links.length && !bad.length,
      `${links.length} links, ${links.filter((l) => l.image).length} of them pictures, not resolved ${some(bad)}`);
    return links;
  };

  const expected = readOriginals(originals, leaveOut);
  const obs = await start({ temp, log });
  const onBreak = () => stop(obs).finally(() => process.exit(130));
  process.once('SIGINT', onBreak);
  const packBefore = pack + '.before';
  let ended;
  try {
    check('separate process and profile', true, `process ${obs.proof.mainProcess}, Obsidian ${obs.proof.version}`);
    const mode = await useMobile(obs);
    check('mobile mode in iPad size', mode.mobile && mode.tablet, JSON.stringify(mode));
    check('plugin is on', true, 'version ' + await installPlugin(obs, plugin));

    const password = fs.readFileSync(passwordFile, 'utf8').trim();
    await evaluate(obs, (id, ...login) => window.app.plugins.plugins[id].login(...login).then(() => true),
      PLUGIN_ID, address, user, password);
    check('login', true);

    const first = await getNotes(obs, true);
    check('first run', first.state === 'updated' && first.added === expected.size, showAnswer(first));
    const links = await checkFiles(obs, expected, 'first run');

    const wanted = chooseWord(expected, word);
    const found = await search(obs, wanted.word);
    const lost = wanted.notes.filter((n) => !found.includes(n));
    check('search', wanted.notes.length && !lost.length,
      `${found.length} files found, ${wanted.notes.length} notes expected, not found ${some(lost)}`);
    await shoot(obs, 'search');

    const most = (list) => {
      const counts = new Map();
      for (const { note } of list) counts.set(note, (counts.get(note) || 0) + 1);
      return [...counts].sort((a, b) => b[1] - a[1]).map(([note]) => note)[0];
    };
    const open = [most(links.filter((l) => l.image)), most(links.filter((l) => !l.image)),
      [...expected.keys()].find((n) => typeOf(n) === 'md' && /[^\x00-\x7f]/.test(n)),
      [...expected.keys()].find((n) => typeOf(n) === 'canvas')];
    for (const file of new Set(open.filter(Boolean))) {
      const shown = await openNote(obs, file);
      const images = new Set(links.filter((l) => l.note === file && l.image).map((l) => l.target)).size;
      check('open ' + file, shown.file === file && shown.visible === shown.pictures && (!images || shown.pictures > 0),
        `${shown.type}, ${shown.visible} of ${shown.pictures} pictures visible`);
      await shoot(obs, 'open-' + typeOf(file));
    }
    await setSize(obs, IPAD.portrait);
    await openNote(obs, open.find(Boolean));
    await shoot(obs, 'portrait');
    await setSize(obs, IPAD.landscape);
    await evaluate(obs, (id) => { window.app.setting.open(); window.app.setting.openTabById(id); }, PLUGIN_ID);
    await shoot(obs, 'settings');
    await evaluate(obs, () => window.app.setting.close());

    const times = () => JSON.stringify([...readVault(obs.vault).files.values()].map(({ file }) => fs.statSync(file).ctimeMs));
    const before = times();
    const second = await getNotes(obs, true);
    const quiet = await getNotes(obs, false);
    const nothing = (a) => a.state === 'same' && !a.added && !a.changed && !a.removed && !a.kept;
    check('second run, nothing changed', nothing(second), showAnswer(second));
    check('automatic run, nothing changed', nothing(quiet), showAnswer(quiet));
    check('nothing was written again', times() === before);

    if (changedPack) {
      const next = readOriginals(changedOriginals, leaveOut);
      const names = [...next.keys()];
      const added = names.filter((n) => !expected.has(n)).length;
      const changed = names.filter((n) => expected.has(n) && expected.get(n).hash !== next.get(n).hash).length;
      const removed = [...expected.keys()].filter((n) => !next.has(n)).length;
      // Like the laptop does it: write a .part next to it, then rename.
      const old = fs.statSync(pack).mtimeMs;
      fs.copyFileSync(changedPack, pack + '.part');
      const now = new Date(Math.max(Date.now(), old + 2000));
      fs.utimesSync(pack + '.part', now, now);
      fs.renameSync(pack, packBefore);
      fs.renameSync(pack + '.part', pack);
      const third = await getNotes(obs, true);
      check('changed pack', third.state === 'updated' && third.added === added && third.changed === changed &&
        third.removed === removed, `${showAnswer(third)}; expected ${added}, ${changed}, ${removed}`);
      // Same content with only a new date is not fetched again, so its date stays.
      for (const n of names) {
        if (expected.has(n) && expected.get(n).hash === next.get(n).hash) next.get(n).mtime = expected.get(n).mtime;
      }
      const newLinks = await checkFiles(obs, next, 'changed pack', open);
      // Best a note with a picture that is different now.
      const other = new Set(names.filter((n) => !expected.has(n) || expected.get(n).hash !== next.get(n).hash).map(nameOnly));
      const file = most(newLinks.filter((l) => l.image && other.has(nameOnly(l.target)))) || most(newLinks);
      const shown = file && await openNote(obs, file);
      if (file) check('open ' + file + ' again', shown.visible === shown.pictures, `${shown.visible} of ${shown.pictures} pictures visible`);
      await shoot(obs, 'after-change');
    }
    const ours = obs.errors.filter((e) => /nas.notes/i.test(e));
    check('no errors from the plugin in the console', !ours.length, some(ours));
  } catch (error) {
    check('the test could go on', false, error.message);
    await shoot(obs, 'problem').catch(() => {});
  } finally {
    process.removeListener('SIGINT', onBreak);
    ended = await stop(obs);
    if (changedPack && fs.existsSync(packBefore)) fs.renameSync(packBefore, pack);
  }
  check('the other Obsidian processes are the same as before', ended.othersSame, ended.others.length + ' processes');
  check('temporary folders are gone', !fs.existsSync(temp));
  return { ok: checks.every((c) => c.ok), checks, shots: pictures, errors: obs.errors, othersSame: ended.othersSame };
}

// Makes the example vault and starts the fake Jellyfin, runs the scenario, cleans up.
async function runExample(options) {
  const folder = path.resolve(options.temp) + '-example';
  if (fs.existsSync(folder)) {
    if (!fs.existsSync(path.join(folder, MARKER))) throw new Error('This folder is not from this test: ' + folder);
    fs.rmSync(folder, { recursive: true, force: true });
  }
  fs.mkdirSync(path.join(folder, 'served'), { recursive: true });
  fs.writeFileSync(path.join(folder, MARKER), '');
  let server;
  try {
    const example = path.join(folder, 'example');
    execFileSync('python', [path.join(__dirname, 'make_pack.py'), '--out', example], { windowsHide: true });
    const files = JSON.parse(fs.readFileSync(path.join(example, 'expected.json'), 'utf8'));
    const pack = path.join(folder, 'served', path.basename(files.one.pack));
    fs.copyFileSync(files.one.pack, pack);
    const passwordFile = path.join(folder, 'password.txt');
    const [port, control] = [await freePort(), await freePort()];
    server = spawn('python', [path.join(__dirname, 'fake_jellyfin.py'), '--folder', path.dirname(pack), '--port', port,
      '--control-port', control, '--user', 'test', '--password-file', passwordFile], { windowsHide: true, stdio: 'ignore' });
    const address = 'http://127.0.0.1:' + port;
    await waitFor('the fake Jellyfin', () => new Promise((resolve, reject) => {
      http.get(address, (res) => { res.resume(); resolve(true); }).on('error', reject);
    }), 20);
    return await runScenario({ ...options, address, user: 'test', passwordFile, originals: files.one.vault, pack,
      changedPack: files.next.pack, changedOriginals: files.next.vault });
  } finally {
    if (server) server.kill();
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
}

const HELP = `node tests/real_obsidian.js --example
node tests/real_obsidian.js --clean
node tests/real_obsidian.js --address URL --user NAME --password-file FILE --originals FOLDER
     [--pack FILE --changed-pack FILE --changed-originals FOLDER]
Also: [--plugin FOLDER] [--shots FOLDER] [--temp FOLDER] [--word WORD] [--leave-out PATH]...`;

async function main() {
  const text = { type: 'string' };
  const { values } = require('util').parseArgs({ options: {
    example: { type: 'boolean' }, clean: { type: 'boolean' }, help: { type: 'boolean' }, address: text, user: text, 'password-file': text,
    originals: text, pack: text, 'changed-pack': text, 'changed-originals': text, plugin: text, shots: text,
    temp: text, word: text, 'leave-out': { type: 'string', multiple: true },
  } });
  const temp = path.resolve(values.temp || path.join(os.tmpdir(), 'nas-notes-obsidian'));
  const options = {
    temp, word: values.word, leaveOut: values['leave-out'],
    plugin: path.resolve(values.plugin || path.join(__dirname, '..', 'plugin')),
    shots: path.resolve(values.shots || temp + '-screenshots'),
  };
  let result;
  if (values.clean) {
    await clean(temp);
    console.log('Clean: nothing of this test runs in ' + temp);
    return;
  } else if (values.example) {
    result = await runExample(options);
  } else if (!values.help && values.address && values.user && values['password-file'] && values.originals &&
      !values.pack === !values['changed-pack'] && !values.pack === !values['changed-originals']) {
    result = await runScenario({ ...options, address: values.address, user: values.user,
      passwordFile: values['password-file'], originals: values.originals, pack: values.pack,
      changedPack: values['changed-pack'], changedOriginals: values['changed-originals'] });
  } else {
    console.log(HELP);
    process.exitCode = values.help ? 0 : 1;
    return;
  }
  const bad = result.checks.filter((c) => !c.ok).length;
  console.log(`\n${result.checks.length - bad} checks ok, ${bad} failed. Screenshots: ${options.shots}`);
  for (const error of new Set(result.errors)) console.log('Console error: ' + error.slice(0, 500));
  if (!result.ok) process.exitCode = 1;
}

module.exports = { start, evaluate, evaluateFor, screenshot, setSize, useMobile, installPlugin, stop, clean, runScenario, runExample, IPAD };

if (require.main === module) {
  main().catch((error) => {
    console.error('FAIL  ' + (error.stack || error));
    process.exitCode = 1;
  });
}
