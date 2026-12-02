import { describe, it, expect } from 'vitest'
import type { CatalogModel } from '@/services/models/types'
import { deriveModelTags, isModelTagFilter, matchesTags, parseParams } from '../modelTags'

const m = (o: Partial<CatalogModel>): CatalogModel => ({
  model_name: 'x',
  description: '',
  downloads: 0,
  ...o,
})

describe('parseParams', () => {
  it('reads dense, MoE and effective sizes from names', () => {
    expect(parseParams('Qwen3-4B-GGUF')).toEqual({ total: 4 })
    expect(parseParams('Qwen3-30B-A3B-Instruct-2507-4bit')).toEqual({ total: 30, active: 3 })
    expect(parseParams('gemma-4-E4B-it-qat')).toEqual({ total: 4 })
    expect(parseParams('Llama-3.2-3B-Instruct-4bit')).toEqual({ total: 3 })
    expect(parseParams('Mixtral-8x7B-v0.1')).toEqual({ total: 56 })
    expect(parseParams('some-model')).toBeNull()
  })
})

describe('deriveModelTags', () => {
  it('tags a vision model from its pipeline and projector', () => {
    const t = deriveModelTags(
      m({ model_name: 'Qwen3.5-9B-GGUF', pipeline_tag: 'image-text-to-text', num_mmproj: 1, tools: true })
    )
    expect(t.useCases).toEqual(['chat', 'vision'])
    expect(t.capabilities).toContain('tools')
  })

  it('tags coders, reasoning and MoE', () => {
    const t = deriveModelTags(
      m({
        model_name: 'Qwen3-Coder-30B-A3B-Instruct-GGUF',
        description: 'A thinking model for coding with 256K context',
      })
    )
    expect(t.capabilities).toEqual(expect.arrayContaining(['coding', 'reasoning', 'moe', 'long-context', 'small']))
  })

  it('treats embedding models as non-chat', () => {
    const t = deriveModelTags(m({ model_name: 'nomic-embed-text-v1.5-GGUF' }))
    expect(t.useCases).toEqual(['embedding'])
  })

  it('recognises text-to-image models', () => {
    const t = deriveModelTags(m({ model_name: 'FLUX.2-klein-4B', pipeline_tag: 'text-to-image' }))
    expect(t.useCases).toEqual(['image-gen'])
  })

  it('flags uncensored fine-tunes', () => {
    expect(deriveModelTags(m({ model_name: 'Qwen3.8-27B-Uncensored-GGUF' })).capabilities).toContain('uncensored')
  })

  it('does not call a 27B dense model small', () => {
    expect(deriveModelTags(m({ model_name: 'gemma-3-27b-it' })).capabilities).not.toContain('small')
  })
})

describe('filters', () => {
  const tags = deriveModelTags(m({ model_name: 'Coder-7B', pipeline_tag: 'image-text-to-text', tools: true }))
  it('matches a task and every required strength', () => {
    expect(matchesTags(tags, 'vision', ['coding'])).toBe(true)
    expect(matchesTags(tags, 'embedding', [])).toBe(false)
    expect(matchesTags(tags, 'all', ['coding', 'math'])).toBe(false)
  })
  it('validates URL tag values', () => {
    expect(isModelTagFilter('vision')).toBe(true)
    expect(isModelTagFilter('coding')).toBe(true)
    expect(isModelTagFilter('nope')).toBe(false)
  })
})
