import { defineConfig } from 'vitest/config'

const connection = process.env.CHECKOUT_TEST_DATABASE_URL
if (!connection) throw new Error('CHECKOUT_TEST_DATABASE_URL must point to a disposable local checkout database')
const url = new URL(connection)
if (
  url.protocol !== 'postgresql:' ||
  !['127.0.0.1', 'localhost'].includes(url.hostname) ||
  !/^\/(?:checkout_test(?:_[a-z0-9_]+)?|trovara_os_test)$/.test(url.pathname) ||
  url.search || url.hash
) throw new Error('Refusing to run checkout integration against a non-test database')

export default defineConfig({
  test: {
    include: ['src/**/*checkout*.integration.ts'],
    env: { DATABASE_URL: connection, NODE_ENV: 'test' },
    testTimeout: 20_000,
    hookTimeout: 20_000,
    fileParallelism: false,
  },
})
