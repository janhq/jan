import { describe, it, expect } from 'vitest'
import { parseOllamaSearch, parseOllamaTags, suggestKnownOllamaModels } from '../ollamaLibrary'

// Trimmed from ollama.com/search?q=qwen and /library/qwen3/tags.
const SEARCH = `
<li class="border-t-[0.5px]">
  <a href="/library/qwen3.8" class="group grid">
    <h2 class="min-w-0 truncate" title="qwen3.8"><span >qwen3.8</span></h2>
    <span class="flex-none text-[15px]" title="Updated November 8, 2026">3w</span>
    <div><span  class="inline-flex">vision</span><span  class="inline-flex">tools</span><span  class="inline-flex">thinking</span></div>
    <p class="mt-1 line-clamp-2">Qwen3.8 delivers substantial gains across coding &amp; research.</p>
    <span class="inline-flex" title="7,980,466 downloads"><svg></svg><span >8M</span></span>
    <span class="inline-flex"><svg></svg><span >13 tags</span></span>
    <span  class="inline-flex">27b</span>
  </a>
</li>
<li><a href="/library/qwen3" class="group grid"><p class="mt-1">Qwen3 models.</p>
  <span  class="x">0.6b</span><span  class="x">4b</span><span  class="x">tools</span></a></li>`

const TAGS = `
<a href="/library/qwen3:4b" class="md:hidden flex">
  <span class="group-hover:underline">qwen3:4b</span>
  <span class="font-mono">
    359d7dd4bcda</span> • 2.5GB • 256K context window  •
</a>
<a href="/library/qwen3:4b" class="group-hover:underline">qwen3:4b</a>
<a href="/library/qwen3:4b-q8_0" class="md:hidden flex">
  <span class="font-mono">
    aaaaaaaaaaaa</span> • 4.4GB • 256K context window  •
</a>`

describe('parseOllamaSearch', () => {
  it('reads name, description, sizes, capabilities and pulls', () => {
    const [first, second] = parseOllamaSearch(SEARCH)
    expect(first).toEqual({
      name: 'qwen3.8',
      description: 'Qwen3.8 delivers substantial gains across coding & research.',
      sizes: ['27b'],
      capabilities: ['vision', 'tools', 'thinking'],
      pulls: 7980466,
    })
    expect(second.name).toBe('qwen3')
    expect(second.sizes).toEqual(['0.6b', '4b'])
  })

  it('returns nothing for a page without results', () => {
    expect(parseOllamaSearch('<html><body>No models found</body></html>')).toEqual([])
  })
})

describe('parseOllamaTags', () => {
  it('lists each tag once with its download size', () => {
    const tags = parseOllamaTags(TAGS, 'qwen3')
    expect(tags.map((t) => t.name)).toEqual(['qwen3:4b', 'qwen3:4b-q8_0'])
    expect(tags[0].sizeBytes).toBe(2.5e9)
    expect(tags[1].sizeBytes).toBe(4.4e9)
  })
})

describe('suggestKnownOllamaModels', () => {
  it('ranks prefix matches first and ignores the tag part', () => {
    const names = suggestKnownOllamaModels('qwen3:').map((m) => m.name)
    expect(names[0]).toBe('qwen3')
    expect(names).toContain('qwen3-coder')
  })

  it('tolerates missing punctuation', () => {
    expect(suggestKnownOllamaModels('llama32').map((m) => m.name)).toContain('llama3.2')
    expect(suggestKnownOllamaModels('gptoss').map((m) => m.name)).toContain('gpt-oss')
  })

  it('finds models by what they do', () => {
    expect(suggestKnownOllamaModels('embeddings').map((m) => m.name)).toContain('nomic-embed-text')
  })
})
