import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { janUserDataDir } from './paths.js'

export const LOCAL_MODEL_ID = 'e2e-local-model'

/**
 * Puts a GGUF where an import would have left it. Written by hand because the
 * import dialog opens a native file picker, which this driver cannot reach.
 */
export function seedLocalModel(testHome: string, gguf: string) {
  if (!existsSync(gguf)) throw new Error(`JAN_E2E_GGUF: no file at ${gguf}`)
  const relative = ['llamacpp', 'models', LOCAL_MODEL_ID]
  const dir = join(janUserDataDir(testHome), ...relative)
  mkdirSync(dir, { recursive: true })
  copyFileSync(gguf, join(dir, 'model.gguf'))
  writeFileSync(
    join(dir, 'model.yml'),
    [
      `model_path: ${[...relative, 'model.gguf'].join('/')}`,
      `name: ${LOCAL_MODEL_ID}`,
      'size_bytes: 1000000',
      'embedding: false',
      '',
    ].join('\n')
  )
}
