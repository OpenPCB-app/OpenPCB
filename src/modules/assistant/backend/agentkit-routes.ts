import { Type } from "@sinclair/typebox";
import {
  REST_ROUTES,
  RegenerateMessageRequestSchema,
  SubmitMessageRequestSchema,
  CreateChatRequestSchema,
  UpdateChatRequestSchema,
  ForkChatRequestSchema,
  type RestOperation,
} from "agentkit/contracts";
import { assertScopeIdle, type ProposalRecord } from "agentkit/host";
import {
  createRestHandler,
  deriveIdempotentTaskId,
  deriveRegenerateTaskId,
  problemResponse,
  proposalDto,
} from "agentkit/transport-http";
import type { ModuleRouterHandle } from "../../../core/contracts/modules/backend-module";
import { isFeatureEnabled } from "../../../core/contracts/feature-flags/backend";
import { ValidationError, NotFoundError } from "../../../core/contracts/errors";
import type { OpenPcbAgentKitHost } from "./agentkit-host";
import type { ContextResolver } from "./context-resolver";
import type { NativeContextStore } from "./agentkit/native-context-store";
import type { PromptService } from "./prompt-service";
import type { TasksSDK } from "../../../sdks/tasks";
import type { NativeMcpActors } from "./agentkit/native-mcp-actors";
import {
  authorizeNativeProposal,
  isUserDecided,
  nativeIdentity,
} from "./agentkit/native-identity";
import { nativeScope, scopeDesign } from "./agentkit/native-stage";
import { json, readInput, safeRoute } from "./agentkit-http-input";
import {
  listAgentGrants,
  registerNativeSessionGrantRoutes,
} from "./agentkit/native-session-grants";
import { registerAgentKitPreferenceRoutes } from "./agentkit-preference-routes";

export interface AgentKitHttpService {
  host: OpenPcbAgentKitHost;
  contextResolver: ContextResolver;
  contextStore: NativeContextStore;
  prompts: PromptService;
  actorScope: "desktop";
  readOnly: boolean;
  actors: NativeMcpActors;
  runMonitor: TasksSDK;
  mcp: {
    fetch(request: Request): Promise<Response>;
    closeChat(chatId: string): Promise<void>;
  };
}

// New framework routes require explicit review before they become desktop capabilities.
export const GENERIC_AGENTKIT_OPERATIONS = [
  "createChat",
  "listChats",
  "getChat",
  "updateChat",
  "deleteChat",
  "listMessages",
  "forkChat",
  "searchMessages",
  "activateBranch",
  "listSiblings",
  "getRun",
  "streamRun",
  "cancelRun",
  "resumeRun",
  "listToolEvents",
  "listTools",
  "listProposals",
  "approveProposal",
  "rejectProposal",
  "applyProposal",
  "getVersion",
] as const satisfies readonly RestOperation[];

export function registerAgentKitRoutes(
  router: ModuleRouterHandle,
  service: AgentKitHttpService,
): void {
  registerGenericRoutes(router, service, genericHandler(service));
  registerMonitorRoutes(router, service);
  registerTurnRoutes(router, service);
  registerContextRoutes(router, service);
  registerPresentationRoutes(router, service);
  registerNativeSessionGrantRoutes(router, {
    store: service.host.store,
    policy: service.host.policy,
    authorize: (proposal) => isWritableProposal(service, proposal),
  });
  registerAgentKitPreferenceRoutes(router, service);
  registerMcpRoutes(router, service);
}

