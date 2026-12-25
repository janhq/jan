import { lastAssistantMessageIsCompleteWithToolCalls } from 'ai'
import type { Chat, UIMessage } from '@ai-sdk/react'

/**
 * The chat's `sendAutomaticallyWhen`. Once a tool batch has all its outcomes
 * the SDK sends the follow-up itself, unless the user queued a message
 * meanwhile: then `claim` takes the follow-up for the tool loop, which sends
 * the outcomes and that message in one request (see `continueWithQueued`).
 * Either way the batch has one submitter.
 */
export function followUpUnlessQueued(
  messages: UIMessage[],
  stopped: boolean,
  claim: (messageId: string) => boolean
): boolean {
  const turn = messages[messages.length - 1]
  if (
    stopped ||
    !turn ||
    !lastAssistantMessageIsCompleteWithToolCalls({ messages })
  ) {
    return false
  }
  return !claim(turn.id)
}

export type QueuedFollowUp = {
  /** The chat the tool loop ran in. */
  chat: Chat<UIMessage>
  /** The assistant message whose tool calls the loop ran. */
  messageId: string
  /** Whether the turn may still go on: not stopped, replaced or closing. */
  canContinue: () => boolean
  /** Takes what is queued, merged into one text; null when nothing is left. */
  take: () => string | null
  /** Sends the text as the user's next message in the turn. */
  send: (text: string) => void
  /** Keeps the queue for the user when the turn cannot go on. */
  hold: () => void
}

/**
 * Sends the follow-up `followUpUnlessQueued` claimed, once the loop has
 * recorded every outcome. Only onto the message the loop ran: after a version
 * switch the chat ends elsewhere, and a send would put the queue on that
 * branch. When the queue emptied meanwhile (its chips were removed), the
 * outcomes go alone, as the SDK would have sent them.
 */
export function continueWithQueued(followUp: QueuedFollowUp): boolean {
  const { messages } = followUp.chat
  if (
    !followUp.canContinue() ||
    messages[messages.length - 1]?.id !== followUp.messageId ||
    !lastAssistantMessageIsCompleteWithToolCalls({ messages })
  ) {
    followUp.hold()
    return false
  }
  const text = followUp.take()
  if (text === null) void followUp.chat.sendMessage()
  else followUp.send(text)
  return true
}
