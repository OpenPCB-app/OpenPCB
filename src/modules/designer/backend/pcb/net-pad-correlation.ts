// Correlate schematic nets with PCB pads, through the footprint's pin map
// (`pinPadResolver`). A pin that finds no pad never throws: it is returned as
// structured data for DRC and as a readable warning for the board panel.

import type {
  DesignerSchematicProjection,
  DesignerUnmatchedNetPin,
  PcbPlacedPart,
  PcbPointMm,
} from "../../../../sdks/designer";
import { pinPadResolver } from "../../../../shared/pcb-connectivity/pin-pads";
import { netIsConnected } from "../erc/erc-engine";
import { padWorldPositionMm, placementPads } from "./pad-geometry";

export interface PadRef {
  placementId: string;
  padNumber: string;
  worldMm: PcbPointMm;
}

export interface NetPadCorrelation {
  /** Every pad each net asks for, competing claims on one pad included. */
  netPads: Map<string, PadRef[]>;
  /** `${placementId}|${padNumber}` to the ONE net the pad carries. */
  padNets: Record<string, string>;
  /** Pins of wired nets that have no pad of their own on the board. */
  unmatchedNetPins: DesignerUnmatchedNetPin[];
  warnings: string[];
}

export function correlateNetPads(
  schematic: DesignerSchematicProjection,
  pcbPlacements: PcbPlacedPart[],
): NetPadCorrelation {
  const warnings: string[] = [];
  const unmatchedNetPins: DesignerUnmatchedNetPin[] = [];

  const placementByPartId = new Map<
    string,
    { placement: PcbPlacedPart; padsForPin: ReturnType<typeof pinPadResolver> }
  >();
  for (const placement of pcbPlacements) {
    placementByPartId.set(placement.partId, {
      placement,
      padsForPin: pinPadResolver(placement.footprint.pinMap),
    });
  }

  // pinId → { partId, pinNumber }
  const pinIndex = new Map<
    string,
    { partId: string; pinNumber: string | null }
  >();
  for (const part of schematic.parts) {
    for (const pin of part.pins) {
      pinIndex.set(pin.id, { partId: part.id, pinNumber: pin.number });
    }
  }

  // Track placements with empty pad sets so we emit one warning per placement
  // (not one per pin attempt) when a footprint preview has no pads at all.
  const reportedEmptyPlacement = new Set<string>();

  const netPads = new Map<string, PadRef[]>();
  const padNets: Record<string, string> = {};
  const padOwnerPin = new Map<string, string>();

  // Wired nets claim their pads first: when a symbol repeats a pin number, the
  // untouched twin's one-pin net must not take the pad away from the wired one.
  const nets = [
    ...schematic.nets.filter((net) => netIsConnected(net)),
    ...schematic.nets.filter((net) => !netIsConnected(net)),
  ];
  for (const net of nets) {
    const wired = netIsConnected(net);
    const pads: PadRef[] = [];

    for (const pinId of net.pinIds) {
      const pinInfo = pinIndex.get(pinId);
      if (!pinInfo) {
        warnings.push(`WARN: net ${net.id} references unknown pin ${pinId}`);
        continue;
      }
      const placed = placementByPartId.get(pinInfo.partId);
      if (!placed) {
        warnings.push(
          `WARN: net ${net.id} pin ${pinId} part ${pinInfo.partId} has no PCB placement`,
        );
        continue;
      }
      const { placement, padsForPin } = placed;
      const candidates = placementPads(placement);
      if (candidates.length === 0) {
        if (!reportedEmptyPlacement.has(placement.id)) {
          reportedEmptyPlacement.add(placement.id);
          warnings.push(
            `WARN: ${placement.reference} has no footprint pads — nets on it cannot be routed until a footprint is assigned`,
          );
        }
        continue;
      }
      const pinNumber = pinInfo.pinNumber?.trim() || null;
      const unmatched = (reason: DesignerUnmatchedNetPin["reason"]): void => {
        if (!wired) return;
        unmatchedNetPins.push({
          netId: net.id,
          placementId: placement.id,
          pinNumber,
          reason,
        });
      };
      if (pinNumber === null) {
        warnings.push(
          `WARN: a pin of ${placement.reference} on net ${net.name} has no pin number, so it has no pad on the board`,
        );
        unmatched("no-number");
        continue;
      }

      const found = new Set<string>();
      const missing: string[] = [];
      const wanted = padsForPin(pinNumber);
      for (const want of wanted) {
        const matches = candidates.filter(
          (candidate) => (candidate.number ?? "").trim() === want,
        );
        if (matches.length === 0) missing.push(want);
        for (const pad of matches) {
          // Several copper shapes can share one number; they are one address.
          if (found.has(pad.number)) continue;
          found.add(pad.number);
          pads.push({
            placementId: placement.id,
            padNumber: pad.number,
            worldMm: padWorldPositionMm(placement, pad),
          });
        }
      }
      if (missing.length > 0 || wanted.length === 0) {
        warnings.push(
          missing.length > 0
            ? `WARN: pin ${pinNumber} of ${placement.reference} (net ${net.name}) needs pad ${missing.join(", ")}, which its footprint does not have`
            : `WARN: pin ${pinNumber} of ${placement.reference} (net ${net.name}) has no pad: pad ${pinNumber} belongs to another pin`,
        );
      }

      if (found.size === 0) unmatched("no-pad");
      for (const padNumber of found) {
        const address = `${placement.id}|${padNumber}`;
        const owner = padNets[address];
        if (owner === undefined) {
          padNets[address] = net.id;
          padOwnerPin.set(address, pinNumber);
        } else if (owner !== net.id && wired) {
          warnings.push(
            `WARN: pin ${pinNumber} (net ${net.name}) and pin ${padOwnerPin.get(address)} of ${placement.reference} use the same pad ${padNumber} but are on different nets`,
          );
          unmatched("pad-shared");
        }
      }
    }

    if (pads.length > 0) {
      netPads.set(net.id, pads);
    }
  }

  return { netPads, padNets, unmatchedNetPins, warnings };
}
