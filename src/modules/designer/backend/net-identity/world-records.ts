import { asEntityId, type EcsWorld, type EntityId } from "../../../../shared/domain/ecs";
import type { DesignerWorldComponent } from "../projection-world";
import { isDurableNetId, type ActiveNetRecord } from "./types";
import { requireValid } from "./validation";

const PREFIX = "net_identity:";

export function identityEntries(active: readonly ActiveNetRecord[]): Array<{ entityId: EntityId; component: DesignerWorldComponent }> {
  const records = active.filter((record) => isDurableNetId(record.id));
  requireValid(new Set(records.map((record) => record.id)).size === records.length, "world.netIdentity", "duplicate identity id");
  return records.map((record) => ({ entityId: asEntityId(`${PREFIX}${record.id}`), component: { type: "designer.net_identity", payload: record } }));
}

export function readWorldIdentities(world: EcsWorld<DesignerWorldComponent>): ActiveNetRecord[] {
  const result: ActiveNetRecord[] = [];
  const ids = new Set<string>();
  for (const snapshot of world.snapshots()) {
    const component = snapshot.components.get("designer.net_identity");
    if (!component || component.type !== "designer.net_identity") continue;
    const record = component.payload;
    requireValid(record && isDurableNetId(record.id), "world.netIdentity", "expected a durable identity record");
    requireValid(snapshot.id === `${PREFIX}${record.id}`, "world.netIdentity", "entity id does not match the identity payload id");
    requireValid(!ids.has(record.id), "world.netIdentity", "duplicate identity id");
    ids.add(record.id);
    result.push(structuredClone(record));
  }
  return result.sort((a, b) => a.id.localeCompare(b.id));
}
