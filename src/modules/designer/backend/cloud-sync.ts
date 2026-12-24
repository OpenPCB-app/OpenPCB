// Outbound sync: mirror locally-applied designer commands to the Cloud Hono
// backend. Fire-and-forget — failures don't block the local write. The link
// row tracks last_synced_revision + failed_attempts for diagnostics; future
// retry/queue logic uses these.
//
// The token + Cloud API URL come from the request that triggered the command
// (renderer passes `x-cloud-bearer` + `x-cloud-api-url`). Backend never stores
// the token.

import { eq, sql } from "drizzle-orm";
import type { BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import type { Logger } from "../../../core/contracts/modules/backend-module";
import type {
  DesignerCommand,
  DesignerCommandEnvelope,
  LibraryComponentPlacementDetail,
} from "../../../sdks";
import { isFeatureEnabled } from "../../../core/contracts/feature-flags/backend";
import { cloudLink } from "./schema";
import { loadSchematicProjection } from "./projection-read";
import { assertCloudPreservesDesign, CloudPreservationUnsupportedError, compatibilityError } from "./cloud-intent-guard";
import { ensureNetIdentity } from "./net-identity/ensure";

type DbClient = BetterSQLite3Database<Record<string, unknown>>;

export interface CloudSyncContext {
  cloudBearer?: string;
  cloudApiUrl?: string;
}

interface MirrorOptions {
  designId: string;
  envelope: DesignerCommandEnvelope;
  newRevision: number;
  createdEntityId: string | null;
  placeComponentDetail: LibraryComponentPlacementDetail | null;
  ctx: CloudSyncContext;
}

// Cloud accepts desktop's exact command shape (positionNm in nanometers,
// rotationDeg, entityKind, etc.). The translation layer collapses to:
//   - forward command verbatim
//   - enrich place_part with resolved.pins from the library detail (desktop's
//     command schema lacks pins; cloud's handler accepts them as an optional
//     adapter-injected field)
// See feedback_source_of_truth memory for the architectural rationale.

const SCHEMATIC_COMMAND_TYPES = new Set([
  "place_part",
  "move_part",
  "rotate_part",
  "mirror_part",
  "update_part_properties",
  "update_parts_properties",
  "upsert_label",
  "create_wire",
  "create_wire_junction",
  "delete_entity",
  "place_gnd_port",
  "place_pwr_port",
  "place_net_portal",
  "move_primitive",
  "rotate_primitive",
  "update_primitive_text",
  "set_pin_electrical_intent",
  "duplicate_part",
  "replace_part",
]);

interface CloudCommand {
  type: string;
  [k: string]: unknown;
}

function enrichCommand(
  desktopCmd: { type: string; [k: string]: unknown },
  placeComponentDetail: LibraryComponentPlacementDetail | null,
): CloudCommand | null {
  // PCB and other non-schematic commands not synced this phase.
  if (!SCHEMATIC_COMMAND_TYPES.has(desktopCmd.type)) return null;

  if (desktopCmd.type === "place_part" && placeComponentDetail) {
    return {
      ...desktopCmd,
      resolved: {
        pins: placeComponentDetail.symbol.pins.map((p, i) => ({
          id: p.number ?? p.name ?? `pin-${i}`,
          number: p.number ?? String(i + 1),
          name: p.name ?? p.number ?? `pin-${i}`,
          // Desktop's symbol pins use mm; convert to nm to match Cloud's
          // (desktop's) projection shape.
          localPositionNm: {
            x: Math.round(p.localPositionMm.x * 1_000_000),
            y: Math.round(p.localPositionMm.y * 1_000_000),
          },
          // Without these the cloud place_part handler falls back to
          // `electricalType: "passive"` and persists it. "passive" is in
          // neither STRICT_INPUT_TYPES nor OUTPUT_DRIVER_TYPES, so every
          // cloud-placed part became invisible to all three ERC rules — and
          // unlike the proposal simulator, that path reports no degradation.
          // Both are already optional on the receiving schema.
          electricalType: p.electricalType,
          unit: p.unit,
        })),
      },
    };
  }
  return desktopCmd as CloudCommand;
}

interface LinkRow {
  designId: string;
  cloudDesignId: string;
  lastSyncedRevision: number;
}

function nowIso(): string {
  return new Date().toISOString();
}

function readLink(db: DbClient, designId: string): LinkRow | null {
  const row = db
    .select({
      designId: cloudLink.designId,
      cloudDesignId: cloudLink.cloudDesignId,
      lastSyncedRevision: cloudLink.lastSyncedRevision,
    })
    .from(cloudLink)
    .where(eq(cloudLink.designId, designId))
    .get();
  return row ?? null;
}

async function recordSyncOutcome(
  db: DbClient,
  designId: string,
  ok: boolean,
  revision: number,
  err?: string,
): Promise<string | null> {
  const unsupported = compatibilityError(db, designId);
  // A historical acknowledgment remains valid, but cannot clear a newer
  // local preservation failure or move the acknowledged revision backwards.
  db.update(cloudLink)
    .set({
      ...(ok ? { lastSyncedRevision: sql`max(${cloudLink.lastSyncedRevision}, ${revision})` } : {}),
      failedAttempts: ok && !unsupported ? 0 : sql`${cloudLink.failedAttempts} + 1`,
      lastError: unsupported ?? (ok ? null : err ?? "unknown"),
    })
    .where(eq(cloudLink.designId, designId))
    .run();
  return unsupported;
}

export async function mirrorCommand(
  db: DbClient,
  logger: {
    info: (m: string, x?: unknown) => void;
    warn: (m: string, x?: unknown) => void;
    error: (m: string, x?: unknown) => void;
  },
  opts: MirrorOptions,
): Promise<void> {
  // Belt-and-suspenders: the frontend already withholds cloud headers when
  // `cloud.sync` is off, but never mirror in a build where the flag is gated.
  if (!isFeatureEnabled("cloud.sync")) return;
  const link = readLink(db, opts.designId);
  if (!link) return; // not linked → nothing to mirror
  try {
    assertCloudPreservesDesign(db, opts.designId);
  } catch (error) {
    if (!(error instanceof CloudPreservationUnsupportedError)) throw error;
    logger.warn("cloud-sync: state preservation unsupported", { error: String(error) });
    return;
  }

  const bearer = opts.ctx.cloudBearer;
  const apiUrl = opts.ctx.cloudApiUrl;
  if (!bearer || !apiUrl) {
    logger.warn("cloud-sync: link exists but no bearer/apiUrl on request", {
      designId: opts.designId,
    });
    return;
  }

  const command = opts.envelope.command;
  if (command.type === "batch_commands" || command.type === "set_pin_electrical_intent" || command.type === "duplicate_part" || command.type === "replace_part") {
    // The cloud has no batch command, and mirroring the steps one by one would
    // advance the cloud revision N times for ONE local revision — every later
    // mirror would then 409. Reseed the cloud copy from the local projection
    // instead (desktop-authoritative, one revision). Pin intent, duplicate and
    // replace commands also require a snapshot because the peer has no matching command.
    if (command.type === "batch_commands" && !command.commands.some((step) => SCHEMATIC_COMMAND_TYPES.has(step.type))) {
      logger.info("cloud-sync: skipping non-schematic batch", {
        designId: opts.designId,
      });
      return;
    }
    await pushCloudSnapshot(db, opts.designId, {
      bearer,
      apiUrl,
    }, logger).catch((err: unknown) => {
      // pushCloudSnapshot has already recorded the failed outcome.
      logger.warn("cloud-sync: batch snapshot push failed", {
        designId: opts.designId,
        err: err instanceof Error ? err.message : String(err),
      });
    });
    return;
  }

  const cloudCommand = enrichCommand(
    command as unknown as { type: string; [k: string]: unknown },
    opts.placeComponentDetail,
  );
  if (!cloudCommand) {
    logger.info("cloud-sync: skipping non-schematic command", {
      type: opts.envelope.command.type,
    });
    return;
  }

  const cloudEnvelope = {
    commandId: opts.envelope.commandId,
    sessionId: opts.envelope.sessionId,
    aggregateId: link.cloudDesignId,
    baseRevision: opts.newRevision - 1,
    issuedAt: opts.envelope.issuedAt,
    command: cloudCommand,
  };

  try {
    const res = await fetch(
      `${apiUrl}/v1/designs/${link.cloudDesignId}/commands`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify(cloudEnvelope),
      },
    );
    if (res.ok) {
      const currentError = await recordSyncOutcome(db, opts.designId, true, opts.newRevision);
      if (currentError) return;
      logger.info("cloud-sync: mirrored", {
        designId: opts.designId,
        cloudDesignId: link.cloudDesignId,
        revision: opts.newRevision,
      });
      return;
    }
    const body = await res.text();
    logger.warn("cloud-sync: cloud rejected", {
      status: res.status,
      body: body.slice(0, 300),
    });
    // A 409 means the cloud design has diverged from local (e.g. edited from
    // another device). Tag it distinctly so the UI can prompt a reconcile
    // rather than showing a generic error.
    const detail =
      res.status === 409
        ? "REVISION_CONFLICT (409): cloud design has diverged — reopen it from cloud to reconcile"
        : `${res.status} ${body.slice(0, 200)}`;
    recordSyncOutcome(db, opts.designId, false, opts.newRevision, detail);
  } catch (err) {
    logger.error("cloud-sync: network error", {
      err: err instanceof Error ? err.message : String(err),
    });
    recordSyncOutcome(
      db,
      opts.designId,
      false,
      opts.newRevision,
      err instanceof Error ? err.message : String(err),
    );
  }
}

