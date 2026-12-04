import { contextBridge, ipcRenderer } from "electron";
import { IPC_CHANNELS } from "@acme/contracts";

contextBridge.exposeInMainWorld("acme", {
  openFile: () => ipcRenderer.invoke(IPC_CHANNELS.openFile),
  getVersion: () => ipcRenderer.invoke(IPC_CHANNELS.getVersion),
});
