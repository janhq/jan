import { fetch as fetchTauri } from '@tauri-apps/plugin-http'
import { parseFileSize } from '@/lib/modelCompatibility'

/**
 * Suggestions for the "pull from the Ollama library" box. ollama.com has no
 * search API, so live results come from its search and tags pages; a built-in
 * list answers instantly and offline, and covers a page whose markup changed.
 */

export interface OllamaLibraryModel {
  name: string
  description?: string
  /** Parameter sizes offered as tags, e.g. ["4b", "8b"]. */
  sizes: string[]
  capabilities: string[]
  pulls?: number
}

export interface OllamaLibraryTag {
  /** Full pull name, e.g. "qwen3:4b-q8_0". */
  name: string
  sizeBytes: number | null
}

const KNOWN: OllamaLibraryModel[] = [
  { name: 'qwen3', sizes: ['0.6b', '1.7b', '4b', '8b', '14b', '30b', '32b'], capabilities: ['tools', 'thinking'], description: 'Qwen3 dense and MoE models, strong all-rounders with tool use and thinking.' },
  { name: 'qwen3-coder', sizes: ['30b'], capabilities: ['tools'], description: 'Qwen3 tuned for coding and agentic coding tasks.' },
  { name: 'qwen3-vl', sizes: ['2b', '4b', '8b', '30b', '32b'], capabilities: ['vision', 'tools', 'thinking'], description: 'Qwen3 vision-language models: images, screenshots and documents.' },
  { name: 'qwen3-embedding', sizes: ['0.6b', '4b', '8b'], capabilities: ['embedding'], description: 'Qwen3 text embeddings for search and RAG.' },
  { name: 'qwen2.5', sizes: ['0.5b', '1.5b', '3b', '7b', '14b', '32b', '72b'], capabilities: ['tools'], description: 'Qwen2.5 general models, multilingual.' },
  { name: 'qwen2.5-coder', sizes: ['0.5b', '1.5b', '3b', '7b', '14b', '32b'], capabilities: ['tools'], description: 'Qwen2.5 code models.' },
  { name: 'qwq', sizes: ['32b'], capabilities: ['tools'], description: 'Qwen reasoning model.' },
  { name: 'gemma3', sizes: ['270m', '1b', '4b', '12b', '27b'], capabilities: ['vision'], description: 'Google Gemma 3, runs well on a single GPU; 4B and up see images.' },
  { name: 'gemma3n', sizes: ['e2b', 'e4b'], capabilities: [], description: 'Gemma 3n, built for phones and laptops.' },
  { name: 'llama3.2', sizes: ['1b', '3b'], capabilities: ['tools'], description: 'Meta Llama 3.2 small models.' },
  { name: 'llama3.2-vision', sizes: ['11b', '90b'], capabilities: ['vision'], description: 'Llama 3.2 with image understanding.' },
  { name: 'llama3.1', sizes: ['8b', '70b', '405b'], capabilities: ['tools'], description: 'Meta Llama 3.1.' },
  { name: 'llama3.3', sizes: ['70b'], capabilities: ['tools'], description: 'Meta Llama 3.3 70B.' },
  { name: 'gpt-oss', sizes: ['20b', '120b'], capabilities: ['tools', 'thinking'], description: 'OpenAI open-weight reasoning models.' },
  { name: 'deepseek-r1', sizes: ['1.5b', '7b', '8b', '14b', '32b', '70b', '671b'], capabilities: ['tools', 'thinking'], description: 'DeepSeek reasoning models and distills.' },
  { name: 'phi4', sizes: ['14b'], capabilities: [], description: 'Microsoft Phi-4.' },
  { name: 'phi4-mini', sizes: ['3.8b'], capabilities: ['tools'], description: 'Microsoft Phi-4 mini, small and fast.' },
  { name: 'phi4-reasoning', sizes: ['14b'], capabilities: [], description: 'Phi-4 tuned for reasoning.' },
  { name: 'mistral', sizes: ['7b'], capabilities: ['tools'], description: 'Mistral 7B.' },
  { name: 'mistral-small3.2', sizes: ['24b'], capabilities: ['vision', 'tools'], description: 'Mistral Small 3.2.' },
  { name: 'mistral-nemo', sizes: ['12b'], capabilities: ['tools'], description: 'Mistral NeMo 12B, 128K context.' },
  { name: 'devstral', sizes: ['24b'], capabilities: ['tools'], description: 'Mistral model for coding agents.' },
  { name: 'magistral', sizes: ['24b'], capabilities: ['tools', 'thinking'], description: 'Mistral reasoning model.' },
  { name: 'granite3.3', sizes: ['2b', '8b'], capabilities: ['tools'], description: 'IBM Granite 3.3.' },
  { name: 'granite4', sizes: ['350m', '1b', '3b'], capabilities: ['tools'], description: 'IBM Granite 4.' },
  { name: 'smollm2', sizes: ['135m', '360m', '1.7b'], capabilities: ['tools'], description: 'Tiny models for low-end machines.' },
  { name: 'llava', sizes: ['7b', '13b', '34b'], capabilities: ['vision'], description: 'LLaVA vision model.' },
  { name: 'minicpm-v', sizes: ['8b'], capabilities: ['vision'], description: 'MiniCPM-V vision model.' },
  { name: 'codellama', sizes: ['7b', '13b', '34b', '70b'], capabilities: [], description: 'Meta Code Llama.' },
  { name: 'starcoder2', sizes: ['3b', '7b', '15b'], capabilities: [], description: 'StarCoder2 code completion.' },
  { name: 'tinyllama', sizes: ['1.1b'], capabilities: [], description: 'TinyLlama 1.1B.' },
  { name: 'nomic-embed-text', sizes: [], capabilities: ['embedding'], description: 'Text embeddings, small and fast.' },
  { name: 'mxbai-embed-large', sizes: ['335m'], capabilities: ['embedding'], description: 'Large text embeddings.' },
  { name: 'bge-m3', sizes: ['567m'], capabilities: ['embedding'], description: 'Multilingual embeddings.' },
]

