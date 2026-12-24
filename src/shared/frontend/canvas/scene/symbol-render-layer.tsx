import { type ComponentProps, useMemo } from "react";
import { SymbolRenderLayer as PackageLayer } from "@openpcb/r3f-eda-canvas/scene/symbol-render-layer";
import { withArcsAsLines } from "../arcs-as-lines";

export function SymbolRenderLayer(props: ComponentProps<typeof PackageLayer>) {
  const model = useMemo(() => withArcsAsLines(props.model), [props.model]);
  return <PackageLayer {...props} model={model} />;
}
