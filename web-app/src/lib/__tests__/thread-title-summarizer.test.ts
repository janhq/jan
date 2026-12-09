import { describe, it, expect, vi, beforeEach } from 'vitest'
import { cleanTitle, generateThreadTitle } from '../thread-title-summarizer'
import { BACKGROUND_THREAD_ID, CHAT_SLOT_ID } from '@/constants/models'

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
    expect(cleanTitle('中文会话标题')).toBe('中文会话标题')
    expect(cleanTitle('日本語のタイトル')).toBe('日本語のタイトル')
    expect(cleanTitle('Título en español')).toBe('Título en español')
    expect(cleanTitle('Résumé du projet')).toBe('Résumé du projet')
  })

  it('preserves Unicode numbers and normalizes whitespace', () => {
    expect(cleanTitle(' 第\t２版\n ١٢ ')).toBe('第 ２版 ١٢')
  })

  it('rejects titles made only of unattached combining marks', () => {
    expect(cleanTitle('\u0301\u0308 \u093e\u0e48')).toBeNull()
  })

  it('keeps the minimum title length independent of combining marks', () => {
    expect(cleanTitle('a\u0301')).toBeNull()
  })

  it('drops unattached marks without using up the ten-word allowance', () => {
    expect(
      cleanTitle('One Two Three Four Five Six Seven Eight Nine \u0301 Ten Eleven')
    ).toBe('One Two Three Four Five Six Seven Eight Nine Ten')
  })

  it('continues to remove emoji and variation selectors', () => {
    expect(cleanTitle('☀️ 👩‍💻')).toBeNull()
    expect(cleanTitle('\uFE0E\uFE0F')).toBeNull()
    expect(cleanTitle('☀️ Go 👩‍💻 Version 2️⃣')).toBe('Go Version 2')
    expect(cleanTitle('漢\u{E0100}字 A\uFE00 B\uFE0E C\uFE0F')).toBe('漢字 A B C')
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
    mockGetProviderByName.mockReturnValue(mockProvider)
    mockCreateModel.mockResolvedValue(mockModel)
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

  it.each([
    ['Hindi vowel signs', 'मौसम की जानकारी'],
    ['Thai tone and vowel marks', 'เรื่องที่ต้องทำ'],
    ['decomposed Latin accents', 'Cafe\u0301 de Paris'],
  ])('preserves %s in generated titles', async (_label, title) => {
    mockGenerateText.mockResolvedValueOnce({
      text: `<think>discarded reasoning</think><title>"${title}!"</title>`,
    })

    const result = await generateThreadTitle(
      'Synthetic prompt',
      new AbortController().signal
    )

    expect(result).toBe(title)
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
