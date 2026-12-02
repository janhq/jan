import { describe, it, expect } from 'vitest'
import i18n, { loadLanguage } from '../setup'

describe('language loading', () => {
  it('ships English up front and loads other languages on demand', async () => {
    expect(Object.keys(i18n.resources)).toContain('en')
    expect(i18n.resources['ja']).toBeUndefined()

    await loadLanguage('vn')
    expect(i18n.resources['vn']?.jane).toBeDefined()

    i18n.changeLanguage('vn')
    expect(i18n.t('jane:models.confirmDelete')).toBe('Xoá')
    i18n.changeLanguage('en')
    expect(i18n.t('jane:models.confirmDelete')).toBe('Delete')
  })

  it('switches once an unloaded language arrives', async () => {
    i18n.changeLanguage('de-DE')
    expect(i18n.language).toBe('en')
    await loadLanguage('de-DE')
    expect(i18n.resources['de-DE']).toBeDefined()
    i18n.changeLanguage('en')
  })
})
