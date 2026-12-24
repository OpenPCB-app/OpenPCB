import { useCallback, useMemo, useRef, type ReactElement } from "react";
import { Trash2 } from "lucide-react";
import type {
  DesignerSchematicProjection,
  DesignerWire,
} from "../../../../../sdks";
import { Units } from "../../../../../shared/frontend/canvas/coords";
import type { DesignerWorkspaceActions } from "../../hooks/useDesignerWorkspace";
import { useFieldDraft } from "../../hooks/use-field-draft";
import { renameNetCommands } from "../../lib/net-name";
import { Button } from "@shared/frontend/ui/button";
import { PanelSectionHeader } from "@shared/frontend/ui/panel-section-header";
import { PropertyGrid, PropertyRow } from "@shared/frontend/ui/property-grid";
import { INPUT_CLASS } from "./input-class";

interface WireInspectorPanelProps {
  wire: DesignerWire;
  projection: DesignerSchematicProjection;
  dispatchCommand: DesignerWorkspaceActions["dispatchCommand"];
  setError: DesignerWorkspaceActions["setError"];
}

export function WireInspectorPanel({
  wire,
  projection,
  dispatchCommand,
  setError,
}: WireInspectorPanelProps): ReactElement {
  const memberNet = useMemo(
    () => projection.nets.find((net) => net.wireIds.includes(wire.id)) ?? null,
    [projection.nets, wire.id],
  );

  const autoNamed = memberNet?.autoNamed ?? false;
  const storedName = memberNet && !autoNamed ? memberNet.name : "";
  const [nameDraft, setNameDraft, typeName] = useFieldDraft(
    storedName,
    wire.id,
  );
  const grounded =
    memberNet !== null &&
    renameNetCommands(projection, memberNet, wire, storedName) === null;
  const cancelled = useRef(false);

  const commitName = async (): Promise<void> => {
    const name = cancelled.current ? "" : nameDraft.trim();
    cancelled.current = false;
    if (!memberNet || !name || name === storedName) {
      setNameDraft(storedName);
      return;
    }
    setNameDraft(name);
    const commands = renameNetCommands(projection, memberNet, wire, name);
    if (!commands) return;
    try {
      const result = await dispatchCommand(
        commands.length === 1
          ? commands[0]!
          : { type: "batch_commands", commands },
      );
      if (!result.ok) setNameDraft(storedName);
    } catch (error) {
      setError(error instanceof Error ? error.message : "Failed to name the net");
      setNameDraft(storedName);
    }
  };

  const lengthMm = useMemo(() => {
    let total = 0;
    for (let i = 1; i < wire.pointsNm.length; i += 1) {
      const a = wire.pointsNm[i - 1];
      const b = wire.pointsNm[i];
      if (!a || !b) continue;
      total += Math.hypot(b.x - a.x, b.y - a.y);
    }
    return Units.nmToMm(total);
  }, [wire.pointsNm]);

  const deleteWire = useCallback(async () => {
    try {
      await dispatchCommand({
        type: "delete_entity",
        entityId: wire.id,
        entityKind: "wire",
      });
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "Failed to delete wire",
      );
    }
  }, [dispatchCommand, wire.id, setError]);

  return (
    <div className="flex flex-col">
      <PanelSectionHeader variant="uppercase" title="Connection" />
      <PropertyGrid>
        {memberNet && !grounded ? (
          <PropertyRow label="Net" className="h-[26px]">
            <input
              value={nameDraft}
              placeholder={memberNet.name}
              onChange={(event) => typeName(event.target.value)}
              onBlur={() => void commitName()}
              onKeyDown={(event) => {
                if (event.key !== "Enter" && event.key !== "Escape") return;
                cancelled.current = event.key === "Escape";
                event.currentTarget.blur();
              }}
              aria-label="Net name"
              title="Name this net. Every label with the present name changes too."
              className={INPUT_CLASS}
            />
          </PropertyRow>
        ) : (
          <PropertyRow
            label="Net"
            mono
            title={
              grounded
                ? "A ground port names this net. It cannot be renamed."
                : undefined
            }
          >
            {memberNet?.name ?? "Unassigned"}
          </PropertyRow>
        )}
        <PropertyRow label="Length" mono hint="mm">
          {lengthMm.toFixed(2)}
        </PropertyRow>
        <PropertyRow label="Segments" mono>
          {Math.max(wire.pointsNm.length - 1, 0)}
        </PropertyRow>
        {memberNet ? (
          <>
            <PropertyRow label="Pins" mono>
              {memberNet.pinIds.length}
            </PropertyRow>
            <PropertyRow label="Wires" mono>
              {memberNet.wireIds.length}
            </PropertyRow>
          </>
        ) : null}
      </PropertyGrid>
      {wire.routeStatus === "colliding" ? (
        <div className="border-b border-border bg-status-warning-soft px-2 py-1 text-2xs text-status-warning">
          Shown in amber: no free path was found, so this wire runs over a part
          or along another wire. Drag it clear.
        </div>
      ) : null}

      <div className="flex flex-col border-b border-border p-2">
        <Button
          variant="danger"
          size="sm"
          className="justify-center"
          onClick={() => void deleteWire()}
          icon={<Trash2 className="h-3 w-3" />}
        >
          Delete wire
        </Button>
      </div>
    </div>
  );
}
