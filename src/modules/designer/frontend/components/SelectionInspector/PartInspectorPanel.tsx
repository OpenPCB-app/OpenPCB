import {
  useCallback,
  useMemo,
  useState,
  type ReactElement,
} from "react";
import { BookOpen, Layers, Replace } from "lucide-react";
import type {
  DesignerPlacedPart,
  DesignerSchematicProjection,
  LibraryComponent,
  LibraryComponentFootprintVariant,
} from "../../../../../sdks";
import {
  normalizeTolerance,
  parseComponentValue,
  passiveKindOf,
  type PassiveKind,
} from "../../../../../shared/domain/component-value";
import type { DesignerWorkspaceActions } from "../../hooks/useDesignerWorkspace";
import { useFieldDraft } from "../../hooks/use-field-draft";
import { classifyNet, netClassTextClass } from "../../lib/net-class";
import { Button } from "@shared/frontend/ui/button";
import { Checkbox } from "@shared/frontend/ui/checkbox";
import { PanelSectionHeader } from "@shared/frontend/ui/panel-section-header";
import { PropertyGrid, PropertyRow } from "@shared/frontend/ui/property-grid";
import { TableHeaderRow, TableRow } from "@shared/frontend/ui/data-table";
import { PinElectricalIntentEditor } from "./PinElectricalIntentEditor";
import { INPUT_CLASS } from "./input-class";

const NUMBER_INPUT_CLASS = `${INPUT_CLASS} font-mono tabular-nums`;
const PIN_COLS = "28px 1fr 70px";

/** Yes/no properties of a part that the BOM and pick-and-place files read. */
const ASSEMBLY_FLAGS = [
  ["dnp", "DNP (do not populate)"],
  ["excludeFromBom", "Exclude from BOM"],
  ["excludeFromPosition", "Exclude from pick-and-place file"],
] as const;
type AssemblyFlag = (typeof ASSEMBLY_FLAGS)[number][0];

/** `PartPropertiesJson` is not re-exported from the SDK barrel. */
type PartProps = DesignerPlacedPart["propertiesJson"];

interface PartInspectorPanelProps {
  part: DesignerPlacedPart;
  projection: DesignerSchematicProjection;
  variants: readonly LibraryComponentFootprintVariant[];
  /** Library record behind the part; fallback source for the Fields rows. */
  component?: LibraryComponent | null;
  dispatchCommand: DesignerWorkspaceActions["dispatchCommand"];
  setError: DesignerWorkspaceActions["setError"];
  onOpenInLibrary?(componentId: string): void;
  /** Opens the change-footprint flow for this part's component. */
  onChangeFootprint?(): void;
  onReplace?(): void;
}

function readPropString(
  props: PartProps,
  ...keys: string[]
): string | null {
  for (const key of keys) {
    const raw = props[key];
    if (typeof raw === "string" && raw.trim().length > 0) return raw;
  }
  return null;
}

function readPropBoolean(props: PartProps, key: string): boolean {
  return props[key] === true;
}

/**
 * Merge a per-part field override, dropping the key entirely when cleared so
 * the library value takes over again instead of an empty string shadowing it.
 */
function mergeProp(
  props: PartProps,
  key: string,
  value: string,
): PartProps {
  const next: PartProps = { ...props };
  if (value.length === 0) delete next[key];
  else next[key] = value;
  return next;
}

