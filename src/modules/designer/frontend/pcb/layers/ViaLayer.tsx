import { useEffect, useMemo, useRef, type ReactElement } from "react";
import { copperLayerColor } from "../pcb-layer-colors";
import * as THREE from "three";
import type { PcbLayerCount, PcbVia } from "../../../../../sdks";
import { viaSpanLayers } from "../../../../../sdks";
import { RENDER_ORDER } from "../../../../../shared/frontend/canvas/layers";
import {
  OTHER_NET_OPACITY,
  viaOpacity,
  type PcbVisualState,
} from "../pcb-visual-state";

interface ViaLayerProps {
  vias: ReadonlyArray<PcbVia>;
  highlightedNetId?: string | null;
  selectedViaIds?: ReadonlySet<string>;
  visualState: PcbVisualState;
  /** Stackup size — the layers a via spans. */
  layerCount: PcbLayerCount;
}

/**
 * Renders vias as a single copper annular ring around the drill. The drill is
 * revealed by `DrillHoleCutoutLayer` (always-on board-color disc); ring color
 * follows `fromLayer` trace color (red for F.Cu, blue for B.Cu —
 * Flux.ai/KiCad convention). A via renders exactly as its copper: there is no
 * canvas-only ring around a same-net pour that the Gerber does not have
 * (OPENPCB-67 §3.8).
 */
export function ViaLayer({
  vias,
  highlightedNetId = null,
  selectedViaIds,
  visualState,
  layerCount,
}: ViaLayerProps): ReactElement | null {
  if (vias.length === 0) return null;
  return (
    <>
      {vias.map((via) => (
        <SingleVia
          key={via.id}
          via={via}
          opacity={
            highlightedNetId !== null && via.netId !== highlightedNetId
              ? OTHER_NET_OPACITY
              : viaOpacity(
                  visualState,
                  viaSpanLayers(via.fromLayer, via.toLayer, layerCount),
                )
          }
          selected={selectedViaIds?.has(via.id) ?? false}
        />
      ))}
    </>
  );
}

function SingleVia({
  via,
  opacity,
  selected,
}: {
  via: PcbVia;
  opacity: number;
  selected: boolean;
}): ReactElement {
  const outerRadius = via.diameterMm / 2;
  const drillRadius = via.drillMm / 2;
  const ringGeom = useMemo(
    () => new THREE.RingGeometry(drillRadius, outerRadius, 32),
    [drillRadius, outerRadius],
  );
  useEffect(() => () => ringGeom.dispose(), [ringGeom]);
  const ringRef = useRef<THREE.Mesh>(null);

  return (
    <group>
      <mesh
        ref={ringRef}
        geometry={ringGeom}
        position={[via.centerMm.x, via.centerMm.y, 0]}
        renderOrder={RENDER_ORDER.PINS}
      >
        <meshBasicMaterial
          color={selected ? "#22d3ee" : copperLayerColor(via.fromLayer)}
          // Always transparent: three.js renders opaque meshes in a separate
          // earlier pass, so an opaque via would ignore renderOrder vs the
          // transparent pour / mask / drill-cutout and sort wrong. Keep all
          // order-dependent copper in the one transparent pass.
          transparent
          opacity={selected ? 1 : opacity}
          depthTest={false}
          depthWrite={false}
          side={THREE.DoubleSide}
        />
      </mesh>
    </group>
  );
}
