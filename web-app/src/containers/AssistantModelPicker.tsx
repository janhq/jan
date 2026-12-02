import { useMemo } from 'react'
import { Check, ChevronsUpDown } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { LOCAL_ENGINE_PROVIDERS } from '@/lib/assistantModel'
import { cn, getProviderLogo, getProviderTitle } from '@/lib/utils'

type PreferredModel = NonNullable<Assistant['preferred_model']>

interface ProviderGroup {
  provider: string
  title: string
  models: { id: string; name: string }[]
}

/** Chat-capable models of the given providers, grouped by provider. */
function groupModels(providers: ModelProvider[], local: boolean): ProviderGroup[] {
  return providers
    .filter((p) => LOCAL_ENGINE_PROVIDERS.includes(p.provider) === local)
    .filter((p) => local || p.active)
    .map((p) => ({
      provider: p.provider,
      title: getProviderTitle(p),
      models: p.models
        .filter((m) => !m.embedding)
        .map((m) => ({ id: m.id, name: m.displayName || m.name || m.id })),
    }))
    .filter((g) => g.models.length > 0)
    .sort(
      (a, b) =>
        LOCAL_ENGINE_PROVIDERS.indexOf(a.provider) - LOCAL_ENGINE_PROVIDERS.indexOf(b.provider)
    )
}

/**
 * The model an assistant prefers: a downloaded local model, a cloud model, or
 * none (keep whatever the composer has selected).
 */
export function AssistantModelPicker({
  value,
  onChange,
}: {
  value: PreferredModel | undefined
  onChange: (value: PreferredModel | undefined) => void
}) {
  const { t } = useTranslation()
  const providers = useModelProvider((s) => s.providers)
  const local = useMemo(() => groupModels(providers, true), [providers])
  const cloud = useMemo(() => groupModels(providers, false), [providers])

  const current = value
    ? [...local, ...cloud]
        .find((g) => g.provider === value.provider)
        ?.models.find((m) => m.id === value.id)
    : undefined
  const missing = Boolean(value && !current)

  const item = (group: ProviderGroup, m: { id: string; name: string }) => {
    const selected = value?.provider === group.provider && value.id === m.id
    return (
      <DropdownMenuItem
        key={`${group.provider}/${m.id}`}
        className={cn('cursor-pointer gap-2', selected && 'bg-secondary')}
        onClick={() => onChange({ provider: group.provider, id: m.id })}
      >
        <img src={getProviderLogo(group.provider)} alt="" className="size-4 shrink-0 rounded-sm" />
        <span className="min-w-0 flex-1 truncate" title={m.id}>
          {m.name}
        </span>
        {selected && <Check className="size-3.5 shrink-0" />}
      </DropdownMenuItem>
    )
  }

  return (
    <div className="space-y-1.5">
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="outline"
            className="w-full justify-between font-normal"
            data-testid="assistant-model-picker"
          >
            <span className="flex min-w-0 items-center gap-2">
              {value && current && (
                <img src={getProviderLogo(value.provider)} alt="" className="size-4 shrink-0 rounded-sm" />
              )}
              <span className={cn('truncate', !current && 'text-muted-foreground')}>
                {current ? current.name : t('assistants:modelAuto')}
              </span>
            </span>
            <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="start"
          className="max-h-80 w-(--radix-dropdown-menu-trigger-width) overflow-y-auto"
        >
          <DropdownMenuItem
            className={cn('cursor-pointer', !value && 'bg-secondary')}
            onClick={() => onChange(undefined)}
          >
            <span className="flex-1">{t('assistants:modelAuto')}</span>
            {!value && <Check className="size-3.5" />}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel className="text-xs text-muted-foreground">
            {t('assistants:localModels')}
          </DropdownMenuLabel>
          {local.length === 0 ? (
            <p className="px-2 py-1.5 text-xs text-muted-foreground">{t('assistants:noLocalModels')}</p>
          ) : (
            local.flatMap((g) => g.models.map((m) => item(g, m)))
          )}
          {cloud.length > 0 && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuLabel className="text-xs text-muted-foreground">
                {t('assistants:cloudModels')}
              </DropdownMenuLabel>
              {cloud.flatMap((g) => g.models.map((m) => item(g, m)))}
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      <p className="text-xs text-muted-foreground">
        {missing ? t('assistants:modelMissing', { model: value?.id }) : t('assistants:modelHint')}
      </p>
    </div>
  )
}
