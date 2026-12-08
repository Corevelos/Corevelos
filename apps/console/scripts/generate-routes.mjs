import { fileURLToPath } from 'node:url'
import { getConfig, Generator } from '@tanstack/router-generator'

const root = fileURLToPath(new URL('..', import.meta.url))
const config = getConfig({ target: 'react', autoCodeSplitting: true }, root)

await new Generator({ config, root }).run()
