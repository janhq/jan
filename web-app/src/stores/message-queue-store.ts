import { create } from 'zustand'

export type QueuedMessage = {
  id: string
  // What is sent: the draft with its `@path` references expanded.
  text: string
  // What was typed, which editing the chip puts back in the composer.
  draft?: string
  createdAt: number
}

/** One delivery is one user message: the transport keeps only the last of
 * adjacent user messages, so several queued texts are sent joined. */
export function mergeQueued(messages: QueuedMessage[]): string {
  return messages.map((m) => m.text).join('\n\n')
}

// Stable reference for empty queues so selectors don't trigger unnecessary re-renders
const EMPTY_QUEUE: QueuedMessage[] = []

interface MessageQueueState {
  // Per-thread message queues
  queues: Record<string, QueuedMessage[]>
  // Queues nothing may send on its own: the turn they would follow failed or
  // was stopped, so the conversation needs the user before more is sent.
  held: Record<string, true>

  enqueue: (threadId: string, message: QueuedMessage) => void
  dequeue: (threadId: string) => QueuedMessage | undefined
  drain: (
    threadId: string,
    accept?: (message: QueuedMessage) => boolean
  ) => QueuedMessage[]
  removeMessages: (threadId: string, messageIds: string[]) => void
  hold: (threadId: string) => void
  release: (threadId: string) => void
  removeMessage: (threadId: string, messageId: string) => void
  clearQueue: (threadId: string) => void
  getQueue: (threadId: string) => QueuedMessage[]
}

export const useMessageQueue = create<MessageQueueState>((set, get) => ({
  queues: {},
  held: {},

  enqueue: (threadId, message) => {
    set((state) => ({
      queues: {
        ...state.queues,
        [threadId]: [...(state.queues[threadId] ?? []), message],
      },
    }))
  },

  // Atomically removes and returns the first message from the queue.
  // The entire read-and-mutate happens inside set() to avoid stale-closure races.
  dequeue: (threadId) => {
    let first: QueuedMessage | undefined
    set((state) => {
      const queue = state.queues[threadId]
      if (!queue || queue.length === 0) return state
      const [head, ...rest] = queue
      first = head
      return { queues: { ...state.queues, [threadId]: rest } }
    })
    return first
  },

  // Atomically removes and returns the leading messages `accept` allows,
  // stopping at the first it refuses so the order is kept.
  drain: (threadId, accept = () => true) => {
    let taken: QueuedMessage[] = []
    set((state) => {
      const queue = state.queues[threadId]
      if (!queue || queue.length === 0) return state
      const end = queue.findIndex((m) => !accept(m))
      taken = end === -1 ? queue : queue.slice(0, end)
      if (taken.length === 0) return state
      return {
        queues: { ...state.queues, [threadId]: queue.slice(taken.length) },
      }
    })
    return taken
  },

  removeMessages: (threadId, messageIds) => {
    set((state) => {
      const queue = state.queues[threadId]
      if (!queue) return state
      const ids = new Set(messageIds)
      const filtered = queue.filter((m) => !ids.has(m.id))
      if (filtered.length === queue.length) return state
      return { queues: { ...state.queues, [threadId]: filtered } }
    })
  },

  hold: (threadId) => {
    set((state) =>
      state.held[threadId]
        ? state
        : { held: { ...state.held, [threadId]: true } }
    )
  },

  release: (threadId) => {
    set((state) => {
      if (!state.held[threadId]) return state
      const held = { ...state.held }
      delete held[threadId]
      return { held }
    })
  },

  removeMessage: (threadId, messageId) => {
    set((state) => {
      const queue = state.queues[threadId]
      if (!queue) return state
      const filtered = queue.filter((m) => m.id !== messageId)
      if (filtered.length === queue.length) return state
      return { queues: { ...state.queues, [threadId]: filtered } }
    })
  },

  // Also releases a hold: a cleared queue has nothing left to keep back.
  clearQueue: (threadId) => {
    set((state) => {
      if (!state.queues[threadId]?.length && !state.held[threadId]) {
        return state
      }
      const updated = { ...state.queues }
      delete updated[threadId]
      const held = { ...state.held }
      delete held[threadId]
      return { queues: updated, held }
    })
  },

  getQueue: (threadId) => {
    return get().queues[threadId] ?? EMPTY_QUEUE
  },
}))
