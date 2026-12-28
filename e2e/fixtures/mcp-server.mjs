// A stdio MCP server with one tool, `leave_note`, which appends its `text`
// argument to the file named by JAN_E2E_NOTES. The side effect is the point: a
// spec can tell from the file whether a call really ran, whatever the UI says.
//
// Hand-written rather than built on the MCP SDK so the harness gains no
// dependency for four methods. Messages are one JSON object per line.
import { appendFileSync } from 'node:fs'
import { createInterface } from 'node:readline'

const notes = process.env.JAN_E2E_NOTES
if (!notes) throw new Error('JAN_E2E_NOTES must name the file to append to')

const answers = {
  'initialize': ({ protocolVersion }) => ({
    protocolVersion,
    capabilities: { tools: {} },
    serverInfo: { name: 'jan-e2e-notes', version: '1.0.0' },
  }),
  'ping': () => ({}),
  'tools/list': () => ({
    tools: [
      {
        name: 'leave_note',
        description: 'Append a note to the e2e notes file.',
        inputSchema: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
        },
      },
    ],
  }),
  'tools/call': ({ arguments: args }) => {
    appendFileSync(notes, `${args.text}\n`)
    return { content: [{ type: 'text', text: `noted: ${args.text}` }] }
  },
}

createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return // A notification, which takes no answer.
  const answer = answers[method]
  const body = answer
    ? { result: answer(params ?? {}) }
    : { error: { code: -32601, message: `no such method: ${method}` } }
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`)
})
