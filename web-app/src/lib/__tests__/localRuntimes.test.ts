import { describe, it, expect, vi, beforeEach } from 'vitest'

const fetchTauri = vi.fn()
vi.mock('@tauri-apps/plugin-http', () => ({ fetch: (...a: unknown[]) => fetchTauri(...a) }))

import {
  downloadLmStudioModel,
  hfPullName,
  hostFromBaseUrl,
  isLocalRuntimeProvider,
  probeRuntime,
  pullOllamaModel,
  quantFromFileName,
} from '../localRuntimes'

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })

const ndjson = (lines: unknown[]) => {
  const text = lines.map((l) => JSON.stringify(l)).join('\n') + '\n'
  return new Response(text, { status: 200 })
}

beforeEach(() => {
  fetchTauri.mockReset()
})

describe('helpers', () => {
  it('derives the native host from an OpenAI base URL', () => {
    expect(hostFromBaseUrl('http://localhost:11434/v1', 'ollama')).toBe('http://localhost:11434')
    expect(hostFromBaseUrl('http://10.0.0.5:1234/v1/', 'lmstudio')).toBe('http://10.0.0.5:1234')
    expect(hostFromBaseUrl(undefined, 'lmstudio')).toBe('http://localhost:1234')
  })

  it('reads the quantization out of GGUF file names', () => {
    expect(quantFromFileName('Qwen3-8B-Q4_K_M.gguf')).toBe('Q4_K_M')
    expect(quantFromFileName('model.IQ4_XS.gguf')).toBe('IQ4_XS')
    expect(quantFromFileName('gemma-3-4b-it-q8_0.gguf')).toBe('Q8_0')
    expect(quantFromFileName('model-f16.gguf')).toBe('F16')
    expect(quantFromFileName('readme.gguf')).toBeNull()
  })

  it('names a Hugging Face quant the way each runtime expects', () => {
    expect(hfPullName('ollama', 'unsloth/Qwen3-8B-GGUF', 'Q4_K_M')).toEqual({
      model: 'hf.co/unsloth/Qwen3-8B-GGUF:Q4_K_M',
    })
    expect(hfPullName('lmstudio', 'unsloth/Qwen3-8B-GGUF', 'Q4_K_M')).toEqual({
      model: 'https://huggingface.co/unsloth/Qwen3-8B-GGUF',
      quantization: 'Q4_K_M',
    })
  })

  it('treats only the runtime providers as keyless runtimes', () => {
    expect(isLocalRuntimeProvider('ollama')).toBe(true)
    expect(isLocalRuntimeProvider('lmstudio')).toBe(true)
    expect(isLocalRuntimeProvider('openai')).toBe(false)
  })
})

describe('probeRuntime', () => {
  it('lists Ollama models with sizes and flags embedding models', async () => {
    fetchTauri.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('/api/tags')
          ? json({
              models: [
                {
                  name: 'qwen3:8b',
                  model: 'qwen3:8b',
                  size: 5_200_000_000,
                  details: { family: 'qwen3', parameter_size: '8.2B', quantization_level: 'Q4_K_M' },
                },
                { name: 'nomic-embed-text:latest', size: 274_000_000, details: { family: 'nomic-bert' } },
              ],
            })
          : json({ version: '0.12.0' })
      )
    )
    const probe = await probeRuntime('ollama')
    expect(probe.running).toBe(true)
    expect(probe.version).toBe('0.12.0')
    expect(probe.models[0]).toMatchObject({
      id: 'qwen3:8b',
      sizeBytes: 5_200_000_000,
      quantization: 'Q4_K_M',
      embedding: false,
    })
    expect(probe.models[1].embedding).toBe(true)
  })

  it('reads what each Ollama model can do from /api/show', async () => {
    fetchTauri.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith('/api/tags'))
        return Promise.resolve(
          json({ models: [{ name: 'llama3.2:1b', model: 'llama3.2:1b', size: 1, details: { family: 'llama' } }] })
        )
      if (url.endsWith('/api/show')) {
        expect(JSON.parse(String(init?.body)).model).toBe('llama3.2:1b')
        return Promise.resolve(
          json({ capabilities: ['completion', 'tools', 'thinking'], model_info: { 'llama.context_length': 131072 } })
        )
      }
      return Promise.resolve(json({ version: '0.12.3' }))
    })
    const probe = await probeRuntime('ollama', 'http://127.0.0.1:11999')
    expect(probe.models[0].capabilities).toEqual(['completion', 'tools', 'reasoning'])
  })

  it('gives LM Studio LLMs tools and keeps embeddings apart', async () => {
    fetchTauri.mockResolvedValue(
      json({
        models: [
          { type: 'llm', key: 'qwen3-4b', capabilities: { vision: false, trained_for_tool_use: true }, max_context_length: 32768 },
          { type: 'embedding', key: 'nomic' },
        ],
      })
    )
    const probe = await probeRuntime('lmstudio', 'http://127.0.0.1:12999')
    expect(probe.models[0].capabilities).toEqual(['completion', 'tools'])
    expect(probe.models[0].contextLength).toBe(32768)
    expect(probe.models[1].capabilities).toEqual(['embeddings'])
  })

  it('reads LM Studio v1 models and skips decision models', async () => {
    fetchTauri.mockResolvedValue(
      json({
        models: [
          { type: 'llm', key: 'qwen/qwen3-8b', display_name: 'Qwen3 8B', size_bytes: 5e9, loaded_instances: [{}] },
          { type: 'embedding', key: 'nomic', size_bytes: 2e8, loaded_instances: [] },
          { type: 'decision', key: 'router', size_bytes: 1e8 },
        ],
      })
    )
    const probe = await probeRuntime('lmstudio')
    expect(probe.models.map((m) => m.id)).toEqual(['qwen/qwen3-8b', 'nomic'])
    expect(probe.models[0]).toMatchObject({ loaded: true, displayName: 'Qwen3 8B' })
    expect(probe.models[1].embedding).toBe(true)
  })

  it('falls back to /v1/models on LM Studio without the v1 native API', async () => {
    fetchTauri.mockImplementation((url: string) =>
      Promise.resolve(
        url.endsWith('/api/v1/models') ? json({}, 404) : json({ data: [{ id: 'llama-3.2-3b' }] })
      )
    )
    const probe = await probeRuntime('lmstudio')
    expect(probe.running).toBe(true)
    expect(probe.models[0]).toMatchObject({ id: 'llama-3.2-3b', sizeBytes: null })
  })

  it('reports not running when nothing answers', async () => {
    fetchTauri.mockRejectedValue(new Error('connection refused'))
    const probe = await probeRuntime('ollama')
    expect(probe).toMatchObject({ running: false, models: [] })
    expect(probe.error).toMatch(/refused/)
  })
})