function genericHandler(
  service: AgentKitHttpService,
): ReturnType<typeof createRestHandler> {
  const { host } = service;
  return createRestHandler({
    store: host.store,
    toolCatalog: host.toolCatalog,
    turns: host,
    tasks: {
      cancelTask: (id) => host.runner.requestCancel(id),
      resumeTask: (id) => host.runner.resume(id),
    },
    conversations: {
      deleteChat: async (id) => {
        await host.conversations.deleteChat(id);
        await service.mcp.closeChat(id);
        service.contextStore.deleteChatContext(id);
      },
    },
    proposals: {
      approve: (input) =>
        host.proposals.approve({
          ...input,
          actor: "user",
          decidedBy: service.actorScope,
        }),
      reject: (input) =>
        host.proposals.reject({ ...input, decidedBy: service.actorScope }),
      apply: (input) =>
        host.proposals.apply({
          ...input,
          authorize: (proposal) => isApplicableProposal(service, proposal),
        }),
    },
    basePath: "/api/modules/assistant",
    authenticate: async () => ({ userId: service.actorScope }),
  });
}

function registerMonitorRoutes(
  router: ModuleRouterHandle,
  service: AgentKitHttpService,
): void {
  router.get(
    "/v1/runs",
    safeRoute(({ req }) => {
      const query = new URL(req.url).searchParams;
      if (
        [...query.keys()].some(
          (key) => !["limit", "cursor", "chatId"].includes(key),
        )
      )
        throw new ValidationError("Unexpected run query field");
      return service.runMonitor
        .listTasks({
          ...(query.has("limit") ? { limit: Number(query.get("limit")) } : {}),
          ...(query.has("cursor") ? { cursor: query.get("cursor")! } : {}),
          ...(query.has("chatId") ? { chatId: query.get("chatId")! } : {}),
        })
        .then((page) => json(page));
    }),
  );
}

function registerPresentationRoutes(
  router: ModuleRouterHandle,
  service: AgentKitHttpService,
): void {
  const { host } = service;
  router.get(
    "/v1/proposals/:proposalId/presentation",
    safeRoute(async ({ params }) => {
      const proposal = await host.store.proposals.get(
        params.getOrThrow("proposalId"),
      );
      if (!proposal) throw new NotFoundError("Proposal not found");
      if (!isNativeProposal(service, proposal))
        throw new ValidationError("Proposal is outside desktop scope");
      return json(await presentProposal(service, proposal));
    }),
  );
  router.get(
    "/v1/proposals/pending",
    safeRoute(async ({ req }) => {
      const query = new URL(req.url).searchParams;
      if ([...query.keys()].some((key) => key !== "designId"))
        throw new ValidationError("Unexpected proposal query field");
      const designId = query.get("designId");
      const heads = new Map<string, Promise<DesignHead>>();
      const headOf = (id: string) => {
        const head = heads.get(id) ?? service.contextResolver.designHead(id);
        heads.set(id, head);
        return head;
      };
      // In-app proposals are decided on the card in their own chat.
      const [listed, grants] = await Promise.all([
        Promise.all(
          host.undecidedAgentProposals(designId).map(async (id) => {
            // A record that cannot even be parsed can be neither applied nor rejected.
            const proposal = await host.store.proposals.get(id).catch(() => null);
            return proposal && describeUndecided(service, proposal, headOf);
          }),
        ),
        Promise.all(
          listAgentGrants(
            host.policy,
            service.actors.sessions(),
            designId,
          ).map(async (grant) => ({
            ...grant,
            source: await sourceOf(service, grant.chatId),
          })),
        ),
      ]);
      return json({
        proposals: listed.filter((item) => item !== null),
        grants,
      });
    }),
  );
}

type DesignHead = Awaited<ReturnType<ContextResolver["designHead"]>>;

/** The chat's title names the external client; `null` once the chat is deleted. */
async function sourceOf(
  service: AgentKitHttpService,
  chatId: string,
): Promise<string | null> {
  const chat = await service.host.store.conversations.getChat(chatId);
  return chat ? (chat.title ?? "External client") : null;
}

