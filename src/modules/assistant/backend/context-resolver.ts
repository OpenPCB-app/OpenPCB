import type { CoreBackendModuleContext } from "../../../core/contracts/modules/backend-module";
import {
  MODULE_SDK_TOKENS,
  type AiContextBinding,
  type AiContextBindingStatus,
  type AssistantContextBindingDto,
  type DesignerSDK,
} from "../../../sdks";
import { findPrimary } from "agentkit/core";
import type { AssistantStore } from "agentkit/host";

export interface ContextBindingStore {
  listBindings(chatId: string): AssistantContextBindingDto[];
  /** Must be synchronous and atomic: afterwards `binding` is the chat's only active primary of its kind. */
  setPrimaryBinding(chatId: string, binding: AiContextBinding): AssistantContextBindingDto;
  updateBindingStatus(bindingId: string, status: AiContextBindingStatus): void;
  /** Chats with at least one active primary of this kind. */
  listPrimaryChats(kind: AiContextBinding["kind"]): string[];
}

export interface DesignSummaryHit {
  id: string;
  name: string;
  revision: number;
  updatedAt: string;
  matchKind: "exact" | "fuzzy";
  score: number;
}

export interface ResolveDesignResult {
  status:
    | "resolved"
    | "ambiguous"
    | "not-found"
    | "already-bound-to-other-design";
  resolved?: DesignSummaryHit;
  candidates: DesignSummaryHit[];
  message: string;
}

function score(
  query: string,
  name: string,
): { match: "exact" | "fuzzy" | null; score: number } {
  const q = query.trim().toLowerCase();
  const n = name.trim().toLowerCase();
  if (!q) return { match: null, score: 0 };
  if (n === q) return { match: "exact", score: 1.0 };
  if (n.includes(q))
    return {
      match: "fuzzy",
      score: 0.8 - Math.min(0.3, (n.length - q.length) / 100),
    };
  // Token overlap
  const qTokens = new Set(q.split(/\s+/));
  const nTokens = new Set(n.split(/\s+/));
  let overlap = 0;
  for (const t of qTokens) if (nTokens.has(t)) overlap++;
  if (overlap > 0)
    return {
      match: "fuzzy",
      score: 0.3 + overlap / Math.max(qTokens.size, nTokens.size),
    };
  return { match: null, score: 0 };
}

export class ContextResolver {
  private chats: AssistantStore | undefined;

  constructor(
    private readonly ctx: CoreBackendModuleContext,
    private readonly store: ContextBindingStore,
  ) {}

  private getDesignerSdk(): DesignerSDK | undefined {
    return (
      this.ctx.sdk.get<DesignerSDK>(MODULE_SDK_TOKENS.DESIGNER) ?? undefined
    );
  }

  listBindings(chatId: string): AssistantContextBindingDto[] {
    return this.store.listBindings(chatId);
  }

  /**
   * Lets every bind keep an in-app chat's metadata.designId/designName equal to the primary design.
   * The chats are in a second database that opens after this resolver exists, so connect it before
   * any run.
   *
   * Older databases can hold several active primaries for one chat. The one chat.metadata names
   * wins, because the UI lists the chat under that design and its edits went there. Without such a
   * match the newest wins: each was inserted when a design was chosen, so it is the last choice.
   */
  async connectChats(chats: AssistantStore): Promise<void> {
    this.chats = chats;
    for (const chatId of this.store.listPrimaryChats("design")) {
      const chat = await chats.conversations.getChat(chatId);
      const primaries = () =>
        this.store
          .listBindings(chatId)
          .filter(
            (item) =>
              item.kind === "design" &&
              item.role === "primary" &&
              item.status === "active",
          );
      // A deleted design must not win over one that still exists.
      if (primaries().length > 1) await this.refreshBindingHealth(chatId);
      const kept =
        primaries().find((item) => item.refId === chat?.metadata.designId) ??
        this.getPrimaryDesign(chatId);
      if (kept)
        await this.bindDesign(chatId, { id: kept.refId, name: kept.label });
    }
  }

  getPrimaryDesign(chatId: string): AssistantContextBindingDto | undefined {
    const bindings = [...this.store.listBindings(chatId)].reverse();
    return findPrimary(bindings, "design") as
      | AssistantContextBindingDto
      | undefined;
  }