describe('pullOllamaModel', () => {
  it('sums per-layer progress across the stream', async () => {
    fetchTauri.mockResolvedValue(
      ndjson([
        { status: 'pulling manifest' },
        { status: 'pulling a', digest: 'a', total: 100, completed: 50 },
        { status: 'pulling b', digest: 'b', total: 300, completed: 0 },
        { status: 'pulling a', digest: 'a', total: 100, completed: 100 },
        { status: 'pulling b', digest: 'b', total: 300, completed: 300 },
        { status: 'success' },
      ])
    )
    const seen: [number, number][] = []
    await pullOllamaModel('qwen3:4b', (p) => seen.push([p.completedBytes, p.totalBytes]))
    expect(seen.at(-1)).toEqual([400, 400])
    expect(seen).toContainEqual([50, 400])
    const [, init] = fetchTauri.mock.calls[0]
    expect(JSON.parse(init.body)).toEqual({ model: 'qwen3:4b', stream: true })
  })

  it('surfaces an error line from Ollama', async () => {
    fetchTauri.mockResolvedValue(ndjson([{ error: 'pull model manifest: file does not exist' }]))
    await expect(pullOllamaModel('nope', () => {})).rejects.toThrow(/does not exist/)
  })
})

describe('downloadLmStudioModel', () => {
  it('returns at once when the model is already downloaded', async () => {
    fetchTauri.mockResolvedValue(json({ status: 'already_downloaded' }))
    const onProgress = vi.fn()
    await downloadLmStudioModel('qwen/qwen3-8b', undefined, onProgress)
    expect(onProgress).toHaveBeenCalledWith(expect.objectContaining({ status: 'already_downloaded' }))
  })

  it('polls the job until it completes', async () => {
    vi.useFakeTimers()
    fetchTauri
      .mockResolvedValueOnce(json({ job_id: 'job_1', status: 'downloading', total_size_bytes: 100 }))
      .mockResolvedValueOnce(json({ job_id: 'job_1', status: 'downloading', downloaded_bytes: 40, total_size_bytes: 100 }))
      .mockResolvedValueOnce(json({ job_id: 'job_1', status: 'completed', downloaded_bytes: 100, total_size_bytes: 100 }))
    const seen: number[] = []
    const done = downloadLmStudioModel('https://huggingface.co/x/y', 'Q4_K_M', (p) => seen.push(p.completedBytes))
    await vi.advanceTimersByTimeAsync(2500)
    await done
    vi.useRealTimers()
    expect(seen).toEqual([40, 100])
    expect(JSON.parse(fetchTauri.mock.calls[0][1].body)).toEqual({
      model: 'https://huggingface.co/x/y',
      quantization: 'Q4_K_M',
    })
    expect(fetchTauri.mock.calls[1][0]).toMatch(/\/api\/v1\/models\/download\/status\/job_1$/)
  })

  it('explains a 404 as an LM Studio that is too old', async () => {
    fetchTauri.mockResolvedValue(json({}, 404))
    await expect(downloadLmStudioModel('x', undefined, () => {})).rejects.toThrow(/0\.4/)
  })
})

describe('fetchOllamaArch', () => {
  it('maps Ollama model_info onto the GGUF architecture fields', async () => {
    const { fetchOllamaArch } = await import('../localRuntimes')
    fetchTauri.mockResolvedValue(
      json({
        model_info: {
          'general.architecture': 'qwen3',
          'qwen3.block_count': 36,
          'qwen3.attention.head_count': 32,
          'qwen3.attention.head_count_kv': 8,
          'qwen3.attention.key_length': 128,
          'qwen3.attention.value_length': 128,
          'qwen3.embedding_length': 2560,
          'qwen3.context_length': 40960,
        },
      })
    )
    const arch = await fetchOllamaArch('qwen3:4b')
    expect(arch).toMatchObject({ architecture: 'qwen3', blockCount: 36, headCountKv: 8, keyLength: 128 })
    expect(JSON.parse(fetchTauri.mock.calls[0][1].body)).toEqual({ model: 'qwen3:4b' })
  })

  it('returns null when Ollama is not reachable', async () => {
    const { fetchOllamaArch } = await import('../localRuntimes')
    fetchTauri.mockRejectedValue(new Error('refused'))
    expect(await fetchOllamaArch('x')).toBeNull()
  })
})
