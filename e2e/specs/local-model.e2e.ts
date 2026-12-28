import { browser, expect, $, $$ } from '@wdio/globals'

import { ASSISTANT_MESSAGES, SEND_BUTTON, sendPrompt } from '../helpers/chat.js'
import { goto } from '../helpers/navigation.js'
import { LOCAL_MODEL_ID } from '../helpers/local-model.js'
import { denyAnalyticsConsent, selectModel } from '../helpers/provider.js'

/**
 * A chat with a local model, through whichever engine worker the app resolves.
 *
 * Runs only when JAN_E2E_GGUF names a model file (see wdio.conf.ts). The model
 * the `tiny-gguf` example writes is enough: it answers with noise, so this
 * asserts that a reply was generated and never what it says.
 */

/** A finished reply: the composer is back and the last bubble has text. */
async function waitForReply(count: number) {
  await browser.waitUntil(
    async () => {
      const replies = await $$(ASSISTANT_MESSAGES).getElements()
      if (replies.length !== count) return false
      const text = await replies[count - 1].getText()
      return text.trim().length > 0 && (await $(SEND_BUTTON).isExisting())
    },
    {
      timeout: 120_000,
      timeoutMsg: `the local model never finished reply ${count}`,
    }
  )
}

describe('local model', () => {
  before(async () => {
    await $('#root').waitForExist({ timeout: 60_000 })
    await goto('/')
    await denyAnalyticsConsent({ required: false })
  })

  it('loads the model on the first message and streams a reply', async () => {
    await selectModel(LOCAL_MODEL_ID)
    await sendPrompt('hello from the e2e suite')
    await waitForReply(1)
  })

  it('answers a second turn in the same thread', async () => {
    await sendPrompt('and again')
    await waitForReply(2)
    await expect(browser).toHaveUrl(expect.stringContaining('/threads/'))
  })
})
