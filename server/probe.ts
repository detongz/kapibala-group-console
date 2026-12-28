import type { RequestListener } from 'node:http'

export function clockProbe(readTime: () => Promise<Date>): RequestListener {
  return async (request, response) => {
    response.setHeader('Cache-Control', 'no-store')
    if (request.url !== '/_dev/clock') {
      response.writeHead(404).end()
      return
    }
    if (request.method !== 'GET') {
      response.writeHead(405, { Allow: 'GET' }).end()
      return
    }
    response.setHeader('Content-Type', 'application/json')
    try {
      const time = await readTime()
      response.end(JSON.stringify({ time: time.toISOString() }))
    } catch {
      response.writeHead(503).end(JSON.stringify({ time: null }))
    }
  }
}
