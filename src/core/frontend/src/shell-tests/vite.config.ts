import { mergeConfig } from "vite";
import frontendConfig from "../../vite.config";
import { viteCacheDir } from "./vite-cache";

// Other agents may edit the workspace during timed shell checks.
export default mergeConfig(frontendConfig, {
  cacheDir: viteCacheDir,
  server: { port: 15241, watch: { ignored: ["**/*"] } },
});
