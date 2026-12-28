import { browser, expect, $ } from '@wdio/globals'

import {
  startThread,
  waitForStreamToFinish,
} from '../helpers/chat.js'
import {
  clickWhenReady,
  dialogButton,
  pickFromMenu,
  waitForDialogToClose,
} from '../helpers/interactions.js'
import {
  startMockOpenAI,
  type MockOpenAI,
} from '../helpers/mock-openai.js'
import { goto, reloadInto, waitForPath } from '../helpers/navigation.js'
import {
  configureMockProvider,
  denyAnalyticsConsent,
  selectModel,
} from '../helpers/provider.js'

const ASSISTANT = 'E2E Archivist'
const INSTRUCTIONS = 'Answer only in the voice of a careful e2e archivist.'
const PROJECT = 'E2E Archive'

/**
 * An assistant's instructions are invisible in the transcript, so whether they
 * reach the model can only be read off the request. The tests run in order.
 */
describe('assistants and projects', () => {
  let mock: MockOpenAI
  let projectPath = ''

  before(async () => {
    mock = await startMockOpenAI({ modelId: 'jan-e2e-assistants' })
    await $('#root').waitForExist({ timeout: 60_000 })
    await configureMockProvider(mock, 'e2e-assistants-provider')
    await denyAnalyticsConsent({ required: false })
    await goto('/')
    await selectModel(mock.modelId)
  })

  after(async () => {
    if (mock) await mock.close()
  })

  it('creates an assistant and keeps it across a reload', async () => {
    await goto('/settings/assistant')
    await clickWhenReady('//button[normalize-space()="Add Assistant"]')
    const name = await $('[role="dialog"] input[placeholder="Enter name"]')
    await name.waitForDisplayed({ timeout: 30_000 })
    await name.setValue(ASSISTANT)
    await $(
      '[role="dialog"] textarea[placeholder="Enter instructions"]'
    ).setValue(INSTRUCTIONS)
    await clickWhenReady(dialogButton('Save'))
    await waitForDialogToClose()

    const listed = `//span[normalize-space()="${ASSISTANT}"]`
    await expect($(listed)).toBeDisplayed()
    await reloadInto('/settings/assistant')
    await expect($(listed)).toBeDisplayed()
  })

  it("sends the assistant's instructions with a project's chats", async () => {
    await goto('/')
    await clickWhenReady('//button[contains(normalize-space(), "New project")]')
    const name = await $(
      '[role="dialog"] input[placeholder="Enter project name..."]'
    )
    await name.waitForDisplayed({ timeout: 30_000 })
    await name.setValue(PROJECT)
    await pickFromMenu(
      dialogButton('Select an assistant (optional)'),
      ASSISTANT
    )
    await clickWhenReady(dialogButton('Create'))
    await waitForDialogToClose()

    await browser.waitUntil(
      async () => {
        projectPath = await browser.execute(() => window.location.pathname)
        return projectPath.startsWith('/project/')
      },
      { timeoutMsg: 'creating the project never opened it' }
    )

    await startThread('which voice are you using')
    await waitForStreamToFinish()
    const last = mock.streamedSystemPrompts.length - 1
    await expect(mock.streamedPrompts[last]).toContain(
      'which voice are you using'
    )
    await expect(mock.streamedSystemPrompts[last]).toContain(INSTRUCTIONS)
  })

  it('keeps the project and its chat across a reload', async () => {
    await reloadInto('/')
    await clickWhenReady(
      `//a[starts-with(@href, "/project/")][normalize-space()="${PROJECT}"]`
    )
    await waitForPath(projectPath)
    await expect(
      $('//*[starts-with(@data-testid, "thread-row-")][contains(., "which voice are you using")]')
    ).toBeDisplayed()
  })
})
