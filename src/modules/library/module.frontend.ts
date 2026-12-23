import manifest from "./manifest.json";
import { installBundledEdaText } from "../../shared/frontend/canvas/eda-text-config";
import type { FrontendModuleEntry } from "../../core/contracts/modules/frontend-entry";
import type { ModuleManifest } from "../../core/contracts/modules/manifest";

// Before the space loads: importing the canvas package already requests a font.
installBundledEdaText();
const { LibrarySpace } = await import("./frontend");

const entry: FrontendModuleEntry = {
  manifest: manifest as ModuleManifest,
  Space: LibrarySpace,
};

export default entry;
