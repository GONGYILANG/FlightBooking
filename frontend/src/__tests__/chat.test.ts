import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { createPinia, setActivePinia } from 'pinia'
import { setAccessToken, setUnauthorizedHandler } from '../api.ts'
import { useChatStore } from '../stores/chat.ts'
import type { ChatMessage, ChatSession } from '../types.ts'

const date = '2026-09-22T10:00:00.000Z'
const events = [
  {
    tool: 'search_airports' as const,
    result: {
      ok: true,
      status: 200,
      data: {
        airports: [
          {
            id: 'airport',
            iataCode: 'PEK',
            name: 'Beijing',
            cityName: 'Beijing',
            countryCode: 'CN',
            timezone: 'Asia/Shanghai',
          },
        ],
      },
    },
  },
]

function savedPair(userContent = 'Find Beijing airports'): ChatMessage[] {
  return [
    { id: crypto.randomUUID(), role: 'user', content: userContent, createdAt: date },
    {
      id: crypto.randomUUID(),
      role: 'assistant',
      content: 'Choose an airport.',
      events,
      createdAt: date,
    },
  ]
}

function session(id: string, messages = savedPair()): ChatSession {
  return {
    sessionId: id,
    title: `Conversation ${id}`,
    updatedAt: date,
    lastAccess: date,
    messages,
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function sseResponse(lines: string[]) {
  const encoder = new TextEncoder()
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const line of lines) controller.enqueue(encoder.encode(line))
        controller.close()
      },
    }),
    { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
  )
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

class Server {
  sessions = new Map<string, ChatSession>()
  posts: Array<{ sessionId: string; requestId: string; message: string }> = []
  mode: 'ok' | 'offline' | 'pre-stream-503' | 'stream-error' = 'ok'
  listFails = false
  deleteFails = false
  fetch = async (input: string | URL | Request, init: RequestInit = {}) => {
    const path = String(input)
    assert.equal(new Headers(init.headers).get('Authorization'), 'Bearer test-token')
    if (path === '/chat-api/chat/sessions') {
      if (this.listFails) return json({ detail: { message: 'List unavailable' } }, 503)
      return json({
        data: {
          sessions: [...this.sessions.values()].map((item) => ({
            sessionId: item.sessionId,
            title: item.title,
            updatedAt: item.updatedAt,
            lastAccess: item.lastAccess,
          })),
        },
      })
    }
    if (path.startsWith('/chat-api/chat/sessions/')) {
      const item = this.sessions.get(decodeURIComponent(path.split('/').at(-1)!))
      return item
        ? json({ data: { session: item } })
        : json({ detail: { code: 'SESSION_NOT_FOUND', message: 'Not found' } }, 404)
    }
    if (init.method === 'DELETE') {
      if (this.deleteFails) return json({ detail: { message: 'Deletion failed' } }, 503)
      this.sessions.delete(path.split('/').at(-1)!)
      return new Response(null, { status: 204 })
    }
    assert.equal(path, '/chat-api/chat')
    const body = JSON.parse(String(init.body))
    this.posts.push(body)
    if (this.mode === 'offline') throw new TypeError('Network offline')
    if (this.mode === 'pre-stream-503')
      return json({ detail: { code: 'BACKEND_UNAVAILABLE', message: 'Backend down' } }, 503)

    const item = this.sessions.get(body.sessionId) ?? session(body.sessionId, [])
    if (!item.messages.length) item.title = body.message.slice(0, 80)
    item.messages.push({
      id: crypto.randomUUID(),
      role: 'user',
      content: body.message,
      createdAt: date,
    })
    this.sessions.set(item.sessionId, item)

    if (this.mode === 'stream-error') {
      return sseResponse([
        'event: error\ndata: {"code":"AI_RESPONSE_ERROR","message":"Provider stopped"}\n\n',
      ])
    }

    item.messages.push({
      id: crypto.randomUUID(),
      role: 'assistant',
      content: 'Choose an airport.',
      events,
      createdAt: date,
    })
    return sseResponse([
      'event: tool_start\ndata: {"tool":"search_airports"}\n\n',
      'event: delta\ndata: {"content":"Choose "}\n\n',
      'event: delta\ndata: {"content":"an airport."}\n\n',
      `event: done\ndata: ${JSON.stringify({ events, createdAt: date })}\n\n`,
    ])
  }
}

let server: Server
beforeEach(() => {
  setActivePinia(createPinia())
  const storage = new Map<string, string>()
  Object.defineProperty(globalThis, 'sessionStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
      removeItem: (key: string) => storage.delete(key),
    },
  })
  setAccessToken('test-token')
  setUnauthorizedHandler(() => useChatStore().clearAll())
  server = new Server()
  globalThis.fetch = server.fetch
})

test('load current-user summaries and restore flat messages with createdAt and cards', async () => {
  const first = savedPair('First')
  const second = savedPair('Second')
  server.sessions.set('a', session('a', [...first, ...second]))
  server.sessions.set('b', session('b'))
  sessionStorage.setItem('flight-booking-chat', '[{"title":"Wrong account"}]')
  const chat = useChatStore()
  await chat.initialize()
  assert.equal(chat.sessions.length, 2)
  assert.equal(chat.currentId, 'a')
  assert.deepEqual(
    chat.messages.map((msg) => msg.role),
    ['user', 'assistant', 'user', 'assistant'],
  )
  assert.equal(chat.messages[0]?.createdAt, date)
  assert.deepEqual(chat.messages[1]?.events, events)
  assert.equal(chat.canSend, true)
})

