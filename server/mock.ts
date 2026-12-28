/**
 * Local demo switches. Include the marker in /simulate text (the agent echoes
 * it), or in /send directly. [timeout] commits the send but holds its HTTP
 * response for 60 s. The agent requests the same idempotency_key twice.
 * [rate-limit] returns 429 once per group and text, then accepts retries.
 * [duplicate] delivers each matching SSE frame twice with the same eventId.
 * [audit-fail] fails the audit. Change the text to rearm the rate limit.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { dirname } from 'node:path'

type Fields = Record<string, unknown>
type Group = {
  id: string
  members: string[]
  admins: string[]
  inviteLink?: string
  limited: string[]
}
type EventData = Fields & { eventId: number; type: string; groupId: string }
type Entry = { data: EventData; due: number; duplicate: boolean }
type State = { online: string[]; groups: Group[]; events: Entry[] }

class HttpError extends Error {
  status: number
  constructor(status: number, code: string) {
    super(code)
    this.status = status
  }
}

function object(value: unknown): Fields {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'INVALID_BODY')
  }
  return value as Fields
}

function field(body: Fields, name: string): string {
  const value = body[name]
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, 'INVALID_FIELD_' + name)
  return value
}

async function readBody(req: IncomingMessage) {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 2_000_000) throw new HttpError(413, 'BODY_TOO_LARGE')
    chunks.push(chunk)
  }
  if (!size) return {}
  return object(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}

function reply(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function blocks(message: Fields): Fields[] {
  return Array.isArray(message.content) ? message.content.map(object) : []
}

function agentTurn(body: Fields) {
  const expected:Record<string,string[]>={get_recent_messages:['limit'],send_message:['text','idempotency_key'],kick_user:['platform_user_id','reason'],finish:['summary']}
  if(!Array.isArray(body.tools)||body.tools.length!==4||Object.entries(expected).some(([name,keys])=>{
    const tool=(body.tools as any[]).find(t=>t?.name===name)
    const schema=tool?.input_schema
    return !tool?.description||schema?.type!=='object'||!Array.isArray(schema.required)||schema.required.length!==keys.length||
      keys.some(k=>!schema.required.includes(k)||!schema.properties?.[k])
  }))throw new HttpError(400,'TOOLS_INVALID')
  const runId = field(body, 'runId')
  if (!Array.isArray(body.messages)) throw new HttpError(400, 'INVALID_MESSAGES')
  const messages = body.messages.map(object)
  const first = messages.find(m => m.role === 'user')
  if (!first) throw new HttpError(400, 'NO_USER_MESSAGE')
  const { triggerMessages } = object(JSON.parse(field(blocks(first)[0] ?? {}, 'text')))
  if (!Array.isArray(triggerMessages)) throw new HttpError(400, 'INVALID_TRIGGER_MESSAGES')
  const last = triggerMessages.at(-1)
  const text = typeof last === 'string' ? last : last?.text
  const trigger = typeof text === 'string' ? text : ''
  const calls = messages.filter(m => m.role === 'assistant')
    .flatMap(blocks).filter(b => b.type === 'tool_use')
  function use(name: string, input: Fields) {
    return { stop_reason: 'tool_use', content: [{ type: 'tool_use', name, id: 'toolu_' + randomUUID(), input }] }
  }
  if (trigger.includes('[bad-json]')) {
    if (messages.length === 1) return {bad:true}
    if (!calls.length) return use('unavailable_tool',{})
    return {stop_reason:'end_turn',content:[{type:'text',text:'协议恢复完成'}]}
  }
  if (!calls.some(c => c.name === 'get_recent_messages')) {
    return use('get_recent_messages', { limit: 10 })
  }
  if (trigger.includes('[finish]')) return use('finish',{summary:'已查阅消息，无需回复。'})
  if (trigger.includes('[kick]')) {
    if (!calls.some(c=>c.name==='kick_user')) return use('kick_user', {platform_user_id:last.senderPlatformUserId,reason:'演示移除外部测试成员'})
    return use('finish',{summary:'已完成成员管理检查。'})
  }
  const sent = calls.filter(c => c.name === 'send_message').length
  if (sent === 0 || (sent === 1 && (trigger.includes('[timeout]')||trigger.includes('[late-504]')))) {
    return use('send_message', { text: '收到：' + trigger, idempotency_key: 'mock-' + runId })
  }
  return { stop_reason: 'end_turn', content: [{ type: 'text', text: '本轮处理结束。' }] }
}

function platform(accountId: string) {
  return 'mock-' + accountId
}

export async function startMock(port: number, file: string): Promise<() => void> {
  mkdirSync(dirname(file), { recursive: true })
  function load(): State {
    const saved = existsSync(file) ? readFileSync(file, 'utf8').trim() : ''
    return saved ? JSON.parse(saved) : { online: [], groups: [], events: [] }
  }
  let state = load()
  const clients = new Map<ServerResponse, number>()
  let timer: NodeJS.Timeout | undefined
  let closed = false

  // The log doubles as the outbox and the by-client-id receipt index.
  // Entries are appended in eventId order, including sends with reused IDs.
  function flush() {
    clearTimeout(timer)
    if (closed || !clients.size) return
    const now = Date.now()
    let next = Infinity
    for (const [res, since] of clients) {
      for (let i = since; i < state.events.length; i++) {
        const entry = state.events[i]!
        if (entry.due > now) {
          next = Math.min(next, entry.due)
          break
        }
        const { eventId, type } = entry.data
        const frame = `id: ${eventId}\nevent: ${type}\ndata: ${JSON.stringify(entry.data)}\n\n`
        res.write(entry.duplicate ? frame + frame : frame)
        clients.set(res, eventId)
      }
    }
    if (Number.isFinite(next)) timer = setTimeout(flush, next - now)
  }
  function save() {
    try {
      writeFileSync(file + '.tmp', JSON.stringify(state), { mode: 0o600 })
      renameSync(file + '.tmp', file)
    } catch (error) {
      state = load()
      throw error
    }
    clearTimeout(timer)
    timer = setTimeout(flush, 0)
  }
  function online(accountId: string) {
    if (!state.online.includes(accountId)) throw new HttpError(409, 'ACCOUNT_OFFLINE')
    return platform(accountId)
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const path = url.pathname.split('/').slice(1).map(decodeURIComponent)
    const [root, id, action, sub, clientId] = path
    const post = req.method === 'POST'
    const get = req.method === 'GET'
    if (get && url.pathname === '/media/sample') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Sample attachment\n')
      return
    }
    if (get && url.pathname === '/events') {
      const since = Number(url.searchParams.get('since') ?? req.headers['last-event-id'] ?? 0)
      if (!Number.isSafeInteger(since) || since < 0) throw new HttpError(400, 'INVALID_CURSOR')
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
      res.flushHeaders()
      clients.set(res, since)
      res.on('close', () => clients.delete(res))
      flush()
      return
    }
    const body = post ? await readBody(req) : {}
    if (closed) return
    if (post && url.pathname === '/agent/turn') {
      const turn = agentTurn(body)
      if ('bad' in turn && turn.bad) { res.writeHead(200);res.end('{bad');return }
      return reply(res,turn)
    }
    if (post && url.pathname === '/agent/audit') {
      if(field(body,'text').includes('[audit-block]')) return reply(res,{},500)
      const fail = field(body, 'text').includes('[audit-fail]')
      return reply(res, fail ? { verdict: 'fail', reason: '命中模拟审核拦截词' } : { verdict: 'pass', reason: '审核通过' })
    }
    if (post && root === 'accounts' && id && path.length === 3) {
      if (action === 'connect') {
        if (!state.online.includes(id)) state.online.push(id)
        save()
        return reply(res, { platformUserId: platform(id) })
      }
      if (action === 'disconnect') {
        state.online = state.online.filter(a => a !== id)
        save()
        return reply(res, { ok: true })
      }
    }
    if (post && url.pathname === '/groups') {
      const creator = online(field(body, 'creatorAccountId'))
      const groupId = 'group-' + randomUUID()
      state.groups.push({ id: groupId, members: [creator], admins: [creator], limited: [] })
      save()
      return reply(res, { groupId })
    }
    if (root !== 'groups' || !id) throw new HttpError(404, 'NOT_FOUND')
    const group = state.groups.find(g => g.id === id)
    if (!group) throw new HttpError(404, 'GROUP_NOT_FOUND')
    const groupId = group.id
    function emit(type: string, fields: Fields, duplicate = false) {
      const data = { eventId: state.events.length + 1, type, groupId, ...fields }
      state.events.push({ data, due: Date.now() + ((body.text as string | undefined)?.includes?.('[pending]') ? 650 : 40), duplicate })
    }
    if (get && path.length === 5 && action === 'messages' && sub === 'by-client-id' && clientId) {
      const receipt = state.events.find(({ data }) => Number(data.visibleAt??0)<=Date.now() &&
        data.groupId === groupId && data.type === 'message_sent' && data.clientMsgId === clientId)?.data
      if (!receipt) throw new HttpError(404, 'MESSAGE_NOT_FOUND')
      return reply(res, { msgId: receipt.msgId, sentAt: receipt.sentAt })
    }
    if (path.length !== 3) throw new HttpError(404, 'NOT_FOUND')
    if (get && action === 'members') return reply(res, group.members.map(platformUserId => ({ platformUserId })))
    if (!post) throw new HttpError(404, 'NOT_FOUND')
    if (action === 'invite') {
      group.inviteLink = 'mock://invite/' + randomUUID()
      save()
      return reply(res, { inviteLink: group.inviteLink, readyAfterMs: 0 })
    }
    if (action === 'join') {
      const platformUserId = online(field(body, 'accountId'))
      if (field(body, 'inviteLink') !== group.inviteLink) throw new HttpError(409, 'INVALID_INVITE')
      if (!group.members.includes(platformUserId)) {
        group.members.push(platformUserId)
        emit('member_joined', { platformUserId })
        save()
      }
      return reply(res, { accepted: true }, 202)
    }
    if (action === 'promote' || action === 'kick') {
      const by = online(field(body, 'byAccountId'))
      if (action==='kick' && !group.members.includes(group.admins[0]!)) throw new HttpError(409,'OWNER_LEFT')
      if (!group.admins.includes(by)) throw new HttpError(403, 'NO_PERMISSION')
    }
    if (action === 'promote') {
      const target = platform(field(body, 'accountId'))
      if (!group.members.includes(target)) throw new HttpError(409, 'NOT_MEMBER')
      if (!group.admins.includes(target)) group.admins.push(target)
      save()
      return reply(res, { promoted: true })
    }
    if (action === 'kick' || action === 'leave') {
      const platformUserId = action === 'kick' ? field(body, 'targetPlatformUserId') : online(field(body, 'accountId'))
      if (!group.members.includes(platformUserId)) throw new HttpError(409, 'NOT_MEMBER')
      group.members = group.members.filter(m => m !== platformUserId)
      group.admins = group.admins.filter(m => m !== platformUserId)
      emit('member_left', { platformUserId })
      save()
      return reply(res, action === 'kick' ? { kicked: true } : { left: true })
    }
    if (action === 'send' || action === 'simulate') {
      const text = field(body, 'text')
      const duplicate = text.includes('[duplicate]')
      const msgId = 'msg-' + randomUUID()
      const sentAt = new Date().toISOString()
      let senderPlatformUserId = 'external-' + groupId
      if(action==='simulate' && text.includes('[kick]') && !group.members.includes(senderPlatformUserId)){
        group.members.push(senderPlatformUserId)
        emit('member_joined',{platformUserId:senderPlatformUserId})
      }
      if (action === 'send') {
        senderPlatformUserId = online(field(body, 'accountId'))
        if (!group.members.includes(senderPlatformUserId)) throw new HttpError(409, 'NOT_MEMBER')
        const clientMsgId = field(body, 'clientMsgId')
        if (text.includes('[rate-limit]') && !group.limited.includes(text)) {
          group.limited.push(text)
          save()
          res.setHeader('Retry-After', '1')
          return reply(res, { code: 'RATE_LIMITED', retryAfterMs: 1000, retryAfterSeconds:1 }, 429)
        }
        emit('message_sent', { clientMsgId, msgId, sentAt }, duplicate)
      }
      const mediaUrl = action === 'simulate' && text.includes('[media]') ? '/media/sample' : undefined
      emit('message', { msgId, senderPlatformUserId, text, sentAt, mediaUrl }, duplicate)
      save()
      if(action==='send'&&text.includes('[late-504]')){
        for(const entry of state.events.slice(-2)){
          entry.due=Date.now()+1500
          entry.data.visibleAt=entry.due
          entry.data.sentAt=new Date(entry.due).toISOString()
        }
        save()
        return reply(res,{code:'NETWORK_TIMEOUT'},504)
      }
      const accepted = () => reply(res, { accepted: true }, 202)
      if (action === 'send' && text.includes('[timeout]')) {
        const delay = setTimeout(accepted, 60_000).unref()
        res.once('close', () => clearTimeout(delay))
        return
      }
      return accepted()
    }
    throw new HttpError(404, 'NOT_FOUND')
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      if (res.headersSent) return res.destroy()
      if (err instanceof HttpError) return reply(res, { code: err.message }, err.status)
      if (err instanceof SyntaxError || err instanceof URIError) return reply(res, { code: 'INVALID_REQUEST' }, 400)
      reply(res, { code: 'INTERNAL_ERROR' }, 500)
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  return () => {
    closed = true
    clearTimeout(timer)
    for (const res of clients.keys()) res.end()
    server.close()
    server.closeAllConnections()
  }
}
