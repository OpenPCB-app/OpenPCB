import { useEffect, useMemo } from "react";
import type { ChatDto } from "agentkit/contracts";
import { isMcpChat } from "../agentkit-projections";
import type { useAssistantCache } from "../AssistantClientProvider";

const resourceKey = (chat: ChatDto) => `openpcb.mcp-chat-has-messages:${chat.id}:${chat.updatedAt}`;

/** Leaves out external clients' chats without a message, except the selected one. Nothing is deleted. */
export function useVisibleChats(cache: ReturnType<typeof useAssistantCache>, selectedChatId: string | null): ChatDto[] {
  // A message moves `updatedAt`, but so does a rename: only the messages themselves can tell.
  const unsure = cache.chats.filter(chat => isMcpChat(chat) && chat.updatedAt !== chat.createdAt);
  useEffect(() => {
    for (const chat of unsure) {
      void cache.loadResource(resourceKey(chat), () => cache.client.listMessages({ chatId: chat.id, limit: 1 })
        .then(page => page.items.length > 0).catch(() => true));
    }
  }, [cache.client, cache.loadResource, unsure.map(resourceKey).join("|")]);
  return useMemo(() => cache.chats.filter(chat => chat.id === selectedChatId || !isMcpChat(chat) || cache.resources[resourceKey(chat)] === true),
    [cache.chats, cache.resources, selectedChatId]);
}
