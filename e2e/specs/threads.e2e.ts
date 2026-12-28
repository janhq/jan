import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { browser, expect, $, $$ } from '@wdio/globals'

import {
  ASSISTANT_MESSAGES,
  startThread,
  sendPrompt,
  USER_MESSAGES,
  waitForStreamToFinish,
} from '../helpers/chat.js'
import {
  clickWhenReady,
  dialogButton,
  pickFromMenu,
  waitForDialogToClose,
} from '../helpers/interactions.js'
import {
  MOCK_REPLY_PREFIX,
  MOCK_TITLE,
  startMockOpenAI,
  type MockOpenAI,
} from '../helpers/mock-openai.js'
import { goto, reloadInto, waitForPath } from '../helpers/navigation.js'
import { janUserDataDir } from '../helpers/paths.js'
import {
  configureMockProvider,
  denyAnalyticsConsent,
  selectModel,
} from '../helpers/provider.js'

const testHome = process.env.JAN_E2E_HOME!
const threadDir = (id: string) => join(janUserDataDir(testHome), 'threads', id)

const RENAMED = 'Quarterly heron census'

/** Managing conversations. The tests share two threads and run in order. */
describe('thread management', () => {
  let mock: MockOpenAI
  let first = ''
  let second = ''

  before(async () => {
    mock = await startMockOpenAI({ modelId: 'jan-e2e-threads' })
    await $('#root').waitForExist({ timeout: 60_000 })
    await configureMockProvider(mock, 'e2e-threads-provider')
    await denyAnalyticsConsent({ required: false })

    for (const prompt of ['first managed thread', 'second managed thread']) {
      await goto('/')
      await selectModel(mock.modelId)
      const id = await startThread(prompt)
      await waitForStreamToFinish()
      // Wait out the generated title: it lands in the background, and arriving
      // after the rename below it would be indistinguishable from a lost one.
      await expect($(`[data-testid="thread-row-${id}"]`)).toHaveText(
        expect.stringContaining(MOCK_TITLE)
      )
      if (first) second = id
      else first = id
    }
  })

  after(async () => {
    if (mock) await mock.close()
  })

  it('renames a thread, and keeps the name across a reload', async () => {
    const row = `[data-testid="thread-row-${first}"]`
    await pickFromMenu(`[data-testid="thread-menu-${first}"]`, 'Rename')
    const input = await $('input[aria-label="Thread Title"]')
    await input.waitForDisplayed({ timeout: 30_000 })
    // The dialog fills and selects the field on a 100ms timer; typing before it
    // fires would have the old title put back over the new one.
    await expect(input).toHaveValue(MOCK_TITLE)
    await browser.waitUntil(async () => input.isFocused())
    await input.setValue(RENAMED)
    await clickWhenReady(dialogButton('Rename'))
    await waitForDialogToClose()
    await expect($(row)).toHaveText(expect.stringContaining(RENAMED))

    await browser.waitUntil(
      () =>
        JSON.parse(readFileSync(join(threadDir(first), 'thread.json'), 'utf8'))
          .title === RENAMED,
      { timeout: 30_000, timeoutMsg: 'the new title never reached thread.json' }
    )
    await reloadInto('/')
    await expect($(row)).toHaveText(expect.stringContaining(RENAMED))
  })

  it('finds a thread by title and opens it', async () => {
    // Somewhere else first, or landing on the thread would prove nothing.
    await goto(`/threads/${second}`)
    await clickWhenReady('//button[contains(normalize-space(), "Search")]')
    const search = await $('input[placeholder="Search threads..."]')
    await search.waitForDisplayed({ timeout: 30_000 })
    await search.setValue('heron')

    const result = `//*[@role="dialog"]//button[contains(., "${RENAMED}")]`
    await $(result).waitForDisplayed({ timeout: 30_000 })
    // The other thread must be filtered out, not merely listed second.
    await expect(
      $(`//*[@role="dialog"]//button[contains(., "${MOCK_TITLE}")]`)
    ).not.toBeExisting()

    await clickWhenReady(result)
    await waitForPath(`/threads/${first}`)
    await expect($(USER_MESSAGES)).toHaveText(
      expect.stringContaining('first managed thread')
    )
  })

  it('shows a provider error, and the thread still works after it', async () => {
    await goto(`/threads/${second}`)
    const message = 'e2e quota exhausted for this key'
    mock.failWith = { status: 400, message }
    try {
      await sendPrompt('this turn is refused')
      await $(`//*[contains(text(), "${message}")]`).waitForDisplayed({
        timeout: 60_000,
        timeoutMsg:
          "the provider refused the turn and its reason never reached the page",
      })
    } finally {
      mock.failWith = undefined
    }

    await sendPrompt('this turn is answered')
    await browser.waitUntil(
      async () => {
        const replies = await $$(ASSISTANT_MESSAGES).getElements()
        const last = replies[replies.length - 1]
        return (await last.getText()).includes(
          MOCK_REPLY_PREFIX + 'this turn is answered'
        )
      },
      { timeout: 60_000, timeoutMsg: 'the thread never recovered' }
    )
  })

  it('deletes every thread, from the sidebar and from disk', async () => {
    const dirs = [first, second].map(threadDir)
    for (const dir of dirs) await expect(existsSync(dir)).toBe(true)

    // The group's own menu, not a row's: it is the one directly under the
    // sidebar group that holds the threads.
    await pickFromMenu(
      '//*[@data-sidebar="group"][.//*[starts-with(@data-testid, "thread-row-")]]/button[@data-sidebar="group-action"]',
      'Delete All'
    )
    await clickWhenReady('[role="dialog"] button[aria-label="Delete All"]')

    await expect(
      $('[data-testid^="thread-row-"]')
    ).not.toBeExisting()
    await browser.waitUntil(() => dirs.every((dir) => !existsSync(dir)), {
      timeout: 30_000,
      timeoutMsg: 'a deleted thread is still on disk, so it would come back',
    })
    await reloadInto('/')
    await expect($('[data-testid^="thread-row-"]')).not.toBeExisting()
  })
})
