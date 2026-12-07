import { useId, useState } from 'react'
import { toast } from 'sonner'
import { useThreadManagement } from '@/hooks/useThreadManagement'
import { useCoworkConfig } from '@/hooks/useCoworkConfig'
import { TEMPORARY_CHAT_ID } from '@/constants/chat'
import { useTranslation } from '@/i18n/react-i18next-compat'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'

function PermissionShield({ className = 'size-5' }: { className?: string }) {
  return (
    // Material Symbols Outlined: gpp_maybe, Google (Apache-2.0).
    <svg
      aria-hidden="true"
      viewBox="0 -960 960 960"
      fill="currentColor"
      className={className}
    >
      <path d="M504-344q10-10 10-24t-10-24q-10-10-24-10t-24 10q-10 10-10 24t10 24q10 10 24 10t24-10Zm-54-124h60v-207h-60v207Zm30 387q-140-35-230-162.5T160-523v-238l320-120 320 120v238q0 152-90 279.5T480-81Zm0-62q115-38 187.5-143.5T740-523v-196l-260-98-260 98v196q0 131 72.5 236.5T480-143Zm0-337Z" />
    </svg>
  )
}

export function PermissionsMenuItem() {
  const { t } = useTranslation()
  const permission_bar_dialog = useCoworkConfig((state) => state.permission_bar_dialog)
  const setPermissionBarDialog = useCoworkConfig((state) => state.setPermissionBarDialog)

  return (
    <DropdownMenuCheckboxItem
      indicatorAlign="right"
      checked={permission_bar_dialog}
      onSelect={(event) => event.preventDefault()}
      onCheckedChange={(checked) => setPermissionBarDialog(checked === true)}
    >
      <PermissionShield className="size-4" />
      {t('common:composer.permissions')}
    </DropdownMenuCheckboxItem>
  )
}

export function PermissionStatus({
  projectId,
  chatId,
  draftBypass,
  onDraftBypassChange,
}: {
  projectId?: string
  chatId?: string
  draftBypass?: boolean
  onDraftBypassChange?: (enabled: boolean) => void
}) {
  const { t } = useTranslation()
  const dangerBypassSandbox = useCoworkConfig((state) => state.dangerBypassSandbox)
  const permission_bar_dialog = useCoworkConfig((state) => state.permission_bar_dialog)
  const { getFolderById, updateProjectBypass } = useThreadManagement()
  const project = projectId ? getFolderById(projectId) : undefined
  const chatBypassSandbox = useCoworkConfig((state) =>
    chatId ? state.chatBypassSandbox[chatId] : undefined
  )
  const setChatBypassSandbox = useCoworkConfig((state) => state.setChatBypassSandbox)
  const descriptionId = useId()
  const [showBypassHint, setShowBypassHint] = useState(false)
  const isDraft = !projectId && !chatId && Boolean(onDraftBypassChange)
  const hasScope = Boolean(project || isDraft || (!projectId && chatId && chatId !== TEMPORARY_CHAT_ID))
  const canBypass = dangerBypassSandbox && hasScope
  const scopeBypass = projectId ? project?.danger_bypass_sandbox : chatBypassSandbox
  const bypass = canBypass && (isDraft ? draftBypass ?? true : scopeBypass === true)
  const defaultLabel = t('common:composer.permissionProjectDefault')
  const bypassLabel = t(
    project ? 'common:composer.permissionProjectBypass' : 'common:composer.permissionChatBypass'
  )
  const defaultDescription = t('common:composer.perm_default_string')
  const bypassDescription = t('common:composer.perm_bypass_string')
  const bypassHint = !dangerBypassSandbox
    ? t('common:composer.permissionBypassDisabledHint')
    : !hasScope
      ? t('common:composer.permissionBypassNeedsScope')
      : undefined

  if (!permission_bar_dialog) return null

  return (
    <DropdownMenu onOpenChange={(open) => { if (!open) setShowBypassHint(false) }}>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t('common:composer.permissions')}
              className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-primary hover:opacity-80 focus-visible:ring-2 focus-visible:ring-ring"
            >
              <PermissionShield />
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent>
          <p>{bypass ? bypassDescription : defaultDescription}</p>
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="start" side="top" className="w-72 max-w-[calc(100vw-2rem)]">
        <DropdownMenuLabel>{t('common:composer.permissions')}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={bypass ? 'bypass' : 'default'}
          onValueChange={(value) => {
            if (!hasScope || (!canBypass && value === 'bypass')) return
            if (project) {
              void updateProjectBypass(project.id, value === 'bypass').catch(() =>
                toast.error(t('common:composer.permissionSaveFailed'))
              )
            } else if (isDraft) {
              onDraftBypassChange?.(value === 'bypass')
            } else if (chatId) {
              setChatBypassSandbox(chatId, value === 'bypass')
            }
          }}
        >
          <DropdownMenuRadioItem
            value="default"
            textValue={defaultLabel}
            aria-label={defaultLabel}
            aria-describedby={`${descriptionId}-default`}
          >
            <span className="flex flex-col gap-0.5">
              <span>{defaultLabel}</span>
              <span id={`${descriptionId}-default`} className="text-xs text-muted-foreground">
                {defaultDescription}
              </span>
            </span>
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem
            value="bypass"
            textValue={bypassLabel}
            aria-label={bypassLabel}
            aria-disabled={!canBypass || undefined}
            className={canBypass ? undefined : 'text-muted-foreground'}
            onSelect={(event) => {
              if (canBypass) return
              event.preventDefault()
              setShowBypassHint(true)
            }}
            aria-describedby={`${descriptionId}-bypass`}
          >
            <span className="flex flex-col gap-0.5">
              <span>{bypassLabel}</span>
              <span id={`${descriptionId}-bypass`} className="text-xs text-muted-foreground" aria-live="polite">
                {showBypassHint && bypassHint ? bypassHint : bypassDescription}
              </span>
            </span>
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
