import {
  accessSync,
  chmodSync,
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import {
  launcherApp,
  launcherPlatform,
  locateApp,
  posixLauncher,
  stdioServer,
  type AppLocation,
  type StdioServer,
} from "./mcp-launcher-content.js";

export interface InstalledLauncher {
  location: AppLocation["kind"];
  /** What an MCP client must start; null when this copy of the app has no usable path. */
  server: StdioServer | null;
}

export interface LauncherInput {
  /** `<appData>/mcp` */
  dir: string;
  /** The bridge that ships with this build. */
  bundledShim: string;
  platform: NodeJS.Platform;
  execPath: string;
  env: Record<string, string | undefined>;
  isTemporary?: (path: string) => boolean;
}

/** macOS App Translocation, or the app started inside its mounted disk image. */
function isTemporaryMacPath(path: string): boolean {
  if (path.includes("/AppTranslocation/")) return true;
  if (!path.startsWith("/Volumes/")) return false;
  try {
    accessSync(dirname(path), constants.W_OK);
    return false;
  } catch (error) {
    // Other disks are mounted there too; a disk image is read-only.
    return (error as NodeJS.ErrnoException).code === "EROFS";
  }
}

function realPath(path: string | undefined): string | undefined {
  try {
    return path && realpathSync(path);
  } catch {
    return path;
  }
}

/** A client can start the bridge at any moment, so it must never see half a file. */
function replaceFile(path: string, write: (temporaryPath: string) => void): void {
  const temporaryPath = `${path}.${process.pid}.tmp`;
  write(temporaryPath);
  renameSync(temporaryPath, path);
}

function namesInstalledApp(launcherPath: string, isTemporary: (path: string) => boolean): boolean {
  const app = existsSync(launcherPath) ? launcherApp(readFileSync(launcherPath, "utf8")) : null;
  return app !== null && existsSync(app) && !isTemporary(app);
}

/**
 * Put the bridge, and on macOS and Linux its launcher, into the app-data
 * folder. The bridge is copied because a client may start it while the
 * AppImage it came from is not mounted. Throws when the folder is not writable.
 */
export function installMcpLauncher(input: LauncherInput): InstalledLauncher {
  const platform = launcherPlatform(input.platform);
  const { isTemporary = isTemporaryMacPath } = input;
  const env = { ...input.env, APPDIR: realPath(input.env.APPDIR) };
  const location = locateApp({ platform, execPath: input.execPath, env, isTemporary });
  if (location.kind === "portable") return { location: location.kind, server: null };

  mkdirSync(input.dir, { recursive: true });
  // `.cjs`, because Node would read a `.js` as an ES module if the user has a
  // package.json with "type": "module" in their home folder.
  const shimPath = join(input.dir, "shim.cjs");
  replaceFile(shimPath, (path) => copyFileSync(input.bundledShim, path));

  const launcherPath = join(input.dir, "openpcb-mcp");
  // A translocated app must not replace a launcher that names the installed one.
  if (platform !== "win32" && !(location.kind === "translocated" && namesInstalledApp(launcherPath, isTemporary))) {
    const script = posixLauncher({ exec: location.exec, shimPath, appImage: location.kind === "appimage" });
    replaceFile(launcherPath, (path) => {
      writeFileSync(path, script, "utf8");
      chmodSync(path, 0o755);
    });
  }
  return {
    location: location.kind,
    server: stdioServer(platform, { exec: location.exec, shimPath, launcherPath }),
  };
}
