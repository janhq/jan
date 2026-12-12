import { generateText } from 'ai'
import { ModelFactory } from './model-factory'
import { useModelProvider } from '@/hooks/useModelProvider'
import type { ModelSelection } from './custom-chat-transport'
import { BACKGROUND_THREAD_ID, CHAT_SLOT_ID } from '@/constants/models'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'

const MAX_TITLE_WORDS = 10
const MAX_PROMPT_LENGTH = 1500

/**
 * English names of the languages the app ships translations for. A title
 * belongs to the interface it is listed in, so the target language is named
 * in the prompt instead of leaving the model to it — with an English prompt
 * a German UI got English titles back.
 */
const TITLE_LANGUAGE_NAMES: Record<string, string> = {
  ca: 'Catalan',
  cs: 'Czech',
  de: 'German',
  es: 'Spanish',
  fr: 'French',
  hi: 'Hindi',
  id: 'Indonesian',
  it: 'Italian',
  ja: 'Japanese',
  ko: 'Korean',
  pl: 'Polish',
  pt: 'Portuguese',
  ru: 'Russian',
  vn: 'Vietnamese',
  zh: 'Chinese',
}

/**
 * The prompt language for a locale tag (`de-DE` -> `German`), or undefined
 * for English and for languages we have no name for — both keep the original
 * English-only prompt.
 */
export function titleLanguageName(language: string): string | undefined {
  const base = language.split(/[-_]/)[0].toLowerCase()
  if (!base || base === 'en') return undefined
  return TITLE_LANGUAGE_NAMES[base]
}

export function buildSummarizePrompt(
  transcript: string,
  language: string = useGeneralSetting.getState().currentLanguage
): string {
  const truncated =
    transcript.length > MAX_PROMPT_LENGTH
      ? transcript.slice(0, MAX_PROMPT_LENGTH) + '...'
      : transcript
  const languageName = titleLanguageName(language)
  const instruction = languageName
    ? `Summarize the following conversation into a concise title of at most ${MAX_TITLE_WORDS} words. Write the title in ${languageName}, the language the app interface is displayed in. Capture the overall topic, not just the latest turn. Output the title only, in ${languageName}, no quotes, no explanation.`
    : `Summarize the following conversation into a concise title of at most ${MAX_TITLE_WORDS} words. Capture the overall topic, not just the latest turn. Output the title only, no quotes, no explanation.`
  return `${instruction}\n\nConversation:\n${truncated}`
}

/**
 * Clean a model-generated title: strip reasoning tags, special characters,
 * quotes, and enforce a word limit. Returns null if the result is unusable.
 */
export function cleanTitle(raw: string): string | null {
  let text = raw.trim()

  // Strip complete reasoning blocks like <think>...</think> (any tag name)
  text = text.replace(/<(think|thinking|reasoning|analysis)[^>]*>[\s\S]*?<\/\1>/gi, '').trim()

  // If a reasoning opener remains without a close, the output is all reasoning — unusable
  if (/<(think|thinking|reasoning|analysis)[^>]*>/i.test(text)) return null

  // If only a closing tag is present, take what's after the last one
  const lastClose = text.match(/<\/(?:think|thinking|reasoning|analysis)>\s*([\s\S]*)$/i)
  if (lastClose) {
    text = lastClose[1].trim()
  }

  // Remove leftover XML-like tags
  text = text.replace(/<[^>]+>/g, '').trim()

  // Collapse whitespace and newlines into single spaces
  text = text.replace(/\s+/g, ' ').trim()

  // Remove surrounding quotes
  text = text.replace(/^["']+|["']+$/g, '').trim()

  // Keep only letters, numbers, and spaces (unicode-aware)
  text = text.replace(/[^\p{L}\p{N}\s]/gu, '').trim()

  // Enforce word limit
  const words = text.split(/\s+/).slice(0, MAX_TITLE_WORDS)
  text = words.join(' ')

  if (!text || text.length < 2) return null

  return text
}

/**
 * Generate a summarized thread title from the user's first message.
 * Uses the given model (the thread's own, which a turn finishing in the
 * background no longer shares with the open thread), else the currently
 * selected one, via a non-streaming generateText call.
 * Returns null on failure or if the signal is aborted.
 */
export async function generateThreadTitle(
  transcript: string,
  abortSignal: AbortSignal,
  modelSelection?: ModelSelection
): Promise<string | null> {
  try {
    const { getProviderByName } = useModelProvider.getState()
    const { selectedModel, selectedProvider } =
      modelSelection ?? useModelProvider.getState()
    if (!selectedModel || !selectedProvider) {
      console.warn('[ThreadTitle] No model/provider selected')
      return null
    }

    // MLX models often emit reasoning that can't be reliably suppressed; fall back to default title.
    if (selectedProvider === 'mlx') return null

    const provider = getProviderByName(selectedProvider)
    if (!provider) {
      console.warn('[ThreadTitle] Provider not found:', selectedProvider)
      return null
    }

    console.log('[ThreadTitle] Creating model:', selectedModel.id, 'provider:', selectedProvider)
    // Slot 0 like every other surface, but under its own thread identity: the
    // engine parks the chat's KV prefix before this call takes the slot and
    // restores it on the next chat turn. Sending no thread_id would overwrite
    // that prefix with nothing saved, and pinning a higher slot is unsafe --
    // upstream wraps an out-of-range id_slot modulo the slot count instead of
    // rejecting it, so it would land back on slot 0 anyway.
    const params: Record<string, unknown> = {}
    if (selectedProvider === 'llamacpp') {
      params.chat_template_kwargs = { enable_thinking: false }
      params.id_slot = CHAT_SLOT_ID
      params.thread_id = BACKGROUND_THREAD_ID
    }
    const model = await ModelFactory.createModel(
      selectedModel.id,
      provider,
      params
    )

    console.log('[ThreadTitle] Calling generateText...')
    const { text } = await generateText({
      model,
      messages: [{ role: 'user', content: buildSummarizePrompt(transcript) }],
      maxOutputTokens: 128,
      abortSignal,
    })

    console.log('[ThreadTitle] Raw response:', JSON.stringify(text))
    const cleaned = cleanTitle(text)
    console.log('[ThreadTitle] Cleaned title:', cleaned)
    return cleaned
  } catch (error) {
    // Silently swallow abort errors — this is expected when the user sends a new message
    if ((error as Error).name === 'AbortError') return null
    console.error('[ThreadTitle] Failed to generate title:', error)
    return null
  }
}
