import { useState, type ReactElement } from "react";
import { AlertTriangle } from "lucide-react";
import { Button } from "@shared/frontend/ui/button";
import type { DesignerSchematicProjection } from "../../../../sdks/designer";

interface MirroredFootprintsNoticeProps {
  projection: DesignerSchematicProjection | null;
  /** Re-snapshots the library footprint on these parts (one undo step). */
  onUpdate(partIds: string[]): Promise<void>;
}

const LISTED_REFERENCES = 6;

function listReferences(references: string[]): string {
  const rest = references.length - LISTED_REFERENCES;
  const shown = references.slice(0, LISTED_REFERENCES).join(", ");
  return rest > 0 ? `${shown} and ${rest} more` : shown;
}

/**
 * Parts placed before footprints were converted from KiCad's Y-down frame. They
 * would be made mirrored, so export refuses them; this is where they get fixed.
 */
export function MirroredFootprintsNotice({
  projection,
  onUpdate,
}: MirroredFootprintsNoticeProps): ReactElement | null {
  const [updating, setUpdating] = useState(false);
  const affected = (projection?.parts ?? []).filter((p) => p.footprintFrame);
  if (!projection?.mirroredKicadImport && affected.length === 0) return null;

  const fixable = affected.filter((part) => part.footprintStale);
  const shown = fixable.length > 0 ? fixable : affected;
  const references = listReferences(shown.map((part) => part.reference));
  const text = projection?.mirroredKicadImport
    ? "This board was imported mirrored by an older version. Import the KiCad project again before you manufacture it."
    : fixable.length > 0
      ? `Mirrored footprints: ${references}. Update them, then check their traces.`
      : `Footprints that may be mirrored: ${references}. Import them again from KiCad.`;

  return (
    <div
      role="status"
      data-testid="mirrored-footprints-notice"
      className="flex shrink-0 items-center gap-2 border-b border-border bg-status-warning-soft px-3 py-1 text-xs text-status-warning"
    >
      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 flex-1">{text}</span>
      {!projection?.mirroredKicadImport && fixable.length > 0 ? (
        <Button
          type="button"
          size="sm"
          className="cursor-pointer"
          disabled={updating}
          onClick={() => {
            setUpdating(true);
            void onUpdate(fixable.map((part) => part.id)).finally(() =>
              setUpdating(false),
            );
          }}
        >
          {updating
            ? "Updating…"
            : fixable.length === 1
              ? "Update footprint"
              : `Update ${fixable.length} footprints`}
        </Button>
      ) : null}
    </div>
  );
}
