/* eslint-disable @typescript-eslint/no-explicit-any */
import { create } from "zustand";
import type { Chat, UIMessage } from "@ai-sdk/react";
import type { ChatInit, ChatStatus } from "ai";
import { CustomChatTransport } from "@/lib/custom-chat-transport";
import { useMessageQueue } from "@/stores/message-queue-store";

/**
 * What a turn keeps from its first request to its last tool result. It belongs
 * to the chat, not to the view showing it: a turn goes on while the person
 * looks at something else, and the view they come back to is a new one. Each
 * field is shaped like a ref, so the handlers of either view share it.
 */
export type ChatTurn = {
  /** Stops the turn's tool loop. Stays aborted after a Stop, until the next loop. */
  toolAbort: { current: AbortController | null };
  /**
   * The answers to the questions the turn asked, by tool call id. Asked as
   * soon as the call arrives, so the prompt shows at once; the tool loop, which
   * starts when the reply is complete, waits on them.
   */
  approvals: { current: Map<string, Promise<boolean>> };
  /**
   * The message the coming reply answers, in a chat with versions. Set before
   * the request, used up when the reply is saved.
   */
  replyParent: { current: string | null };
  /**
   * The stopped reply the coming one continues. It is deleted once the
   * continued reply is saved: continuing extends a turn, it adds no version.
   */
  continues: { current: string | null };
};

export type SessionData = {
  tools: any[];
  messages: UIMessage[];
  idMap: Map<string, string>;
  turn: ChatTurn;
};

/**
 * The Chat's event callbacks as the view last supplied them. A Chat outlives
 * the component that made it (it lives on the session), so it must not call
 * the closures that component had when the Chat was built: each call resolves
 * the latest ones from here.
 */
export type ChatCallbacks = Pick<
  ChatInit<UIMessage>,
  "onFinish" | "onToolCall" | "onError" | "onData" | "sendAutomaticallyWhen"
>;

export type ChatSession = {
  chat: Chat<UIMessage>;
  callbacks?: ChatCallbacks;
  transport: CustomChatTransport;
  status: ChatStatus;
  title?: string;
  isStreaming: boolean;
  unsubscribers: Array<() => void>;
  data: SessionData;
};

interface ChatSessionState {
  sessions: Record<string, ChatSession>;
  activeConversationId?: string;
  setActiveConversationId: (conversationId?: string) => void;
  ensureSession: (
    sessionId: string,
    transport: CustomChatTransport,
    createChat: () => Chat<UIMessage>,
    title?: string,
  ) => Chat<UIMessage>;
  getSessionData: (sessionId: string) => SessionData;
  /** Record the callbacks the Chat should call next. Changes nothing a subscriber reads. */
  setSessionCallbacks: (sessionId: string, callbacks: ChatCallbacks) => void;
  updateStatus: (sessionId: string, status: ChatStatus) => void;
  setSessionTitle: (sessionId: string, title?: string) => void;
  removeSession: (sessionId: string) => void;
  clearSessions: () => void;
}

const STREAMING_STATUSES: ChatStatus[] = [
  'submitted',
  'streaming',
];

// Pure helper function for checking if a session is busy (for reactive use in components)
export function isSessionBusy(session: ChatSession | undefined): boolean {
  return session?.isStreaming || (session?.data?.tools?.length ?? 0) > 0;
}

const createSessionData = (): SessionData => ({
  tools: [],
  messages: [],
  idMap: new Map<string, string>(),
  turn: {
    toolAbort: { current: null },
    approvals: { current: new Map() },
    replyParent: { current: null },
    continues: { current: null },
  },
});

// Standalone data store for sessions that don't have a Chat yet
const standaloneData: Record<string, SessionData> = {};

let notifyQueued = false;

/**
 * Tell subscribers the sessions changed, once, after the current synchronous
 * work (a render) ends. Replaces the record so selectors see a new reference.
 */
function notifyAfterRender(
  set: (fn: (s: ChatSessionState) => Partial<ChatSessionState>) => void
) {
  if (notifyQueued) return;
  notifyQueued = true;
  queueMicrotask(() => {
    notifyQueued = false;
    set((s) => ({ sessions: { ...s.sessions } }));
  });
}

