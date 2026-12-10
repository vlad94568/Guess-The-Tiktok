// Electron backend for the scraper's browser (see setBrowserLauncher in scraper/tiktok.mjs).
//
// tiktok.mjs was written against Playwright. Rather than fork the scraping logic, this file
// implements the small slice of Playwright it actually uses, on top of hidden Electron
// windows:
//
//   context: newPage(), close(), on('close')
//   page:    on('request'), goto() -> { status() }, evaluate(fn, arg), waitForTimeout(), close()
//
// That keeps every TikTok-specific decision in one file and lets the installed app drop
// Playwright and its ~150 MB browser download: Electron already ships a Chromium.
//
// Each page is a hidden BrowserWindow on one persistent session partition, so TikTok's
// cookies survive between scrapes and app restarts, exactly like the Playwright profile.

import { BrowserWindow, session } from 'electron';

const PARTITION = 'persist:tiktok-scraper';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** @returns {(opts: { userAgent: string }) => Promise<object>} a launcher for setBrowserLauncher */
export function makeElectronLauncher() {
  return async ({ userAgent }) => {
    const ses = session.fromPartition(PARTITION);
    ses.setUserAgent(userAgent, 'en-US');
    // Nothing on TikTok needs a camera, notifications or the like; never let it ask.
    ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));

    // One webRequest listener per session is all Electron allows, so it fans out to the
    // page that issued the request.
    const requestListeners = new Map(); // webContentsId -> (url) => void
    ses.webRequest.onBeforeRequest((details, cb) => {
      const fn = requestListeners.get(details.webContentsId);
      if (fn) {
        try {
          fn(details.url);
        } catch {
          // a listener bug must never stall the request
        }
      }
      cb({});
    });

    const pages = new Set();
    const closeHandlers = [];
    let closed = false;

    function newPage() {
      if (closed) throw new Error('browser context is closed');

      const win = new BrowserWindow({
        show: false,
        width: 1280,
        height: 900,
        webPreferences: {
          session: ses,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          // Hidden windows are throttled by default; the pagination loop runs on page
          // timers, so throttling would stretch every scrape.
          backgroundThrottling: false,
        },
      });
      const wc = win.webContents;
      const wcId = wc.id;
      wc.setAudioMuted(true);
      wc.setWindowOpenHandler(() => ({ action: 'deny' }));

      const page = {
        on(event, fn) {
          if (event === 'request') requestListeners.set(wcId, (url) => fn({ url: () => url }));
        },

        // Resolves at DOMContentLoaded, like Playwright's waitUntil: 'domcontentloaded'.
        // Error messages mirror Playwright's ("Timeout ... exceeded") because tiktok.mjs maps
        // /timeout/ to the TIMEOUT code.
        goto(url, { timeout = 30_000 } = {}) {
          return new Promise((resolve, reject) => {
            let status = null;
            let settled = false;
            const onNavigate = (_e, _url, code) => {
              status = code;
            };
            const onReady = () => finish();
            const onFail = (_e, code, desc, _url, isMainFrame) => {
              // -3 = ERR_ABORTED: a client-side redirect replaced the navigation; the
              // replacement still reports through did-navigate/dom-ready.
              if (isMainFrame && code !== -3) finish(new Error(`navigation failed: ${desc} (${code})`));
            };
            const timer = setTimeout(() => finish(new Error(`Timeout ${timeout}ms exceeded`)), timeout);
            function finish(err) {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              if (!wc.isDestroyed()) {
                wc.off('did-navigate', onNavigate);
                wc.off('dom-ready', onReady);
                wc.off('did-fail-load', onFail);
              }
              if (err) reject(err);
              else resolve({ status: () => status });
            }
            wc.on('did-navigate', onNavigate);
            wc.on('dom-ready', onReady);
            wc.on('did-fail-load', onFail);
            // Failures surface through did-fail-load; the promise itself only resolves at
            // full load, which is later than we want to wait.
            wc.loadURL(url).catch(() => {});
          });
        },

        // Same contract as Playwright: fn is serialised and run in the page with one
        // JSON-serialisable argument; a returned promise is awaited.
        async evaluate(fn, arg) {
          if (wc.isDestroyed()) throw new Error('page is closed');
          const call = `(${fn.toString()})(${arg === undefined ? '' : JSON.stringify(arg)})`;
          return wc.executeJavaScript(call, true);
        },

        waitForTimeout: sleep,

        async close() {
          requestListeners.delete(wcId);
          pages.delete(page);
          if (!win.isDestroyed()) win.destroy();
        },
      };

      pages.add(page);
      return page;
    }

    return {
      async newPage() {
        return newPage();
      },
      on(event, fn) {
        if (event === 'close') closeHandlers.push(fn);
      },
      async close() {
        if (closed) return;
        closed = true;
        await Promise.all([...pages].map((p) => p.close()));
        ses.webRequest.onBeforeRequest(null);
        for (const fn of closeHandlers) fn();
      },
    };
  };
}
