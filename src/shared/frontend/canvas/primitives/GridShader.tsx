import { useFrame } from "@react-three/fiber";
import { useMemo, useRef } from "react";
import * as THREE from "three";
import { RENDER_ORDER } from "../layers";
import { useCanvasTheme } from "../theme";

const vertexShader = /* glsl */ `
varying vec2 vWorldPos;
void main() {
  vec4 worldPos = modelMatrix * vec4(position, 1.0);
  vWorldPos = worldPos.xy;
  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

const fragmentShader = /* glsl */ `
uniform float uSpacing;
uniform vec3 uColor;
varying vec2 vWorldPos;

float dots(float spacing, float radiusPx) {
  vec2 coord = vWorldPos / spacing;
  vec2 distancePx = abs(fract(coord - 0.5) - 0.5) / fwidth(coord);
  vec2 inside = 1.0 - smoothstep(radiusPx, radiusPx + 1.0, distancePx);
  return inside.x * inside.y;
}

void main() {
  float alpha = max(
    dots(uSpacing, 0.5) * 0.3,
    dots(uSpacing * 5.0, 1.0) * 0.5
  );
  if (alpha < 0.005) discard;
  gl_FragColor = vec4(uColor, alpha);
  #include <colorspace_fragment>
}
`;

/** Below this distance between dots the grid is a haze, so a coarser multiple is drawn. */
const MIN_SPACING_PX = 10;

/** The multiple of the grid pitch (1, 2, 5, 10, 20, …) whose dots are far enough apart to read. */
export function visibleGridStep(pitchPx: number): number {
  if (!(pitchPx > 0)) return 1;
  for (let decade = 1; ; decade *= 10) {
    for (const factor of [1, 2, 5]) {
      const step = factor * decade;
      if (pitchPx * step >= MIN_SPACING_PX) return step;
    }
  }
}

interface GridShaderProps {
  /** Grid pitch in scene units (mm). */
  gridSize: number;
  /** Defaults to the canvas theme's grid colour. */
  color?: string;
  visible?: boolean;
}

/**
 * Editor grid. Kept in this repo because the canvas package's version writes the
 * zoom into its own uniform objects, which React Three Fiber copies, so its shader
 * never learns the zoom and draws nothing.
 */
export function GridShader({
  gridSize,
  color,
  visible = true,
}: GridShaderProps) {
  const { theme } = useCanvasTheme();
  const gridColor = color ?? theme.schematic.gridColor;
  const meshRef = useRef<THREE.Mesh>(null);
  const materialRef = useRef<THREE.ShaderMaterial>(null);
  const uniforms = useMemo(
    () => ({
      uSpacing: { value: gridSize },
      uColor: { value: new THREE.Color(gridColor) },
    }),
    [gridColor, gridSize],
  );

  useFrame(({ camera, viewport }) => {
    const mesh = meshRef.current;
    const material = materialRef.current;
    if (!mesh || !material) return;
    mesh.position.set(camera.position.x, camera.position.y, 0);
    // The bottom view of the board mirrors the group this sits in.
    mesh.parent?.worldToLocal(mesh.position);
    mesh.scale.set(viewport.width * 3, viewport.height * 3, 1);
    const pixelsPerUnit = (camera as THREE.OrthographicCamera).zoom;
    material.uniforms.uSpacing!.value =
      gridSize * visibleGridStep(gridSize * pixelsPerUnit);
  });

  if (!visible) return null;
  return (
    <mesh ref={meshRef} renderOrder={RENDER_ORDER.GRID} frustumCulled={false}>
      <planeGeometry args={[1, 1]} />
      <shaderMaterial
        ref={materialRef}
        uniforms={uniforms}
        vertexShader={vertexShader}
        fragmentShader={fragmentShader}
        transparent
        depthTest={false}
        depthWrite={false}
        side={THREE.DoubleSide}
      />
    </mesh>
  );
}
