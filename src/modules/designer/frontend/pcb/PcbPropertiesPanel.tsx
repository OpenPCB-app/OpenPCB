import {
  Ban,
  CircuitBoard,
  Circle,
  LayoutGrid,
  Package,
  Spline,
  Square,
  Type,
} from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import type { DesignerCommand, DesignerPcbProjection, PcbTrace, PcbVia } from "../../../../sdks";
import { PanelSectionHeader } from "@shared/frontend/ui/panel-section-header";
import { PropertyGrid, PropertyRow } from "@shared/frontend/ui/property-grid";
import { TableHeaderRow, TableRow } from "@shared/frontend/ui/data-table";
import {
  CopperNetRow,
  FreeHolePanel,
  FreePadPanel,
  KeepoutPanel,
  LayerValue,
  OverlayTextPanel,
  TracePanel,
  ViaPanel,
  ZonePanel,
  type PcbInspectorSelection,
} from "./PcbSelectionInspector";
import { layerName } from "./pcb-layer-name";
import { PartNameControls } from "./PcbReferenceTextControls";
import type { PcbSelection } from "./pcb-selection";

const PAD_COLS = "32px 1fr 88px";

interface PcbPropertiesPanelProps {
  selection: PcbSelection;
  projection: DesignerPcbProjection;
  /** Idle state body — the board settings panel. */
  boardPanel: ReactNode;
  /** Single free hole / pad / overlay-text selection, when that's what's picked. */
  inspectorSelection: PcbInspectorSelection;
  /**
   * Schematic part id → value. The PCB projection carries no value field, so
   * the designer shell passes the schematic projection's map through.
   */
  partValues: ReadonlyMap<string, string>;
  viewedFromBottom: boolean;
  onEditPartName(command: DesignerCommand): Promise<boolean>;
  onUpdateTrace(
    id: string,
    patch: { widthMm?: number; netId?: string | null },
  ): Promise<unknown>;
  onDeleteTrace(id: string): Promise<void>;
  onUpdateVia(
    id: string,
    patch: { diameterMm?: number; drillMm?: number; netId?: string | null },
  ): Promise<unknown>;
  onDeleteVia(id: string): Promise<void>;
  /** Puts several traces and vias on one net, as one undo step. */
  onChangeCopperNet(
    items: { traces: PcbTrace[]; vias: PcbVia[] },
    netId: string | null,
  ): Promise<unknown>;
  onUpdateFreeHole(id: string, patch: { drillMm?: number }): Promise<void>;
  onDeleteFreeHole(id: string): Promise<void>;
  onUpdateFreePad(
    id: string,
    patch: Parameters<
      NonNullable<React.ComponentProps<typeof FreePadPanel>["onUpdate"]>
    >[0],
  ): Promise<void>;
  onDeleteFreePad(id: string): Promise<void>;
  onUpdateOverlayText(
    id: string,
    patch: Parameters<
      NonNullable<React.ComponentProps<typeof OverlayTextPanel>["onUpdate"]>
    >[0],
  ): Promise<void>;
  onDeleteOverlayText(id: string): Promise<void>;
  /** Nets to choose from, in the same order the pour pickers use. */
  nets: ReadonlyArray<{ id: string; name: string }>;
  onUpdateZone(
    id: string,
    patch: Parameters<React.ComponentProps<typeof ZonePanel>["onUpdate"]>[0],
  ): Promise<void>;
  onDeleteZone(id: string): Promise<void>;
  onUpdateKeepout(
    id: string,
    patch: Parameters<React.ComponentProps<typeof KeepoutPanel>["onUpdate"]>[0],
  ): Promise<void>;
  onDeleteKeepout(id: string): Promise<void>;
}

function DockHeader({
  icon,
  title,
  kind,
  mono = false,
}: {
  icon: ReactNode;
  title: string;
  kind: string;
  mono?: boolean;
}): ReactElement {
  return (
    <div className="flex h-[28px] shrink-0 items-center gap-1.5 border-b border-border px-2">
      <span className="shrink-0 text-text-tertiary [&_svg]:h-[13px] [&_svg]:w-[13px]">
        {icon}
      </span>
      <span
        className={`min-w-0 truncate text-sm font-medium text-text-strong ${mono ? "font-mono" : ""}`}
        title={title}
      >
        {title}
      </span>
      <span className="shrink-0 text-xs text-text-tertiary">{kind}</span>
    </div>
  );
}

/**
 * PCB Properties tab body (design D2 §7). Portalled by `PcbCanvas` into the
 * right dock; it renders the board settings when nothing is selected, the
 * footprint inspector for a single placement, the free-primitive panels for a
 * hole / pad / overlay text, and a count summary for multi-selections.
 */
