import { useEffect, useMemo, useRef, useState } from 'react'
import { ChevronRight, Loader } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { DeviceFitBadge } from '@/containers/DeviceFitBadge'
import { useTranslation } from '@/i18n/react-i18next-compat'
import {
  fetchOllamaTags,
  searchOllamaLibrary,
  suggestKnownOllamaModels,
  type OllamaLibraryModel,
  type OllamaLibraryTag,
} from '@/lib/ollamaLibrary'
import { cn, formatBytes } from '@/lib/utils'

const compact = new Intl.NumberFormat(undefined, { notation: 'compact' })

type Option =
  | { kind: 'model'; model: OllamaLibraryModel }
  | { kind: 'tag'; tag: OllamaLibraryTag }

/**
 * The Ollama pull box with suggestions: model names as you type (built-in list
 * at once, ollama.com search when online), then that model's tags with their
 * download size once a name is followed by ":".
 */
export function OllamaModelCombobox({
  value,
  onChange,
  onSubmit,
  disabled,
  placeholder,
}: {
  value: string
  onChange: (value: string) => void
  onSubmit: (value: string) => void
  disabled?: boolean
  placeholder?: string
}) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(0)
  const [live, setLive] = useState<OllamaLibraryModel[]>([])
  const [tags, setTags] = useState<OllamaLibraryTag[] | null>(null)
  const [loading, setLoading] = useState(false)
  const listRef = useRef<HTMLUListElement>(null)

  const query = value.trim().toLowerCase()
  const colon = query.indexOf(':')
  const baseName = colon === -1 ? null : query.slice(0, colon)
  const tagFilter = colon === -1 ? '' : query.slice(colon + 1)

  // Names: search ollama.com shortly after typing stops.
  useEffect(() => {
    setLive([])
    if (baseName !== null || query.length < 2) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      setLoading(true)
      searchOllamaLibrary(query, controller.signal)
        .then((r) => !controller.signal.aborted && setLive(r))
        .catch(() => {})
        .finally(() => !controller.signal.aborted && setLoading(false))
    }, 250)
    return () => {
      clearTimeout(timer)
      controller.abort()
      setLoading(false)
    }
  }, [query, baseName])

  // Tags: once the name is settled ("qwen3:").
  useEffect(() => {
    setTags(null)
    if (!baseName) return
    const controller = new AbortController()
    setLoading(true)
    fetchOllamaTags(baseName, controller.signal)
      .then((r) => !controller.signal.aborted && setTags(r))
      .catch(() => !controller.signal.aborted && setTags([]))
      .finally(() => !controller.signal.aborted && setLoading(false))
    return () => controller.abort()
  }, [baseName])

  const options: Option[] = useMemo(() => {
    if (baseName !== null) {
      const known = suggestKnownOllamaModels(baseName, 1)[0]
      const fallback: OllamaLibraryTag[] =
        known && known.name === baseName
          ? known.sizes.map((s) => ({ name: `${baseName}:${s}`, sizeBytes: null }))
          : []
      const list = tags && tags.length ? tags : fallback
      return list
        .filter((tg) => tg.name.slice(baseName.length + 1).includes(tagFilter))
        .slice(0, 30)
        .map((tag) => ({ kind: 'tag' as const, tag }))
    }
    if (!query) return []
    const known = suggestKnownOllamaModels(query)
    // Live results first: they are current and ranked by ollama.com.
    const merged = [
      ...live.map((m) => {
        const k = known.find((x) => x.name === m.name)
        return k ? { ...k, ...m, sizes: m.sizes.length ? m.sizes : k.sizes } : m
      }),
      ...known.filter((m) => !live.some((l) => l.name === m.name)),
    ]
    return merged.slice(0, 10).map((model) => ({ kind: 'model' as const, model }))
  }, [baseName, tagFilter, tags, query, live])

  useEffect(() => setActive(0), [options.length, baseName])

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  }, [active])

  const choose = (opt: Option) => {
    if (opt.kind === 'model') {
      onChange(`${opt.model.name}:`)
      setOpen(true)
    } else {
      onChange(opt.tag.name)
      setOpen(false)
    }
  }

  const showPanel = open && !disabled && (options.length > 0 || loading || query.length > 0)

  return (
    <div className="relative flex-1">
      <Input
        value={value}
        disabled={disabled}
        placeholder={placeholder}
        className="font-mono pr-8"
        role="combobox"
        aria-expanded={showPanel}
        aria-autocomplete="list"
        data-testid="ollama-pull-input"
        onChange={(e) => {
          onChange(e.target.value)
          setOpen(true)
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && options.length) {
            e.preventDefault()
            setOpen(true)
            setActive((i) => (i + 1) % options.length)
          } else if (e.key === 'ArrowUp' && options.length) {
            e.preventDefault()
            setActive((i) => (i - 1 + options.length) % options.length)
          } else if (e.key === 'Escape') {
            setOpen(false)
          } else if (e.key === 'Tab' && showPanel && options[active]) {
            e.preventDefault()
            choose(options[active])
          } else if (e.key === 'Enter') {
            e.preventDefault()
            const opt = showPanel ? options[active] : undefined
            // Enter on a highlighted suggestion picks it; on an exact name it pulls.
            const exact = opt && (opt.kind === 'tag' ? opt.tag.name : opt.model.name) === query
            if (opt && !exact) choose(opt)
            else onSubmit(value)
          }
        }}
      />
      {loading && (
        <Loader className="absolute right-2.5 top-2.5 size-4 animate-spin text-muted-foreground" />
      )}
      {showPanel && (
        <div className="absolute left-0 right-0 top-full z-30 mt-1 overflow-hidden rounded-lg border border-border bg-popover shadow-lg">
          {baseName !== null && (
            <p className="border-b border-border/60 px-3 py-1.5 text-xs text-muted-foreground">
              {t('jane:runtimes.ollamaPickTag', { name: baseName })}
            </p>
          )}
          {options.length === 0 ? (
            <p className="px-3 py-2 text-sm text-muted-foreground">
              {loading ? t('jane:runtimes.ollamaSearching') : t('jane:runtimes.ollamaNoMatch')}
            </p>
          ) : (
            <ul ref={listRef} role="listbox" className="max-h-72 overflow-y-auto py-1">
              {options.map((opt, i) => (
                <li
                  key={opt.kind === 'model' ? opt.model.name : opt.tag.name}
                  data-index={i}
                  role="option"
                  aria-selected={i === active}
                  onMouseEnter={() => setActive(i)}
                  onMouseDown={(e) => {
                    e.preventDefault()
                    choose(opt)
                  }}
                  className={cn(
                    'flex cursor-pointer items-center gap-2 px-3 py-2 text-sm',
                    i === active && 'bg-secondary'
                  )}
                >
                  {opt.kind === 'model' ? (
                    <ModelOption model={opt.model} />
                  ) : (
                    <>
                      <span className="flex-1 truncate font-mono text-foreground">{opt.tag.name}</span>
                      {opt.tag.sizeBytes != null && (
                        <>
                          <span className="font-mono text-xs tabular-nums text-muted-foreground">
                            {formatBytes(opt.tag.sizeBytes)}
                          </span>
                          <DeviceFitBadge compact modelBytes={opt.tag.sizeBytes} />
                        </>
                      )}
                    </>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}

function ModelOption({ model }: { model: OllamaLibraryModel }) {
  return (
    <>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className="font-mono text-foreground">{model.name}</span>
          {model.capabilities
            .filter((c) => c !== 'cloud')
            .map((c) => (
              <span
                key={c}
                className="rounded bg-secondary px-1.5 py-px text-[10px] uppercase tracking-wider text-muted-foreground"
              >
                {c}
              </span>
            ))}
        </div>
        {model.description && (
          <p className="truncate text-xs text-muted-foreground">{model.description}</p>
        )}
      </div>
      <div className="hidden shrink-0 items-center gap-1 sm:flex">
        {model.sizes.slice(0, 4).map((s) => (
          <span key={s} className="font-mono text-[11px] text-muted-foreground">
            {s}
          </span>
        ))}
        {model.sizes.length > 4 && <span className="text-[11px] text-muted-foreground">…</span>}
      </div>
      {model.pulls != null && (
        <span className="hidden w-12 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground md:inline">
          {compact.format(model.pulls)}
        </span>
      )}
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground" />
    </>
  )
}