/** Matches the built-in list by name, best first: prefix, then substring. */
export function suggestKnownOllamaModels(query: string, limit = 8): OllamaLibraryModel[] {
  const q = query.trim().toLowerCase().split(':')[0].replace(/\s+/g, '')
  if (!q) return []
  const loose = (s: string) => s.replace(/[-_.\s]/g, '')
  const scored = KNOWN.map((m) => {
    const n = m.name.toLowerCase()
    const score = n.startsWith(q)
      ? 0
      : n.includes(q)
        ? 1
        : loose(n).includes(loose(q))
          ? 2
          : (m.description ?? '').toLowerCase().includes(q)
            ? 3
            : -1
    return { m, score }
  })
  return scored
    .filter((s) => s.score >= 0)
    .sort((a, b) => a.score - b.score || a.m.name.length - b.m.name.length)
    .slice(0, limit)
    .map((s) => s.m)
}

const decode = (s: string) =>
  s
    .replace(/&amp;/g, '&')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim()

const SIZE_RE = /^(?:\d+(?:\.\d+)?[kmbt]|e\d+b|\d+x\d+(?:\.\d+)?b)$/i
const CAPABILITIES = new Set(['vision', 'tools', 'thinking', 'embedding', 'audio', 'cloud'])

/** Results of an ollama.com/search page. */
export function parseOllamaSearch(html: string): OllamaLibraryModel[] {
  const out: OllamaLibraryModel[] = []
  const seen = new Set<string>()
  const chunks = html.split('href="/library/').slice(1)
  for (const chunk of chunks) {
    const name = chunk.slice(0, chunk.indexOf('"'))
    if (!name || name.includes(':') || name.includes('/') || seen.has(name)) continue
    seen.add(name)
    const end = chunk.indexOf('</a>')
    const body = end === -1 ? chunk : chunk.slice(0, end)
    const description = body.match(/<p[^>]*>([\s\S]*?)<\/p>/)?.[1]
    // Size and capability chips are styled spans; counts like "8M" pulls are bare.
    const spans = [...body.matchAll(/<span\s[^>]*class="[^"]*"[^>]*>([^<]{1,24})<\/span>/g)].map((m) =>
      decode(m[1])
    )
    const pulls = body.match(/title="([\d,]+) downloads"/)?.[1]
    out.push({
      name,
      description: description ? decode(description.replace(/<[^>]+>/g, '')) : undefined,
      sizes: [...new Set(spans.filter((s) => SIZE_RE.test(s)).map((s) => s.toLowerCase()))],
      capabilities: [...new Set(spans.map((s) => s.toLowerCase()).filter((s) => CAPABILITIES.has(s)))],
      pulls: pulls ? Number(pulls.replace(/,/g, '')) : undefined,
    })
  }
  return out
}

/** Tags of one model from its ollama.com/library/<name>/tags page. */
export function parseOllamaTags(html: string, model: string): OllamaLibraryTag[] {
  const out: OllamaLibraryTag[] = []
  const seen = new Set<string>()
  const prefix = `href="/library/${model}:`
  let i = html.indexOf(prefix)
  while (i !== -1) {
    const start = i + 'href="/library/'.length
    const name = html.slice(start, html.indexOf('"', start))
    const next = html.indexOf(prefix, start)
    if (!seen.has(name)) {
      seen.add(name)
      const window = html.slice(start, next === -1 ? start + 1500 : Math.min(next, start + 1500))
      const size = window.match(/•\s*([\d.]+\s*[KMGT]B)\s*•/)?.[1]
      out.push({ name, sizeBytes: size ? parseFileSize(size) : null })
    }
    i = next
  }
  return out
}

async function fetchText(url: string, signal?: AbortSignal): Promise<string> {
  const res = await fetchTauri(url, { signal, headers: { Accept: 'text/html' } })
  if (!res.ok) throw new Error(`ollama.com answered HTTP ${res.status}`)
  return res.text()
}

const searchCache = new Map<string, Promise<OllamaLibraryModel[]>>()
const tagsCache = new Map<string, Promise<OllamaLibraryTag[]>>()

function cached<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>) {
  let p = cache.get(key)
  if (!p) {
    p = load().catch((e) => {
      cache.delete(key)
      throw e
    })
    cache.set(key, p)
  }
  return p
}

export function searchOllamaLibrary(query: string, signal?: AbortSignal) {
  const q = query.trim().toLowerCase()
  return cached(searchCache, q, async () =>
    parseOllamaSearch(
      await fetchText(`https://ollama.com/search?${new URLSearchParams({ q })}`, signal)
    )
  )
}

export function fetchOllamaTags(model: string, signal?: AbortSignal) {
  const m = model.trim().toLowerCase()
  return cached(tagsCache, m, async () =>
    parseOllamaTags(
      await fetchText(`https://ollama.com/library/${encodeURIComponent(m)}/tags`, signal),
      m
    )
  )
}
