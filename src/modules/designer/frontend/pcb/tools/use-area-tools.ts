/**
 * Zone (Z) / keepout (K) draw-tool state: the picker options shown while a
 * ring is being sketched, plus the commit path that turns a closed ring into
 * `pcb_add_zone` / `pcb_add_keepout` (zone/keepout contract §12.3).
 *
 * The ring rule is `checkAreaRing` — the same `zoneRingValidity` the executor
 * runs — so a rejected ring keeps the sketch open with a reason instead of
 * round-tripping to the backend for the same verdict.
 */
import { useCallback, useMemo, useState } from "react";
import type {
  DesignerPcbAddKeepoutCommand,
  DesignerPcbAddZoneCommand,
  PcbCopperLayerId,
  PcbLayerCount,
  PcbPointMm,
  PcbZone,
} from "../../../../../sdks";
import {
  buildKeepoutAdd,
  buildZoneAdd,
  checkAreaRing,
  checkZoneHole,
} from "./area-commit";
import {
  defaultKeepoutToolOptions,
  defaultZoneToolOptions,
  reconcileKeepoutToolOptions,
  reconcileZoneToolOptions,
  type KeepoutToolOptions,
  type ZoneToolOptions,
} from "./area-tool-options";
import type { SketchTarget } from "./sketch-tool-state";

interface AreaToolsWorkspace {
  addZone(input: Omit<DesignerPcbAddZoneCommand, "type">): Promise<string | null>;
  addKeepout(
    input: Omit<DesignerPcbAddKeepoutCommand, "type">,
  ): Promise<string | null>;
  updateZone(
    zoneId: string,
    patch: { region?: { kind: "polygon"; pointsMm: PcbPointMm[]; holesMm?: PcbPointMm[][] } },
  ): Promise<boolean>;
}

export interface AreaToolsApi {
  zoneOptions: ZoneToolOptions;
  setZoneOptions(patch: Partial<ZoneToolOptions>): void;
  keepoutOptions: KeepoutToolOptions;
  setKeepoutOptions(patch: Partial<KeepoutToolOptions>): void;
  /** Last ring-validity message; cleared on the next successful commit. */
  error: string | null;
  /** Tool change: drop the message and the keepout layers picked by hand. */
  reset(): void;
  /**
   * Close a sketch into a persisted area. Returns the created id, or null when
   * the ring is invalid (the caller keeps the sketch open) or the dispatch
   * failed.
   */
  commit(
    target: SketchTarget,
    verticesMm: readonly PcbPointMm[],
  ): Promise<string | null>;
  /**
   * Close a cutout sketch into `zone`'s region (copper-pour contract §11).
   * Returns the zone id, or null when the cutout is rejected (the caller keeps
   * the sketch open) or the dispatch failed.
   */
  commitHole(
    zone: PcbZone,
    ringMm: readonly PcbPointMm[],
  ): Promise<string | null>;
}

export function useAreaTools({
  workspace,
  activeCopperLayer,
  onPickLayer,
  layerCount,
  netNames,
}: {
  workspace: AreaToolsWorkspace;
  activeCopperLayer: PcbCopperLayerId;
  /** A zone is drawn on the active layer, so picking its layer changes that. */
  onPickLayer: (layer: PcbCopperLayerId) => void;
  layerCount: PcbLayerCount;
  netNames: Readonly<Record<string, string>>;
}): AreaToolsApi {
  // Only what the user picked is state; the rest follows the board, so a tool
  // never starts on a stale layer or net.
  const [zonePicks, setZonePicks] = useState<
    Partial<Omit<ZoneToolOptions, "layer">>
  >({});
  const [keepoutPicks, setKeepoutPicks] = useState<Partial<KeepoutToolOptions>>(
    {},
  );
  const [error, setError] = useState<string | null>(null);

  const zoneOptions = useMemo(
    () =>
      reconcileZoneToolOptions(
        {
          ...defaultZoneToolOptions({
            activeLayer: activeCopperLayer,
            netNames,
          }),
          ...zonePicks,
        },
        { layerCount, netNames, activeLayer: activeCopperLayer },
      ),
    [activeCopperLayer, layerCount, netNames, zonePicks],
  );
  const keepoutOptions = useMemo(
    () =>
      reconcileKeepoutToolOptions(
        {
          ...defaultKeepoutToolOptions({ activeLayer: activeCopperLayer }),
          ...keepoutPicks,
        },
        { layerCount, activeLayer: activeCopperLayer },
      ),
    [activeCopperLayer, keepoutPicks, layerCount],
  );

  const setZoneOptions = useCallback(
    ({ layer, ...picks }: Partial<ZoneToolOptions>) => {
      if (layer) onPickLayer(layer);
      setZonePicks((prev) => ({ ...prev, ...picks }));
    },
    [onPickLayer],
  );

  const setKeepoutOptions = useCallback((patch: Partial<KeepoutToolOptions>) => {
    setKeepoutPicks((prev) => ({ ...prev, ...patch }));
  }, []);

  const reset = useCallback(() => {
    setError(null);
    setKeepoutPicks(({ restrictions }) =>
      restrictions ? { restrictions } : {},
    );
  }, []);

  const commit = useCallback(
    async (
      target: SketchTarget,
      verticesMm: readonly PcbPointMm[],
    ): Promise<string | null> => {
      // A cutout needs its parent zone, so it goes through `commitHole`.
      if (target === "boardShape" || target === "zoneHole") return null;
      const check = checkAreaRing(verticesMm);
      if (!check.ok) {
        setError(check.message);
        return null;
      }
      setError(null);
      return target === "zone"
        ? workspace.addZone(buildZoneAdd(verticesMm, zoneOptions))
        : workspace.addKeepout(buildKeepoutAdd(verticesMm, keepoutOptions));
    },
    [workspace, zoneOptions, keepoutOptions],
  );

  const commitHole = useCallback(
    async (
      zone: PcbZone,
      ringMm: readonly PcbPointMm[],
    ): Promise<string | null> => {
      if (zone.region.kind !== "polygon") return null;
      const outerMm = zone.region.pointsMm;
      const existing = zone.region.holesMm ?? [];
      const check = checkZoneHole(outerMm, existing, ringMm);
      if (!check.ok) {
        setError(check.message);
        return null;
      }
      setError(null);
      const ok = await workspace.updateZone(zone.id, {
        region: {
          kind: "polygon",
          pointsMm: outerMm.map((p) => ({ x: p.x, y: p.y })),
          holesMm: [
            ...existing.map((h) => h.map((p) => ({ x: p.x, y: p.y }))),
            ringMm.map((p) => ({ x: p.x, y: p.y })),
          ],
        },
      });
      return ok ? zone.id : null;
    },
    [workspace],
  );

  return {
    zoneOptions,
    setZoneOptions,
    keepoutOptions,
    setKeepoutOptions,
    error,
    reset,
    commit,
    commitHole,
  };
}
