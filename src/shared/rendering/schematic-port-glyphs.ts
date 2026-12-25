/**
 * The drawn shape of ground, power and net-portal ports, shared by the
 * schematic canvas and the schematic picture.
 */
import type { DesignerPrimitive } from "../../sdks/designer";

type Vec2 = readonly [number, number];
export type PortSegment = readonly [Vec2, Vec2];

// Local-space (mm) geometry per primitive kind. Connection point is at (0, 0)
// — wires/pins attach here. The rest of the geometry hangs below or above.

// Earth-style ground: vertical pin stub + 3 horizontal lines diminishing in
// width. Sized to read at the same scale as a discrete-component pin span.
const GND_SEGMENTS: readonly PortSegment[] = [
  // Vertical pin stub up to the connection point at (0, 0)
  [
    [0, 0],
    [0, -2.032],
  ],
  // Top earth line (widest)
  [
    [-2.032, -2.032],
    [2.032, -2.032],
  ],
  // Middle earth line
  [
    [-1.219, -2.794],
    [1.219, -2.794],
  ],
  // Bottom earth line (narrowest)
  [
    [-0.61, -3.556],
    [0.61, -3.556],
  ],
];

// Power port: short pin stub + simple closed triangle. Connection at (0, 0).
// Triangle 2.54 mm wide × 1.524 mm tall, sitting on a 1.27 mm pin stub.
const PWR_SEGMENTS: readonly PortSegment[] = [
  // Pin stub from connection point up to triangle base
  [
    [0, 0],
    [0, 1.27],
  ],
  // Triangle base
  [
    [-1.27, 1.27],
    [1.27, 1.27],
  ],
  // Left side (base to apex)
  [
    [-1.27, 1.27],
    [0, 2.794],
  ],
  // Right side (apex to base)
  [
    [0, 2.794],
    [1.27, 1.27],
  ],
];

// Net portal: compact rightward-pointing tag. Connection at the arrow tip
// (0, 0); body extends to the LEFT with a flat back edge at x=-4.470.
// Body: 4.470 mm long × 2.032 mm tall.
const NET_PORTAL_SEGMENTS: readonly PortSegment[] = [
  // Top slant from the tip up-left to the body
  [
    [0, 0],
    [-0.812, 1.016],
  ],
  // Top horizontal
  [
    [-0.812, 1.016],
    [-4.47, 1.016],
  ],
  // Back (flat) vertical edge
  [
    [-4.47, 1.016],
    [-4.47, -1.016],
  ],
  // Bottom horizontal
  [
    [-4.47, -1.016],
    [-0.812, -1.016],
  ],
  // Bottom slant from the body down-right to the tip
  [
    [-0.812, -1.016],
    [0, 0],
  ],
];

/** Every port of the schematic; a junction node has no glyph of its own. */
export const PORT_GLYPHS: Record<
  DesignerPrimitive["kind"],
  readonly PortSegment[]
> = {
  gnd: GND_SEGMENTS,
  pwr: PWR_SEGMENTS,
  net_portal: NET_PORTAL_SEGMENTS,
  junction: [],
};

// Local-space (mm) AABB per primitive kind. Padded slightly so the selection
// outline frames the geometry instead of clipping the strokes.
export const PRIMITIVE_LOCAL_BOUNDS_MM: Record<
  DesignerPrimitive["kind"],
  { minX: number; minY: number; maxX: number; maxY: number }
> = {
  gnd: { minX: -2.032, minY: -3.556, maxX: 2.032, maxY: 0 },
  pwr: { minX: -1.27, minY: 0, maxX: 1.27, maxY: 2.794 },
  net_portal: { minX: -4.47, minY: -1.016, maxX: 0, maxY: 1.016 },
  // Junction node: no glyph — small box around the derived dot so it can be
  // selected/dragged.
  junction: { minX: -0.3, minY: -0.3, maxX: 0.3, maxY: 0.3 },
};