async function presentProposal(
  service: AgentKitHttpService,
  proposal: ProposalRecord,
  headOf = (id: string) => service.contextResolver.designHead(id),
) {
  const design = await headOf(String(proposal.envelope.designId));
  return {
    proposalId: proposal.id,
    envelope: proposal.envelope,
    outcome: proposal.operationId
      ? await service.host.store.proposals.getOutcome(proposal.operationId)
      : null,
    status: proposal.status,
    reason: proposal.reason ?? proposal.decision?.reason ?? null,
    baseRevision:
      proposal.revisionAtCreate === undefined
        ? null
        : Number(proposal.revisionAtCreate),
    currentRevision: design?.revision ?? null,
    designName: design?.name ?? null,
  };
}

/** What the user still has to decide or finish, or null when nothing they can do is left. */
async function describeUndecided(
  service: AgentKitHttpService,
  proposal: ProposalRecord,
  headOf: (id: string) => Promise<DesignHead>,
) {
  if (proposal.status === "approved" && !isUserDecided(proposal)) return null;
  try {
    // Fails for a record without the identity that every decision but a rejection needs.
    nativeIdentity(proposal);
    const [presentation, source] = await Promise.all([
      presentProposal(service, proposal, headOf),
      sourceOf(service, proposal.chatId),
    ]);
    // Without its chat an approval can be neither applied nor settled.
    if (proposal.status === "approved" && source === null) return null;
    return { ...proposalDto(proposal, null), ...presentation, source };
  } catch {
    return proposal.status === "pending" ? describeUnreadable(proposal) : null;
  }
}

function describeUnreadable(proposal: ProposalRecord) {
  const { id, kind, toolName } = proposal;
  return {
    ...proposalDto({ ...proposal, envelope: {} }, null),
    proposalId: id,
    unreadable: true,
    envelope: {
      id,
      kind,
      toolName,
      designId: scopeDesign(proposal.scopeKey),
      title: "Unreadable change",
      summary: `OpenPCB cannot show what ${toolName} proposed.`,
      operations: [],
      sources: [],
      warnings: [],
    },
    outcome: null,
    source: "External client",
  };
}

function registerMcpRoutes(
  router: ModuleRouterHandle,
  service: AgentKitHttpService,
): void {
  if (isFeatureEnabled("mcp.server")) {
    const mcp = ({ req }: { req: Request }) => service.mcp.fetch(req);
    router.get("/mcp", mcp);
    router.post("/mcp", mcp);
    router.delete("/mcp", mcp);
  }
}

function registerGenericRoutes(
  router: ModuleRouterHandle,
  service: AgentKitHttpService,
  handler: ReturnType<typeof createRestHandler>,
): void {
  for (const operation of GENERIC_AGENTKIT_OPERATIONS) {
    const route = REST_ROUTES[operation];
    const register =
      router[route.method.toLowerCase() as "get" | "post" | "patch" | "delete"];
    register.call(
      router,
      route.path,
      safeRoute(async (context) => {
        if (operation === "createChat")
          await readInput(context.req.clone(), CreateChatRequestSchema, [
            "title",
            "metadata",
          ]);
        if (operation === "updateChat")
          await readInput(context.req.clone(), UpdateChatRequestSchema, [
            "title",
            "metadata",
            "archived",
          ]);
        if (operation === "forkChat")
          await readInput(context.req.clone(), ForkChatRequestSchema, [
            "fromMessageId",
          ]);
        if (["approveProposal", "rejectProposal"].includes(operation)) {
          await readInput(context.req.clone(), DecisionInput, ["reason"]);
        }
        if (operation === "applyProposal") {
          const input = await readInput(context.req.clone(), ApplyInput, [
            "operationId",
          ]);
          const proposalId = context.params.getOrThrow("proposalId");
          if (input.operationId !== `native:${proposalId}`) {
            throw new ValidationError(
              "operationId must match the native proposal identity",
            );
          }
        }
        const refusal = await decisionRefusal(
          service,
          operation,
          context.params.get("proposalId"),
        );
        if (refusal)
          return problemResponse({
            status: 403,
            code: "forbidden",
            detail: refusal,
            instance: new URL(context.req.url).pathname,
          });
        return handler(context.req);
      }),
    );
  }
}

