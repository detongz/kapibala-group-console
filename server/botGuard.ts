import { createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'
import type { IncomingMessage } from 'node:http'
import { fail } from './store.ts'

export const botGuardEnabled = process.env.PUBLIC_BOT_GUARD === '1'
const site = process.env.TURNSTILE_SITE_KEY?.trim()
const secret = process.env.TURNSTILE_SECRET_KEY?.trim()
if (botGuardEnabled && Boolean(site) !== Boolean(secret))
  throw Error('Configure both Turnstile keys or neither')
export const turnstileSiteKey = botGuardEnabled && site && secret ? site : null

const signingKey = randomBytes(32)
const issued = new Map<string, number>()
const limits = new Map<string, { until: number, count: number }>()
let pruneAt = 0
const lifetime = 90_000

function reject(): never { fail(403, 'BOT_VERIFICATION_REQUIRED') }

export function clientIp(req: IncomingMessage) {
  const peer = req.socket.remoteAddress || 'unknown'
  const real = req.headers['x-real-ip']
  if (process.env.TRUST_PROXY === '1' && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer) &&
      typeof real === 'string' && isIP(real)) return real
  return peer
}

// Fixed one-minute windows, with a hard bound even under high address churn.
export function rateLimit(ip: string, category: 'login' | 'challenge' | 'write' | 'read') {
  if (!botGuardEnabled) return
  const now = Date.now()
  if (now >= pruneAt) {
    pruneAt = now + 15_000
    for (const [key, row] of limits) if (row.until <= now) limits.delete(key)
    for (const [key, until] of issued) if (until <= now) issued.delete(key)
  }
  const key = category + ':' + ip
  let entry = limits.get(key)
  if (!entry || entry.until <= now) {
    if (limits.size >= 20_000) fail(429, 'RATE_LIMITED')
    entry = { until: now + 60_000, count: 0 }
    limits.set(key, entry)
  }
  const max = { login: 10, challenge: 120, write: 60, read: 900 }[category]
  if (++entry.count > max) fail(429, 'RATE_LIMITED', { retryAfterSeconds: Math.ceil((entry.until - now) / 1000) })
}

function sign(ip: string, purpose: string, id: string, expires: number) {
  return createHmac('sha256', signingKey).update(JSON.stringify([ip, purpose, id, expires])).digest()
}

function issue(ip: string, purpose: string) {
  if (issued.size >= 20_000) fail(429, 'RATE_LIMITED')
  const id = randomBytes(24).toString('base64url')
  const expires = Date.now() + lifetime
  issued.set(id, expires)
  const mac = sign(ip, purpose, id, expires).toString('base64url')
  return { token: id + '.' + mac, expiresAt: expires }
}

function consume(ip: string, purpose: string, token: string) {
  if (!/^[\w-]{32}\.[\w-]{43}$/.test(token)) reject()
  const [id, encoded] = token.split('.')
  const expires = issued.get(id)
  // Claim synchronously before validating the answer. Each puzzle gets one attempt.
  issued.delete(id)
  if (!expires || expires <= Date.now() ||
      !timingSafeEqual(sign(ip, purpose, id, expires), Buffer.from(encoded, 'base64url'))) reject()
}

export function challenge(ip: string, method: string, body: any) {
  if (!botGuardEnabled || turnstileSiteKey) fail(404, 'NOT_FOUND')
  if (method === 'GET') {
    const a = randomInt(2, 16), b = randomInt(1, 10)
    const result = a + b
    const alternatives = new Set<number>()
    while (alternatives.size < 2) {
      const n = randomInt(Math.max(1, result - 4), result + 5)
      if (n !== result) alternatives.add(n)
    }
    const choices = [...alternatives]
    choices.splice(randomInt(3), 0, result)
    return { ...issue(ip, 'answer:' + result), question: a + ' + ' + b, choices }
  }
  if (method !== 'POST' || typeof body.token !== 'string' || !Number.isInteger(body.answer)) reject()
  consume(ip, 'answer:' + body.answer, body.token)
  return issue(ip, 'login')
}

export async function verifyLogin(ip: string, token: unknown, host: string) {
  if (!botGuardEnabled) return
  if (typeof token !== 'string' || !token || token.length > 2048) reject()
  if (!turnstileSiteKey) return consume(ip, 'login', token)
  // Siteverify atomically redeems a Turnstile token. Never fall back on network failure.
  try {
    const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(6000),
      body: new URLSearchParams({ secret: secret!, response: token, remoteip: ip }),
    })
    if (response.ok) {
      const result = await response.json() as { success?: boolean, hostname?: string, action?: string }
      if (result.success === true && result.hostname === new URL('https://' + host).hostname &&
          result.action === 'console_login') return
    }
  } catch { /* Reject without logging credentials, tickets or upstream responses. */ }
  reject()
}
