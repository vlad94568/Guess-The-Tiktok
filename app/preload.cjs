// Runs in the host window before host.html. Its only job is to tell the page it is inside
// the desktop app, so help text says "restart the app" instead of pointing at .cmd files.
const { contextBridge } = require('electron');

contextBridge.exposeInMainWorld('gttApp', { desktop: true });
