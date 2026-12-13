import { describe, it, expect, vi } from 'vitest'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useAssistant, defaultAssistant } from '@/hooks/useAssistant'
import { DeleteAssistantDialog } from '../DeleteAssistantDialog'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

describe('DeleteAssistantDialog persistence', () => {
  it('blocks repeated deletes and keeps confirmation open on failure', async () => {
    let reject!: (error: Error) => void
    const onConfirm = vi.fn(() => new Promise<void>((_, fail) => { reject = fail }))
    const onOpenChange = vi.fn()
    render(<DeleteAssistantDialog open onConfirm={onConfirm} onOpenChange={onOpenChange} />)
    const button = screen.getByRole('button', { name: 'assistants:delete' })
    fireEvent.click(button)
    fireEvent.click(button)
    fireEvent.keyDown(button, { key: 'Enter' })
    expect(onConfirm).toHaveBeenCalledTimes(1)
    expect(button).toBeDisabled()
    const cancel = screen.getByRole('button', { name: 'assistants:cancel' })
    expect(cancel).toBeDisabled()
    fireEvent.click(cancel)
    fireEvent.keyDown(button, { key: 'Escape' })
    expect(onOpenChange).not.toHaveBeenCalled()
    await act(async () => reject(new Error('Delete failed')))
    expect(await screen.findByRole('alert')).toHaveTextContent('Delete failed')
    expect(onOpenChange).not.toHaveBeenCalled()
    await waitFor(() => expect(button).not.toBeDisabled())
  })
})

const remove = vi.fn<(assistant: Assistant) => Promise<void>>()
vi.mock('@/hooks/useServiceHub', () => ({
  getServiceHub: () => ({ assistants: () => ({ deleteAssistant: remove }) }),
}))

const confirm = () =>
  fireEvent.click(screen.getByRole('button', { name: 'assistants:delete' }))

// Settings keeps one dialog mounted and closes it only after persistence.
function renderDeletion() {
  const a = { ...defaultAssistant, id: 'a' }
  const b = { ...defaultAssistant, id: 'b' }
  useAssistant.setState({
    assistants: [a, b],
    currentAssistant: a,
    defaultAssistantId: b.id,
  })
  remove.mockReset().mockResolvedValue(undefined)
  const dialog = (open: boolean, id: string) => (
    <DeleteAssistantDialog
      open={open}
      onOpenChange={(next) => update(next, id)}
      onConfirm={async () => {
        await useAssistant.getState().deleteAssistant(id)
        update(false, id)
      }}
    />
  )
  const view = render(dialog(true, a.id))
  function update(open: boolean, id = a.id) {
    view.rerender(dialog(open, id))
  }
  return { update, a, b }
}

async function fail(message: string) {
  remove.mockRejectedValueOnce(new Error(message))
  confirm()
  expect(await screen.findByRole('alert')).toHaveTextContent(message)
}

describe('DeleteAssistantDialog sessions', () => {
  it.each([
    ['Cancel', 'a'],
    ['Cancel', 'b'],
    ['Escape', 'b'],
    ['parent', 'a'],
  ])('clears the error after %s and reopening for %s', async (close, id) => {
    const { update } = renderDeletion()
    await fail('Failed A')
    if (close === 'Cancel') {
      fireEvent.click(screen.getByRole('button', { name: 'assistants:cancel' }))
    } else if (close === 'Escape') {
      fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    } else {
      update(false)
    }
    expect(screen.queryByRole('dialog')).toBeNull()
    update(true, id)
    expect(screen.getByRole('dialog')).toBeVisible()
    expect(remove).toHaveBeenCalledTimes(1)
    expect(screen.queryByRole('alert')).toBeNull()
    await fail('New failure')
    expect(remove).toHaveBeenLastCalledWith(expect.objectContaining({ id }))
  })

  it('ignores a failure arriving after the parent reopened the dialog', async () => {
    const { update } = renderDeletion()
    let reject!: (error: Error) => void
    remove.mockImplementationOnce(() => new Promise<void>((_, fail) => {
      reject = fail
    }))
    confirm()
    update(false)
    update(true, 'b')
    await act(async () => reject(new Error('Late failure')))
    expect(screen.queryByRole('alert')).toBeNull()
    await fail('Failed B')
  })

  it('clears the first error during retry and shows the next failure', async () => {
    renderDeletion()
    await fail('First failure')
    let reject!: (error: Error) => void
    remove.mockImplementationOnce(() => new Promise<void>((_, fail) => {
      reject = fail
    }))
    confirm()
    expect(screen.queryByRole('alert')).toBeNull()
    await act(async () => reject(new Error('Retry failed')))
    expect(screen.getByRole('alert')).toHaveTextContent('Retry failed')
  })

  it.each([true, false])('closes after success (retry: %s)', async (retry) => {
    const { a, b } = renderDeletion()
    if (retry) {
      await fail('Failed A')
      expect(useAssistant.getState()).toMatchObject({
        assistants: [a, b], currentAssistant: a, defaultAssistantId: b.id,
      })
    }
    confirm()
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(useAssistant.getState()).toMatchObject({
      assistants: [b], currentAssistant: b, defaultAssistantId: b.id,
    })
  })
})
