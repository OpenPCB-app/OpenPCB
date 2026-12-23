import type { NodeSqliteAssistantStore } from "agentkit/adapters-sqlite-node";

/**
 * Version-coupled read projection: ids of agents' pending or approved proposals, for one design or
 * all. AgentKit's own listing parses every envelope, in-app ones included, and fails on one it cannot.
 */
export function listUndecidedAgentProposals(
  store: Pick<NodeSqliteAssistantStore, "database">, designId: string | null,
): string[] {
  const rows = store.database.query(`SELECT id FROM proposals
    WHERE status IN ('pending', 'approved') AND scope_key LIKE 'mcp:%'
      AND ($suffix IS NULL OR substr(scope_key, -length($suffix)) = $suffix)
    ORDER BY rowid`).all({ $suffix: designId === null ? null : `:design:${designId}` }) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}
