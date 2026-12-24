import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { TokenCounter } from '../TokenCounter'
import { useTokensCount } from '@/hooks/useTokensCount'
vi.mock('@/hooks/useTokensCount', () => ({
  useTokensCount: vi.fn(),
}))
vi.mock('@/i18n/react-i18next-compat', async () => {
  const i18n = (await import('@/i18n/setup')).default
  return { useTranslation: () => ({ t: i18n.t, i18n }) }
})

// Mock tooltip components to render inline (Radix Portal + closed state prevents content from appearing in jsdom)
vi.mock('@/components/ui/tooltip', async () => {
  const React = await import('react')
  return {
    TooltipProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    Tooltip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    TooltipTrigger: React.forwardRef(({ children, asChild, ...props }: any, ref: any) => {
      if (asChild && React.isValidElement(children)) {
        return React.cloneElement(children as React.ReactElement, { ...props, ref })
      }
      return <span {...props} ref={ref}>{children}</span>
    }),
    TooltipContent: ({ children }: { children: React.ReactNode }) => (
      <div data-testid="tooltip-content">{children}</div>
    ),
  }
})

const mockUseTokensCount = vi.mocked(useTokensCount)

function mockTokens(overrides: Partial<ReturnType<typeof useTokensCount>> = {}) {
  const defaults = {
    tokenCount: 0,
    maxTokens: 1000,
    calculateTokens: vi.fn(),
    ...overrides,
  }
  mockUseTokensCount.mockReturnValue(defaults)
  return defaults
}

