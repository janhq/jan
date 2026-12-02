import { localStorageKey } from '@/constants/localStorage'

// Types for our i18n implementation
export interface TranslationResources {
  [language: string]: {
    [namespace: string]: {
      [key: string]: string
    }
  }
}

export interface I18nInstance {
  language: string
  fallbackLng: string
  resources: TranslationResources
  namespaces: string[]
  defaultNS: string
  changeLanguage: (lng: string) => void
  t: (key: string, options?: Record<string, unknown>) => string
}

// Global i18n instance
let i18nInstance: I18nInstance

// English ships in the main bundle: it is the fallback for every other
// language. The others load on demand, so the app does not parse and keep
// seventeen languages in memory to show one.
const englishFiles = import.meta.glob('../locales/en/*.json', { eager: true })
const otherLocaleFiles = import.meta.glob(['../locales/*/*.json', '!../locales/en/*.json'])

const resources: TranslationResources = {}
const namespaces: string[] = []

const addLocaleFile = (path: string, module: unknown) => {
  // Example path: '../locales/en/common.json' -> language: 'en', namespace: 'common'
  const match = path.match(/\.\.\/locales\/([^/]+)\/([^/]+)\.json/)

  if (match) {
    const [, language, namespace] = match

    // Initialize language object if it doesn't exist
    if (!resources[language]) {
      resources[language] = {}
    }

    // Add namespace to list if it's not already there
    if (!namespaces.includes(namespace)) {
      namespaces.push(namespace)
    }

    // Add namespace resources to language
    resources[language][namespace] = (module as { default: { [key: string]: string } }).default || (module as { [key: string]: string })
  }
}

Object.entries(englishFiles).forEach(([path, module]) => addLocaleFile(path, module))

const loading = new Map<string, Promise<void>>()

/** Loads a language's translations once; English is always loaded. */
export const loadLanguage = (lng: string): Promise<void> => {
  if (resources[lng]) return Promise.resolve()
  let pending = loading.get(lng)
  if (!pending) {
    const files = Object.entries(otherLocaleFiles).filter(([path]) =>
      path.startsWith(`../locales/${lng}/`)
    )
    pending = Promise.all(
      files.map(async ([path, load]) => addLocaleFile(path, await load()))
    ).then(() => undefined)
    loading.set(lng, pending)
  }
  return pending
}

// Get stored language preference
const getStoredLanguage = (): string => {
  try {
    const stored = localStorage.getItem(localStorageKey.settingGeneral)
    const parsed = stored ? JSON.parse(stored) : {}
    return parsed?.state?.currentLanguage || 'en'
  } catch {
    return 'en'
  }
}

// Translation function
const translate = (key: string, options: Record<string, unknown> = {}): string => {
  const { language, fallbackLng, resources: res, defaultNS } = i18nInstance
  
  // Parse key to extract namespace and actual key
  let namespace = defaultNS
  let translationKey = key
  
  if (key.includes(':')) {
    const parts = key.split(':')
    namespace = parts[0]
    translationKey = parts[1]
  }
  
  // Helper function to get nested value from object using dot notation
  const getNestedValue = (obj: Record<string, unknown>, path: string): string | undefined => {
    return path.split('.').reduce((current, key) => {
      return current && typeof current === 'object' && current !== null && key in current
        ? (current as Record<string, unknown>)[key]
        : undefined
    }, obj as unknown) as string | undefined
  }
  
  // i18next resolves plural forms via `_one`/`_other` key suffixes when a
  // numeric `count` is passed; several resource keys only exist in that form
  // (e.g. htmlArtifact.unresolvedAssets_one), so try the suffixed key first.
  const keysToTry =
    typeof options.count === 'number'
      ? [`${translationKey}_${options.count === 1 ? 'one' : 'other'}`, translationKey]
      : [translationKey]

  let translation: string | undefined
  for (const candidate of keysToTry) {
    // Try the current language, then the fallback language.
    translation = getNestedValue(res[language]?.[namespace], candidate)
    if (translation === undefined && language !== fallbackLng) {
      translation = getNestedValue(res[fallbackLng]?.[namespace], candidate)
    }
    if (translation !== undefined) break
  }
  
  // Callers may supply an inline `defaultValue`, as i18next allows. Honour it
  // before giving up, so a missing key degrades to real copy rather than
  // rendering the key itself at the user.
  if (translation === undefined) {
    if (typeof options.defaultValue === 'string') {
      translation = options.defaultValue
    } else {
      console.warn(`Translation missing for key: ${key}`)
      return key
    }
  }
  
  // Handle interpolation
  if (typeof translation === 'string' && options) {
    return translation.replace(/\{\{(\w+)\}\}/g, (match, variable) => {
      return options[variable] !== undefined ? String(options[variable]) : match
    })
  }
  
  return String(translation)
}

// Change language function
const changeLanguage = (lng: string): void => {
  if (i18nInstance && !resources[lng]) {
    // Not loaded yet: switch once it is (callers re-render on the setting).
    void loadLanguage(lng).then(() => resources[lng] && changeLanguage(lng))
    return
  }
  if (i18nInstance && resources[lng]) {
    i18nInstance.language = lng
    
    // Update localStorage
    try {
      const stored = localStorage.getItem(localStorageKey.settingGeneral)
      const parsed = stored ? JSON.parse(stored) : { state: {} }
      parsed.state.currentLanguage = lng
      localStorage.setItem(localStorageKey.settingGeneral, JSON.stringify(parsed))
    } catch (error) {
      console.error('Failed to save language preference:', error)
    }
  }
}

// Initialize i18n instance
const initI18n = (): I18nInstance => {
  const currentLanguage = getStoredLanguage()
  
  i18nInstance = {
    language: currentLanguage,
    fallbackLng: 'en',
    resources,
    namespaces,
    defaultNS: 'common',
    changeLanguage,
    t: translate,
  }
  
  return i18nInstance
}

// Load translations function (for compatibility with reference implementation)
export const loadTranslations = (): void => {
  // Translations are already loaded via import.meta.glob
  // This function exists for compatibility but doesn't need to do anything
  console.log('Translations loaded:', Object.keys(resources))
}

// Initialize and export the i18n instance
const i18n = initI18n()

/** Resolves once the saved language is loaded; boot awaits it before render. */
export const i18nReady: Promise<void> = loadLanguage(i18n.language).catch((error) => {
  console.error('Failed to load translations:', error)
})

export default i18n