/** Prefer the Electron shell for external links; fall back to a new tab. */
function openExternalUrl(url: string): void {
  const api = (
    window as unknown as {
      electronAPI?: { openExternal?: (target: string) => Promise<void> };
    }
  ).electronAPI;
  if (api?.openExternal) {
    void api.openExternal(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

const QUANTITY: Record<PassiveKind, string> = {
  resistor: "a resistance",
  capacitor: "a capacitance",
  inductor: "an inductance",
};
const VALUE_EXAMPLE: Record<PassiveKind, string> = {
  resistor: "10kΩ",
  capacitor: "100nF",
  inductor: "10uH",
};

export function PartInspectorPanel({
  part,
  projection,
  variants,
  component = null,
  dispatchCommand,
  setError,
  onOpenInLibrary,
  onChangeFootprint,
  onReplace,
}: PartInspectorPanelProps): ReactElement {
  // Properties are saved as a whole, so an edit builds on what is still being
  // saved: typing a tolerance and clicking a checkbox must keep both.
  const [saving, setSaving] = useState<
    ({ partId: string } & Pick<DesignerPlacedPart, "value" | "propertiesJson">) | null
  >(null);
  const { value: storedText, propertiesJson: props } =
    saving?.partId === part.id ? saving : part;
  const save = useCallback(
    async (propertiesJson: PartProps, value = storedText) => {
      const mine = { partId: part.id, value, propertiesJson };
      setSaving(mine);
      try {
        await dispatchCommand({
          type: "update_part_properties",
          partId: part.id,
          ...(value !== storedText && { value }),
          propertiesJson,
        });
      } finally {
        setSaving((latest) => (latest === mine ? null : latest));
      }
    },
    [dispatchCommand, part.id, storedText],
  );
  const [valueDraft, setValueDraft, typeValue] = useFieldDraft(
    storedText,
    part.id,
  );
  const kind = passiveKindOf(part.reference, part.symbol.name);
  const storedValue = kind && parseComponentValue(storedText, kind);
  // A tolerance written in the value ("10k 1%") is the one in force.
  const tolerance =
    storedValue?.tolerance ?? props.valueStructured?.tolerance ?? "";
  const [toleranceDraft, setToleranceDraft, typeTolerance] = useFieldDraft(
    tolerance,
    part.id,
  );
  const [xDraft, setXDraft, typeX] = useFieldDraft(
    (part.positionNm.x / 1_000_000).toFixed(3),
    part.id,
  );
  const [yDraft, setYDraft, typeY] = useFieldDraft(
    (part.positionNm.y / 1_000_000).toFixed(3),
    part.id,
  );
  const [rotDraft, setRotDraft, typeRotation] = useFieldDraft(
    String(part.rotationDeg),
    part.id,
  );
  const [refreshingFootprint, setRefreshingFootprint] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);

  // Fields: a per-part override in `propertiesJson` wins; otherwise the
  // library record behind the part. Same precedence the BOM writer applies.
  const mpnValue =
    readPropString(props, "manufacturerPartNumber", "mpn") ??
    component?.manufacturerPartNumber ??
    "";
  const manufacturerValue =
    readPropString(props, "manufacturer") ?? component?.manufacturer ?? "";
  const datasheetUrl =
    readPropString(props, "datasheetUrl", "datasheet") ??
    component?.datasheetUrl ??
    "";

  const [mpnDraft, setMpnDraft, typeMpn] = useFieldDraft(mpnValue, part.id);
  const [manufacturerDraft, setManufacturerDraft, typeManufacturer] =
    useFieldDraft(manufacturerValue, part.id);

  const commitValue = async () => {
    const typed = valueDraft.trim();
    const parsed = kind && parseComponentValue(typed, kind);
    // Text that is no quantity is a valid value too, and is stored as typed.
    const value = typed === storedText ? typed : (parsed?.text ?? typed);
    setValueDraft(value);
    if (value === storedText) return;
    const propertiesJson: PartProps = { ...props };
    delete propertiesJson.valueStructured;
    if (parsed) {
      const toleranceInText = parsed.tolerance ?? storedValue?.tolerance;
      propertiesJson.valueStructured = {
        kind,
        amount: parsed.amount,
        unit: parsed.unit,
        tolerance: toleranceInText ? "" : normalizeTolerance(toleranceDraft),
      };
    }
    try {
      await save(propertiesJson, value);
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "Failed to update value",
      );
      setValueDraft(storedText);
    }
  };

  const commitTolerance = async () => {
    const next = normalizeTolerance(toleranceDraft);
    setToleranceDraft(next);
    if (!kind || next === normalizeTolerance(tolerance)) return;
    // It stays where it is: in the value text when it was typed there.
    const inText = storedValue?.tolerance
      ? [storedValue.quantityText, next, storedValue.rating]
      : null;
    const valueStructured = {
      ...props.valueStructured,
      kind,
      tolerance: inText ? "" : next,
    };
    try {
      await save(
        { ...props, valueStructured },
        inText?.filter(Boolean).join(" "),
      );
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "Failed to update tolerance",
      );
      setToleranceDraft(tolerance);
    }
  };

  const commitField = useCallback(
    async (key: string, draft: string, current: string, label: string) => {
      const trimmed = draft.trim();
      if (trimmed === current) return;
      try {
        await save(mergeProp(props, key, trimmed));
      } catch (error) {
        setError(
          error instanceof Error ? error.message : `Failed to update ${label}`,
        );
        return current;
      }
      return undefined;
    },
    [props, save, setError],
  );

  const commitMpn = useCallback(async () => {
    setMpnDraft(mpnDraft);
    const revert = await commitField(
      "manufacturerPartNumber",
      mpnDraft,
      mpnValue,
      "MPN",
    );
    if (revert !== undefined) setMpnDraft(revert);
  }, [commitField, mpnDraft, mpnValue, setMpnDraft]);

  const commitManufacturer = useCallback(async () => {
    setManufacturerDraft(manufacturerDraft);
    const revert = await commitField(
      "manufacturer",
      manufacturerDraft,
      manufacturerValue,
      "manufacturer",
    );
    if (revert !== undefined) setManufacturerDraft(revert);
  }, [
    commitField,
    manufacturerDraft,
    manufacturerValue,
    setManufacturerDraft,
  ]);

  const commitFlag = useCallback(
    async (flag: AssemblyFlag, next: boolean) => {
      try {
        await save({ ...props, [flag]: next });
      } catch (error) {
        setError(
          error instanceof Error ? error.message : "Failed to update the part",
        );
      }
    },
    [props, save, setError],
  );

  const commitPosition = useCallback(async () => {
    setXDraft(xDraft);
    setYDraft(yDraft);
    const xMm = Number.parseFloat(xDraft);
    const yMm = Number.parseFloat(yDraft);
    if (!Number.isFinite(xMm) || !Number.isFinite(yMm)) {
      setXDraft((part.positionNm.x / 1_000_000).toFixed(3));
      setYDraft((part.positionNm.y / 1_000_000).toFixed(3));
      return;
    }
    const nextX = Math.round(xMm * 1_000_000);
    const nextY = Math.round(yMm * 1_000_000);
    if (nextX === part.positionNm.x && nextY === part.positionNm.y) return;
    try {
      await dispatchCommand({
        type: "move_part",
        partId: part.id,
        positionNm: { x: nextX, y: nextY },
      });
    } catch (error) {
      setError(error instanceof Error ? error.message : "Failed to move part");
      setXDraft((part.positionNm.x / 1_000_000).toFixed(3));
      setYDraft((part.positionNm.y / 1_000_000).toFixed(3));
    }
  }, [dispatchCommand, part, setError, setXDraft, setYDraft, xDraft, yDraft]);

  const commitRotation = useCallback(async () => {
    setRotDraft(rotDraft);
    const raw = Number.parseFloat(rotDraft);
    const normalized = (((Math.round(raw / 90) * 90) % 360) + 360) % 360;
    if (!Number.isFinite(raw)) {
      setRotDraft(String(part.rotationDeg));
      return;
    }
    if (normalized === part.rotationDeg) {
      setRotDraft(String(normalized));
      return;
    }
    try {
      await dispatchCommand({
        type: "rotate_part",
        partId: part.id,
        rotationDeg: normalized as 0 | 90 | 180 | 270,
      });
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "Failed to rotate part",
      );
      setRotDraft(String(part.rotationDeg));
    }
  }, [
    dispatchCommand,
    part.id,
    part.rotationDeg,
    rotDraft,
    setError,
    setRotDraft,
  ]);

  const toggleMirrored = useCallback(async () => {
    try {
      await dispatchCommand({
        type: "mirror_part",
        partId: part.id,
        mirrored: !part.mirrored,
      });
    } catch (error) {
      setError(
        error instanceof Error ? error.message : "Failed to mirror part",
      );
    }
  }, [dispatchCommand, part.id, part.mirrored, setError]);

  const currentVariant = useMemo(
    () =>
      variants.find(
        (variant) => variant.footprintId === part.footprint.footprintId,
      ) ??
      variants.find((variant) => variant.isDefault) ??
      variants[0] ??
      null,
    [variants, part.footprint.footprintId],
  );

  const refreshFootprint = useCallback(async () => {
    setRefreshingFootprint(true);
    try {
      await dispatchCommand({
        type: "refresh_part_footprint",
        partIds: [part.id],
      });
    } catch (error) {
      setError(
        error instanceof Error
          ? error.message
          : "Failed to update footprint from library",
      );
    } finally {
      setRefreshingFootprint(false);
    }
  }, [dispatchCommand, part.id, setError]);

  const pinNets = useMemo(() => {
    const rows = part.pins.map((pin) => ({
      pin,
      net:
        projection.nets.find((net) => net.pinIds.includes(pin.id))?.name ??
        null,
    }));
    rows.sort((a, b) => {
      const an = a.pin.number;
      const bn = b.pin.number;
      if (an == null && bn == null) return 0;
      if (an == null) return 1;
      if (bn == null) return -1;
      return an.localeCompare(bn, undefined, { numeric: true });
    });
    return rows;
  }, [part.pins, projection.nets]);

  return (
    <div className="flex flex-col">
      <PanelSectionHeader variant="uppercase" title="General" />
      <PropertyGrid>
        <PropertyRow label="Reference" mono title={part.reference}>
          {part.reference || "—"}
        </PropertyRow>
        <PropertyRow label="Value" className="h-[26px]">
          <input
            value={valueDraft}
            onChange={(event) => typeValue(event.target.value)}
            onBlur={() => void commitValue()}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            aria-label="Value"
            placeholder={kind ? `e.g. ${VALUE_EXAMPLE[kind]}` : "—"}
            className={INPUT_CLASS}
          />
        </PropertyRow>
        {kind && !storedValue && storedText.trim() ? (
          <p className="col-span-2 border-b border-border px-2 py-1 text-2xs leading-snug text-text-tertiary">
            Not read as {QUANTITY[kind]}. Kept as typed.
          </p>
        ) : null}
        {kind ? (
          <PropertyRow label="Tolerance" className="h-[26px]">
            <input
              value={toleranceDraft}
              onChange={(event) => typeTolerance(event.target.value)}
              onBlur={() => void commitTolerance()}
              onKeyDown={(event) => {
                if (event.key === "Enter") event.currentTarget.blur();
              }}
              aria-label="Tolerance"
              placeholder="1%, 5%"
              className={INPUT_CLASS}
            />
          </PropertyRow>
        ) : null}
        <PropertyRow label="Footprint">
          <span className="flex min-w-0 items-center gap-1">
            <Layers className="h-3 w-3 shrink-0 text-text-tertiary" />
            <span
              className="min-w-0 flex-1 truncate font-mono text-2xs"
              title={currentVariant?.variantLabel ?? part.footprint.name}
            >
              {currentVariant?.variantLabel ?? part.footprint.name}
            </span>
            {onChangeFootprint ? (
              <button
                type="button"
                onClick={onChangeFootprint}
                className="shrink-0 cursor-pointer rounded-control border border-border-control px-1.5 text-2xs text-text hover:bg-surface-hover"
              >
                Change…
              </button>
            ) : null}
          </span>
        </PropertyRow>
        <PropertyRow label="Symbol" mono title={part.symbol.name}>
          {part.symbol.name}
        </PropertyRow>
      </PropertyGrid>

      {part.footprintStale ? (
        <div
          className="flex items-center justify-between gap-2 border-b border-border px-2 py-1.5"
          data-testid="footprint-stale-badge"
        >
          <span className="text-2xs leading-snug text-status-warning">
            {part.footprintFrame
              ? "Footprint is mirrored"
              : "Footprint updated in library"}
          </span>
          <Button
            type="button"
            size="sm"
            className="cursor-pointer"
            disabled={refreshingFootprint}
            onClick={() => void refreshFootprint()}
          >
            {refreshingFootprint ? "Updating…" : "Update from library"}
          </Button>
        </div>
      ) : null}

      <PanelSectionHeader variant="uppercase" title="Attributes" />
      <div className="flex flex-col items-start gap-1.5 border-b border-border px-2 py-1.5">
        {ASSEMBLY_FLAGS.map(([flag, label]) => (
          <Checkbox
            key={flag}
            checked={readPropBoolean(props, flag)}
            onChange={(event) => void commitFlag(flag, event.target.checked)}
            label={label}
            wrapperClassName="text-xs text-text"
          />
        ))}
      </div>

      <PanelSectionHeader variant="uppercase" title="Fields" />
      <PropertyGrid>
        <PropertyRow label="MPN" className="h-[26px]">
          <input
            value={mpnDraft}
            onChange={(event) => typeMpn(event.target.value)}
            onBlur={() => void commitMpn()}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            aria-label="MPN"
            placeholder="—"
            className={`${INPUT_CLASS} font-mono`}
          />
        </PropertyRow>
        <PropertyRow label="Manufacturer" className="h-[26px]">
          <input
            value={manufacturerDraft}
            onChange={(event) => typeManufacturer(event.target.value)}
            onBlur={() => void commitManufacturer()}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            aria-label="Manufacturer"
            placeholder="—"
            className={INPUT_CLASS}
          />
        </PropertyRow>
        <PropertyRow label="Datasheet" title={datasheetUrl || undefined}>
          {datasheetUrl ? (
            <a
              href={datasheetUrl}
              target="_blank"
              rel="noreferrer"
              onClick={(event) => {
                event.preventDefault();
                openExternalUrl(datasheetUrl);
              }}
              className="block truncate text-text-secondary underline underline-offset-2 hover:text-text-strong"
            >
              {datasheetUrl}
            </a>
          ) : (
            "—"
          )}
        </PropertyRow>
      </PropertyGrid>

      <PanelSectionHeader variant="uppercase" title="Placement" />
      <PropertyGrid>
        <PropertyRow label="X" hint="mm" className="h-[26px]">
          <input
            value={xDraft}
            onChange={(event) => typeX(event.target.value)}
            onBlur={() => void commitPosition()}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            aria-label="X (mm)"
            className={NUMBER_INPUT_CLASS}
          />
        </PropertyRow>
        <PropertyRow label="Y" hint="mm" className="h-[26px]">
          <input
            value={yDraft}
            onChange={(event) => typeY(event.target.value)}
            onBlur={() => void commitPosition()}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            aria-label="Y (mm)"
            className={NUMBER_INPUT_CLASS}
          />
        </PropertyRow>
        <PropertyRow label="Rotation" hint="°" className="h-[26px]">
          <input
            value={rotDraft}
            onChange={(event) => typeRotation(event.target.value)}
            onBlur={() => void commitRotation()}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
            }}
            aria-label="Rotation (°)"
            className={NUMBER_INPUT_CLASS}
          />
        </PropertyRow>
        <PropertyRow label="Mirrored">
          <Checkbox
            aria-label="Mirrored"
            checked={part.mirrored}
            onChange={() => void toggleMirrored()}
          />
        </PropertyRow>
      </PropertyGrid>

      {pinNets.length > 0 ? (
        <>
          <PanelSectionHeader
            variant="uppercase"
            title="Pins"
            count={pinNets.length}
          />
          <TableHeaderRow cols={PIN_COLS}>
            <span>#</span>
            <span>Name · net</span>
            <span className="text-right">Type</span>
          </TableHeaderRow>
          {pinNets.map(({ pin, net }) => (
            <div key={pin.id}>
              <TableRow cols={PIN_COLS}>
                <span className="truncate font-mono text-2xs text-text-tertiary">
                  {pin.number ?? "·"}
                </span>
                <span className="flex min-w-0 items-center gap-1.5 font-mono text-2xs">
                  <span className="truncate text-text-strong">{pin.name}</span>
                  <span
                    className={`min-w-0 truncate ${
                      net
                        ? netClassTextClass(classifyNet(net))
                        : "text-text-disabled"
                    }`}
                  >
                    {net ?? "—"}
                  </span>
                </span>
                <span className="truncate text-right text-2xs text-text-tertiary">
                  {pin.electricalType || "—"}
                </span>
              </TableRow>
              <PinElectricalIntentEditor
                pin={pin}
                dispatchCommand={dispatchCommand}
                setError={setError}
              />
            </div>
          ))}
        </>
      ) : null}

      <PanelSectionHeader variant="uppercase" title="Quick actions" />
      <div className="flex flex-col items-stretch gap-1 border-b border-border p-2">
        <Button
          variant="secondary"
          size="sm"
          className="justify-start"
          onClick={onReplace}
          disabled={!onReplace}
          title="Put another library component here and keep the reference, wires and board position"
          icon={<Replace className="h-3 w-3 text-text-tertiary" />}
        >
          Replace component
        </Button>
        <Button
          variant="secondary"
          size="sm"
          className="justify-start"
          onClick={() => onOpenInLibrary?.(part.componentId)}
          disabled={!onOpenInLibrary}
          icon={<BookOpen className="h-3 w-3 text-text-tertiary" />}
        >
          Open in Library
        </Button>
      </div>

      <PanelSectionHeader
        variant="uppercase"
        title="Advanced"
        collapsed={!advancedOpen}
        onToggle={() => setAdvancedOpen((prev) => !prev)}
      />
      {advancedOpen ? (
        <>
          <PropertyGrid>
            <PropertyRow label="Component" mono title={part.componentId}>
              {part.componentId}
            </PropertyRow>
            <PropertyRow label="Pins" mono>
              {part.pins.length}
            </PropertyRow>
          </PropertyGrid>
          {part.propertiesJson?.pcb?.staleReason ? (
            <p className="border-b border-border px-2 py-1 text-2xs leading-snug text-status-warning">
              PCB: {part.propertiesJson.pcb.staleReason}
            </p>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
