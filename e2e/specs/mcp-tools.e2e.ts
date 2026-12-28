import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import { browser, expect, $, $$ } from '@wdio/globals'

import { sendPrompt, waitForStreamToFinish } from '../helpers/chat.js'
import {
  clickWhenReady,
  dialogButton,
  waitForDialogToClose,
} from '../helpers/interactions.js'
import {
  startMockOpenAI,
  type MockOpenAI,
} from '../helpers/mock-openai.js'
import { goto } from '../helpers/navigation.js'
import {
  configureMockProvider,
  denyAnalyticsConsent,
  enableToolCalls,
  selectModel,
} from '../helpers/provider.js'

const SERVER = 'e2e-notes'
const SCRIPT = join(import.meta.dirname, '../fixtures/mcp-server.mjs')
const NOTES = join(process.env.JAN_E2E_HOME!, 'tmp', 'e2e-notes.txt')

const notes = () =>
  existsSync(NOTES) ? readFileSync(NOTES, 'utf8').trim().split('\n') : []

const DENY = '//button[normalize-space()="Deny"]'
const ALLOW_ONCE = '//button[normalize-space()="Allow Once"]'

/**
 * The permission prompt in front of a tool call, checked against what the tool
 * did rather than against what the page says it did: a refusal that still ran
 * the tool would look right on screen. The tests share a thread, in order.
 */
describe('MCP tool permissions', () => {
  let mock: MockOpenAI

  before(async () => {
    mock = await startMockOpenAI({ modelId: 'jan-e2e-mcp' })
    await $('#root').waitForExist({ timeout: 60_000 })
    await configureMockProvider(mock, 'e2e-mcp-provider')
    await enableToolCalls()
    await denyAnalyticsConsent({ required: false })

    await goto('/settings/mcp-servers')
    await clickWhenReady('//button[normalize-space()="Add MCP Server"]')
    const field = (placeholder: string) =>
      $(`[role="dialog"] input[placeholder="${placeholder}"]`)
    await field('Enter server name').waitForDisplayed({ timeout: 30_000 })
    await field('Enter server name').setValue(SERVER)
    // This very node: the app's environment need not have one on its PATH.
    await field('Enter command (uvx or npx)').setValue(process.execPath)
    await field('Argument 1').setValue(SCRIPT)
    await field('Key').setValue('JAN_E2E_NOTES')
    await field('Value').setValue(NOTES)
    await clickWhenReady(dialogButton('Save'))
    // Saving starts the server, and the dialog stays up if it will not start.
    await waitForDialogToClose()

    await goto('/')
    await selectModel(mock.modelId)
  })

  after(async () => {
    if (mock) await mock.close()
  })

  /** Have the model ask for the tool, and wait for the prompt that must stop it. */
  async function askForNote(text: string) {
    mock.toolCall = { name: 'leave_note', args: { text } }
    await sendPrompt(`please leave the note ${text}`)
    await $(DENY).waitForDisplayed({
      timeout: 60_000,
      timeoutMsg:
        'the model asked for a tool and no permission prompt appeared. If the ' +
        'page shows an error from the mock, the tool was never offered.',
    })
    await expect(notes()).not.toContain(text)
  }

  /** The nth result sent back to the model, once it has been. */
  async function toolResult(n: number) {
    await browser.waitUntil(() => mock.toolResults.length >= n, {
      timeout: 60_000,
      timeoutMsg: `the model never received tool result ${n}`,
    })
    await waitForStreamToFinish()
    return mock.toolResults[n - 1]
  }

  it('does not run a tool the user denies', async () => {
    await askForNote('denied-note')
    await clickWhenReady(DENY)
    await expect(await toolResult(1)).toContain('denied')
    await expect(notes()).not.toContain('denied-note')
  })

  it('runs a tool allowed once, and returns its result', async () => {
    await askForNote('allowed-note')
    await clickWhenReady(ALLOW_ONCE)
    await expect(await toolResult(2)).toContain('noted: allowed-note')
    await expect(notes()).toEqual(['allowed-note'])
  })

  it('asks again the next time', async () => {
    await askForNote('second-denied-note')
    await clickWhenReady(DENY)
    await toolResult(3)
    await expect(notes()).toEqual(['allowed-note'])
    await expect($$(DENY)).toBeElementsArrayOfSize(0)
  })
})