export const useChatSessions = create<ChatSessionState>((set, get) => ({
  sessions: {},
  activeConversationId: undefined,
  setActiveConversationId: (conversationId) =>
    set({ activeConversationId: conversationId }),
  ensureSession: (sessionId, transport, createChat, title) => {
    // ensureSession runs while a component renders (use-chat's useMemo), and a
    // store `set` there notifies subscribers such as ChatsNav, which React
    // reports as "Cannot update a component while rendering a different
    // component". So the state is changed in place, readable at once through
    // `get()`, and subscribers are told right after the render, not during it.
    const state = get();
    if (state.activeConversationId !== sessionId) {
      state.activeConversationId = sessionId;
      notifyAfterRender(set);
    }

    const existing = state.sessions[sessionId];
    if (existing) {
      // Keep transport and title in sync if they changed
      if (existing.transport !== transport || existing.title !== title) {
        state.sessions[sessionId] = {
          ...existing,
          transport,
          title: title ?? existing.title,
        };
        notifyAfterRender(set);
      }
      return existing.chat;
    }

    const chat = createChat();
    const syncStatus = () => {
      get().updateStatus(sessionId, chat.status);
    };
    const unsubscribeStatus = chat["~registerStatusCallback"]
      ? chat["~registerStatusCallback"](syncStatus)
      : undefined;

    // Use existing standalone data if available, otherwise create new
    const data = standaloneData[sessionId] ?? createSessionData();
    delete standaloneData[sessionId]; // Move to session

    const newSession: ChatSession = {
      chat,
      transport,
      status: chat.status,
      title,
      isStreaming: STREAMING_STATUSES.includes(chat.status),
      unsubscribers: unsubscribeStatus ? [unsubscribeStatus] : [],
      data,
    };

    state.sessions[sessionId] = newSession;
    notifyAfterRender(set);

    return chat;
  },
  setSessionCallbacks: (sessionId, callbacks) => {
    // In place, like ensureSession: this runs during a render and no
    // subscriber reads the callbacks, so there is nothing to notify.
    const existing = get().sessions[sessionId];
    if (existing) existing.callbacks = callbacks;
  },
  getSessionData: (sessionId) => {
    const existing = get().sessions[sessionId];
    if (existing) {
      return existing.data;
    }
    // Return or create standalone data for sessions without a Chat yet
    if (!standaloneData[sessionId]) {
      standaloneData[sessionId] = createSessionData();
    }
    return standaloneData[sessionId];
  },
  updateStatus: (sessionId, status) => {
    set((state) => {
      const existing = state.sessions[sessionId];
      if (!existing) {
        return state;
      }

      const wasStreaming = existing.isStreaming;
      const isStreaming = STREAMING_STATUSES.includes(status);
      if (existing.status === status && wasStreaming === isStreaming) {
        return state;
      }

      return {
        sessions: {
          ...state.sessions,
          [sessionId]: {
            ...existing,
            status,
            isStreaming,
          },
        },
      };
    });
  },
  setSessionTitle: (sessionId, title) => {
    if (!title) return;

    set((state) => {
      const existing = state.sessions[sessionId];
      if (!existing || existing.title === title) {
        return state;
      }

      return {
        sessions: {
          ...state.sessions,
          [sessionId]: { ...existing, title },
        },
      };
    });
  },
  removeSession: (sessionId) => {
    const existing = get().sessions[sessionId];
    if (!existing) {
      delete standaloneData[sessionId];
      return;
    }

    // Clear any pending queued messages for this session
    useMessageQueue.getState().clearQueue(sessionId);

    // Remove from store FIRST so updateStatus callbacks during cleanup find nothing to update
    set((state) => {
      if (!state.sessions[sessionId]) {
        return state;
      }
      const rest = { ...state.sessions };
      delete rest[sessionId];
      return { sessions: rest };
    });

    // Then cleanup (existing is a copy, safe to use after removal). Its tools
    // first: a chat that is gone must not go on in the background.
    existing.data.turn.toolAbort.current?.abort();
    existing.unsubscribers.forEach((unsubscribe) => {
      try {
        unsubscribe();
      } catch (error) {
        console.error("Failed to unsubscribe chat session listener", error);
      }
    });
    try {
      existing.chat.stop();
    } catch (error) {
      console.error("Failed to stop chat session", error);
    }

    delete standaloneData[sessionId];
  },
  clearSessions: () => {
    const sessions = get().sessions;

    // Clear all queued messages
    Object.keys(sessions).forEach((sessionId) => {
      useMessageQueue.getState().clearQueue(sessionId);
    });

    Object.values(sessions).forEach((session) => {
      session.data.turn.toolAbort.current?.abort();
      session.unsubscribers.forEach((unsubscribe) => {
        try {
          unsubscribe();
        } catch (error) {
          console.error("Failed to unsubscribe chat session listener", error);
        }
      });
      try {
        session.chat.stop();
      } catch (error) {
        console.error("Failed to stop chat session", error);
      }
    });

    // Clear standalone data
    Object.keys(standaloneData).forEach((key) => {
      delete standaloneData[key];
    });

    set({ sessions: {}, activeConversationId: undefined });
  },
}));