const DecisionInput = Type.Object({
  reason: Type.Optional(Type.String({ maxLength: 2000 })),
});
const ApplyInput = Type.Object({
  operationId: Type.String({ minLength: 1, maxLength: 200 }),
});

function isNativeProposal(
  service: AgentKitHttpService,
  proposal: ProposalRecord,
): boolean {
  return (
    authorizeNativeProposal(proposal, service.actorScope) ||
    isAgentProposal(proposal)
  );
}

function isAgentProposal(proposal: ProposalRecord): boolean {
  return proposal.scopeKey.startsWith("mcp:");
}

/** The envelope's actor and design must be the ones the proposal was staged under. */
function matchesScope(proposal: ProposalRecord): boolean {
  try {
    return (
      proposal.scopeKey ===
      nativeScope(
        nativeIdentity(proposal).actorScope,
        String(proposal.envelope.designId),
        proposal.chatId,
      )
    );
  } catch {
    return false;
  }
}

/** Why the desktop user may not take this decision now, or null when they may. */
async function decisionRefusal(
  service: AgentKitHttpService,
  operation: RestOperation,
  proposalId: string | undefined,
): Promise<string | null> {
  if (
    !proposalId ||
    !["approveProposal", "rejectProposal", "applyProposal"].includes(operation)
  )
    return null;
  const { store } = service.host;
  const proposal = await store.proposals.get(proposalId);
  if (!proposal) return null;
  if (service.readOnly) return "The assistant is read-only";
  const outside = "Proposal is outside the writable desktop scope";
  if (!isNativeProposal(service, proposal)) return outside;
  if (operation === "rejectProposal") return null;
  if (operation === "applyProposal" && !isApplicableProposal(service, proposal))
    return isAgentProposal(proposal)
      ? "Only a proposal the user approved can be applied without its live agent session"
      : outside;
  // A claimed proposal only replays its recorded outcome.
  if (proposal.operationId) return null;
  if (!(await store.conversations.getChat(proposal.chatId)))
    return "The chat this proposal belongs to was deleted";
  // Approved proposals cannot be rejected any more, so apply has to settle the rest as failed.
  if (operation === "applyProposal") return null;
  if (!matchesScope(proposal)) return outside;
  if (
    proposal.kind !== "designer_create_design" &&
    (await service.contextResolver.designHead(
      String(proposal.envelope.designId),
    )) === null
  )
    return "The design this proposal changes no longer exists";
  return null;
}

/** The user's own decision outlives the agent's session, its settings and the chat's current design. */
function isApplicableProposal(
  service: AgentKitHttpService,
  proposal: ProposalRecord,
): boolean {
  return isUserDecided(proposal)
    ? !service.readOnly
    : isWritableProposal(service, proposal);
}

/** The authority of the agent (or in-app chat) behind a proposal, not of the user deciding it. */
function isWritableProposal(
  service: AgentKitHttpService,
  proposal: ProposalRecord,
): boolean {
  if (
    service.readOnly ||
    (!authorizeNativeProposal(proposal, service.actorScope) &&
      !service.actors.canApprove(proposal))
  )
    return false;
  const binding = service.contextResolver.getPrimaryDesign(proposal.chatId);
  return proposal.kind === "designer_create_design"
    ? !binding || binding.refId === proposal.envelope.designId
    : binding?.refId === proposal.envelope.designId;
}

function idempotencyKey(request: Request): string {
  const key = request.headers.get("Idempotency-Key")?.trim();
  if (!key || key.length > 200)
    throw new ValidationError("A bounded Idempotency-Key header is required");
  return key;
}

