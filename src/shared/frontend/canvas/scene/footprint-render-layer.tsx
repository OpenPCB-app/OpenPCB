import { useMemo } from "react";
import {
  FootprintRenderLayer as PackageLayer,
  type FootprintRenderLayerProps,
} from "@openpcb/r3f-eda-canvas/scene/footprint-render-layer";
import { withArcsAsLines } from "../arcs-as-lines";

export type { FootprintRenderLayerProps };

export function FootprintRenderLayer(props: FootprintRenderLayerProps) {
  const model = useMemo(() => withArcsAsLines(props.model), [props.model]);
  return <PackageLayer {...props} model={model} />;
}
