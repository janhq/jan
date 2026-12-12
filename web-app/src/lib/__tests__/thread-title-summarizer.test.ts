import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  buildSummarizePrompt,
  cleanTitle,
  generateThreadTitle,
  titleLanguageName,
} from '../thread-title-summarizer'
import { BACKGROUND_THREAD_ID, CHAT_SLOT_ID } from '@/constants/models'

// The summarizer reads the UI language from the general-settings store — the
// same source `lib/extensions/l10n.ts` uses for code outside React. Mocking it
// keeps the persisted-store plumbing out of this test.
const mockGeneralSetting = vi.hoisted(() => ({ currentLanguage: 'en' }))
vi.mock('@/hooks/useGeneralSetting', () => ({
  useGeneralSetting: { getState: () => mockGeneralSetting },
}))

// Mock AI SDK generateText
const mockGenerateText = vi.fn()
vi.mock('ai', () => ({
  generateText: (...args: unknown[]) => mockGenerateText(...args),
}))

// Mock ModelFactory
const mockCreateModel = vi.fn()
vi.mock('../model-factory', () => ({
  ModelFactory: {
    createModel: (...args: unknown[]) => mockCreateModel(...args),
  },
}))

// Mock useModelProvider
const mockGetProviderByName = vi.fn()
let mockSelectedProvider = 'test-provider'
vi.mock('@/hooks/useModelProvider', () => ({
  useModelProvider: {
    getState: () => ({
      selectedModel: { id: 'test-model' },
      selectedProvider: mockSelectedProvider,
      getProviderByName: mockGetProviderByName,
    }),
  },
}))

describe('buildSummarizePrompt', () => {
  it('keeps the English prompt byte-for-byte for English', () => {
    expect(buildSummarizePrompt('hello', 'en')).toBe(
      'Summarize the following conversation into a concise title of at most 10 words. Capture the overall topic, not just the latest turn. Output the title only, no quotes, no explanation.\n\nConversation:\nhello'
    )
  })

  it('names the interface language for a translated locale', () => {
    const prompt = buildSummarizePrompt('hallo', 'de-DE')
    expect(prompt).toContain('Write the title in German')
    expect(prompt).toContain('Output the title only, in German')
  })

  it('maps region and script tags to their base language', () => {
    expect(buildSummarizePrompt('x', 'zh-CN')).toContain('Chinese')
    expect(buildSummarizePrompt('x', 'zh-TW')).toContain('Chinese')
    expect(buildSummarizePrompt('x', 'pt-BR')).toContain('Portuguese')
    expect(buildSummarizePrompt('x', 'vn')).toContain('Vietnamese')
  })

  // An unmapped tag must not invent a language: the model gets the plain
  // English prompt rather than a sentence naming an empty target.
  it('keeps the English prompt for an unknown locale', () => {
    expect(buildSummarizePrompt('x', 'xx-YY')).not.toContain('Write the title in')
  })
})

describe('titleLanguageName', () => {
  it('returns the English name of a shipped locale', () => {
    expect(titleLanguageName('de-DE')).toBe('German')
    expect(titleLanguageName('ja')).toBe('Japanese')
  })

  it('returns undefined for English and unknown tags', () => {
    expect(titleLanguageName('en')).toBeUndefined()
    expect(titleLanguageName('en-US')).toBeUndefined()
    expect(titleLanguageName('xx')).toBeUndefined()
    expect(titleLanguageName('')).toBeUndefined()
  })
})

describe('cleanTitle', () => {
  it('returns a clean title from normal text', () => {
    expect(cleanTitle('Hello World')).toBe('Hello World')
  })

  it('strips reasoning tags', () => {
    expect(
      cleanTitle('<think>let me think about this...</think>JavaScript Basics')
    ).toBe('JavaScript Basics')
  })

  it('handles multiline reasoning blocks', () => {
    const input = '<think>\nstep 1\nstep 2\n</think> Final Answer'
    expect(cleanTitle(input)).toBe('Final Answer')
  })

  it('removes surrounding quotes', () => {
    expect(cleanTitle('"My Great Title"')).toBe('My Great Title')
    expect(cleanTitle("'Single Quoted'")).toBe('Single Quoted')
  })

  it('collapses whitespace and newlines', () => {
    expect(cleanTitle('Too   many   spaces')).toBe('Too many spaces')
    expect(cleanTitle('Title with\nnewline')).toBe('Title with newline')
    expect(cleanTitle('Tabs\tand\tnewlines\n')).toBe('Tabs and newlines')
  })

  it('enforces word limit of 10', () => {
    const longTitle =
      'One Two Three Four Five Six Seven Eight Nine Ten Eleven Twelve'
    const result = cleanTitle(longTitle)
    expect(result).toBe('One Two Three Four Five Six Seven Eight Nine Ten')
  })

  it('keeps unicode characters', () => {
    expect(cleanTitle('日本語のタイトル')).toBe('日本語のタイトル')
    expect(cleanTitle('Título en español')).toBe('Título en español')
    expect(cleanTitle('Résumé du projet')).toBe('Résumé du projet')
  })

  it('removes special characters but keeps letters and numbers', () => {
    expect(cleanTitle('Title! With@ Special# Chars$')).toBe(
      'Title With Special Chars'
    )
    expect(cleanTitle('Version 2.0 Release')).toBe('Version 20 Release')
  })

  it('returns null for empty or very short text', () => {
    expect(cleanTitle('')).toBeNull()
    expect(cleanTitle('   ')).toBeNull()
    expect(cleanTitle('a')).toBeNull()
  })

  it('returns null when only special characters remain', () => {
    expect(cleanTitle('!@#$%^&*()')).toBeNull()
  })

  it('removes leftover XML tags', () => {
    expect(cleanTitle('<b>Bold Title</b>')).toBe('Bold Title')
    expect(cleanTitle('Before <em>and</em> after')).toBe('Before and after')
  })

  it('handles text that is only a reasoning block', () => {
    expect(cleanTitle('<think>only reasoning</think>')).toBeNull()
  })

  it('handles nested or malformed tags gracefully', () => {
    expect(cleanTitle('Title <br/> with breaks')).toBe('Title with breaks')
  })
})

