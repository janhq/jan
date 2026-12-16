import { create } from 'zustand'

/** One reasoning control of the selected model, as the composer picker shows it. */
export interface ComposerEffortGroup {
  /** Setting the value is stored under (`reasoning` or `thinking_budget_tokens`). */
  settingKey: string
  /** Translated control name ("Reasoning", "Thinking budget"). */
  label: string
  /** Current value; `''` means the provider default. */
  value: string
  /** Choices other than the default, already translated. */
  choices: Array<{ value: string; label: string }>
}

/**
 * What the mounted composer model picker can do. Registered by the picker so
 * that global shortcuts act exactly like the picker itself without reaching
 * into the component tree.
 */
export interface ComposerModelPickerActions {
  /** Reasoning controls of the selected model, primary one first. */
  effortGroups: () => ComposerEffortGroup[]
  /** Set a reasoning control; `undefined` restores the provider default. */
  setEffort: (settingKey: string, value: string | undefined) => void
}

interface ComposerModelPickerState {
  open: boolean
  setOpen: (open: boolean) => void
  toggle: () => void
  actions: (() => ComposerModelPickerActions) | null
  setActions: (fn: (() => ComposerModelPickerActions) | null) => void
}

export const useComposerModelPicker = create<ComposerModelPickerState>((set) => ({
  open: false,
  setOpen: (open) => set({ open }),
  toggle: () => set((s) => ({ open: !s.open })),
  actions: null,
  setActions: (fn) => set({ actions: fn }),
}))

/**
 * Advance the primary reasoning control of the selected model to its next
 * value: Default → each choice → Default. Returns the group with its new value,
 * or `undefined` when the model has no reasoning control (or no picker is
 * mounted).
 */
export function cycleComposerEffort(): ComposerEffortGroup | undefined {
  const actions = useComposerModelPicker.getState().actions?.()
  const group = actions?.effortGroups()[0]
  if (!actions || !group) return undefined
  const order = ['', ...group.choices.map((c) => c.value)]
  const next = order[(order.indexOf(group.value) + 1) % order.length]
  actions.setEffort(group.settingKey, next || undefined)
  return { ...group, value: next }
}
