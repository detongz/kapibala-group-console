import { createServer } from 'node:http'
import { Pool } from 'pg'
import { createServer as createVite } from 'vite'
import { clockProbe } from './probe.ts'

const port = Number(process.env.PORT ?? 15555)
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  connectionTimeoutMillis: 2500,
  statement_timeout: 2000,
  max: 2
})
pool.on('error', () => console.warn('Lost idle connection to development database.'))
const probe = clockProbe(async () => {
  const result = await pool.query<{ time: Date }>('select clock_timestamp() as time')
  return result.rows[0].time
})
const server = createServer()
const vite = await createVite({
  server: { middlewareMode: true, hmr: { server }, cors: false, fs: { deny: ['.env', '.env.*', '*.{crt,pem}', '**/.git/**', '**/server/**'] } }
})
server.on('request', (req, res) => {
  if (req.url?.startsWith('/_dev/')) return probe(req, res)
  vite.middlewares(req, res)
})
server.listen(port, '127.0.0.1', () => console.log('http://127.0.0.1:' + port))
async function shutdown() {
  server.close()
  await vite.close()
  await pool.end()
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
