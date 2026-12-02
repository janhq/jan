/* eslint-disable @typescript-eslint/no-explicit-any */
import { useVirtualizer } from '@tanstack/react-virtual'
import { createFileRoute, useNavigate } from '@tanstack/react-router'
import { route } from '@/constants/routes'
import { useModelSources } from '@/hooks/useModelSources'
import { cn, sanitizeModelId } from '@/lib/utils'
import { HubModelCard } from '@/containers/HubModelCard'
import { hubModelBytes } from '@/lib/hubModel'
import { HubWebSearch } from '@/containers/HubWebSearch'
import {
  CAPABILITIES,
  USE_CASES,
  deriveModelTags,
  isModelTagFilter,
  matchesTags,
  type Capability,
  type ModelTagFilter,
  type UseCase,
} from '@/lib/modelTags'
import { assessModel, type DeviceFit } from '@/lib/deviceProfile'
import { useHardware } from '@/hooks/useHardware'
import { useDeviceProfile, useMeasuredProfile } from '@/hooks/useDeviceProfile'
import { isSpecSidecar } from '@/lib/specDraft'
import {
  useState,
  useMemo,
  useEffect,
  ChangeEvent,
  useCallback,
  useRef,
  useTransition,
} from 'react'
import { useModelProvider } from '@/hooks/useModelProvider'
import { IconSearch } from '@tabler/icons-react'
import { Switch } from '@/components/ui/switch'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useServiceHub } from '@/hooks/useServiceHub'
import type { CatalogModel } from '@/services/models/types'
import HeaderPage from '@/containers/HeaderPage'
import { ChevronsUpDown, Loader } from 'lucide-react'
import { useTranslation } from '@/i18n/react-i18next-compat'
import Fuse from 'fuse.js'
import {
  cleanHubSearchQuery,
  prioritizeExactModelMatches,
} from './-searchRanking'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { useShallow } from 'zustand/shallow'
import { Button } from '@/components/ui/button'

type SearchParams = {
  repo: string
  /** Preselects a task or strength filter, e.g. `vision` or `coding`. */
  tag?: string
}

export const Route = createFileRoute(route.hub.index as any)({
  component: HubContent,
  validateSearch: (search: Record<string, unknown>): SearchParams => ({
    repo: search.repo as SearchParams['repo'],
    tag: isModelTagFilter(search.tag) ? search.tag : undefined,
  }),
})

