import { useEffect, useState, type ReactElement } from "react";
import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Crosshair } from "lucide-react";
import type {
  DesignerCommand,
  DesignerPcbProjection,
  PcbPlacedPart,
} from "../../../../sdks";
import {
  planReferenceTexts,
  referenceTextBeside,
  type ReferenceTextSide,
} from "../../../../shared/rendering/pcb/artwork/reference-text-plan";
import {
  currentReferenceText,
  printedReference,
} from "../../../../shared/rendering/pcb/reference-text";
import { Button } from "../../../../shared/frontend/ui/button";
import { Checkbox } from "../../../../shared/frontend/ui/checkbox";
import { IconButton } from "../../../../shared/frontend/ui/icon-button";
import { PanelSectionHeader } from "../../../../shared/frontend/ui/panel-section-header";
import {
  PropertyGrid,
  PropertyRow,
} from "../../../../shared/frontend/ui/property-grid";

type Edit = (command: DesignerCommand) => Promise<boolean>;

const SIDES: ReadonlyArray<{
  /** As the user sees it. */
  side: ReferenceTextSide;
  label: string;
  icon: ReactElement;
}> = [
  { side: "above", label: "Name above the part", icon: <ArrowUp /> },
  { side: "below", label: "Name below the part", icon: <ArrowDown /> },
  { side: "left", label: "Name left of the part", icon: <ArrowLeft /> },
  { side: "right", label: "Name right of the part", icon: <ArrowRight /> },
  { side: "centre", label: "Name on the part", icon: <Crosshair /> },
];

/** Where one part's name is printed on the board, and whether it is printed. */
export function PartNameControls({
  projection,
  placement,
  viewedFromBottom,
  onEdit,
}: {
  projection: DesignerPcbProjection;
  placement: PcbPlacedPart;
  /** The board is mirrored on screen, so its left is the user's right. */
  viewedFromBottom: boolean;
  onEdit: Edit;
}): ReactElement {
  const shown = printedReference(placement.footprint.preview) !== undefined;

  const put = (side: ReferenceTextSide) => {
    const onBoard =
      viewedFromBottom && side === "left"
        ? "right"
        : viewedFromBottom && side === "right"
          ? "left"
          : side;
    const text = referenceTextBeside(projection, placement, onBoard);
    if (text)
      void onEdit({
        type: "pcb_set_reference_texts",
        updates: [{ placementId: placement.id, text }],
      });
  };

  const show = (visible: boolean) => {
    const present = currentReferenceText(placement);
    // A footprint that prints no name has no place for it either.
    if (!present) return put("above");
    const { hidden: _hidden, ...text } = present;
    void onEdit({
      type: "pcb_set_reference_texts",
      updates: [
        {
          placementId: placement.id,
          text: visible ? text : { ...text, hidden: true },
        },
      ],
    });
  };

  return (
    <>
      <PanelSectionHeader variant="uppercase" title="Name on board" />
      <PropertyGrid>
        <PropertyRow label="Printed">
          <Checkbox
            aria-label="Print the name on the board"
            checked={shown}
            onChange={(event) => show(event.target.checked)}
          />
        </PropertyRow>
        <PropertyRow label="Place">
          <div className="flex gap-1">
            {SIDES.map(({ side, label, icon }) => (
              <IconButton
                key={side}
                size="sm"
                label={label}
                disabled={!shown}
                onClick={() => put(side)}
              >
                {icon}
              </IconButton>
            ))}
          </div>
        </PropertyRow>
      </PropertyGrid>
    </>
  );
}

const names = (count: number) => (count === 1 ? "1 name" : `${count} names`);

/** Moves every name on the board that is hard to read to a free place near its part. */
export function TidyNamesButton({
  projection,
  onEdit,
}: {
  projection: DesignerPcbProjection;
  onEdit: Edit;
}): ReactElement {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<string | null>(null);
  // It describes the board as it was: after undo or another edit it may be wrong.
  useEffect(
    () => setResult(null),
    [projection.designId, projection.revision],
  );

  const tidy = async () => {
    setBusy(true);
    const { updates, crowded } = planReferenceTexts(projection);
    const saved =
      updates.length === 0 ||
      (await onEdit({ type: "pcb_set_reference_texts", updates }));
    setBusy(false);
    // A refusal is shown by the editor.
    if (!saved) return setResult(null);
    const byId = new Map(projection.placements.map((item) => [item.id, item.reference]));
    setResult(
      [
        updates.length > 0
          ? `${names(updates.length)} moved.`
          : crowded.length > 0
            ? "No name moved."
            : "All names are easy to read.",
        crowded.length > 0
          ? `No free place near: ${crowded.map((id) => byId.get(id)).sort().join(", ")}. Give these parts more room or hide their names.`
          : "",
      ]
        .join(" ")
        .trim(),
    );
  };

  return (
    <div className="flex flex-col items-start gap-1.5 px-2 py-2">
      <Button
        variant="secondary"
        size="sm"
        disabled={busy}
        title="Move part names off pads, off other print and inside the board"
        onClick={() => void tidy()}
      >
        Tidy names
      </Button>
      <p role="status" className="text-2xs text-text-tertiary empty:hidden">
        {result}
      </p>
    </div>
  );
}
