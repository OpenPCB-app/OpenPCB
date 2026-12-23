import { resolve } from "node:path";
import { tmpdir } from "node:os";

/** Vite's dependency cache for the shell tests, apart from the app's own. */
export const viteCacheDir = resolve(tmpdir(), "openpcb-h04-vite-cache");

/** URL of the app's own React, for modules a test serves in place of real ones. */
export const reactUrl = `/@fs${viteCacheDir}/deps/react.js`;