export interface LinkParams {
  designId: string;
  designName: string;
  bearer: string;
  apiUrl: string;
  // If provided, link to this existing cloud design instead of creating one.
  // Reserved for callers that already have a compatible shared identity.
  existingCloudDesignId?: string;
  lastSyncedRevision?: number;
}

export async function linkDesignToCloud(
  db: DbClient,
  params: LinkParams,
  logger: Pick<Logger, "warn" | "error">,
): Promise<{ cloudDesignId: string; workspaceId: string; userId: string }> {
  ensureNetIdentity(db, params.designId, logger);
  assertCloudPreservesDesign(db, params.designId);
  const existing = readLink(db, params.designId);
  if (existing) {
    return {
      cloudDesignId: existing.cloudDesignId,
      workspaceId: "",
      userId: "",
    };
  }

  // 1) Resolve user's personal workspace.
  const wsRes = await fetch(`${params.apiUrl}/v1/workspaces/me/personal`, {
    headers: { authorization: `Bearer ${params.bearer}` },
  });
  if (!wsRes.ok) {
    throw new Error(
      `cloud-link: workspace fetch failed: ${wsRes.status} ${await wsRes.text()}`,
    );
  }
  const wsBody = (await wsRes.json()) as { id: string };
  assertCloudPreservesDesign(db, params.designId);

  // 2) Get current user id via /v1/me.
  const meRes = await fetch(`${params.apiUrl}/v1/me`, {
    headers: { authorization: `Bearer ${params.bearer}` },
  });
  if (!meRes.ok) {
    throw new Error(
      `cloud-link: /v1/me failed: ${meRes.status} ${await meRes.text()}`,
    );
  }
  const meBody = (await meRes.json()) as { id: string };
  assertCloudPreservesDesign(db, params.designId);

  // 3) Create the cloud design — unless we're linking to an existing one.
  let cloudDesignId: string;
  if (params.existingCloudDesignId) {
    cloudDesignId = params.existingCloudDesignId;
  } else {
    const designRes = await fetch(
      `${params.apiUrl}/v1/designs/workspaces/${wsBody.id}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${params.bearer}`,
        },
        body: JSON.stringify({ name: params.designName }),
      },
    );
    if (!designRes.ok) {
      throw new Error(
        `cloud-link: create-design failed: ${designRes.status} ${await designRes.text()}`,
      );
    }
    cloudDesignId = ((await designRes.json()) as { id: string }).id;
  }
  const designBody = { id: cloudDesignId };

  // 3b) Seed the new cloud design with the design's CURRENT content so an
  // existing local design appears in the cloud immediately (command mirroring
  // only streams FUTURE edits, and its baseRevision check requires the cloud
  // revision to match local — so without this an existing design never syncs).
  // Existing links already have remote content and must not be seeded.
  let linkedRevision = params.lastSyncedRevision ?? -1;
  if (!params.existingCloudDesignId && !compatibilityError(db, params.designId)) {
    assertCloudPreservesDesign(db, params.designId);
    const projection = loadSchematicProjection(db, params.designId);
    const revision = projection?.revision ?? 0;
    if (projection && revision > 0) {
      // Best-effort: a seed failure leaves an empty cloud design; the next edit
      // surfaces a conflict in the badge and re-linking retries.
      try {
        const seedRes = await fetch(
          `${params.apiUrl}/v1/designs/${cloudDesignId}/seed`,
          {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${params.bearer}`,
            },
            body: JSON.stringify({ revision, projection }),
          },
        );
        if (seedRes.ok) linkedRevision = revision;
      } catch {
        /* leave linkedRevision at default */
      }
    } else if (projection) {
      linkedRevision = revision; // empty design → cloud already at rev 0
    }
  }

  // Keep a created cloud shell recoverable if unsupported state appeared while the
  // create/seed request was pending; the acknowledged seed is historical.
  const unsupported = compatibilityError(db, params.designId);
  db.insert(cloudLink)
    .values({
      designId: params.designId,
      cloudDesignId: designBody.id,
      cloudWorkspaceId: wsBody.id,
      cloudUserId: meBody.id,
      lastSyncedRevision: linkedRevision,
      linkedAt: nowIso(),
      failedAttempts: unsupported ? 1 : 0,
      lastError: unsupported,
    })
    .run();
  if (unsupported) throw new Error(unsupported);

  return {
    cloudDesignId: designBody.id,
    workspaceId: wsBody.id,
    userId: meBody.id,
  };
}

/**
 * Remove the cloud link for a design (stop mirroring). The remote cloud design
 * is left intact; this only severs the local→cloud association.
 */
export function unlinkDesign(db: DbClient, designId: string): void {
  db.delete(cloudLink).where(eq(cloudLink.designId, designId)).run();
}

export function readLinkPublic(
  db: DbClient,
  designId: string,
): {
  cloudDesignId: string;
  workspaceId: string;
  userId: string;
  lastSyncedRevision: number;
  linkedAt: string;
  failedAttempts: number;
  lastError: string | null;
} | null {
  const row = db
    .select()
    .from(cloudLink)
    .where(eq(cloudLink.designId, designId))
    .get();
  if (!row) return null;
  return {
    cloudDesignId: row.cloudDesignId,
    workspaceId: row.cloudWorkspaceId,
    userId: row.cloudUserId,
    lastSyncedRevision: row.lastSyncedRevision,
    linkedAt: row.linkedAt,
    failedAttempts: row.failedAttempts,
    lastError: row.lastError,
  };
}

/**
 * S6 sync gate: push the design's CURRENT projection to the cloud when the
 * cloud copy is behind (`lastSyncedRevision` ≠ local revision), so a
 * cloud-copilot run reads what the user sees. Uses the desktop-authoritative
 * `POST /v1/designs/:id/snapshot` reseed (regression → 409, equal → no-op).
 */
export async function pushCloudSnapshot(
  db: DbClient,
  designId: string,
  ctx: { bearer: string; apiUrl: string },
  logger: Pick<Logger, "warn" | "error">,
): Promise<{ pushed: boolean; revision: number; cloudDesignId: string }> {
  ensureNetIdentity(db, designId, logger);
  const link = readLink(db, designId);
  if (!link) {
    throw new Error("design is not linked to the cloud — link it first");
  }
  assertCloudPreservesDesign(db, designId);
  const projection = loadSchematicProjection(db, designId);
  const revision = projection?.revision ?? 0;
  if (revision === link.lastSyncedRevision) {
    return { pushed: false, revision, cloudDesignId: link.cloudDesignId };
  }
  const res = await fetch(
    `${ctx.apiUrl}/v1/designs/${link.cloudDesignId}/snapshot`,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${ctx.bearer}`,
      },
      body: JSON.stringify({ revision, projection: projection ?? {} }),
    },
  );
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    const currentError = await recordSyncOutcome(db, designId, false, revision, `snapshot ${res.status}`);
    throw new Error(currentError ?? `cloud snapshot push failed: ${res.status} ${detail.slice(0, 200)}`);
  }
  const currentError = await recordSyncOutcome(db, designId, true, revision);
  if (currentError) throw new Error(currentError);
  return { pushed: true, revision, cloudDesignId: link.cloudDesignId };
}
