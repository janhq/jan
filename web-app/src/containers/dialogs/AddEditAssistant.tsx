import { useState, useEffect, useRef, useMemo } from 'react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { Input } from '@/components/ui/input'
import { IconMoodSmile } from '@tabler/icons-react'
import EmojiPicker, { EmojiClickData, Theme } from 'emoji-picker-react'

import { Textarea } from '@/components/ui/textarea'
import { type ParamDef } from '@/lib/predefinedParams'
import { ParametersSection } from '@/containers/ParametersSection'
import { useModelProvider } from '@/hooks/useModelProvider'
import { useTheme } from '@/hooks/useTheme'
import { useGeneralSetting } from '@/hooks/useGeneralSetting'
import { AvatarEmoji } from '@/containers/AvatarEmoji'
import { AssistantModelPicker } from '@/containers/AssistantModelPicker'
import { useAssistant } from '@/hooks/useAssistant'
import { useTranslation } from '@/i18n/react-i18next-compat'

interface AddEditAssistantProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  editingKey: string | null
  initialData?: Assistant
  onSave: (assistant: Assistant) => Promise<void> | void
}

export default function AddEditAssistant({
  open,
  onOpenChange,
  editingKey,
  initialData,
  onSave,
}: AddEditAssistantProps) {
  const [avatar, setAvatar] = useState<string | undefined>(initialData?.avatar)

  const [name, setName] = useState(initialData?.name || '')
  const [description, setDescription] = useState<string | undefined>(
    initialData?.description
  )
  const [instructions, setInstructions] = useState(
    initialData?.instructions || ''
  )
  const { isDark } = useTheme()
  const spellCheckChatInput = useGeneralSetting((s) => s.spellCheckChatInput)
  const providers = useModelProvider((s) => s.providers)
  const activeProviders = useMemo(
    () => providers.filter((p) => p.active),
    [providers]
  )
  const [params, setParams] = useState<Record<string, unknown>>(
    () => initialData?.parameters ?? {}
  )
  const [preferredModel, setPreferredModel] = useState<Assistant['preferred_model']>(
    initialData?.preferred_model
  )
  // Add mode can start from an existing assistant, e.g. the built-in Jane.
  const existingAssistants = useAssistant((s) => s.assistants)
  const [startFromId, setStartFromId] = useState<string | null>(null)
  const startFrom = (source: Assistant | null) => {
    setStartFromId(source?.id ?? null)
    setInstructions(source?.instructions ?? '')
    setParams(source ? { ...source.parameters } : {})
    setPreferredModel(source?.preferred_model)
    if (source?.avatar && !avatar) setAvatar(source.avatar)
  }
  const [showEmojiPicker, setShowEmojiPicker] = useState(false)
  const emojiPickerRef = useRef<HTMLDivElement>(null)
  const emojiPickerTriggerRef = useRef<HTMLDivElement>(null)
  const [nameError, setNameError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const savingRef = useRef(false)
  const [saveError, setSaveError] = useState<string | null>(null)

  // Handle click outside emoji picker or trigger
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (
        emojiPickerRef.current &&
        emojiPickerTriggerRef.current &&
        !emojiPickerRef.current.contains(event.target as Node) &&
        !emojiPickerTriggerRef.current.contains(event.target as Node)
      ) {
        setShowEmojiPicker(false)
      }
    }

    if (showEmojiPicker) {
      document.addEventListener('mousedown', handleClickOutside)
    }

    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [showEmojiPicker])

  // Reset form when modal opens/closes or editing key changes
  useEffect(() => {
    setSaveError(null)
    setNameError(null)
    if (open && editingKey && initialData) {
      setAvatar(initialData.avatar)
      setName(initialData.name)
      setDescription(initialData.description)
      setInstructions(initialData.instructions)
      setShowEmojiPicker(false)
      setParams(initialData.parameters ?? {})
      setPreferredModel(initialData.preferred_model)
    } else if (open) {
      resetForm()
    }
  }, [open, editingKey, initialData])

  const resetForm = () => {
    setAvatar(undefined)
    setName('')
    setDescription(undefined)
    setInstructions('')
    setParams({})
    setPreferredModel(undefined)
    setStartFromId(null)
    setNameError(null)
    setShowEmojiPicker(false)
  }

  const setParamValue = (key: string, value: unknown) => {
    setParams((prev) => ({ ...prev, [key]: value }))
  }

  const removeParam = (key: string) => {
    setParams((prev) => {
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const toggleParam = (def: ParamDef) => {
    setParams((prev) => {
      if (def.key in prev) {
        const next = { ...prev }
        delete next[def.key]
        return next
      }
      return { ...prev, [def.key]: def.value }
    })
  }

  const addManyParams = (values: Record<string, unknown>) => {
    setParams((prev) => ({ ...prev, ...values }))
  }

  const removeManyParams = (keys: string[]) => {
    setParams((prev) => {
      const next = { ...prev }
      for (const k of keys) delete next[k]
      return next
    })
  }

  const handleSave = async () => {
    if (savingRef.current) return
    if (!name.trim()) {
      setNameError(t('assistants:nameRequired'))
      return
    }
    setNameError(null)
    const assistant: Assistant = {
      avatar,
      id: initialData?.id || Math.random().toString(36).substring(7),
      name,
      created_at: initialData?.created_at || Date.now(),
      description,
      instructions,
      parameters: params,
      ...(preferredModel ? { preferred_model: preferredModel } : {}),
    }
    savingRef.current = true
    setSaving(true)
    setSaveError(null)
    try {
      await onSave(assistant)
      onOpenChange(false)
      resetForm()
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : t('common:error'))
    } finally {
      savingRef.current = false
      setSaving(false)
    }
  }

  const { t } = useTranslation()

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => {
      if (!savingRef.current) onOpenChange(nextOpen)
    }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {editingKey
              ? t('assistants:editAssistant')
              : t('assistants:addAssistant')}
          </DialogTitle>
        </DialogHeader>
        <fieldset disabled={saving} className="space-y-2">
          {!editingKey && existingAssistants.length > 0 && (
            <div className="space-y-1.5 pb-2">
              <label className="text-sm inline-block">{t('assistants:startFrom')}</label>
              <div className="flex flex-wrap gap-1.5" role="radiogroup">
                {[null, ...existingAssistants].map((a) => {
                  const selected = (a?.id ?? null) === startFromId
                  return (
                    <button
                      key={a?.id ?? 'blank'}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      onClick={() => startFrom(a)}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors',
                        selected
                          ? 'border-primary/60 text-foreground'
                          : 'border-border text-muted-foreground hover:border-foreground/40 hover:text-foreground'
                      )}
                    >
                      {a?.avatar && (
                        <AvatarEmoji avatar={a.avatar} imageClassName="size-3.5 object-contain" textClassName="text-xs" />
                      )}
                      {a ? a.name : t('assistants:startBlank')}
                    </button>
                  )
                })}
              </div>
              {startFromId && (
                <p className="text-xs text-muted-foreground">{t('assistants:startFromHint')}</p>
              )}
            </div>
          )}
          <div className="flex items-center gap-2">
            <div className="relative">
              <label className="text-sm mb-2 inline-block">
                {t('assistants:emoji')}
              </label>
              <div
                className="border rounded-sm p-1 size-9 flex items-center justify-center cursor-pointer"
                onClick={() => setShowEmojiPicker(!showEmojiPicker)}
                ref={emojiPickerTriggerRef}
              >
                {avatar ? (
                  <AvatarEmoji
                    avatar={avatar}
                    imageClassName="size-5 object-contain"
                    textClassName=""
                  />
                ) : (
                  <IconMoodSmile size={18} className="text-muted-foreground" />
                )}
              </div>
              <div className="relative" ref={emojiPickerRef}>
                <EmojiPicker
                  open={showEmojiPicker}
                  theme={isDark ? ('dark' as Theme) : ('light' as Theme)}
                  className="absolute! z-10 overflow-y-auto! top-2"
                  height={350}
                  lazyLoadEmojis
                  previewConfig={{ showPreview: false }}
                  onEmojiClick={(emojiData: EmojiClickData) => {
                    // For custom emojis, use the imageUrl instead of the emoji name
                    if (emojiData.isCustom && emojiData.imageUrl) {
                      setAvatar(emojiData.imageUrl)
                    } else {
                      setAvatar(emojiData.emoji)
                    }
                    setShowEmojiPicker(false)
                  }}
                />
              </div>
            </div>

            <div className="space-y-2 w-full">
              <label className="text-sm mb-2 inline-block">
                {t(`common:name`)}
              </label>
              <Input
                value={name}
                onChange={(e) => {
                  setName(e.target.value)
                  if (e.target.value.trim()) setNameError(null)
                }}
                placeholder={t('assistants:enterName')}
                autoFocus
              />
            </div>
          </div>

          {nameError && (
            <div className="ml-12 text-xs text-destructive mt-1">
              {nameError}
            </div>
          )}

          <div className="space-y-2">
            <label className="text-sm mb-2 inline-block">
              {t('assistants:description')}
            </label>
            <Textarea
              value={description || ''}
              onChange={(e) => setDescription(e.target.value)}
              placeholder={t('assistants:enterDescription')}
              className="resize-none"
              spellCheck={spellCheckChatInput}
              data-gramm={spellCheckChatInput}
              data-gramm_editor={spellCheckChatInput}
              data-gramm_grammarly={spellCheckChatInput}
            />
          </div>

          <div className="space-y-2">
            <label className="text-sm mb-2 inline-block">{t('assistants:model')}</label>
            <AssistantModelPicker value={preferredModel} onChange={setPreferredModel} />
          </div>

          <div className="space-y-2">
            <label className="text-sm mb-2 inline-block">
              {t('assistants:instructions')}
            </label>
            <Textarea
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder={t('assistants:enterInstructions')}
              className="resize-none"
              rows={4}
              spellCheck={spellCheckChatInput}
              data-gramm={spellCheckChatInput}
              data-gramm_editor={spellCheckChatInput}
              data-gramm_grammarly={spellCheckChatInput}
            />
            <div className="text-xs text-muted-foreground">
              {t('assistants:instructionsDateHint')}
            </div>
          </div>

          <div className="space-y-2 my-4 mt-6">
            <label className="text-sm">{t('assistants:parameters')}</label>
            <ParametersSection
              params={params}
              providers={activeProviders}
              onToggle={toggleParam}
              onChange={setParamValue}
              onRemove={removeParam}
              onAddMany={addManyParams}
              onRemoveMany={removeManyParams}
            />
          </div>
        </fieldset>
        {saveError && <div role="alert" className="text-sm text-destructive">{saveError}</div>}

        <DialogFooter>
          <Button onClick={handleSave} disabled={saving}>{t('assistants:save')}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