  async resolveDesign(
    chatId: string,
    query: string,
    options: { allowAlreadyBound?: boolean } = {},
  ): Promise<ResolveDesignResult> {
    const designer = this.getDesignerSdk();
    if (!designer) {
      return {
        status: "not-found",
        candidates: [],
        message: "Designer module is not available.",
      };
    }
    const designs = await designer.listDesigns();
    const hits: DesignSummaryHit[] = [];
    for (const d of designs) {
      const r = score(query, d.name);
      if (r.match) {
        hits.push({
          id: d.id,
          name: d.name,
          revision: d.revision,
          updatedAt: d.updatedAt,
          matchKind: r.match,
          score: r.score,
        });
      }
    }
    hits.sort((a, b) => b.score - a.score);

    const primary = this.getPrimaryDesign(chatId);

    if (hits.length === 0) {
      return {
        status: "not-found",
        candidates: [],
        message: `No design matches "${query}".`,
      };
    }
    const top = hits[0]!;
    const exactHits = hits.filter((h) => h.matchKind === "exact");
    const isUniqueExact = exactHits.length === 1;
    const isUniqueByScore =
      hits.length === 1 || (hits[1] && top.score - hits[1].score >= 0.2);
    const isUnique = isUniqueExact || isUniqueByScore;

    if (primary && options.allowAlreadyBound !== true) {
      if (primary.refId === top.id) {
        return {
          status: "resolved",
          resolved: top,
          candidates: hits.slice(0, 5),
          message: `Already bound to ${top.name}.`,
        };
      }
      return {
        status: "already-bound-to-other-design",
        candidates: hits.slice(0, 5),
        message: `This chat is bound to "${primary.label}". Start a new chat to work on "${top.name}".`,
      };
    }

    if (!isUnique) {
      return {
        status: "ambiguous",
        candidates: hits.slice(0, 5),
        message: `Multiple designs match "${query}". Please clarify.`,
      };
    }

    await this.bindDesign(chatId, { id: top.id, name: top.name });
    return {
      status: "resolved",
      resolved: top,
      candidates: hits.slice(0, 5),
      message: `Bound chat to design "${top.name}".`,
    };
  }

  /** Replaces the chat's primary design; a no-op for the design already bound. */
  async bindDesign(
    chatId: string,
    design: { id: string; name: string },
  ): Promise<AssistantContextBindingDto> {
    return (await this.setPrimary(chatId, design, true))!;
  }

  /**
   * Null when the chat is bound to another design and `replace` is false.
   * Chats and bindings are in two databases, so no transaction spans both. Working inside the chat
   * transaction serializes concurrent binds, and writing the binding last means that a failure
   * there rolls the metadata back.
   */
  private async setPrimary(
    chatId: string,
    design: { id: string; name: string },
    replace: boolean,
  ): Promise<AssistantContextBindingDto | null> {
    const bind = async (chats?: AssistantStore) => {
      const chat = await chats?.conversations.getChat(chatId);
      const primary = this.getPrimaryDesign(chatId);
      if (primary && primary.refId !== design.id && !replace) return null;
      // The Designer lists a chat under metadata.designId, and an external session is not one of its chats.
      if (
        chats &&
        chat &&
        chat.metadata.source !== "mcp-server" &&
        chat.metadata.designId !== design.id
      )
        await chats.conversations.updateChat(chatId, {
          metadata: {
            ...chat.metadata,
            designId: design.id,
            designName: design.name,
          },
        });
      if (primary?.refId === design.id)
        return this.store.setPrimaryBinding(chatId, primary);
      return this.store.setPrimaryBinding(chatId, {
        id: crypto.randomUUID(),
        kind: "design",
        refId: design.id,
        label: design.name,
        role: "primary",
        status: "active",
      });
    };
    return this.chats ? this.chats.transaction(bind) : bind();
  }

  /**
   * If the chat has no primary design and this designId resolves to a real design, auto-bind it.
   * Idempotent: no-op when already bound to this design. If bound to a different design, returns null.
   */
  async maybeAutoBindDesign(
    chatId: string,
    designId: string,
  ): Promise<AssistantContextBindingDto | null> {
    const primary = this.getPrimaryDesign(chatId);
    if (primary) return primary.refId === designId ? primary : null;
    const designer = this.getDesignerSdk();
    if (!designer) return null;
    const design = await designer.getDesign(designId);
    if (!design) return null;
    // Checked again there: a concurrent call may have bound the chat while the design was loading.
    return this.setPrimary(
      chatId,
      { id: design.head.id, name: design.head.name },
      false,
    );
  }

  async designRevision(designId: string): Promise<number | null> {
    const design = await this.getDesignerSdk()?.getDesign(designId);
    return design?.head.revision ?? null;
  }

  /**
   * Verify all bindings still resolve. Mark missing bindings as 'missing'.
   */
  async refreshBindingHealth(chatId: string): Promise<void> {
    const designer = this.getDesignerSdk();
    if (!designer) return;
    const bindings = this.store.listBindings(chatId);
    const designIds = bindings
      .filter((b) => b.kind === "design")
      .map((b) => b.refId);
    if (designIds.length === 0) return;
    const live = new Set((await designer.listDesigns()).map((d) => d.id));
    for (const b of bindings) {
      if (b.kind === "design" && !live.has(b.refId) && b.status === "active") {
        this.store.updateBindingStatus(b.id, "missing");
      }
    }
  }
}
