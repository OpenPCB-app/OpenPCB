import { useMemo, type ReactElement } from "react";
import type { DesignerPrimitive } from "../../../../sdks";
import { Units } from "../../../../shared/frontend/canvas/coords";
import {
  BODY_STROKE_MM,
  SYMBOL_PIN_DOT_RADIUS_MM,
} from "../../../../shared/frontend/canvas/defaults";
import { RENDER_ORDER } from "../../../../shared/frontend/canvas/layers";
import {
  EDAText,
  ThickLineBucket,
} from "../../../../shared/frontend/canvas/primitives";
import { useCanvasTheme } from "../../../../shared/frontend/canvas/theme";
import { isNameTurnedRound } from "../../../../shared/schematic-routing/port-extent";
import {
  PORT_GLYPHS,
  PRIMITIVE_LOCAL_BOUNDS_MM,
  type PortSegment,
} from "../../../../shared/rendering/schematic-port-glyphs";
import { SchematicAttachAnchor } from "./SchematicAttachAnchor";

function flattenSegments(segments: readonly PortSegment[]): number[] {
  const positions: number[] = [];
  for (const [a, b] of segments) {
    positions.push(a[0], a[1], 0, b[0], b[1], 0);
  }
  return positions;
}

const SELECTION_OUTLINE_PAD_MM = 0.508;

function PrimitiveSelectionOutline({
  kind,
  color,
}: {
  kind: DesignerPrimitive["kind"];
  color: string;
}): ReactElement | null {
  const positions = useMemo(() => {
    const b = PRIMITIVE_LOCAL_BOUNDS_MM[kind];
    const minX = b.minX - SELECTION_OUTLINE_PAD_MM;
    const minY = b.minY - SELECTION_OUTLINE_PAD_MM;
    const maxX = b.maxX + SELECTION_OUTLINE_PAD_MM;
    const maxY = b.maxY + SELECTION_OUTLINE_PAD_MM;
    return new Float32Array([
      minX,
      minY,
      0,
      maxX,
      minY,
      0,
      maxX,
      minY,
      0,
      maxX,
      maxY,
      0,
      maxX,
      maxY,
      0,
      minX,
      maxY,
      0,
      minX,
      maxY,
      0,
      minX,
      minY,
      0,
    ]);
  }, [kind]);

  return (
    <lineSegments renderOrder={RENDER_ORDER.LABELS + 0.1}>
      <bufferGeometry>
        <bufferAttribute attach="attributes-position" args={[positions, 3]} />
      </bufferGeometry>
      <lineBasicMaterial color={color} depthTest={false} depthWrite={false} />
    </lineSegments>
  );
}

interface SinglePrimitiveProps {
  primitive: DesignerPrimitive;
  selected?: boolean;
  ghost?: boolean;
  /** Net highlight: true = on the highlighted net, false = dimmed, null = no highlight. */
  netHighlighted?: boolean | null;
}

const NET_DIM_OPACITY = 0.35;

function SinglePrimitive({
  primitive,
  selected = false,
  ghost = false,
  netHighlighted = null,
}: SinglePrimitiveProps): ReactElement {
  const { theme } = useCanvasTheme();
  const t = theme.schematic;
  // Use the same pin-dot color/size as part symbol pins so primitive
  // connection points read as "the same kind of thing" visually.
  const pinDotColor = theme.preview.symbolPinDot;
  const segments = PORT_GLYPHS[primitive.kind];
  const positions = useMemo(() => flattenSegments(segments), [segments]);

  const x = Units.nmToMm(primitive.positionNm.x);
  const y = Units.nmToMm(primitive.positionNm.y);
  const rotationRad = (primitive.rotationDeg * Math.PI) / 180;

  // Per-kind primitive accent color. Wires are intentionally muted greys;
  // primitives use saturated landmark colors so PWR/GND/Net Portal ports
  // remain immediately recognizable. Junction nodes have no glyph — the
  // derived junction dot is their visual.
  const kindBaseColor =
    primitive.kind === "gnd"
      ? t.primitiveGndColor
      : primitive.kind === "pwr"
        ? t.primitivePwrColor
        : primitive.kind === "net_portal"
          ? t.primitivePortalColor
          : t.junctionColor;

  // Selected primitives keep their kind color — selection is communicated
  // by the surrounding outline rect (PrimitiveSelectionOutline), not by
  // recoloring the symbol itself.
  const baseColor = ghost
    ? t.wirePreviewColor
    : netHighlighted
      ? t.wireSelectedColor
      : kindBaseColor;
  const dimOpacity = netHighlighted === false ? NET_DIM_OPACITY : 1;

  const nameTurned = isNameTurnedRound(primitive.rotationDeg);
  const labelText =
    primitive.kind === "pwr"
      ? primitive.railText
      : primitive.kind === "net_portal"
        ? primitive.portalText
        : null;

  return (
    <group position={[x, y, 0]} rotation={[0, 0, rotationRad]}>
      {selected && !ghost ? (
        <PrimitiveSelectionOutline
          kind={primitive.kind}
          color={t.selectionColor}
        />
      ) : null}
      <ThickLineBucket
        positions={positions}
        widthMm={BODY_STROKE_MM}
        color={baseColor}
        renderOrder={RENDER_ORDER.LABELS}
        opacity={ghost ? 0.5 : dimOpacity}
      />
      {ghost || primitive.kind === "junction" ? null : (
        <SchematicAttachAnchor
          attached={primitive.attached !== false}
          color={pinDotColor}
          opacity={dimOpacity}
        />
      )}
      {labelText ? (
        <EDAText
          // Net-portal body spans x ∈ [-4.47, 0]; anchor the label just left of
          // the back edge (right-anchored) so it clears the body + outline
          // instead of rendering inside it.
          position={primitive.kind === "pwr" ? [0, 3.18, 0] : [-5.0, 0, 0]}
          rotation={nameTurned ? [0, 0, Math.PI] : undefined}
          color={baseColor}
          fontSize={1.27}
          anchorX={primitive.kind === "pwr" ? "center" : nameTurned ? "left" : "right"}
          anchorY={primitive.kind !== "pwr" ? "middle" : nameTurned ? "top" : "bottom"}
          opacity={dimOpacity}
        >
          {labelText}
        </EDAText>
      ) : null}
    </group>
  );
}

export interface SchematicPrimitivesLayerProps {
  primitives: readonly DesignerPrimitive[];
  selectedPrimitiveIds: ReadonlySet<string>;
  /** Primitives on the highlighted net; null when no highlight is active. */
  highlightedPrimitiveIds?: ReadonlySet<string> | null;
}

export function SchematicPrimitivesLayer({
  primitives,
  selectedPrimitiveIds,
  highlightedPrimitiveIds = null,
}: SchematicPrimitivesLayerProps): ReactElement {
  return (
    <>
      {primitives.map((primitive) => (
        <SinglePrimitive
          key={primitive.id}
          primitive={primitive}
          selected={selectedPrimitiveIds.has(primitive.id)}
          netHighlighted={
            highlightedPrimitiveIds
              ? highlightedPrimitiveIds.has(primitive.id)
              : null
          }
        />
      ))}
    </>
  );
}

export interface PrimitiveGhostProps {
  primitive: DesignerPrimitive;
}

export function PrimitiveGhost({
  primitive,
}: PrimitiveGhostProps): ReactElement {
  return <SinglePrimitive primitive={primitive} ghost />;
}
