// The replies being written in chats, as phones follow them. Read from the
// chat sessions, which go on while the window shows another chat.

import { useChatSessions } from '@/stores/chat-session-store'
import { chatLiveReply, type LiveReply } from './live'
import { reportLiveReply } from './streams'

/** Each report reads the whole reply, so there is not one for every token. */
const REPORT_MS = 100

export function chatReplyOf(id: string): LiveReply | null {
  const chat = useChatSessions.getState().sessions[id]?.chat
  return chat ? chatLiveReply(chat.messages, chat.status) : null
}

/** Reports the reply of every chat that is writing one. */
export function watchChatReplies(): () => void {
  const followed = new Map<string, (() => void) | undefined>()
  const follow = (id: string) => {
    // A throttled call may still come after the end.
    const report = () => {
      if (followed.has(id)) reportLiveReply('chat', id, chatReplyOf(id))
    }
    const { chat } = useChatSessions.getState().sessions[id]
    // Not part of the SDK's public face, so it may be missing.
    followed.set(id, chat['~registerMessagesCallback']?.(report, REPORT_MS))
    report()
  }
  const leave = (id: string) => {
    followed.get(id)?.()
    followed.delete(id)
    reportLiveReply('chat', id, null)
  }
  const check = () => {
    const { sessions } = useChatSessions.getState()
    for (const id of followed.keys()) if (!sessions[id]?.isStreaming) leave(id)
    for (const id of Object.keys(sessions)) if (sessions[id].isStreaming && !followed.has(id)) follow(id)
  }
  check()
  const stop = useChatSessions.subscribe(check)
  return () => {
    stop()
    for (const id of followed.keys()) leave(id)
  }
}
