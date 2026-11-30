import fs from 'node:fs'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  plugins: [
    {
      name: 'css-as-text',
      enforce: 'pre',
      load(id) {
        if (id.endsWith('.css')) {
          const text = fs.readFileSync(id, 'utf8')
          return `export default ${JSON.stringify(text)}`
        }
        return null
      },
    },
  ],
})
