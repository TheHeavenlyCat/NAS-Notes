'use strict';
// In the real Obsidian: what happens to a note that is open, and to a canvas with that note,
// when a new version comes from the laptop. Run: node tests/real_edit.js

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawn } = require('node:child_process');
const real = require('./real_obsidian.js');

const NAME = 'Obsidian Notes.mobi';
const PORT = 8231;
const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'nas-notes-edit-'));
const served = path.join(folder, 'served');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failed = 0;

function check(what, ok, about = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'ok   ' : 'FAIL '} ${what}${about === '' ? '' : ': ' + about}`);
}

/** Uses the real laptop script, so this tests the whole way. */
function pack(files) {
  const vault = path.join(folder, 'laptop');
  fs.rmSync(vault, { recursive: true, force: true });
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(vault, name)), { recursive: true });
    fs.writeFileSync(path.join(vault, name), text);
  }
  const config = path.join(folder, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ vault, to: served }));
  execFileSync('python', ['-X', 'utf8', '-B', path.join(__dirname, '../laptop/pack_notes.py'), '--config', config, '--force'],
    { env: { ...process.env, NAS_NOTES_DATA: path.join(folder, 'data') }, windowsHide: true });
}

const card = (y, file) => ({ id: 'n' + y, type: 'file', file, x: 0, y, width: 400, height: 300 });
const canvas = JSON.stringify({ nodes: [card(0, 'Note.md')], edges: [] }, null, '\t');

async function main() {
  fs.mkdirSync(served);
  pack({ 'Note.md': '# Note\n\nline one\n\nline two\n', 'Other.md': 'see [[Note]]\n', 'Board.canvas': canvas });
  const passwordFile = path.join(folder, 'password.txt');
  const server = spawn('python', [path.join(__dirname, 'fake_jellyfin.py'), '--folder', served, '--port', PORT, '--control-port', PORT + 1,
    '--user', 'test', '--password-file', passwordFile], { windowsHide: true, stdio: 'ignore' });
  let obs;
  try {
    await sleep(1500);
    obs = await real.start({ temp: path.join(os.tmpdir(), 'nas-notes-edit-obsidian') });
    await real.useMobile(obs);
    await real.installPlugin(obs, path.join(__dirname, '../plugin'));
    const read = (name) => (fs.existsSync(path.join(obs.vault, name)) ? fs.readFileSync(path.join(obs.vault, name), 'utf8') : null);
    const kept = () => {
      const dir = path.join(obs.vault, 'Edited on this device');
      return fs.existsSync(dir) ? fs.readdirSync(dir).sort().map((n) => fs.readFileSync(path.join(dir, n), 'utf8')) : [];
    };
    const get = (manual) => real.evaluateFor(obs, 60, (m) => window.app.plugins.plugins['nas-notes'].getNotes({ manual: m }), manual);
    const type = (text) => real.evaluate(obs, (t) => {
      const editor = window.app.workspace.getMostRecentLeaf().view.editor;
      editor.replaceRange(t, { line: editor.lastLine(), ch: 0 });
    }, text);
    const editorText = () => real.evaluate(obs, () => window.app.workspace.getMostRecentLeaf().view.editor.getValue());
    const open = () => real.evaluate(obs, async () => {
      const leaf = window.app.workspace.getLeaf(false);
      await leaf.openFile(window.app.vault.getFileByPath('Note.md'), { state: { mode: 'source' } });
    });

    await real.evaluate(obs, (a, u, p) => window.app.plugins.plugins['nas-notes'].login(a, u, p).then(() => true),
      'http://127.0.0.1:' + PORT, 'test', fs.readFileSync(passwordFile, 'utf8').trim());
    let result = await get(true);
    check('first run', result.added === 3, result.message);
    // A bookmark and the canvas both point to the note.
    await real.evaluate(obs, async () => {
      const bookmarks = window.app.internalPlugins.getPluginById('bookmarks');
      if (!bookmarks.enabled) await bookmarks.enable(true);
      bookmarks.instance.addItem({ type: 'file', path: 'Note.md', ctime: Date.now() });
    });
    await open();

    // 1. Typed and saved, then a new version from the laptop.
    await type('typed on the iPad\n');
    await sleep(3500);
    check('Obsidian saved what was typed', read('Note.md').includes('typed on the iPad'));
    pack({ 'Note.md': '# Note\n\nline one, new\n\nline two\n', 'Other.md': 'see [[Note]]\n', 'Board.canvas': canvas });
    result = await get(false);
    check('new version', result.state === 'updated' && result.kept === 1, result.message);
    await sleep(3500);
    check('the note has the text of the laptop, also later', read('Note.md') === '# Note\n\nline one, new\n\nline two\n');
    check('the open editor shows it too', (await editorText()).includes('line one, new') && !(await editorText()).includes('typed'));
    check('the own version is kept', kept().length === 1 && kept()[0].includes('typed on the iPad'));
    check('the canvas did not change', read('Board.canvas') === canvas);
    const bookmark = await real.evaluate(obs, () => window.app.internalPlugins.getPluginById('bookmarks').instance.items.map((i) => i.path));
    check('the bookmark still points to the note', bookmark.join() === 'Note.md', bookmark.join());

    // 2. Typed but not saved yet, while the new version comes in.
    pack({ 'Note.md': '# Note\n\nline one, newest\n\nline two\n', 'Other.md': 'see [[Note]]\n', 'Board.canvas': canvas });
    await type('not saved yet\n');
    result = await get(false);
    await sleep(3500);
    const all = [read('Note.md'), ...kept()].join('\n---\n');
    check('text that was not saved yet is not lost', all.includes('not saved yet'), result.message);
    check('the new text of the laptop is there', read('Note.md').includes('line one, newest'));

    // 3. The note is open and gone on the laptop.
    pack({ 'Other.md': 'see [[Note]]\n', 'Board.canvas': canvas });
    await type('still mine\n');
    await sleep(3500);
    result = await get(false);
    await sleep(3000);
    check('a removed note with own text is kept', kept().some((t) => t.includes('still mine')), result.message);
    check('and is gone from its old place', read('Note.md') === null);
    result = await get(true);
    check('after that everything is up to date', result.state === 'same', result.message);
  } finally {
    if (obs) await real.stop(obs);
    server.kill();
    await sleep(300);
    fs.rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  }
  console.log(failed ? `${failed} checks failed` : 'All checks ok');
  process.exitCode = failed ? 1 : 0;
}

main().catch((error) => {
  console.error('FAIL ', error);
  process.exitCode = 1;
});
