import { useKeyboardShortcut } from '@/hooks/useHotkeys'
import { useSidebar } from '@/components/ui/sidebar'
import { useSearchDialog } from '@/hooks/useSearchDialog'
import { useProjectDialog } from '@/hooks/useProjectDialog'
import { useRouter } from '@tanstack/react-router'
import { route } from '@/constants/routes'
import { PlatformShortcuts, ShortcutAction } from '@/lib/shortcuts'
import { useAgentMode } from '@/hooks/useAgentMode'
import { useAssistantSwitcher } from '@/hooks/useAssistantSwitcher'
import { useMessageZoom } from '@/hooks/useMessageZoom'
import { TEMPORARY_CHAT_ID } from '@/constants/chat'
import {
  useComposerModelPicker,
  cycleComposerEffort,
} from '@/hooks/useComposerModelPicker'
import { useTranslation } from '@/i18n/react-i18next-compat'
import { toast } from 'sonner'

export function KeyboardShortcutsProvider() {
  // The overlay on narrow windows and the docked sidebar toggle differently.
  const { toggleSidebar } = useSidebar()
  const { setOpen: setSearchOpen } = useSearchDialog()
  const { setOpen: setProjectDialogOpen } = useProjectDialog()
  const router = useRouter()
  const { t } = useTranslation()

  // Get shortcut specs from centralized configuration
  const sidebarShortcut = PlatformShortcuts[ShortcutAction.TOGGLE_SIDEBAR]
  const newChatShortcut = PlatformShortcuts[ShortcutAction.NEW_CHAT]
  const newProjectShortcut = PlatformShortcuts[ShortcutAction.NEW_PROJECT]
  const settingsShortcut = PlatformShortcuts[ShortcutAction.GO_TO_SETTINGS]
  const searchShortcut = PlatformShortcuts[ShortcutAction.SEARCH]
  const switchAssistantShortcut =
    PlatformShortcuts[ShortcutAction.SWITCH_ASSISTANT]
  const switchModelShortcut = PlatformShortcuts[ShortcutAction.SWITCH_MODEL]
  const cycleReasoningShortcut =
    PlatformShortcuts[ShortcutAction.CYCLE_REASONING]

  // Toggle Sidebar
  useKeyboardShortcut({
    ...sidebarShortcut,
    callback: () => {
      toggleSidebar()
    },
  })

  // New Chat
  useKeyboardShortcut({
    ...newChatShortcut,
    callback: () => {
      useAgentMode.getState().removeThread(TEMPORARY_CHAT_ID)
      router.navigate({ to: route.home })
    },
  })

  // New Agent Chat — disabled, kept as dead code for future use
  // useKeyboardShortcut({
  //   ...newAgentChatShortcut,
  //   callback: () => {
  //     useAgentMode.getState().setAgentMode(TEMPORARY_CHAT_ID, true)
  //     router.navigate({ to: route.home })
  //   },
  // })

  // New Project
  useKeyboardShortcut({
    ...newProjectShortcut,
    callback: () => {
      setProjectDialogOpen(true)
    },
  })

  // Go to Settings
  useKeyboardShortcut({
    ...settingsShortcut,
    callback: () => {
      router.navigate({ to: route.settings.general })
    },
  })

  // Search
  useKeyboardShortcut({
    ...searchShortcut,
    callback: () => {
      setSearchOpen(true)
    },
  })

  // Switch Assistant — advance to the next assistant on each press
  useKeyboardShortcut({
    ...switchAssistantShortcut,
    callback: () => {
      useAssistantSwitcher.getState().cycleHandler?.()
    },
  })

  // Switch Model — open the composer model picker with its search focused
  useKeyboardShortcut({
    ...switchModelShortcut,
    callback: () => {
      const picker = useComposerModelPicker.getState()
      if (picker.actions) picker.toggle()
    },
  })

  // Cycle Reasoning — step the selected model's reasoning effort/mode
  useKeyboardShortcut({
    ...cycleReasoningShortcut,
    callback: () => {
      if (!useComposerModelPicker.getState().actions) return
      const group = cycleComposerEffort()
      if (!group) {
        toast.info(t('common:modelPicker.noReasoningControl'), {
          id: 'cycle-reasoning',
        })
        return
      }
      const choice = group.choices.find((c) => c.value === group.value)
      toast.info(
        t('common:modelPicker.effortChanged', {
          control: group.label,
          value: choice?.label ?? t('common:modelPicker.effort.default'),
        }),
        { id: 'cycle-reasoning' }
      )
    },
  })

  // Zoom In / Zoom Out - scales chat message text only
  useMessageZoom()

  // This component doesn't render anything
  return null
}
