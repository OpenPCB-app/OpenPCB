import { useMemo } from "react";
import { FootprintPreviewCanvas as PackageCanvas } from "@openpcb/r3f-eda-canvas/preview/FootprintPreviewCanvas";
import type { FootprintPreviewCanvasProps } from "@openpcb/r3f-eda-canvas/preview/types";
import { withArcsAsLines } from "../arcs-as-lines";

export function FootprintPreviewCanvas(props: FootprintPreviewCanvasProps) {
  const model = useMemo(
    () => props.model && withArcsAsLines(props.model),
    [props.model],
  );
  return <PackageCanvas {...props} model={model} />;
}