function registerTurnRoutes(
  router: ModuleRouterHandle,
  service: AgentKitHttpService,
): void {
  const { host } = service;
  router.post(
    REST_ROUTES.submitMessage.path,
    safeRoute(async ({ req, params }) => {
      const key = idempotencyKey(req);
      const input = await readInput(req, SubmitMessageRequestSchema, [
        "content",
        "model",
        "providerId",
        "parentMessageId",
        "metadata",
      ]);
      const chatId = params.getOrThrow("chatId");
      const taskId = await deriveIdempotentTaskId(chatId, key);
      const existing = await host.store.tasks.getTask(taskId);
      return json(
        await host.submitMessage({ ...input, chatId, taskId }),
        existing ? 200 : 201,
      );
    }),
  );
  router.post(
    REST_ROUTES.regenerateMessage.path,
    safeRoute(async ({ req, params }) => {
      const key = idempotencyKey(req);
      const input = await readInput(req, RegenerateMessageRequestSchema, [
        "model",
        "providerId",
        "metadata",
      ]);
      const chatId = params.getOrThrow("chatId");
      const messageId = params.getOrThrow("messageId");
      const taskId = await deriveRegenerateTaskId(chatId, messageId, key);
      const existing = await host.store.tasks.getTask(taskId);
      return json(
        await host.regenerate({ ...input, chatId, messageId, taskId }),
        existing ? 200 : 201,
      );
    }),
  );
}

const BindingInput = Type.Object({
  designId: Type.String({ minLength: 1, maxLength: 128 }),
});

function registerContextRoutes(
  router: ModuleRouterHandle,
  service: AgentKitHttpService,
): void {
  const requireChat = async (id: string) => {
    if (!(await service.host.store.conversations.getChat(id)))
      throw new NotFoundError("Chat not found");
  };
  router.get(
    "/v1/chats/:chatId/context-bindings",
    safeRoute(async ({ params }) => {
      const id = params.getOrThrow("chatId");
      await requireChat(id);
      return json(service.contextStore.listBindings(id));
    }),
  );
  // Generic GET /v1/tools has no chat, so it always answers with the unbound set.
  router.get(
    "/v1/chats/:chatId/tools",
    safeRoute(async ({ params }) => {
      const id = params.getOrThrow("chatId");
      await requireChat(id);
      const tools = await service.host.toolCatalog.listTools({ chatId: id });
      return json(tools.map((entry) => entry.definition));
    }),
  );
  router.post(
    "/v1/chats/:chatId/context-bindings",
    safeRoute(async ({ req, params }) => {
      const id = params.getOrThrow("chatId");
      await requireChat(id);
      await assertBindingIdle(service, id);
      const input = await readInput(req, BindingInput, ["designId"]);
      const binding = await service.contextResolver.maybeAutoBindDesign(
        id,
        input.designId,
      );
      if (!binding)
        throw new ValidationError(
          "Design is missing or chat is already bound to another design",
        );
      const chat = await service.host.store.conversations.getChat(id);
      await service.host.store.conversations.updateChat(id, {
        metadata: {
          ...chat?.metadata,
          designId: binding.refId,
          designName: binding.label,
        },
      });
      return json(binding, 201);
    }),
  );
  router.delete(
    "/v1/chats/:chatId/context-bindings/:bindingId",
    safeRoute(async ({ params }) => {
      const id = params.getOrThrow("chatId");
      await requireChat(id);
      await assertBindingIdle(service, id);
      service.contextStore.deleteBinding(id, params.getOrThrow("bindingId"));
      return new Response(null, { status: 204 });
    }),
  );
}

async function assertBindingIdle(
  service: AgentKitHttpService,
  chatId: string,
): Promise<void> {
  const tasks = await service.host.store.tasks.listByScope(chatId);
  assertScopeIdle(
    chatId,
    tasks
      .filter((task) =>
        ["queued", "running", "waiting_approval", "interrupted"].includes(
          task.status,
        ),
      )
      .map((task) => ({ taskId: task.taskId, status: task.status })),
  );
}
