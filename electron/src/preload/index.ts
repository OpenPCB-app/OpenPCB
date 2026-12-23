// electron-log/preload exposes a renderer-side bridge over the global
// `__electronLog` symbol so renderer code calling electron-log/renderer routes
// to the main process logger (and disk).
import "electron-log/preload";
import { contextBridge, ipcRenderer } from "electron";
import type { RendererCredentials } from "../../../src/core/contracts/credentials/renderer.js";
import type { RendererLocalApi } from "../../../src/core/contracts/security/local-api.js";
import type { McpSetupConfig, RendererClaudeCode } from "../../../src/core/contracts/app/mcp-setup.js";
import type { DraftJournal } from "../../../src/core/contracts/app/draft-journal.js";

interface BackendReadyPayload {
  url: string;
  port: number;
  startupContractVersion: number;
  startupLicenseState: string;
  startupLicenseCode: string;
}

interface DiagnosticsPaths {
  logs: string;
  crashDumps: string;
  userData: string;
  appVersion: string;
}

interface AppVersions {
  app: string;
  electron: string;
  chromium: string;
  node: string;
  v8: string;
  platform: string;
  arch: string;
  osRelease: string;
}

const credentials: RendererCredentials = {
  set: (request) => ipcRenderer.invoke("credentials:set", request),
  clear: (request) => ipcRenderer.invoke("credentials:clear", request),
  status: (request) => ipcRenderer.invoke("credentials:status", request),
};
const localApi: RendererLocalApi = { bootstrap: () => ipcRenderer.invoke("local-api:bootstrap") };

const claudeCode: RendererClaudeCode = {
  status: () => ipcRenderer.invoke("mcp:claude-code:status"),
  connect: () => ipcRenderer.invoke("mcp:claude-code:connect"),
  disconnect: () => ipcRenderer.invoke("mcp:claude-code:disconnect"),
  addSkills: () => ipcRenderer.invoke("mcp:claude-code:add-skills"),
  removeSkills: () => ipcRenderer.invoke("mcp:claude-code:remove-skills"),
};

contextBridge.exposeInMainWorld("electronAPI", {
  claudeCode,
  draftJournal: {
    read: (key: string) => ipcRenderer.invoke("draft-journal:read", key),
    write: (input) => ipcRenderer.invoke("draft-journal:write", input),
    remove: (input) => ipcRenderer.invoke("draft-journal:remove", input),
    list: () => ipcRenderer.invoke("draft-journal:list"),
  } satisfies DraftJournal,
  designerRecoveryJournal: {
    read: (key: string) => ipcRenderer.invoke("designer-recovery-journal:read", key),
    write: (input) => ipcRenderer.invoke("designer-recovery-journal:write", input),
    remove: (input) => ipcRenderer.invoke("designer-recovery-journal:remove", input),
    list: () => ipcRenderer.invoke("designer-recovery-journal:list"),
  } satisfies DraftJournal,
  // Dev-only marketing-capture flag (M0.2). Renderer-side capture hooks mount
  // only when this is true (OPENPCB_CAPTURE=1); false/absent in normal runs.
  captureMode: process.env.OPENPCB_CAPTURE === "1",
  onBackendReady: (callback: (payload: BackendReadyPayload) => void) => {
    ipcRenderer.on("backend-ready", (_event, payload: BackendReadyPayload) => {
      callback(payload);
    });
  },
  getBackendUrl: (): Promise<BackendReadyPayload | null> => {
    return ipcRenderer.invoke("get-backend-url");
  },
  openLogsFolder: (): Promise<{ dir: string; error: string | null }> => {
    return ipcRenderer.invoke("diagnostics:open-logs");
  },
  openCrashDumpsFolder: (): Promise<{ dir: string; error: string | null }> => {
    return ipcRenderer.invoke("diagnostics:open-crash-dumps");
  },
  getDiagnosticsPaths: (): Promise<DiagnosticsPaths> => {
    return ipcRenderer.invoke("diagnostics:paths");
  },
  getAppVersions: (): Promise<AppVersions> => {
    return ipcRenderer.invoke("app:get-versions");
  },
  getMcpConfig: (): Promise<McpSetupConfig> => {
    return ipcRenderer.invoke("mcp:config");
  },
  openUserDataFolder: (): Promise<{ dir: string; error: string | null }> => {
    return ipcRenderer.invoke("diagnostics:open-user-data");
  },
  onDeepLink: (callback: (url: string) => void) => {
    ipcRenderer.on("deep-link", (_event, url: string) => callback(url));
  },
  flushPendingDeepLink: (): Promise<string | null> => {
    return ipcRenderer.invoke("deep-link:pending");
  },
  openExternal: (url: string): Promise<void> =>
    ipcRenderer.invoke("shell:open-external", url),
  credentials,
  localApi,
  // Cloud-only compatibility; main validates the exact Supabase namespace.
  secureStorage: {
    get: (key: string): Promise<string | null> =>
      ipcRenderer.invoke("secure-storage:get", key),
    set: (key: string, value: string): Promise<void> =>
      ipcRenderer.invoke("secure-storage:set", key, value),
    remove: (key: string): Promise<void> =>
      ipcRenderer.invoke("secure-storage:remove", key),
  },
  preferences: {
    getTelemetryOptIn: (): Promise<boolean> =>
      ipcRenderer.invoke("prefs:get-telemetry-opt-in"),
    setTelemetryOptIn: (value: boolean): Promise<void> =>
      ipcRenderer.invoke("prefs:set-telemetry-opt-in", value),
  },
  window: {
    setOverlayTheme: (theme: {
      color: string;
      symbolColor: string;
    }): Promise<void> => ipcRenderer.invoke("window:set-overlay-theme", theme),
  },
});

contextBridge.exposeInMainWorld("updater", {
  check: (): Promise<void> => ipcRenderer.invoke("updater:check"),
  download: (): Promise<void> => ipcRenderer.invoke("updater:download"),
  install: (): Promise<void> => ipcRenderer.invoke("updater:install"),
  openReleases: (): Promise<void> =>
    ipcRenderer.invoke("updater:open-releases"),
  onStatus: (callback: (status: unknown) => void) => {
    ipcRenderer.on("updater:status", (_event, status) => callback(status));
  },
  onProgress: (callback: (progress: unknown) => void) => {
    ipcRenderer.on("updater:progress", (_event, progress) =>
      callback(progress),
    );
  },
});