describe('generateThreadTitle', () => {
  const mockModel = { id: 'test-model' }
  const mockProvider = { provider: 'test-provider', models: [] }

  beforeEach(() => {
    vi.clearAllMocks()
    mockSelectedProvider = 'test-provider'
    mockGeneralSetting.currentLanguage = 'en'
    mockGetProviderByName.mockReturnValue(mockProvider)
    mockCreateModel.mockResolvedValue(mockModel)
  })

  it('asks for the title in the interface language', async () => {
    mockGenerateText.mockResolvedValue({ text: 'Python Liste sortieren' })
    mockGeneralSetting.currentLanguage = 'de-DE'

    const result = await generateThreadTitle(
      'Hilf mir, eine Liste in Python zu sortieren',
      new AbortController().signal
    )

    expect(result).toBe('Python Liste sortieren')
    const prompt = mockGenerateText.mock.calls[0][0].messages[0].content
    expect(prompt).toContain('Write the title in German')
  })

  it('returns a cleaned title on success', async () => {
    mockGenerateText.mockResolvedValue({ text: 'Python List Sorting' })

    const controller = new AbortController()
    const result = await generateThreadTitle(
      'Can you help me write a function to sort a list in Python?',
      controller.signal
    )

    expect(result).toBe('Python List Sorting')
    expect(mockCreateModel).toHaveBeenCalledWith('test-model', mockProvider, {})
    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        model: mockModel,
        abortSignal: controller.signal,
      })
    )
  })

  // Upstream wraps an out-of-range id_slot modulo the slot count instead of
  // rejecting it, so a pin derived from the provider-level "Parallel Sequences"
  // value silently resolved to the chat slot 0 whenever the emitted count
  // differed -- which a per-model `parallel` override causes. The pin is a
  // fixed index the preset guarantees exists instead.
  it('pins llamacpp background work to the reserved slot, not a derived index', async () => {
    mockSelectedProvider = 'llamacpp'
    mockGetProviderByName.mockReturnValue({
      provider: 'llamacpp',
      models: [],
      settings: [
        { key: 'parallel', controller_props: { value: 4 } },
      ],
    })
    mockGenerateText.mockResolvedValue({ text: 'Some Title' })

    await generateThreadTitle('hello there', new AbortController().signal)

    expect(mockCreateModel).toHaveBeenCalledWith(
      'test-model',
      expect.anything(),
      expect.objectContaining({
        id_slot: CHAT_SLOT_ID,
        thread_id: BACKGROUND_THREAD_ID,
      })
    )
  })

  it('returns null when aborted', async () => {
    const abortError = new Error('Aborted')
    abortError.name = 'AbortError'
    mockGenerateText.mockRejectedValue(abortError)

    const controller = new AbortController()
    const result = await generateThreadTitle('test message', controller.signal)

    expect(result).toBeNull()
  })

  it('returns null when provider lookup fails', async () => {
    mockGetProviderByName.mockReturnValueOnce(undefined)

    const controller = new AbortController()
    const result = await generateThreadTitle('test message', controller.signal)

    expect(result).toBeNull()
    expect(mockCreateModel).not.toHaveBeenCalled()
  })

  it('returns null when model generation fails', async () => {
    mockGenerateText.mockRejectedValue(new Error('Network error'))

    const controller = new AbortController()
    const result = await generateThreadTitle('test message', controller.signal)

    expect(result).toBeNull()
  })

  it('returns null when generated text cleans to nothing', async () => {
    mockGenerateText.mockResolvedValue({ text: '!!!' })

    const controller = new AbortController()
    const result = await generateThreadTitle('test message', controller.signal)

    expect(result).toBeNull()
  })

  it('truncates long messages before sending to model', async () => {
    mockGenerateText.mockResolvedValue({ text: 'Summary Title' })
    const longMessage = 'x'.repeat(2000)

    const controller = new AbortController()
    await generateThreadTitle(longMessage, controller.signal)

    const callArgs = mockGenerateText.mock.calls[0][0]
    const prompt = callArgs.messages[0].content
    expect(prompt).toContain('...')
    expect(prompt.length).toBeLessThan(2000)
  })

  it('passes the abort signal to generateText', async () => {
    mockGenerateText.mockResolvedValue({ text: 'Title' })

    const controller = new AbortController()
    await generateThreadTitle('test message', controller.signal)

    expect(mockGenerateText).toHaveBeenCalledWith(
      expect.objectContaining({
        abortSignal: controller.signal,
      })
    )
  })
})
