import { useMemo } from "react";
import { SymbolPreviewCanvas as PackageCanvas } from "@openpcb/r3f-eda-canvas/preview/SymbolPreviewCanvas";
import type { SymbolPreviewCanvasProps } from "@openpcb/r3f-eda-canvas/preview/types";
import { withArcsAsLines } from "../arcs-as-lines";

export function SymbolPreviewCanvas(props: SymbolPreviewCanvasProps) {
  const model = useMemo(
    () => props.model && withArcsAsLines(props.model),
    [props.model],
  );
  return <PackageCanvas {...props} model={model} />;
}
