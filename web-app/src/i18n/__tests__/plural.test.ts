import { describe, it, expect } from 'vitest'
import i18n from '../setup'

/**
 * Several resource keys exist only in i18next's `_one`/`_other` plural form
 * (htmlArtifact.unresolvedAssets, preview.unresolvedRefs, subagentToolUses).
 * The custom `t` must resolve those when a numeric `count` is passed, or the
 * raw key renders at the user.
 */
describe('i18n plural resolution', () => {
  it('picks the _one form for count 1', () => {
    expect(i18n.t('common:subagentToolUses', { count: 1 })).toBe('1 tool use')
  })

  it('picks the _other form for other counts', () => {
    expect(i18n.t('common:subagentToolUses', { count: 3 })).toBe('3 tool uses')
    expect(i18n.t('common:subagentToolUses', { count: 0 })).toBe('0 tool uses')
  })

  it('still resolves plain keys with a count present', () => {
    expect(i18n.t('common:close', { count: 2 })).toBe('Close')
  })

  it('resolves the pre-existing plural-only keys', () => {
    expect(
      i18n.t('common:htmlArtifact.unresolvedAssets', { count: 2 })
    ).toContain('2 asset references')
  })
})

describe('i18n plural resolution for languages with more than two forms', () => {
  const arabic = (count: number) => {
    const previous = i18n.language
    i18n.changeLanguage('ar')
    try {
      return i18n.t('common:artifactsLibraryCount', { count })
    } finally {
      i18n.changeLanguage(previous)
    }
  }

  it('picks the Arabic plural category for the count', () => {
    expect(arabic(0)).toBe('لا توجد ملفات')
    expect(arabic(1)).toBe('ملف واحد')
    expect(arabic(2)).toBe('ملفان')
    expect(arabic(5)).toBe('5 ملفات')
    expect(arabic(11)).toBe('11 ملفًا')
    expect(arabic(100)).toBe('100 ملف')
  })
})