function HubContent() {
  const [isPending, startTransition] = useTransition()
  const parentRef = useRef<HTMLDivElement>(null)
  // Filters change the list in place; start the new list at its top instead
  // of remounting every card behind a skeleton.
  const scrollToTop = useCallback(() => parentRef.current?.scrollTo({ top: 0 }), [])
  const huggingfaceToken = useGeneralSetting((state) => state.huggingfaceToken)
  const serviceHub = useServiceHub()

  const { t } = useTranslation()

  const sortOptions = [
    { value: 'newest', name: t('hub:sortNewest') },
    { value: 'most-downloaded', name: t('hub:sortMostDownloaded') },
    ...(IS_MACOS
      ? [
          { value: 'mlx', name: 'MLX' },
          { value: 'gguf', name: 'GGUF' },
        ]
      : []),
  ]
  const searchOptions = useMemo(
    () => ({
      includeScore: true,
      // Tighter than the 0.6 default so a precise query (e.g. a full HF
      // namespace) stops surfacing loosely-related catalog models.
      threshold: 0.3,
      // Repo ids are long; without this Fuse penalizes matches far from the
      // string start and misses substrings.
      ignoreLocation: true,
      keys: ['model_name', 'developer', 'quants.model_id'],
    }),
    []
  )

  const { sources, ensureSources, loading } = useModelSources(
    useShallow((state) => ({
      sources: state.sources,
      ensureSources: state.ensureSources,
      loading: state.loading,
    }))
  )

  const [searchValue, setSearchValue] = useState('')
  const [sortSelected, setSortSelected] = useState('newest')
  const [expandedModels, setExpandedModels] = useState<Record<string, boolean>>(
    {}
  )
  const [isSearching, setIsSearching] = useState(false)
  const [showOnlyDownloaded, setShowOnlyDownloaded] = useState(false)
  const [fitFilter, setFitFilter] = useState<'all' | 'smooth' | 'runnable'>(
    'all'
  )
  const initialTag = Route.useSearch().tag as ModelTagFilter | undefined
  const [useCaseFilter, setUseCaseFilter] = useState<UseCase | 'all'>(() =>
    initialTag && (USE_CASES as readonly string[]).includes(initialTag)
      ? (initialTag as UseCase)
      : 'all'
  )
  const [capabilityFilter, setCapabilityFilter] = useState<Capability[]>(() =>
    initialTag && (CAPABILITIES as readonly string[]).includes(initialTag)
      ? [initialTag as Capability]
      : []
  )
  const applyTag = useCallback((tag: ModelTagFilter) => {
    scrollToTop()
    if ((USE_CASES as readonly string[]).includes(tag)) {
      setUseCaseFilter(tag as UseCase)
    } else {
      setCapabilityFilter((prev) =>
        prev.includes(tag as Capability) ? prev : [...prev, tag as Capability]
      )
    }
  }, [scrollToTop])
  const hardwareData = useHardware((s) => s.hardwareData)
  const measuredProfile = useMeasuredProfile()
  const catalogRepoIds = useMemo(
    () => new Set(sources.map((m) => m.model_name)),
    [sources]
  )
  const ensureBenchmark = useDeviceProfile((s) => s.ensureBenchmark)
  useEffect(() => {
    ensureBenchmark()
  }, [ensureBenchmark])
  const [huggingFaceRepo, setHuggingFaceRepo] = useState<CatalogModel | null>(
    null
  )
  const [isInitialLoad, setIsInitialLoad] = useState(true)
  const addModelSourceTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(
    null
  )

  const toggleModelExpansion = useCallback((modelId: string) => {
    setExpandedModels((prev) => ({
      ...prev,
      [modelId]: !prev[modelId],
    }))
  }, [])

  // Sorting functionality
  const sortedModels = useMemo(() => {
    let sorted = [...sources]

    // Apply MLX/GGUF filter first (only on Mac)
    if (sortSelected === 'mlx') {
      sorted = sorted.filter((m) => m.is_mlx)
    } else if (sortSelected === 'gguf') {
      sorted = sorted.filter((m) => !m.is_mlx)
    }

    // Apply sorting
    if (sortSelected === 'most-downloaded') {
      return sorted.sort((a, b) => (b.downloads || 0) - (a.downloads || 0))
    }
    return sorted.sort(
      (a, b) =>
        new Date(b.created_at || 0).getTime() -
        new Date(a.created_at || 0).getTime()
    )
  }, [sortSelected, sources])

  // Filtered models (debounced search)
  const [debouncedSearchValue, setDebouncedSearchValue] = useState(searchValue)

  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSearchValue(searchValue)
    }, 300)
    return () => clearTimeout(handler)
  }, [searchValue])

  // Split once per catalog load, so each model keeps one object identity across
  // searches and filters and its memoized card does not re-render.
  const catalogModels = useMemo<CatalogModel[]>(
    () =>
      sortedModels.map((model) => ({
        ...model,
        quants: model.quants?.filter((q) => !isSpecSidecar(q)),
        specQuants: model.quants?.filter((q) => isSpecSidecar(q)),
      })),
    [sortedModels]
  )
  const catalogFuse = useMemo(
    () => new Fuse(catalogModels, searchOptions),
    [catalogModels, searchOptions]
  )

  const filteredModels = useMemo(() => {
    // Speculative draft companions (mtp/eagle3/dflash/dspark) are draft models,
    // not standalone variants — move them out of `quants` (so they don't show
    // as downloadable) into `specQuants`, where DownloadButton resolves them
    // against the chosen quant.
    let filtered: CatalogModel[] = catalogModels
    // Apply search filter
    if (debouncedSearchValue.length) {
      // Remove domain from search value (e.g., "huggingface.co/author/model" -> "author/model")
      const cleanedSearchValue = cleanHubSearchQuery(debouncedSearchValue)
      // Fuse scores fuzzy relevance; re-rank so an exact HF id/name is first
      // (see #8447 — precise queries were not always top of list).
      filtered = prioritizeExactModelMatches(
        catalogFuse.search(cleanedSearchValue).map((result) => result.item),
        cleanedSearchValue
      )
    }
    // Apply downloaded filter
    if (showOnlyDownloaded) {
      filtered = filtered
        ?.map((model) => ({
          ...model,
          quants: model.quants?.filter((variant) => {
            // Check both direct match and with developer prefix (like DownloadButton does)
            const isLlamaCppDownloaded = useModelProvider
              .getState()
              .getProviderByName('llamacpp')
              ?.models.some(
                (m: { id: string }) =>
                  m.id === variant.model_id ||
                  m.id === `${model.developer}/${sanitizeModelId(variant.model_id)}`
              )

            const isMlxDownloaded = useModelProvider
              .getState()
              .getProviderByName('mlx')
              ?.models.some(
                (m: { id: string }) =>
                  m.id === variant.model_id ||
                  m.id === `${model.developer}/${sanitizeModelId(variant.model_id)}`
              )

            return isLlamaCppDownloaded || isMlxDownloaded
          }),
        }))
        .filter((model) => (model.quants?.length ?? 0) > 0)
    }
    // Task / strength filters.
    if (useCaseFilter !== 'all' || capabilityFilter.length > 0) {
      filtered = filtered.filter((model) =>
        matchesTags(deriveModelTags(model), useCaseFilter, capabilityFilter)
      )
    }
    // Device-fit filter: judged on the same default quant the card shows.
    if (fitFilter !== 'all') {
      const allowed: DeviceFit[] =
        fitFilter === 'smooth' ? ['smooth'] : ['smooth', 'ok']
      filtered = filtered.filter((model) => {
        const { fit } = assessModel(
          hubModelBytes(model),
          hardwareData,
          measuredProfile
        )
        return allowed.includes(fit)
      })
    }
    // Add HuggingFace repo at the beginning if available
    if (huggingFaceRepo) {
      filtered = [huggingFaceRepo, ...filtered]
    }
    return filtered
  }, [
    catalogModels,
    catalogFuse,
    debouncedSearchValue,
    showOnlyDownloaded,
    huggingFaceRepo,
    fitFilter,
    useCaseFilter,
    capabilityFilter,
    hardwareData,
    measuredProfile,
  ])

  // Dynamic estimate size based on model state
  const estimateSize = useCallback(
    (index: number) => {
      const model = filteredModels[index]
      if (!model) return 100
      // Base height + variants height if expanded
      const baseHeight = 95
      const variantHeight = 36
      const expanded = expandedModels[model.model_name]
      return expanded && (model.quants?.length ?? 0) > 1
        ? baseHeight + (model.quants?.length ?? 0) * variantHeight
        : baseHeight
    },
    [expandedModels, filteredModels]
  )

  // The virtualizer - only enable when we have models
  const rowVirtualizer = useVirtualizer(
    filteredModels.length > 0
      ? {
          count: filteredModels.length,
          getScrollElement: () => parentRef.current,
          estimateSize,
          overscan: 8,
          measureElement: (el: HTMLElement) => el.getBoundingClientRect().height,
        }
      : { count: 0, getScrollElement: () => null, estimateSize: () => 0 }
  )

  useEffect(() => {
    // Use startTransition to keep UI responsive during data fetch
    startTransition(() => {
      void ensureSources()
    })
  }, [ensureSources])

  // Reset initial load state after data loads or on filter change
  useEffect(() => {
    if (!isInitialLoad) return

    // Hide skeleton after a short delay to show loading state
    const timer = setTimeout(() => setIsInitialLoad(false), 150)
    return () => clearTimeout(timer)
  }, [isInitialLoad, filteredModels.length])

  const fetchHuggingFaceModel = async (searchValue: string) => {
    if (
      !searchValue.length ||
      (!searchValue.includes('/') && !searchValue.startsWith('http'))
    ) {
      return
    }

    setIsSearching(true)
    if (addModelSourceTimeoutRef.current) {
      clearTimeout(addModelSourceTimeoutRef.current)
    }

    addModelSourceTimeoutRef.current = setTimeout(async () => {
      try {
        const repoInfo = await serviceHub
          .models()
          .fetchHuggingFaceRepo(searchValue, huggingfaceToken)
        if (repoInfo) {
          const catalogModel = serviceHub
            .models()
            .convertHfRepoToCatalogModel(repoInfo)
          if (
            !sources.some(
              (s) =>
                catalogModel.model_name.trim().split('/').pop() ===
                  s.model_name.trim() &&
                catalogModel.developer?.trim() === s.developer?.trim()
            )
          ) {
            setHuggingFaceRepo(catalogModel)
          }
        }
      } catch (error) {
        console.error('Error fetching repository info:', error)
      } finally {
        setIsSearching(false)
      }
    }, 500)
  }

  const handleSearchChange = (e: ChangeEvent<HTMLInputElement>) => {
    setIsSearching(false)
    setSearchValue(e.target.value)
    setHuggingFaceRepo(null) // Clear previous repo info

    if (!showOnlyDownloaded) {
      fetchHuggingFaceModel(e.target.value)
    }
  }

  const navigate = useNavigate()

  const handleUseModel = useCallback(
    (modelId: string) => {
      navigate({
        to: route.home,
        params: {},
        search: {
          threadModel: {
            id: modelId,
            provider: 'llamacpp',
          },
        },
      })
    },
    [navigate]
  )

  const renderFilter = () => {
    return (
      <>
        {/* Sort dropdown - always visible */}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm">
              {
                sortOptions.find((option) => option.value === sortSelected)
                  ?.name
              }
              <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground ml-2" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="bottom" align="end">
            {sortOptions.map((option) => (
              <DropdownMenuItem
                className={cn(
                  'cursor-pointer my-0.5',
                  sortSelected === option.value && 'bg-secondary'
                )}
                key={option.value}
                onClick={() => {
                  scrollToTop()
                  setSortSelected(option.value)
                }}
              >
                {option.name}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" data-testid="hub-usecase-filter">
              {useCaseFilter === 'all'
                ? t('jane:tags.useCaseLabel')
                : t(`jane:tags.useCaseShort.${useCaseFilter}`)}
              <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground ml-2" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="bottom" align="end">
            {(['all', ...USE_CASES] as const).map((value) => (
              <DropdownMenuItem
                key={value}
                className={cn(
                  'cursor-pointer my-0.5 flex flex-col items-start gap-0',
                  useCaseFilter === value && 'bg-secondary'
                )}
                onClick={() => {
                  scrollToTop()
                  setUseCaseFilter(value)
                }}
              >
                <span>
                  {value === 'all'
                    ? t('jane:tags.useCaseAll')
                    : t(`jane:tags.useCaseShort.${value}`)}
                </span>
                {value !== 'all' && (
                  <span className="text-xs text-muted-foreground">
                    {t(`jane:tags.useCase.${value}`)}
                  </span>
                )}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" data-testid="hub-capability-filter">
              {capabilityFilter.length === 0
                ? t('jane:tags.capabilityLabel')
                : capabilityFilter
                    .map((c) => t(`jane:tags.capability.${c}`))
                    .join(', ')}
              <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground ml-2" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="bottom" align="end">
            {CAPABILITIES.map((cap) => (
              <DropdownMenuCheckboxItem
                key={cap}
                className="cursor-pointer"
                checked={capabilityFilter.includes(cap)}
                onSelect={(e) => e.preventDefault()}
                onCheckedChange={(checked) => {
                  scrollToTop()
                  setCapabilityFilter((prev) =>
                    checked ? [...prev, cap] : prev.filter((c) => c !== cap)
                  )
                }}
              >
                {t(`jane:tags.capability.${cap}`)}
              </DropdownMenuCheckboxItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" data-testid="hub-fit-filter">
              {fitFilter === 'all'
                ? t('jane:fit.filterLabel')
                : fitFilter === 'smooth'
                  ? t('jane:fit.filterSmooth')
                  : t('jane:fit.filterRunnable')}
              <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground ml-2" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent side="bottom" align="end">
            {(
              [
                ['all', 'jane:fit.filterAll'],
                ['smooth', 'jane:fit.filterSmooth'],
                ['runnable', 'jane:fit.filterRunnable'],
              ] as const
            ).map(([value, label]) => (
              <DropdownMenuItem
                key={value}
                className={cn(
                  'cursor-pointer my-0.5',
                  fitFilter === value && 'bg-secondary'
                )}
                onClick={() => {
                  scrollToTop()
                  setFitFilter(value)
                }}
              >
                {t(label)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <div className="flex items-center gap-2">
          <Switch
            checked={showOnlyDownloaded}
            onCheckedChange={(checked) => {
              scrollToTop()
              setShowOnlyDownloaded(checked)
              if (checked) {
                setHuggingFaceRepo(null)
              } else {
                // Re-trigger HuggingFace search when switching back to "All models"
                fetchHuggingFaceModel(searchValue)
              }
            }}
          />
          <span className="text-xs text-foreground font-medium whitespace-nowrap">
            {t('hub:downloaded')}
          </span>
        </div>
      </>
    )
  }

  return (
    <div className="flex flex-col h-svh w-full">
      <div className="flex flex-col h-full w-full ">
        <HeaderPage>
          <div className={cn("pr-3 py-3  h-10 w-full flex items-center justify-between relative z-20", !IS_MACOS && "pr-30")}>
            <div className="flex items-center gap-2 w-full">
              {isSearching ? (
                <Loader className="shrink-0 size-4 animate-spin text-muted-foreground" />
              ) : (
                <IconSearch
                  className="shrink-0 text-muted-foreground"
                  size={14}
                />
              )}
              <input
                placeholder={t('hub:searchPlaceholder')}
                value={searchValue}
                onChange={handleSearchChange}
                className="w-full focus:outline-none"
              />
            </div>
            <div className="sm:flex items-center gap-2 shrink-0 hidden">
              {renderFilter()}
            </div>
          </div>
        </HeaderPage>
        <div ref={parentRef} className="p-4 w-full h-[calc(100%-60px)] overflow-y-auto! first-step-setup-local-provider">
          <div className="flex flex-col h-full justify-between gap-4 gap-y-3 w-full md:w-4/5 xl:w-4/6 mx-auto">
            {/* Show skeleton immediately on navigation, then show actual content when loaded */}
            {(isInitialLoad || (loading && !filteredModels.length)) ? (
              // Skeleton loading state for better perceived performance
              <div className="flex flex-col gap-3 animate-pulse">
                {[...Array(5)].map((_, i) => (
                  <div
                    key={i}
                    className="bg-card border border-border rounded-lg p-4"
                  >
                    <div className="flex items-center justify-between gap-x-2">
                      <div className="h-5 bg-muted rounded w-1/3" />
                      <div className="flex items-center gap-3">
                        <div className="h-4 bg-muted rounded w-20" />
                        <div className="h-8 w-8 bg-muted rounded" />
                      </div>
                    </div>
                    <div className="mt-3 h-4 bg-muted rounded w-full" />
                    <div className="mt-2 h-4 bg-muted rounded w-2/3" />
                    <div className="flex items-center gap-4 mt-3">
                      <div className="h-4 bg-muted rounded w-16" />
                      <div className="h-4 bg-muted rounded w-16" />
                    </div>
                  </div>
                ))}
              </div>
            ) : filteredModels.length === 0 ? (
              <div className="flex flex-col gap-6">
                <div className="text-center text-muted-foreground">
                  {t('hub:noModels')}
                </div>
                <HubWebSearch query={debouncedSearchValue} />
              </div>
            ) : (
              <div
                className={cn(
                  'flex flex-col pb-2 mb-2 transition-opacity duration-200',
                  isPending ? 'opacity-70' : 'opacity-100'
                )}
              >
                <div className="flex items-center gap-2 justify-end sm:hidden">
                  {renderFilter()}
                </div>
                <div
                  style={{
                    height: `${rowVirtualizer.getTotalSize()}px`,
                    width: '100%',
                    position: 'relative',
                  }}
                >
                  {rowVirtualizer.getVirtualItems().map((virtualItem) => (
                    <div
                      key={virtualItem.key}
                      data-index={virtualItem.index}
                      ref={rowVirtualizer.measureElement}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${virtualItem.start}px)`,
                        paddingBottom: 8,
                      }}
                    >
                      <HubModelCard
                        model={filteredModels[virtualItem.index]}
                        expanded={!!expandedModels[filteredModels[virtualItem.index].model_name]}
                        onToggle={toggleModelExpansion}
                        onTag={applyTag}
                        onUseModel={handleUseModel}
                      />
                    </div>
                  ))}
                </div>
                <HubWebSearch
                  className="mt-4"
                  query={debouncedSearchValue}
                  exclude={catalogRepoIds}
                />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  )
}
