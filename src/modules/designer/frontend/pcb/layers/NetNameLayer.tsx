import { memo, useMemo, useState, type ReactElement } from "react";
import { useFrame, useThree } from "@react-three/fiber";
import type { OrthographicCamera } from "three";
import type {
  DesignerPcbProjection,
  PcbCopperLayerId,
  PcbPlacedPart,
  PcbViewSide,
} from "../../../../../sdks";
import {
  RENDER_ORDER,
  effectiveRenderOrder,
} from "../../../../../shared/frontend/canvas/layers";
import { EDAText } from "../../../../../shared/frontend/canvas/primitives/EDAText";
import { useCanvasTheme } from "../../../../../shared/frontend/canvas/theme";
import {
  MAX_NET_NAMES,
  largestNames,
  namedPads,
  padNetNames,
  trackNetNames,
  type NetNameLabel,
  type NetNameView,
} from "./net-name-labels";

/** The copper layers the board editor draws. */
export type DrawnCopperLayer = "F.Cu" | "In1.Cu" | "In2.Cu" | "B.Cu";

/** Room around the view, as a share of it, so that a small move needs no new names. */
const VIEW_MARGIN = 0.5;
/** Names are chosen again when the zoom has changed by a quarter of an octave. */
const ZOOM_STEPS = 4;

function lookAt(camera: OrthographicCamera, width: number, height: number, mirrored: boolean) {
  const x = mirrored ? -camera.position.x : camera.position.x;
  const { y } = camera.position;
  return (share: number): NetNameView => {
    const [dx, dy] = [((width / camera.zoom) * share) / 2, ((height / camera.zoom) * share) / 2];
    return {
      // Rounded down, so that no name is shown smaller than it may be.
      pxPerMm: 2 ** (Math.floor(Math.log2(camera.zoom) * ZOOM_STEPS) / ZOOM_STEPS),
      minX: x - dx,
      minY: y - dy,
      maxX: x + dx,
      maxY: y + dy,
      mirrored,
    };
  };
}

/** The view in steps: a new value only when other names have to be shown. */
function useNetNameView(mirrored: boolean): NetNameView {
  const camera = useThree((state) => state.camera) as OrthographicCamera;
  const size = useThree((state) => state.size);
  const [view, setView] = useState(() =>
    lookAt(camera, size.width, size.height, mirrored)(1 + VIEW_MARGIN),
  );
  useFrame(() => {
    const at = lookAt(camera, size.width, size.height, mirrored);
    const now = at(1);
    if (
      now.pxPerMm !== view.pxPerMm ||
      mirrored !== view.mirrored ||
      now.minX < view.minX ||
      now.maxX > view.maxX ||
      now.minY < view.minY ||
      now.maxY > view.maxY
    )
      setView(at(1 + VIEW_MARGIN));
  });
  return view;
}

const NetName = memo(function NetName({
  label,
  mirrored,
  color,
  opacity,
  renderOrder,
  outlined = false,
}: {
  label: NetNameLabel;
  mirrored: boolean;
  color: string;
  opacity: number;
  renderOrder: number;
  /** For the light colours of the inner layers. */
  outlined?: boolean;
}): ReactElement {
  return (
    <group position={[label.x, label.y, 0]} scale={[mirrored ? -1 : 1, 1, 1]}>
      <EDAText
        position={[0, 0, 0]}
        fontSize={label.fontMm}
        color={color}
        anchorX="center"
        anchorY="middle"
        rotation={[0, 0, label.angle]}
        opacity={opacity}
        renderOrder={renderOrder}
        outlineWidth={outlined ? label.fontMm * 0.05 : 0}
        outlineColor="#000000"
      >
        {label.text}
      </EDAText>
    </group>
  );
});

/** Net names on pads and tracks, once the user is close enough to read them. */
export function NetNameLayer({
  projection,
  placements,
  freePads,
  layers,
  viewSide,
  opacityOf,
}: {
  projection: Pick<
    DesignerPcbProjection,
    "traces" | "padNets" | "netNames" | "board"
  >;
  /** As they are drawn, for example while they are dragged. */
  placements: readonly PcbPlacedPart[];
  freePads: DesignerPcbProjection["freePads"];
  /** The ones that are visible now. */
  layers: readonly DrawnCopperLayer[];
  viewSide: PcbViewSide;
  opacityOf(layer: PcbCopperLayerId): number;
}): ReactElement | null {
  const { theme } = useCanvasTheme();
  const mirrored = viewSide === "bottom";
  const view = useNetNameView(mirrored);
  const { traces, padNets, netNames } = projection;
  const { layerCount } = projection.board;
  const pads = useMemo(
    () => namedPads({ placements, freePads, padNets: padNets ?? {}, layerCount }),
    [placements, freePads, padNets, layerCount],
  );
  const onPads = useMemo(
    () => largestNames(padNetNames(pads, netNames, layers, view), MAX_NET_NAMES),
    [pads, netNames, layers, view],
  );
  const onTracks = useMemo(
    () =>
      layers.map((layer) => ({
        layer,
        labels: largestNames(
          trackNetNames(traces, netNames, layer, view),
          MAX_NET_NAMES / layers.length,
        ),
      })),
    [traces, netNames, layers, view],
  );
  const color = theme.pcbCanvas.padNumberText;

  return (
    <>
      {onTracks.map(({ layer, labels }) =>
        labels.map((label) => (
          <NetName
            key={label.key}
            label={label}
            mirrored={mirrored}
            color={color}
            opacity={opacityOf(layer)}
            outlined
            // On its own copper and under every layer above it.
            renderOrder={effectiveRenderOrder(layer, viewSide, "object") + 0.3}
          />
        )),
      )}
      {onPads.map((label) => (
        <NetName
          key={label.key}
          label={label}
          mirrored={mirrored}
          color={color}
          opacity={label.layer ? opacityOf(label.layer) : 1}
          renderOrder={RENDER_ORDER.METADATA}
        />
      ))}
    </>
  );
}