export function PcbPropertiesPanel({
  selection,
  projection,
  boardPanel,
  inspectorSelection,
  partValues,
  viewedFromBottom,
  onEditPartName,
  onUpdateTrace,
  onDeleteTrace,
  onUpdateVia,
  onDeleteVia,
  onChangeCopperNet,
  onUpdateFreeHole,
  onDeleteFreeHole,
  onUpdateFreePad,
  onDeleteFreePad,
  onUpdateOverlayText,
  onDeleteOverlayText,
  nets,
  onUpdateZone,
  onDeleteZone,
  onUpdateKeepout,
  onDeleteKeepout,
}: PcbPropertiesPanelProps): ReactElement {
  const placementIds = [...selection.placementIds];
  const counts: Array<[string, number]> = [
    ["Footprints", selection.placementIds.size],
    ["Traces", selection.traceIds.size],
    ["Vias", selection.viaIds.size],
    ["Holes", selection.freeHoleIds?.size ?? 0],
    ["Pads", selection.freePadIds?.size ?? 0],
    ["Texts", selection.overlayTextIds?.size ?? 0],
    ["Zones", selection.zoneIds?.size ?? 0],
    ["Keepouts", selection.keepoutIds?.size ?? 0],
  ];
  const total = counts.reduce((sum, [, n]) => sum + n, 0);

  const netNameOf = (netId: string | null): string | null =>
    netId === null ? null : (projection.netNames[netId] ?? netId);

  // 1. Single item with a panel of its own.
  if (total === 1 && inspectorSelection) {
    switch (inspectorSelection.kind) {
      case "trace":
        return (
          <div className="flex min-h-0 flex-col">
            <DockHeader
              icon={<Spline />}
              title={netNameOf(inspectorSelection.trace.netId) ?? "Trace"}
              kind="Trace"
            />
            <TracePanel
              key={inspectorSelection.trace.id}
              trace={inspectorSelection.trace}
              nets={nets}
              onUpdate={(patch) =>
                onUpdateTrace(inspectorSelection.trace.id, patch)
              }
              onDelete={() => onDeleteTrace(inspectorSelection.trace.id)}
            />
          </div>
        );
      case "via":
        return (
          <div className="flex min-h-0 flex-col">
            <DockHeader
              icon={<Circle />}
              title={netNameOf(inspectorSelection.via.netId) ?? "Via"}
              kind="Via"
            />
            <ViaPanel
              key={inspectorSelection.via.id}
              via={inspectorSelection.via}
              nets={nets}
              onUpdate={(patch) => onUpdateVia(inspectorSelection.via.id, patch)}
              onDelete={() => onDeleteVia(inspectorSelection.via.id)}
            />
          </div>
        );
      case "freeHole":
        return (
          <div className="flex min-h-0 flex-col">
            <DockHeader
              icon={<Circle />}
              title="Hole"
              kind={`Ø ${inspectorSelection.hole.drillMm} mm`}
            />
            <FreeHolePanel
              hole={inspectorSelection.hole}
              onUpdate={(patch) =>
                onUpdateFreeHole(inspectorSelection.hole.id, patch)
              }
              onDelete={() => onDeleteFreeHole(inspectorSelection.hole.id)}
            />
          </div>
        );
      case "freePad":
        return (
          <div className="flex min-h-0 flex-col">
            <DockHeader
              icon={<Square />}
              title="Pad"
              kind={`${inspectorSelection.pad.widthMm}×${inspectorSelection.pad.heightMm} mm`}
            />
            <FreePadPanel
              pad={inspectorSelection.pad}
              layerCount={projection.board.layerCount}
              onUpdate={(patch) =>
                onUpdateFreePad(inspectorSelection.pad.id, patch)
              }
              onDelete={() => onDeleteFreePad(inspectorSelection.pad.id)}
            />
          </div>
        );
      case "overlayText":
        return (
          <div className="flex min-h-0 flex-col">
            <DockHeader
              icon={<Type />}
              title={inspectorSelection.text.text}
              kind={layerName(inspectorSelection.text.layer)}
            />
            <OverlayTextPanel
              text={inspectorSelection.text}
              onUpdate={(patch) =>
                onUpdateOverlayText(inspectorSelection.text.id, patch)
              }
              onDelete={() => onDeleteOverlayText(inspectorSelection.text.id)}
            />
          </div>
        );
      case "zone":
        return (
          <div className="flex min-h-0 flex-col">
            <DockHeader
              icon={<LayoutGrid />}
              title={
                inspectorSelection.zone.name ??
                (inspectorSelection.zone.region.kind === "board"
                  ? "Board zone"
                  : "Zone")
              }
              kind={layerName(inspectorSelection.zone.layer)}
            />
            <ZonePanel
              zone={inspectorSelection.zone}
              nets={nets}
              layerCount={projection.board.layerCount}
              onUpdate={(patch) =>
                onUpdateZone(inspectorSelection.zone.id, patch)
              }
              onDelete={() => onDeleteZone(inspectorSelection.zone.id)}
            />
          </div>
        );
      case "keepout":
        return (
          <div className="flex min-h-0 flex-col">
            <DockHeader
              icon={<Ban />}
              title={inspectorSelection.keepout.name ?? "Keepout"}
              kind={inspectorSelection.keepout.layers.map(layerName).join(", ")}
            />
            <KeepoutPanel
              keepout={inspectorSelection.keepout}
              layerCount={projection.board.layerCount}
              onUpdate={(patch) =>
                onUpdateKeepout(inspectorSelection.keepout.id, patch)
              }
              onDelete={() => onDeleteKeepout(inspectorSelection.keepout.id)}
            />
          </div>
        );
    }
  }

  // 2. Exactly one placement → footprint properties.
  if (total === 1 && placementIds.length === 1) {
    const placement = projection.placements.find(
      (p) => p.id === placementIds[0],
    );
    if (placement) {
      const pads = placement.footprint.preview?.pads ?? [];
      const shownPads = pads.slice(0, 8);
      const netNameFor = (padNumber: string): string => {
        const netId = projection.padNets?.[`${placement.id}|${padNumber}`];
        if (!netId) return "—";
        return projection.netNames[netId] ?? netId;
      };
      return (
        <div className="flex min-h-0 flex-col">
          <DockHeader
            icon={<Package />}
            title={placement.reference}
            kind="Footprint"
            mono
          />
          <PanelSectionHeader variant="uppercase" title="General" />
          <PropertyGrid>
            <PropertyRow label="Reference" mono>
              {placement.reference}
            </PropertyRow>
            <PropertyRow label="Value" mono>
              {partValues.get(placement.partId) ?? "—"}
            </PropertyRow>
            <PropertyRow
              label="Footprint"
              mono
              title={placement.footprint.name}
            >
              {placement.footprint.name}
            </PropertyRow>
            <PropertyRow label="Layer">
              <LayerValue layer={placement.layer} />
            </PropertyRow>
          </PropertyGrid>
          <PanelSectionHeader variant="uppercase" title="Location" />
          <PropertyGrid>
            <PropertyRow label="X" mono hint="mm">
              {placement.positionMm.x.toFixed(3)}
            </PropertyRow>
            <PropertyRow label="Y" mono hint="mm">
              {placement.positionMm.y.toFixed(3)}
            </PropertyRow>
            <PropertyRow label="Rotation" mono hint="°">
              {placement.rotationDeg.toFixed(1)}
            </PropertyRow>
          </PropertyGrid>
          <PartNameControls
            projection={projection}
            placement={placement}
            viewedFromBottom={viewedFromBottom}
            onEdit={onEditPartName}
          />
          <PanelSectionHeader
            variant="uppercase"
            title="Pads"
            count={pads.length}
          />
          <div className="min-h-0">
            {pads.length === 0 ? (
              // Placements imported without a footprint preview snapshot have
              // no pad geometry to show — say so instead of an empty table.
              <div className="flex h-[22px] items-center px-[10px] text-2xs text-text-tertiary">
                Pad geometry unavailable for this footprint
              </div>
            ) : null}
            {pads.length > 0 ? (
              <TableHeaderRow cols={PAD_COLS}>
                <span>#</span>
                <span>Net</span>
                <span className="text-right">Size mm</span>
              </TableHeaderRow>
            ) : null}
            {shownPads.map((pad) => (
              <TableRow key={pad.id} cols={PAD_COLS} className="font-mono">
                <span className="truncate">{pad.number}</span>
                <span className="truncate">{netNameFor(pad.number)}</span>
                <span className="truncate text-right text-text-tertiary">
                  {pad.widthMm.toFixed(2)} × {pad.heightMm.toFixed(2)}
                </span>
              </TableRow>
            ))}
            {pads.length > shownPads.length ? (
              <div className="px-[10px] py-1 text-2xs text-text-disabled">
                +{pads.length - shownPads.length} more pads
              </div>
            ) : null}
          </div>
        </div>
      );
    }
  }

  // 3. Several items → counts by kind, and the net when all of it is copper.
  if (total >= 1) {
    const traces = projection.traces.filter((t) => selection.traceIds.has(t.id));
    const vias = projection.vias.filter((v) => selection.viaIds.has(v.id));
    const copper = [...traces, ...vias];
    return (
      <div className="flex min-h-0 flex-col">
        <DockHeader
          icon={<Package />}
          title={total === 1 ? "1 item selected" : `${total} items selected`}
          kind="Selection"
        />
        <PanelSectionHeader variant="uppercase" title="Contents" />
        <PropertyGrid>
          {counts
            .filter(([, n]) => n > 0)
            .map(([label, n]) => (
              <PropertyRow key={label} label={label} mono>
                {n}
              </PropertyRow>
            ))}
          {copper.length === total ? (
            <CopperNetRow
              items={copper}
              nets={nets}
              onChange={(netId) => onChangeCopperNet({ traces, vias }, netId)}
            />
          ) : null}
        </PropertyGrid>
      </div>
    );
  }

  // 4. Nothing selected → board settings.
  return (
    <div className="flex min-h-0 flex-col">
      <DockHeader
        icon={<CircuitBoard />}
        title="Board"
        kind="Nothing selected"
      />
      {boardPanel}
    </div>
  );
}
