import { describe, expect, it, vi } from 'vitest'
import { Chat, type UIMessage } from '@ai-sdk/react'
import type { ChatTransport, UIMessageChunk } from 'ai'
import { continueWithQueued, followUpUnlessQueued } from '../queuedFollowUp'
import { mergeQueued } from '@/stores/message-queue-store'

// Driven through the real Chat of the installed `ai`, so the test holds the
// SDK to what the handoff relies on: the follow-up check after the last tool
// outcome, and one request per batch whoever sends it.

const streamOf = (chunks: UIMessageChunk[]) =>
  new ReadableStream<UIMessageChunk>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk)
      controller.close()
    },
  })

const toolCallReply: UIMessageChunk[] = [
  { type: 'start' },
  { type: 'start-step' },
  {
    type: 'tool-input-available',
    toolCallId: 'c1',
    toolName: 'read',
    input: { path: 'a.txt' },
  },
  { type: 'finish-step' },
  { type: 'finish', finishReason: 'tool-calls' },
] as UIMessageChunk[]

const textReply: UIMessageChunk[] = [
  { type: 'start' },
  { type: 'start-step' },
  { type: 'text-start', id: 't' },
  { type: 'text-delta', id: 't', delta: 'done' },
  { type: 'text-end', id: 't' },
  { type: 'finish-step' },
  { type: 'finish', finishReason: 'stop' },
] as UIMessageChunk[]

// A chat whose first request asks for one tool call and whose later ones
// answer, with the follow-up check of the thread route: `queued` stands in for
// the message queue, `claimed` for the route's record of a claim.
const setup = ({ queued = [] as string[] } = {}) => {
  const requests: UIMessage[][] = []
  const transport: ChatTransport<UIMessage> = {
    sendMessages: async ({ messages }) => {
      requests.push(structuredClone(messages))
      return streamOf(requests.length === 1 ? toolCallReply : textReply)
    },
    reconnectToStream: async () => null,
  }
  const state = { queued, claimed: null as string | null, stopped: false }
  const chat = new Chat<UIMessage>({
    transport,
    sendAutomaticallyWhen: ({ messages }) =>
      followUpUnlessQueued(messages, state.stopped, (messageId) => {
        if (state.queued.length === 0) return false
        state.claimed = messageId
        return true
      }),
  })
  return { chat, requests, state }
}

// Asks, waits for the tool call, then records its outcome as the route's tool
// loop does, and waits for whatever request that starts to finish.
const runToolBatch = async (chat: Chat<UIMessage>) => {
  await chat.sendMessage({ text: 'read a.txt' })
  const turn = chat.messages[chat.messages.length - 1]
  await chat.addToolOutput({
    tool: 'read',
    toolCallId: 'c1',
    output: 'contents',
  } as never)
  return turn.id
}

const settle = async (chat: Chat<UIMessage>) => {
  await vi.waitFor(() => expect(chat.status).toBe('ready'))
}

const followUp = (
  chat: Chat<UIMessage>,
  messageId: string,
  queue: string[],
  overrides: Partial<Parameters<typeof continueWithQueued>[0]> = {}
) => {
  const sent: string[] = []
  const hold = vi.fn()
  const handed = continueWithQueued({
    chat,
    messageId,
    canContinue: () => true,
    take: () => {
      const batch = queue
        .splice(0)
        .map((text) => ({ id: text, text, createdAt: 1 }))
      return batch.length > 0 ? mergeQueued(batch) : null
    },
    send: (text) => {
      sent.push(text)
      void chat.sendMessage({
        parts: [{ type: 'text', text }],
        metadata: { steer: true },
      })
    },
    hold,
    ...overrides,
  })
  return { handed, sent, hold }
}

const roles = (messages: UIMessage[]) => messages.map((m) => m.role)

describe('queued follow-up', () => {
  it('lets the SDK send the follow-up when nothing is queued, once', async () => {
    const { chat, requests, state } = setup()
    await runToolBatch(chat)
    await settle(chat)
    expect(state.claimed).toBeNull()
    expect(requests).toHaveLength(2)
    expect(roles(requests[1])).toEqual(['user', 'assistant'])
  })

  it('sends the outcomes and the queued message as one request', async () => {
    const { chat, requests, state } = setup({
      queued: ['also b.txt', 'and c.txt'],
    })
    const turnId = await runToolBatch(chat)
    await Promise.resolve()
    // The SDK left the follow-up to the loop.
    expect(state.claimed).toBe(turnId)
    expect(requests).toHaveLength(1)

    const { handed } = followUp(chat, turnId, state.queued)
    await settle(chat)
    expect(handed).toBe(true)
    expect(requests).toHaveLength(2)
    const wire = requests[1]
    expect(roles(wire)).toEqual(['user', 'assistant', 'user'])
    // The outcome is in the history, ahead of the message.
    expect(wire[1].parts).toContainEqual(
      expect.objectContaining({
        toolCallId: 'c1',
        state: 'output-available',
        output: 'contents',
      })
    )
    expect(wire[2]).toMatchObject({
      parts: [{ type: 'text', text: 'also b.txt\n\nand c.txt' }],
      metadata: { steer: true },
    })
  })

  it('sends the outcomes alone when the queue emptied meanwhile', async () => {
    const { chat, requests } = setup({ queued: ['removed later'] })
    const turnId = await runToolBatch(chat)
    const { handed, sent } = followUp(chat, turnId, [])
    await settle(chat)
    expect(handed).toBe(true)
    expect(sent).toEqual([])
    expect(requests).toHaveLength(2)
    expect(roles(requests[1])).toEqual(['user', 'assistant'])
  })

  // After a version switch the chat no longer ends on the loop's message:
  // sending would put the queue on the branch the user switched to.
  it('holds the queue when the chat has moved off the tool turn', async () => {
    const { chat, requests } = setup({ queued: ['also b.txt'] })
    const turnId = await runToolBatch(chat)
    chat.messages = chat.messages.slice(0, 1)
    const { handed, hold } = followUp(chat, turnId, ['also b.txt'])
    expect(handed).toBe(false)
    expect(hold).toHaveBeenCalled()
    expect(requests).toHaveLength(1)
  })

  it('sends nothing after Stop, and holds the queue', async () => {
    const { chat, requests, state } = setup({ queued: ['also b.txt'] })
    const turnId = await runToolBatch(chat)
    state.stopped = true
    const { handed, hold, sent } = followUp(chat, turnId, ['also b.txt'], {
      canContinue: () => false,
    })
    expect(handed).toBe(false)
    expect(hold).toHaveBeenCalled()
    expect(sent).toEqual([])
    expect(requests).toHaveLength(1)
  })

  it('never claims for a stopped loop', async () => {
    const { chat, requests, state } = setup({ queued: ['also b.txt'] })
    state.stopped = true
    await runToolBatch(chat)
    await Promise.resolve()
    expect(state.claimed).toBeNull()
    expect(requests).toHaveLength(1)
  })
})
