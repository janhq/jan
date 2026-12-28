import { browser, expect, $ } from '@wdio/globals'

import { pickFromMenu } from '../helpers/interactions.js'
import {
  startMockOpenAI,
  type MockOpenAI,
} from '../helpers/mock-openai.js'
import { goto, reloadInto } from '../helpers/navigation.js'
import {
  configureMockProvider,
  denyAnalyticsConsent,
  selectModel,
} from '../helpers/provider.js'

const THEME = 'button[title="Edit Theme"]'
const FONT_SIZE = 'button[title="Adjust Font Size"]'

/** What the page is actually drawn with, as opposed to what a control says. */
const appearance = () =>
  browser.execute(() => ({
    dark: document.documentElement.classList.contains('dark'),
    fontSize: document.documentElement.style
      .getPropertyValue('--font-size-base')
      .trim(),
  }))

/** Never disabled, so the app always has a provider it can use. */
let other: MockOpenAI

before(async () => {
  await $('#root').waitForExist({ timeout: 60_000 })
  other = await startMockOpenAI({ modelId: 'jan-e2e-settings-other' })
  await configureMockProvider(other, 'E2E-settings-other')
  await denyAnalyticsConsent({ required: false })
})

after(async () => {
  if (other) await other.close()
})

describe('interface settings', () => {
  it('applies the theme and font size, and keeps both across a reload', async () => {
    await goto('/settings/interface')
    // Light first, so that Dark is a change whatever the machine's own theme is.
    await pickFromMenu(THEME, 'Light')
    await browser.waitUntil(async () => !(await appearance()).dark)

    await pickFromMenu(THEME, 'Dark')
    await pickFromMenu(FONT_SIZE, 'Extra Large')
    const wanted = { dark: true, fontSize: '20px' }
    await browser
      .waitUntil(
        async () =>
          JSON.stringify(await appearance()) === JSON.stringify(wanted)
      )
      // The comparison below says which of the two did not change.
      .catch(() => undefined)
    await expect(await appearance()).toEqual(wanted)

    await reloadInto('/settings/interface')
    await expect(await appearance()).toEqual(wanted)
    await expect($(THEME)).toHaveText('Dark')
    await expect($(FONT_SIZE)).toHaveText('Extra Large')
  })
})

describe('provider settings', () => {
  // Capitalised because the page capitalises it, and ACTIVE matches exactly.
  const NAME = 'E2E-settings-provider'
  const ACTIVE = `//h1[normalize-space()="${NAME}"]/following-sibling::button[@role="switch"]`
  let mock: MockOpenAI

  const option = (modelId: string) =>
    $(`[data-testid="model-option-${modelId}"]`)

  /** Open the composer's model list and say whether the mock's model is in it. */
  async function isOffered() {
    await goto('/')
    const trigger = await $('[data-testid="model-selector-trigger"]')
    await trigger.waitForDisplayed({ timeout: 30_000 })
    await trigger.click()
    // The other provider's model proves the list has rendered, so a missing
    // option is one that is not offered rather than one not drawn yet.
    await option(other.modelId).waitForDisplayed({ timeout: 30_000 })
    const offered = await option(mock.modelId).isExisting()
    await browser.keys('Escape')
    return offered
  }

  before(async () => {
    mock = await startMockOpenAI({ modelId: 'jan-e2e-settings' })
    await configureMockProvider(mock, NAME)
  })

  after(async () => {
    if (mock) await mock.close()
  })

  it('stops offering the models of a disabled provider', async () => {
    await expect(await isOffered()).toBe(true)

    await goto(`/settings/providers/${NAME}`)
    await $(ACTIVE).click()
    await expect($(ACTIVE)).toHaveAttribute('data-state', 'unchecked')
    await expect(await isOffered()).toBe(false)

    await goto(`/settings/providers/${NAME}`)
    await $(ACTIVE).click()
    await expect($(ACTIVE)).toHaveAttribute('data-state', 'checked')
    await goto('/')
    await selectModel(mock.modelId)
  })
})
