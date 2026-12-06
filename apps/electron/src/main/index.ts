// Electron main process entry. Window creation and security settings are added by the shell task.
import { app } from "electron";

export const appName: string = app.getName();
