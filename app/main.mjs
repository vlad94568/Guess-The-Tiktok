// Guess The TikTok — desktop app.
//
// One process does everything the .cmd launcher used to arrange by hand:
//   1. runs the scraper server (scraper/server.mjs) in-process on localhost:8787,
//   2. drives TikTok with Electron's own Chromium (electron-browser.mjs) instead of Playwright,
//   3. shows the host screen (docs/host.html) in its own window,
//   4. on quit, closes the scraper and deletes every scraped result — the "STOP" step.
//
// Players are unaffected: they still join on their phones through GitHub Pages.

import { app, BrowserWindow, Menu, dialog, shell } from 'electron';
import { createWriteStream, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { format } from 'node:util';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PORT = 8787;
const HOST_URL = `http://localhost:${PORT}/host.html`;
const APP_NAME = 'Guess The TikTok';

app.setName(APP_NAME);

// ---------------------------------------------------------------------------
// Data + logs live in the per-user app folder. The install folder is read-only
// (and inside an asar archive), so the scraper's cache and cookies cannot go there.
// ---------------------------------------------------------------------------
const DATA_DIR = path.join(app.getPath('userData'), 'scraper');
const LOG_DIR = path.join(app.getPath('userData'), 'logs');
process.env.WHOSE_TIKTOK_DATA_DIR = DATA_DIR;

// Tee console output to a log file, so a friend whose game misbehaves can send it over.
// Truncated on every start: it only ever needs to describe the current session.
mkdirSync(LOG_DIR, { recursive: true });
const logFile = createWriteStream(path.join(LOG_DIR, 'last-session.log'), { flags: 'w' });
for (const level of ['log', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    original(...args);
    logFile.write(`${new Date().toISOString()} ${format(...args)}\n`);
  };
}

let mainWindow = null;
let server = null;

if (!app.requestSingleInstanceLock()) {
  // A second launch just focuses the first window instead of fighting over the port.
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.whenReady().then(boot);
}

async function boot() {
  // Imported only now, after WHOSE_TIKTOK_DATA_DIR is set: both modules read it at load.
  const { setBrowserLauncher } = await import('../scraper/tiktok.mjs');
  const { makeElectronLauncher } = await import('./electron-browser.mjs');
  setBrowserLauncher(makeElectronLauncher());
  const { startServer } = await import('../scraper/server.mjs');

  // Safety net for the quit cleanup below: if the app crashed or was force-killed last
  // time, the previous party's scraped results are still on disk. Bin them now.
  const { purgeCache } = await import('../scraper/cache.mjs');
  const leftover = await purgeCache();
  if (leftover) console.log(`[app] start: removed ${leftover} scraped result(s) left by an earlier session`);

  try {
    server = await startServer({ port: PORT });
  } catch (err) {
    const busy = err?.code === 'EADDRINUSE';
    dialog.showErrorBox(
      busy ? `${APP_NAME} can't start` : `${APP_NAME} failed to start`,
      busy
        ? `Something else is already using port ${PORT}.\n\n` +
            'Usually that is the old "START HERE - Host a game.cmd" window. ' +
            'Run "STOP - End game.cmd" (or close that window), then open the app again.'
        : String(err?.message || err)
    );
    app.exit(1);
    return;
  }

  buildMenu();
  createWindow();
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 900,
    minHeight: 600,
    title: APP_NAME,
    backgroundColor: '#0e0e11', // --bg in docs/css/style.css, so there is no white flash
    autoHideMenuBar: true,
    icon: path.join(HERE, '..', 'build', 'icon.png'), // the installed .exe has it embedded too
    webPreferences: {
      preload: path.join(HERE, 'preload.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // The round's TikTok should start playing on its own, as it does after a click in Chrome.
      autoplayPolicy: 'no-user-gesture-required',
    },
  });

  const wc = mainWindow.webContents;

  // Links (e.g. "watch on TikTok") open in the real browser, never inside the app.
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (!url.startsWith(`http://localhost:${PORT}/`)) {
      e.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    }
  });

  mainWindow.loadURL(HOST_URL);

  // Hidden scraper windows also count as windows, so 'window-all-closed' is not a
  // reliable signal mid-scrape. Closing the host window IS quitting.
  mainWindow.on('closed', () => {
    mainWindow = null;
    app.quit();
  });
}

function buildMenu() {
  const template = [
    {
      label: 'Game',
      submenu: [
        { label: 'Reload host screen', accelerator: 'CmdOrCtrl+R', click: () => mainWindow?.reload() },
        { label: 'Full screen', accelerator: 'F11', click: () => mainWindow?.setFullScreen(!mainWindow.isFullScreen()) },
        { type: 'separator' },
        { label: 'Open log folder', click: () => shell.openPath(LOG_DIR) },
        { label: 'Open players’ join page', click: () => shell.openExternal('https://vlad94568.github.io/Guess-The-Tiktok/play.html') },
        { type: 'separator' },
        { role: 'quit', label: 'Quit' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { role: 'resetZoom' },
        { type: 'separator' },
        { role: 'toggleDevTools' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------------------------------------------------------------------------
// Quit = STOP. Close the scraper's browser and delete every scraped result, so
// "the game is over" and "the players' data is gone" are the same event.
// ---------------------------------------------------------------------------
let quitting = false;
app.on('before-quit', (e) => {
  if (!server) return;
  // Hold EVERY quit request until cleanup is done, not just the first: closing the window
  // fires app.quit() twice (our 'closed' handler, then Electron's default
  // window-all-closed), and letting the second through kills the cleanup half-way.
  // app.exit() at the end bypasses this handler.
  e.preventDefault();
  if (quitting) return;
  quitting = true;
  (async () => {
    try {
      await Promise.race([server.stop(), new Promise((r) => setTimeout(r, 5000))]);
      const { purgeCache } = await import('../scraper/cache.mjs');
      const n = await purgeCache();
      console.log(`[app] quit: removed ${n} scraped result${n === 1 ? '' : 's'}`);
    } catch (err) {
      console.error('[app] cleanup on quit failed:', String(err?.message || err));
    } finally {
      logFile.end(() => app.exit(0));
    }
  })();
});
