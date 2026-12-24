import type { ReactElement, ReactNode } from "react";
import { Camera } from "lucide-react";
import { Button } from "@shared/frontend/ui/button";
import { Checkbox } from "@shared/frontend/ui/checkbox";
import { PanelSectionHeader } from "@shared/frontend/ui/panel-section-header";
import { PropertyGrid, PropertyRow } from "@shared/frontend/ui/property-grid";
import { Select, type SelectOption } from "@shared/frontend/ui/select";

export type CameraPreset = "iso" | "persp" | "top" | "front" | "side" | "back";

export interface DisplayToggles {
  components: boolean;
  silkscreen: boolean;
  labels: boolean;
  grid: boolean;
}

interface Board3DInfo {
  widthMm: number;
  heightMm: number;
  layerCount: number;
  thicknessMm: number;
  parts: number;
}

const PRESETS: ReadonlyArray<{ id: CameraPreset; label: string }> = [
  { id: "iso", label: "Iso" },
  { id: "persp", label: "Persp" },
  { id: "top", label: "Top" },
  { id: "front", label: "Front" },
  { id: "side", label: "Side" },
  { id: "back", label: "Back" },
];

const DISPLAY: ReadonlyArray<{ id: keyof DisplayToggles; label: string }> = [
  { id: "components", label: "Components" },
  { id: "silkscreen", label: "Silkscreen" },
  { id: "labels", label: "Reference names" },
  { id: "grid", label: "Floor grid" },
];

const BOARD_COLORS: ReadonlyArray<{ id: string; hex: string; label: string }> = [
  { id: "green", hex: "#0D4D2C", label: "Matte green" },
  { id: "black", hex: "#1A1A1A", label: "Matte black" },
  { id: "blue", hex: "#10367E", label: "Blue" },
  { id: "red", hex: "#7E1416", label: "Red" },
  { id: "white", hex: "#E5E5E5", label: "White" },
  { id: "yellow", hex: "#C9A227", label: "Yellow" },
];

const SCENES: ReadonlyArray<SelectOption<string>> = [
  { id: "studio-dark", label: "Studio dark" },
  { id: "studio-light", label: "Studio light" },
  { id: "outdoor", label: "Outdoor" },
  { id: "transparent", label: "Transparent" },
];

function Section({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}): ReactElement {
  return (
    <>
      <PanelSectionHeader variant="uppercase" title={title} />
      <div className="border-b border-border px-2 py-2">{children}</div>
    </>
  );
}

/**
 * All 3D controls and the board facts. Rendered (via portal) into the
 * designer's left sidebar, like the PCB layer list, so nothing covers the
 * board.
 */
export function Board3DControls({
  cameraPreset,
  onPreset,
  display,
  onToggleDisplay,
  boardColor,
  onBoardColor,
  scene,
  onScene,
  transparency,
  onTransparency,
  board,
  onSnapshot,
}: {
  cameraPreset: CameraPreset;
  onPreset: (preset: CameraPreset) => void;
  display: DisplayToggles;
  onToggleDisplay: (key: keyof DisplayToggles) => void;
  boardColor: string;
  onBoardColor: (id: string) => void;
  scene: string;
  onScene: (scene: string) => void;
  transparency: number;
  onTransparency: (value: number) => void;
  board: Board3DInfo;
  onSnapshot: () => void;
}): ReactElement {
  return (
    <div className="flex h-full min-h-0 flex-col overflow-y-auto bg-surface-panel text-xs text-text">
      <Section title="Camera">
        <div role="group" aria-label="Camera" className="grid grid-cols-3 gap-1">
          {PRESETS.map((preset) => (
            <button
              key={preset.id}
              type="button"
              aria-pressed={cameraPreset === preset.id}
              onClick={() => onPreset(preset.id)}
              className={`h-[22px] rounded-control border text-2xs transition-colors ${
                cameraPreset === preset.id
                  ? "border-selection bg-surface-selected font-medium text-text-strong"
                  : "border-border-control text-text-secondary hover:bg-surface-hover hover:text-text-strong"
              }`}
            >
              {preset.label}
            </button>
          ))}
        </div>
      </Section>

      <Section title="Show">
        <div className="flex flex-col items-start">
          {DISPLAY.map((item) => (
            <Checkbox
              key={item.id}
              size="md"
              label={item.label}
              checked={display[item.id]}
              onChange={() => onToggleDisplay(item.id)}
            />
          ))}
        </div>
      </Section>

      <Section title="Look">
        <div role="group" aria-label="Board colour" className="flex flex-wrap gap-1.5">
          {BOARD_COLORS.map((color) => (
            <button
              key={color.id}
              type="button"
              title={color.label}
              aria-label={color.label}
              aria-pressed={boardColor === color.id}
              onClick={() => onBoardColor(color.id)}
              className={`h-5 w-5 rounded-control border border-border-control ${
                boardColor === color.id
                  ? "ring-2 ring-accent ring-offset-1 ring-offset-surface-panel"
                  : ""
              }`}
              style={{ backgroundColor: color.hex }}
            />
          ))}
        </div>
        <div className="mt-2 grid">
          <Select
            aria-label="Light and background"
            options={SCENES}
            value={scene}
            onChange={onScene}
          />
        </div>
        <label className="mt-2 flex items-center gap-2 text-text-secondary">
          See-through
          <input
            type="range"
            min={0}
            max={100}
            value={transparency}
            onChange={(event) => onTransparency(Number(event.target.value))}
            className="min-w-0 flex-1 accent-[var(--selection)]"
          />
        </label>
      </Section>

      <PanelSectionHeader variant="uppercase" title="Board" />
      <PropertyGrid>
        <PropertyRow label="Size" mono hint="mm">
          {board.widthMm.toFixed(1)} × {board.heightMm.toFixed(1)}
        </PropertyRow>
        <PropertyRow label="Thickness" mono hint="mm">
          {board.thicknessMm}
        </PropertyRow>
        <PropertyRow label="Copper layers" mono>
          {board.layerCount}
        </PropertyRow>
        <PropertyRow label="Parts" mono>
          {board.parts}
        </PropertyRow>
      </PropertyGrid>

      <div className="p-2">
        <Button
          variant="secondary"
          size="sm"
          className="w-full"
          onClick={onSnapshot}
          icon={<Camera className="h-3 w-3 text-text-tertiary" />}
        >
          Save picture
        </Button>
      </div>
    </div>
  );
}
