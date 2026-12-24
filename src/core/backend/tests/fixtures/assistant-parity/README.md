# Desktop assistant parity fixtures

The fixtures retain historical native contracts and exercise the current AgentKit/domain boundary
without paid inference, the user's database or the OS keychain. They do not certify packaged GUI
behavior or electrical/manufacturing correctness.

## Run

```sh
bun test src/core/backend/tests/assistant-parity-catalog.test.ts
npm run test:assistant-parity
bun scripts/assistant-parity-snapshot.ts --check
```

`domain.ts` creates isolated real app migrations, LibrarySDK and DesignerSDK, imports a KiCad fixture
through the actual parser/commit path, and supplies domain context/tools. It does not create a legacy
queue or a production AgentKit host in Bun. The catalog uses a canonical in-memory store/proposal
service and actual MCP socket. `retirement.node.ts` reuses the checked-in Node HTTP/domain harness
with the real default app host, a separate AgentKit SQLite file, synthetic provider streams and an
in-memory vault. The Node runner bundles it into a fresh temporary directory and removes that
directory after execution.

The capacitor files came from the installed KiCad parser fixtures. Bundled CoreLibrary bootstrap
is excluded here so its independent trust gate is not bypassed. Legacy assistant/task migrations
remain present but their old runtime tables receive no active engine writes.

## Catalogs

`catalog.json` preserves the legacy capture at OpenPCB
`798f9fdc7d0018f081f2a27f3fa2bc9d96f8e2c4`, SHA-256
`e752f2a9a5c28beaff7d8d213e6c9371012906831f2ad8f6eb50cd7d4a381b40`.

`catalog.current.json` captures the reviewed canonical composition, SHA-256
`a73c9bfb21f2af6ecd8c832c3389084bad4e4548db13da736e055d473345d8d8`.
It includes 15 native tools, 23 read-only and 56 write-enabled MCP tools, five prompts, five concrete
resource types and the current migrated SQLite DDL. The tests compare the complete current snapshot
and independently require every historical native name/input schema to remain unchanged.

The 2026-10 refreshes only change MCP prompt bodies (`CORE_TOOL_INSTRUCTIONS`): the shared
untrusted-reference-data rule, then the one-run build directive made conditional on placement/wiring
tools being available; tools, schemas, resources and DDL are unchanged. A later refresh rewrites only
the MCP-only `designer_use_design` description to state the refuse-ambiguous targeting and that an
unknown id is refused (`DESIGN_NOT_FOUND`); its input schema is unchanged. Another rewrites the
`designer_propose_schematic_edits` description and the prompt's "Place parts" line, because `labels` and
`powerPorts` require a `positionNm` that the old text told agents to leave out; its input schema is unchanged.

The refresh that brought the board tools adds the MCP-only tools of `tools/board/` and the
`openpcb-lay-out-board` prompt, appends session notes to the MCP descriptions of the native schematic
tools, and extends the MCP-only reads. The in-app tools and presets are unchanged.

AgentKit's accepted public resource extension has no resource-template listing hook. The current
capture records this explicit gap; it does not silently claim historical template advertisement.
Actual resource URI IDs are normalized to `{designId}`. Prompt bodies, real registered JSON schemas,
presets, migration names and DDL are captured without rows, credentials or application data.

After reviewing intentional contract drift:

```sh
bun scripts/assistant-parity-snapshot.ts --write
```

Only the current catalog is rewritten. Object keys are sorted; array order remains meaningful unless
the producing catalog defines an unordered collection. The script prints the current content hash
and derived counts.

## Executable behavior

The canonical Node parity suite covers an honest empty-response warning after one retry, successful
empty-response recovery, refusal to execute printed tool prose, real place/move/wire/value-update
IDs/revisions/connectivity with Undo/Redo, repeated tool-call deduplication, unresolved placement
pending until explicit partial approval, and terminal Stop/reopen with durable exclusive-cursor
replay and zero inference on boot.

Complementary real HTTP/native/MCP tests cover destructive reject/approve, stale and tampered
approval, schema refusal, per-operation partial failure, actor isolation, receipt recovery across
process death, bounded correction and knowledge/context inputs. Host tests cover immutable pinning,
replay conflicts, leases, shutdown, cumulative budgets and split-key redaction before persistence.
Mounted React tests cover canonical HTTP/SSE/remount/retry behavior; Tasks tests cover paged monitoring
and lifecycle delegation. Old cloud-only and implementation-specific engine fixtures are retired.

Fake transports do not prove live endpoint quality, OS credential persistence, native GUI Undo or
packaged Electron behavior. SIWC, published dependency pins and release trust are separate gates;
local candidate evidence never authorizes distribution.