test('streaming updates assistant content incrementally, attaches cards on done, and restores cleanly', async () => {
  const chat = useChatStore()
  await chat.initialize()
  const id = chat.currentId
  chat.createConversation()
  assert.equal(chat.currentId, id, 'Reuse an empty draft')
  await chat.send('Search for two seats')
  assert.equal(server.posts.length, 1)
  assert.equal(chat.isPersisted, true)
  assert.equal(chat.activeTool, '')
  assert.equal(chat.messages.length, 2)
  assert.equal(chat.messages[0]?.content, 'Search for two seats')
  assert.equal(chat.messages[1]?.content, 'Choose an airport.')
  assert.equal(chat.messages[1]?.createdAt, date)
  assert.deepEqual(chat.messages[1]?.events, events)
  assert.equal(sessionStorage.getItem('flight-booking-chat'), null)

  setActivePinia(createPinia())
  const restored = useChatStore()
  await restored.initialize()
  assert.equal(restored.currentId, id)
  assert.equal(restored.messages[0]?.content, 'Search for two seats')
  assert.equal(restored.messages[1]?.content, 'Choose an airport.')
})

test('pre-stream failure rolls back both bubbles, while mid-stream error keeps the saved user message', async () => {
  server.mode = 'pre-stream-503'
  const chat = useChatStore()
  await chat.initialize()
  await chat.send('Backend down')
  assert.equal(chat.messages.length, 0)
  assert.equal(chat.currentTitle, 'New conversation')
  assert.equal(chat.sendError, 'Backend down')
  assert.equal(chat.canSend, true)

  server.mode = 'stream-error'
  await chat.send('Find airports')
  assert.equal(chat.messages.length, 1)
  assert.equal(chat.messages[0]?.role, 'user')
  assert.equal(chat.messages[0]?.content, 'Find airports')
  assert.equal(chat.currentTitle, 'Find airports')
  assert.equal(chat.sendError, 'Provider stopped')
  assert.equal(chat.canSend, true)

  server.mode = 'ok'
  await chat.send('Find Beijing airports')
  assert.equal(chat.sendError, '')
  assert.deepEqual(
    chat.messages.map((m) => m.role),
    ['user', 'user', 'assistant'],
  )
})

test('stop() aborts an active stream, keeps the persisted user message, and drops partial assistant text', async () => {
  const chat = useChatStore()
  await chat.initialize()
  const sessionId = chat.currentId
  const encoder = new TextEncoder()
  const chunkSent = deferred<void>()

  globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
    if (String(input) !== '/chat-api/chat') return server.fetch(input, init)
    const body = JSON.parse(String(init.body))
    const item = session(body.sessionId, [
      { id: crypto.randomUUID(), role: 'user', content: body.message, createdAt: date },
    ])
    item.title = body.message
    server.sessions.set(item.sessionId, item)
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('event: delta\ndata: {"content":"Partial..."}\n\n'))
        chunkSent.resolve()
        init.signal?.addEventListener('abort', () => {
          controller.error(new DOMException('Aborted', 'AbortError'))
        })
      },
    })
    return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
  }) as typeof fetch

  const sending = chat.send('Tell me about Beijing')
  await chunkSent.promise
  await Promise.resolve()
  chat.stop()
  await sending

  assert.equal(chat.sending, false)
  assert.equal(chat.sendError, '')
  assert.equal(chat.currentId, sessionId)
  assert.equal(chat.messages.length, 1)
  assert.equal(chat.messages[0]?.role, 'user')
  assert.equal(chat.currentTitle, 'Tell me about Beijing')
})

test('switching conversations ignores an older detail response even when fetch ignores abort', async () => {
  server.sessions.set('a', session('a'))
  server.sessions.set('b', session('b'))
  const chat = useChatStore()
  await chat.initialize()
  const old = deferred<Response>()
  globalThis.fetch = (path, init) =>
    String(path).endsWith('/sessions/a') ? old.promise : server.fetch(path, init)
  const loadingA = chat.select('a')
  await chat.select('b')
  old.resolve(json({ data: { session: session('a') } }))
  await loadingA
  assert.equal(chat.currentId, 'b')
  assert.equal(chat.currentTitle, 'Conversation b')
  assert.equal(chat.loadingHistory, false)
})

test('sign-out aborts in-flight streams and invalidates late callbacks', async () => {
  const chat = useChatStore()
  await chat.initialize()
  const pending = deferred<Response>()
  globalThis.fetch = (path, init) =>
    String(path) === '/chat-api/chat' ? pending.promise : server.fetch(path, init)
  const sending = chat.send('Old account message')
  chat.clearAll()
  await chat.initialize()
  const nextId = chat.currentId
  pending.resolve(
    sseResponse([
      'event: delta\ndata: {"content":"Old reply"}\n\n',
      `event: done\ndata: ${JSON.stringify({ events, createdAt: date })}\n\n`,
    ]),
  )
  await sending
  assert.equal(chat.currentId, nextId)
  assert.equal(chat.messages.length, 0)
  assert.equal(chat.sending, false)
})

test('load failure is visible and retry restores the list; deletion waits for server success', async () => {
  server.sessions.set('a', session('a'))
  server.listFails = true
  const chat = useChatStore()
  await chat.initialize()
  assert.equal(chat.listError, 'List unavailable')
  assert.equal(chat.currentId, '')
  server.listFails = false
  await chat.initialize()
  server.deleteFails = true
  await assert.rejects(chat.clearCurrent())
  assert.equal(chat.currentId, 'a')
  server.deleteFails = false
  await chat.clearCurrent()
  assert.equal(server.sessions.size, 0)
  assert.notEqual(chat.currentId, 'a')
  assert.equal(chat.messages.length, 0)
})
