import { fileURLToPath } from 'node:url'
import { defineVitestProject } from '@nuxt/test-utils/config'
import { quickpickle } from 'quickpickle'
import { defineConfig } from 'vitest/config'

const root = fileURLToPath(new URL('.', import.meta.url))

export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      include: ['app/**/*.{ts,vue}', 'server/**/*.ts', 'shared/**/*.ts'],
      exclude: ['**/*.test.ts', 'app/test/**', 'server/test/**', 'app/components/ui/**', 'app/app.vue', 'app/layouts/**'],
      reportsDirectory: '.cache/coverage',
      reporter: ['text-summary', 'text'],
    },
    projects: [
      {
        test: {
          name: 'server',
          include: ['server/**/*.test.ts', 'shared/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        plugins: [quickpickle()],
        test: {
          name: 'logic',
          include: ['logic/features/**/*.feature'],
          setupFiles: ['logic/steps/transfer.steps.ts', 'logic/steps/auth.steps.ts'],
          environment: 'node',
        },
      },
      await defineVitestProject({
        test: {
          name: 'app',
          include: ['app/**/*.test.ts'],
          environment: 'nuxt',
          environmentOptions: {
            nuxt: { rootDir: root, domEnvironment: 'happy-dom' },
          },
        },
      }),
    ],
  },
})
