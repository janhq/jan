import { describe, it, expect, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import '@testing-library/jest-dom/vitest'

vi.mock('@/i18n/react-i18next-compat', () => ({
  useTranslation: () => ({
    t: (k: string, opts?: Record<string, unknown>) =>
      opts ? `${k} ${Object.values(opts).join(' ')}` : k,
  }),
}))

import { ContinueAsTaskDialog } from '../ContinueAsTaskDialog'

const props = {
  open: true,
  onOpenChange: vi.fn(),
  onConfirm: vi.fn(async () => {}),
}

describe('ContinueAsTaskDialog', () => {
  it('asks about continuing a chat by default', () => {
    render(<ContinueAsTaskDialog {...props} folder={null} />)
    expect(screen.getByText('common:continueAsTask.title')).toBeInTheDocument()
    expect(screen.getByText('common:continueAsTask.description')).toBeInTheDocument()
  })

  // A new task grants what a continued one does, so it says so just as plainly.
  it('says what a started task may do, in which folder', async () => {
    const onConfirm = vi.fn(async () => {})
    render(
      <ContinueAsTaskDialog
        {...props}
        variant="start"
        folder="/home/u/work"
        onConfirm={onConfirm}
      />
    )
    expect(screen.getByText('common:startAsTask.title')).toBeInTheDocument()
    expect(
      screen.getByText('common:startAsTask.descriptionFolder /home/u/work')
    ).toBeInTheDocument()
    await userEvent.click(screen.getByText('common:startAsTask.confirm'))
    expect(onConfirm).toHaveBeenCalledTimes(1)
  })
})
