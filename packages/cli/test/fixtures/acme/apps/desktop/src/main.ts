import { app, BrowserWindow, ipcMain } from "electron";
import { IPC_CHANNELS } from "@acme/contracts";

/** Thin wrapper: every handler is registered through here. */
function registerHandler(channel: string, handler: () => unknown) {
  ipcMain.handle(channel, () => handler());
}

registerHandler(IPC_CHANNELS.getVersion, () => app.getVersion());

ipcMain.handle(IPC_CHANNELS.openFile, async () => "file.txt");

app.whenReady().then(() => new BrowserWindow({ webPreferences: { preload: "preload.js" } }));