describe('TokenCounter', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockTokens()
  })

  it('renders 0.0% when no messages and zero tokens', () => {
    render(<TokenCounter />)
    expect(screen.getAllByText('0.0%').length).toBeGreaterThanOrEqual(1)
  })

  it('renders correct percentage based on token count / max tokens', () => {
    mockTokens({ tokenCount: 500, maxTokens: 1000 })
    render(<TokenCounter />)
    expect(screen.getAllByText('50.0%').length).toBeGreaterThanOrEqual(1)
  })

  it('renders percentage with additionalTokens included', () => {
    mockTokens({ tokenCount: 200, maxTokens: 1000 })
    render(<TokenCounter additionalTokens={300} />)
    expect(screen.getAllByText('50.0%').length).toBeGreaterThanOrEqual(1)
  })

  it('applies destructive styling when over limit (>100%)', () => {
    mockTokens({ tokenCount: 1500, maxTokens: 1000 })
    render(<TokenCounter />)
    const percentElements = screen.getAllByText('150.0%')
    expect(percentElements.length).toBeGreaterThanOrEqual(1)
    const span = percentElements[0]
    expect(span.className).toContain('text-destructive')
  })

  it('applies primary styling when under limit', () => {
    mockTokens({ tokenCount: 500, maxTokens: 1000 })
    render(<TokenCounter />)
    const percentElements = screen.getAllByText('50.0%')
    const span = percentElements[0]
    expect(span.className).toContain('text-foreground')
    expect(span.className).not.toContain('text-destructive')
    expect(span.className).not.toContain('text-amber-500')
  })

  it('calls calculateTokens when clicked', async () => {
    const user = userEvent.setup()
    const mocks = mockTokens({ tokenCount: 500, maxTokens: 1000 })
    const { container } = render(<TokenCounter />)
    const clickable = container.querySelector('.cursor-pointer')!
    await user.click(clickable)
    expect(mocks.calculateTokens).toHaveBeenCalledTimes(1)
  })

  it('shows context count without a progress ring', () => {
    mockTokens({ tokenCount: 500, maxTokens: 1000 })
    const { container } = render(<TokenCounter />)
    expect(screen.getByText('Context: 500')).toBeTruthy()
    expect(container.querySelectorAll('circle')).toHaveLength(0)
  })

  it('renders nothing when maxTokens is unavailable', () => {
    mockTokens({ tokenCount: 0, maxTokens: undefined })
    const { container } = render(<TokenCounter />)
    expect(container.firstChild).toBeNull()
  })

  it('renders nothing when maxTokens is 0', () => {
    mockTokens({ tokenCount: 0, maxTokens: 0 })
    const { container } = render(<TokenCounter />)
    expect(container.firstChild).toBeNull()
  })

  it('renders a count-only badge (no percentage) when maxTokens is unavailable but tokens exist', () => {
    mockTokens({
      tokenCount: 1400,
      maxTokens: undefined,
      inputTokens: 1000,
      outputTokens: 400,
      modelDisplayName: 'GPT X',
    })
    render(<TokenCounter />)
    expect(screen.queryByText(/%/)).toBeNull()
    expect(screen.getAllByText('Context: 1.4K').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText('GPT X')).toBeTruthy()
    expect(screen.getByText('1,400')).toBeTruthy()
  })

  describe('formatNumber helper (via rendered output)', () => {
    it('formats thousands as K', () => {
      mockTokens({ tokenCount: 1000, maxTokens: 2000 })
      const { container } = render(<TokenCounter />)
      expect(container.textContent).toContain('1.0K')
    })

    it('formats millions as M', () => {
      mockTokens({ tokenCount: 1000000, maxTokens: 2000000 })
      const { container } = render(<TokenCounter />)
      expect(container.textContent).toContain('1.0M')
    })

    it('shows raw number below 1000', () => {
      mockTokens({ tokenCount: 500, maxTokens: 1000 })
      const { container } = render(<TokenCounter />)
      expect(container.textContent).toContain('500')
    })
  })

  it('shows token breakdown with Used and Remaining labels', () => {
    mockTokens({ tokenCount: 500, maxTokens: 1000 })
    render(<TokenCounter />)
    const tooltipContent = screen.getByTestId('tooltip-content')
    expect(tooltipContent.textContent).toContain('Used')
    expect(tooltipContent.textContent).toContain('Remaining')
  })

  it('shows Context window header', () => {
    mockTokens({ tokenCount: 500, maxTokens: 1000 })
    render(<TokenCounter />)
    expect(
      screen.getByTestId('tooltip-content').textContent
    ).toContain('Context window')
  })

  it('shows correct remaining tokens', () => {
    mockTokens({ tokenCount: 300, maxTokens: 1000 })
    const { container } = render(<TokenCounter />)
    const tooltipContent = screen.getByTestId('tooltip-content')
    expect(tooltipContent.textContent).toContain('700')
  })

  it('shows 0 remaining when over limit', () => {
    mockTokens({ tokenCount: 1500, maxTokens: 1000 })
    const { container } = render(<TokenCounter />)
    const tooltipContent = screen.getByTestId('tooltip-content')
    expect(tooltipContent.textContent).toContain('Remaining')
    expect(tooltipContent.textContent).toMatch(/Remaining\s*0/)
  })

  it('shows the overflow note and failing-request numbers when isOverflow', () => {
    mockTokens({ tokenCount: 1200, maxTokens: 1000, isOverflow: true })
    const { container } = render(<TokenCounter />)
    const tooltipContent = screen.getByTestId('tooltip-content')
    expect(tooltipContent.textContent).toMatch(/overflow/i)
    expect(screen.getAllByText('120.0%').length).toBeGreaterThanOrEqual(1)
  })

  it('does not show the overflow note when not overflowing', () => {
    mockTokens({ tokenCount: 500, maxTokens: 1000, isOverflow: false })
    render(<TokenCounter />)
    expect(screen.getByTestId('tooltip-content').textContent).not.toMatch(
      /overflow/i
    )
  })

  it('accepts className prop', () => {
    mockTokens({ tokenCount: 0, maxTokens: 1000 })
    const { container } = render(<TokenCounter className="custom-class" />)
    const wrapper = container.querySelector('.custom-class')
    expect(wrapper).toBeTruthy()
  })

  describe('compaction point', () => {
    it('shows where auto compact starts and how far off it is', () => {
      mockTokens({
        tokenCount: 60_000,
        maxTokens: 131_072,
        compaction: { mode: 'compact', atTokens: 104_857, budgetTokens: 131_072 },
      })
      render(<TokenCounter />)
      expect(screen.getByText('Auto compact at')).toBeInTheDocument()
      expect(screen.getByText((104_857).toLocaleString())).toBeInTheDocument()
      expect(screen.getByText('Until compact')).toBeInTheDocument()
      expect(screen.getByText((44_857).toLocaleString())).toBeInTheDocument()
      expect(screen.getByTestId('compaction-marker')).toHaveStyle({
        left: `${(104_857 / 131_072) * 100}%`,
      })
    })

    it('says the next message compacts once the threshold is passed', () => {
      mockTokens({
        tokenCount: 110_000,
        maxTokens: 131_072,
        compaction: { mode: 'compact', atTokens: 104_857, budgetTokens: 131_072 },
      })
      render(<TokenCounter />)
      expect(screen.getByText('Next message')).toBeInTheDocument()
    })

    it('names trimming when Auto Compact is off but a limit is set', () => {
      mockTokens({
        tokenCount: 100,
        maxTokens: 8_000,
        compaction: { mode: 'trim', atTokens: 6_400, budgetTokens: 8_000 },
      })
      render(<TokenCounter />)
      expect(screen.getByText('Trims at')).toBeInTheDocument()
      expect(screen.getByText('Until trim')).toBeInTheDocument()
    })

    it('says auto compact is off when the thread leaves context alone', () => {
      mockTokens({ tokenCount: 100, maxTokens: 1000 })
      render(<TokenCounter />)
      expect(screen.getByText('Auto compact')).toBeInTheDocument()
      expect(screen.getByText('Off')).toBeInTheDocument()
      expect(screen.queryByTestId('compaction-marker')).not.toBeInTheDocument()
    })
  })

  describe('streamed estimate', () => {
    it('adds what the reply streams after the settled count', () => {
      mockTokens({
        tokenCount: 23_000,
        maxTokens: 131_072,
        streamedTokens: { reasoningTokens: 40_000, outputTokens: 0 },
      })
      render(<TokenCounter />)
      expect(screen.getByText('Context: 23.0K')).toBeInTheDocument()
      expect(screen.getByTestId('streamed-estimate')).toHaveTextContent(
        '+40.0K'
      )
      expect(screen.getByText('Thinking (estimate)')).toBeInTheDocument()
      expect(screen.getByText('+40,000')).toBeInTheDocument()
      expect(screen.queryByText('Reply (estimate)')).not.toBeInTheDocument()
      // The settled figures stay what the provider reported.
      expect(screen.getAllByText('17.5%').length).toBeGreaterThanOrEqual(1)
      expect(screen.getByTestId('streamed-pct')).toHaveTextContent('+30.5%')
    })

    it('draws the estimate as its own segment after the settled bar', () => {
      mockTokens({
        tokenCount: 250,
        maxTokens: 1000,
        streamedTokens: { reasoningTokens: 100, outputTokens: 50 },
      })
      render(<TokenCounter />)
      const segment = screen.getByTestId('streamed-segment')
      expect(segment).toHaveStyle({ left: '25%', width: '15%' })
      expect(segment.className).toContain('text-primary')
      expect(screen.getByText('Reply (estimate)')).toBeInTheDocument()
    })

    it('stops the segment at the end of the window', () => {
      mockTokens({
        tokenCount: 900,
        maxTokens: 1000,
        streamedTokens: { reasoningTokens: 500, outputTokens: 0 },
      })
      render(<TokenCounter />)
      expect(screen.getByTestId('streamed-segment')).toHaveStyle({
        left: '90%',
        width: '10%',
      })
    })

    it('warns by where the estimate would take the window', () => {
      mockTokens({
        tokenCount: 500,
        maxTokens: 1000,
        streamedTokens: { reasoningTokens: 400, outputTokens: 0 },
      })
      render(<TokenCounter />)
      expect(screen.getByTestId('streamed-estimate').className).toContain(
        'text-amber-500'
      )
      expect(screen.getByTestId('streamed-segment').className).toContain(
        'text-amber-500'
      )
      // The settled share alone is not near the limit.
      expect(screen.getAllByText('50.0%')[0].className).toContain(
        'text-foreground'
      )
    })

    it('shows nothing extra once the step has settled', () => {
      mockTokens({ tokenCount: 500, maxTokens: 1000 })
      render(<TokenCounter />)
      expect(screen.queryByTestId('streamed-estimate')).not.toBeInTheDocument()
      expect(screen.queryByTestId('streamed-segment')).not.toBeInTheDocument()
      expect(screen.queryByTestId('streamed-pct')).not.toBeInTheDocument()
    })

    it('shows the first reply streaming where the server reports no window', () => {
      mockTokens({
        tokenCount: 0,
        maxTokens: undefined,
        streamedTokens: { reasoningTokens: 1_200, outputTokens: 0 },
      })
      render(<TokenCounter />)
      expect(screen.getByTestId('streamed-estimate')).toHaveTextContent(
        '+1.2K'
      )
      expect(screen.getByText('Thinking (estimate)')).toBeInTheDocument()
    })
  })
})
