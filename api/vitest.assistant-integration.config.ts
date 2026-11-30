import { defineConfig } from 'vitest/config'

const connection = process.env.DATABASE_URL
if (!connection) throw new Error('DATABASE_URL must identify a disposable local assistant test database')
const url = new URL(connection)
if (!['localhost', '127.0.0.1'].includes(url.hostname) ||
  !/^\/(?:trovara_os_test|assistant_test_[a-z0-9_]+)$/.test(url.pathname)) {
  throw new Error('Refusing to run Assistant integration outside a local test database')
}

export default defineConfig({
  test: {
    include: [
      'src/routes/assistant-events-checkout.integration.ts',
      'src/routes/order-delivery-checkout.integration.ts',
    ],
    testTimeout: 20_000,
    hookTimeout: 20_000,
    env: { DATABASE_URL: connection, NODE_ENV: 'test' },
  },
})
