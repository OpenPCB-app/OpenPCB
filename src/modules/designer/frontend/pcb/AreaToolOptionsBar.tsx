import type { ReactElement } from "react";
import type {
  PcbCopperLayerId,
  PcbKeepoutRestrictions,
  PcbLayerCount,
  PcbZonePadConnection,
} from "../../../../sdks";
import { copperLayersForCount } from "../../../../sdks/designer";
import { layerName } from "./pcb-layer-name";
import type {
  KeepoutToolOptions,
  ZoneToolOptions,
} from "./tools/area-tool-options";
import { NetSelect } from "./PcbSelectionInspector";
import { PcbParamRow } from "./PcbTopToolbar";

const PAD_CONNECTIONS: Array<{ value: PcbZonePadConnection; label: string }> = [
  { value: "solid", label: "Solid" },
  { value: "thermal", label: "Thermal relief" },
  { value: "thruHoleThermal", label: "Thermal (THT only)" },
  { value: "none", label: "No connection" },
];

const RESTRICTIONS: Array<{ key: keyof PcbKeepoutRestrictions; label: string }> =
  [
    { key: "tracks", label: "Tracks" },
    { key: "vias", label: "Vias" },
    { key: "pads", label: "Pads" },
    { key: "copperPour", label: "Copper pour" },
    { key: "footprints", label: "Footprints" },
  ];

const SELECT_CLASS =
  "h-[20px] rounded-control border border-border-control bg-surface-input px-1 text-[11px] text-text-strong outline-none focus:border-selection";

/**
 * Tool-row options of the zone (Z) and keepout (K) draw tools (contract §12.3).
 *
 * `target === "zoneHole"` is the Zone tool's cutout sub-mode (copper-pour
 * contract §11): the ring being drawn is subtracted from the selected zone, so
 * the layer / net / pad pickers do not apply and are replaced by the toggle.
 */
export function AreaToolOptionsBar({
  target,
  zoneOptions,
  onZoneChange,
  keepoutOptions,
  onKeepoutChange,
  layerCount,
  nets,
  cutoutMode = false,
  canCutout = false,
  onToggleCutout,
}: {
  target: "zone" | "keepout" | "zoneHole";
  zoneOptions: ZoneToolOptions;
  onZoneChange: (patch: Partial<ZoneToolOptions>) => void;
  keepoutOptions: KeepoutToolOptions;
  onKeepoutChange: (patch: Partial<KeepoutToolOptions>) => void;
  layerCount: PcbLayerCount;
  nets: ReadonlyArray<{ id: string; name: string }>;
  /** True while the cutout sub-mode is active. */
  cutoutMode?: boolean;
  /** False when no zone is selected — the toggle is offered but refuses. */
  canCutout?: boolean;
  onToggleCutout?: () => void;
}): ReactElement {
  const stackup = copperLayersForCount(layerCount);
  return (
    <PcbParamRow tool={target === "keepout" ? "Keepout" : "Zone"}>
      <div
        data-testid="area-tool-options"
        className="flex min-w-0 items-center font-sans text-[11px]"
      >
        {target === "zoneHole" ? (
          <div className="flex items-center gap-2 text-text-tertiary">
            <span>Drawing a cutout in the selected zone</span>
            <CutoutToggle
              active
              canCutout={canCutout}
              onToggle={onToggleCutout}
            />
          </div>
        ) : target === "zone" ? (
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-1 text-text-tertiary">
              Layer
              <select
                aria-label="Zone layer"
                value={zoneOptions.layer}
                onChange={(e) =>
                  onZoneChange({ layer: e.target.value as PcbCopperLayerId })
                }
                className={SELECT_CLASS}
              >
                {stackup.map((l) => (
                  <option key={l} value={l}>
                    {layerName(l)}
                  </option>
                ))}
              </select>
            </label>
            <span className="flex items-center gap-1 text-text-tertiary">
              Net
              {/* The select fills its box; without a width here it shrinks to
                  nothing and hides which net the zone gets. */}
              <span className="flex w-36">
                <NetSelect
                  value={zoneOptions.net}
                  nets={nets}
                  ariaLabel="Zone net"
                  onChange={(net) => onZoneChange({ net })}
                />
              </span>
            </span>
            <label className="flex items-center gap-1 text-text-tertiary">
              Pads
              <select
                aria-label="Zone pad connection"
                value={zoneOptions.padConnection}
                onChange={(e) =>
                  onZoneChange({
                    padConnection: e.target.value as PcbZonePadConnection,
                  })
                }
                className={SELECT_CLASS}
              >
                {PAD_CONNECTIONS.map((c) => (
                  <option key={c.value} value={c.value}>
                    {c.label}
                  </option>
                ))}
              </select>
            </label>
            <CutoutToggle
              active={false}
              canCutout={canCutout}
              onToggle={onToggleCutout}
            />
          </div>
        ) : (
          <div className="flex items-center gap-3">
            <div className="flex items-center gap-2">
              <span className="text-text-tertiary">Layers</span>
              {stackup.map((l) => (
                <label
                  key={l}
                  className="flex cursor-pointer items-center gap-1 text-text-secondary"
                >
                  <input
                    type="checkbox"
                    aria-label={`Keepout layer ${layerName(l)}`}
                    checked={keepoutOptions.layers.includes(l)}
                    onChange={(e) => {
                      const next = e.target.checked
                        ? stackup.filter(
                            (s) => s === l || keepoutOptions.layers.includes(s),
                          )
                        : keepoutOptions.layers.filter((s) => s !== l);
                      // A keepout with no layer restricts nothing; keep the last one.
                      if (next.length === 0) return;
                      onKeepoutChange({ layers: next });
                    }}
                    className="accent-[var(--selection)]"
                  />
                  {layerName(l)}
                </label>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <span className="text-text-tertiary">Forbid</span>
              {RESTRICTIONS.map((r) => (
                <label
                  key={r.key}
                  className="flex cursor-pointer items-center gap-1 text-text-secondary"
                >
                  <input
                    type="checkbox"
                    aria-label={`Forbid ${r.label}`}
                    checked={keepoutOptions.restrictions[r.key]}
                    onChange={(e) =>
                      onKeepoutChange({
                        restrictions: {
                          ...keepoutOptions.restrictions,
                          [r.key]: e.target.checked,
                        },
                      })
                    }
                    className="accent-[var(--selection)]"
                  />
                  {r.label}
                </label>
              ))}
            </div>
          </div>
        )}
      </div>
    </PcbParamRow>
  );
}

/**
 * "Cutout" checkbox — enters / leaves the Zone-cutout sub-mode (Shift+Z). It
 * stays clickable with nothing selected so the refusal notice can explain what
 * is missing, rather than the control silently disappearing.
 */
function CutoutToggle({
  active,
  canCutout,
  onToggle,
}: {
  active: boolean;
  canCutout: boolean;
  onToggle?: () => void;
}): ReactElement | null {
  if (!onToggle) return null;
  return (
    <label
      className="flex cursor-pointer items-center gap-1 text-text-secondary"
      title={
        canCutout
          ? "Cut a hole in the selected zone (Shift+Z)"
          : "Select one unlocked polygon zone first (Shift+Z)"
      }
    >
      <input
        type="checkbox"
        aria-label="Cutout"
        checked={active}
        onChange={onToggle}
        className="accent-[var(--selection)]"
      />
      Cutout
    </label>
  );
}
