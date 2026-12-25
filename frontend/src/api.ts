import type {
  Airport,
  Booking,
  ChatEvent,
  ChatSession,
  Flight,
  FlightRangeSearchParams,
  FlightSearchParams,
  FlightSearchResult,
  FlightSeats,
  Pagination,
  User,
} from './types'
import { toQueryParams } from './lib.ts'

let accessToken: string | null = null
let unauthorizedHandler: (() => void) | null = null

export class ApiError extends Error {
  status: number
  code: string
  fields: Array<{ field: string; message: string }>

  constructor(
    status: number,
    code: string,
    message: string,
    fields: Array<{ field: string; message: string }> = [],
  ) {
    super(message)
    this.status = status
    this.code = code
    this.fields = fields
  }
}

export function setAccessToken(token: string | null) {
  accessToken = token
}

export function setUnauthorizedHandler(handler: () => void) {
  unauthorizedHandler = handler
}

export async function requestBody<T>(path: string, init: RequestInit = {}, authenticated = false): Promise<T> {
  const requestToken = accessToken
  const headers = new Headers(init.headers)
  headers.set('Accept', 'application/json')
  if (init.body) headers.set('Content-Type', 'application/json')
  if (authenticated && accessToken) headers.set('Authorization', `Bearer ${accessToken}`)

  let response: Response
  try {
    response = await fetch(path, { ...init, headers })
  } catch (reason) {
    if (reason instanceof DOMException && reason.name === 'AbortError') throw reason
    throw new ApiError(0, 'NETWORK_ERROR', 'Unable to reach the service. Please try again.')
  }

  if (response.status === 204) return undefined as T
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    const error = body.error ?? body.detail ?? {}
    if (
      authenticated &&
      requestToken === accessToken &&
      (response.status === 401 || error.code === 'ACCOUNT_NOT_ACTIVE')
    )
      unauthorizedHandler?.()
    throw new ApiError(
      response.status,
      error.code ?? 'REQUEST_FAILED',
      error.message ?? 'The request could not be completed.',
      error.details?.fields ?? [],
    )
  }
  return body
}

export async function request<T>(path: string, init: RequestInit = {}, authenticated = false): Promise<T> {
  const body = await requestBody<{ data: T }>(path, init, authenticated)
  return body.data
}

export function getHealth() {
  return requestBody<{ status: string }>('/api/health')
}

export function login(email: string, password: string) {
  return request<{ user: User; accessToken: string }>(
    '/api/auth/login',
    { method: 'POST', body: JSON.stringify({ email, password }) },
  )
}

export function register(displayName: string, email: string, password: string) {
  return request<{ user: User; accessToken: string }>(
    '/api/auth/register',
    { method: 'POST', body: JSON.stringify({ displayName, email, password }) },
  )
}

export function getMe() {
  return request<{ user: User }>('/api/auth/me', {}, true)
}

export function logout() {
  return requestBody<void>('/api/auth/logout', { method: 'POST' }, true)
}

export function listAirlines(signal?: AbortSignal) {
  return request<{ airlines: Array<{ code: string; name: string }> }>('/api/airlines', { signal })
}

export function searchAirports(value: string, limit = 10, signal?: AbortSignal) {
  return request<{ airports: Airport[] }>(
    `/api/airports/search?${toQueryParams({ q: value, limit })}`,
    { signal },
  )
}

export function searchFlights(
  values: FlightSearchParams | FlightRangeSearchParams,
  signal?: AbortSignal,
) {
  return request<FlightSearchResult>(`/api/flights/search?${toQueryParams(values)}`, { signal })
}

export function getFlight(flightId: string, signal?: AbortSignal) {
  return request<{ flight: Flight }>(`/api/flights/${encodeURIComponent(flightId)}`, { signal })
}

export function getFlightSeats(flightId: string, signal?: AbortSignal) {
  return request<FlightSeats>(`/api/flights/${encodeURIComponent(flightId)}/seats`, {
    signal,
    cache: 'no-store',
  })
}

export function createBooking(
  flightId: string,
  seatCount: number,
  idempotencyKey: string,
  seatNumbers?: readonly string[],
) {
  return requestBody<{
    data: { booking: Booking }
    meta: { idempotentReplay: boolean }
  }>(
    '/api/bookings',
    { method: 'POST', body: JSON.stringify({ flightId, seatCount, source: 'UI', idempotencyKey, seatNumbers }) },
    true,
  )
}

export function listBookings(page = 1, limit = 20, signal?: AbortSignal) {
  return request<{ bookings: Booking[]; pagination: Pagination }>(
    `/api/bookings/me?${toQueryParams({ page, limit })}`,
    { signal },
    true,
  )
}

export function getBooking(bookingId: string, signal?: AbortSignal) {
  return request<{ booking: Booking }>(
    `/api/bookings/${encodeURIComponent(bookingId)}`,
    { signal },
    true,
  )
}

export function cancelBooking(bookingId: string) {
  return requestBody<{
    data: { booking: Booking }
    meta: { alreadyCancelled: boolean }
  }>(`/api/bookings/${encodeURIComponent(bookingId)}/cancel`, { method: 'PATCH', body: '{}' }, true)
}

export type ChatStreamEvent =
  | { type: 'tool_start'; tool: string }
  | { type: 'delta'; content: string }
  | { type: 'done'; events: ChatEvent[]; createdAt: string }

function parseSseBlock(block: string): { event: string; data: string } | null {
  let event = ''
  const dataLines: string[] = []
  for (const line of block.split('\n')) {
    if (!line || line.startsWith(':')) continue
    if (line.startsWith('event:')) event = line.slice(6).trim()
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
  }
  if (!event && !dataLines.length) return null
  return { event, data: dataLines.join('\n') }
}

export async function streamChat(
  message: string,
  sessionId: string,
  requestId: string,
  callbacks: {
    onOpen?: () => void
    onEvent: (event: ChatStreamEvent) => void
  },
  signal?: AbortSignal,
): Promise<void> {
  const requestToken = accessToken
  const headers = new Headers({
    Accept: 'text/event-stream',
    'Content-Type': 'application/json',
  })
  if (accessToken) headers.set('Authorization', `Bearer ${accessToken}`)

  let response: Response
  try {
    response = await fetch('/chat-api/chat', {
      method: 'POST',
      headers,
      body: JSON.stringify({ message, sessionId, requestId }),
      signal,
    })
  } catch (reason) {
    if (signal?.aborted || (reason instanceof DOMException && reason.name === 'AbortError')) {
      throw reason
    }
    throw new ApiError(0, 'NETWORK_ERROR', 'Unable to reach the service. Please try again.')
  }

  if (!response.ok) {
    const body = await response.json().catch(() => ({}))
    const error = body.error ?? body.detail ?? {}
    if (
      requestToken === accessToken &&
      (response.status === 401 || error.code === 'ACCOUNT_NOT_ACTIVE')
    )
      unauthorizedHandler?.()
    throw new ApiError(
      response.status,
      error.code ?? 'REQUEST_FAILED',
      error.message ?? 'The request could not be completed.',
      error.details?.fields ?? [],
    )
  }

  callbacks.onOpen?.()
  if (!response.body) {
    throw new ApiError(
      0,
      'STREAM_INTERRUPTED',
      'The response stream ended unexpectedly. Please try again.',
    )
  }

  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  let buffer = ''
  let receivedDone = false

  function handleBlock(rawBlock: string) {
    const parsed = parseSseBlock(rawBlock)
    if (!parsed || !parsed.data) return
    const payload = JSON.parse(parsed.data) as Record<string, unknown>
    if (parsed.event === 'tool_start') {
      callbacks.onEvent({ type: 'tool_start', tool: String(payload.tool ?? '') })
    } else if (parsed.event === 'delta') {
      callbacks.onEvent({ type: 'delta', content: String(payload.content ?? '') })
    } else if (parsed.event === 'done') {
      receivedDone = true
      callbacks.onEvent({
        type: 'done',
        events: Array.isArray(payload.events) ? (payload.events as ChatEvent[]) : [],
        createdAt: String(payload.createdAt ?? ''),
      })
    } else if (parsed.event === 'error') {
      throw new ApiError(
        502,
        String(payload.code ?? 'STREAM_ERROR'),
        String(payload.message ?? 'The assistant could not complete the request.'),
      )
    }
  }

  try {
    while (true) {
      let chunk: ReadableStreamReadResult<Uint8Array>
      try {
        chunk = await reader.read()
      } catch (reason) {
        if (signal?.aborted || (reason instanceof DOMException && reason.name === 'AbortError')) {
          throw reason
        }
        throw new ApiError(0, 'NETWORK_ERROR', 'Unable to reach the service. Please try again.')
      }
      if (chunk.done) break
      buffer += decoder.decode(chunk.value, { stream: true }).replaceAll('\r\n', '\n')
      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        handleBlock(buffer.slice(0, boundary))
        buffer = buffer.slice(boundary + 2)
        boundary = buffer.indexOf('\n\n')
      }
    }
    buffer += decoder.decode().replaceAll('\r\n', '\n')
    if (buffer.trim()) handleBlock(buffer)
  } finally {
    reader.releaseLock()
  }

  if (!receivedDone) {
    throw new ApiError(
      0,
      'STREAM_INTERRUPTED',
      'The response stream ended unexpectedly. Please try again.',
    )
  }
}

export function listChatSessions(signal?: AbortSignal) {
  return request<{ sessions: Array<Omit<ChatSession, 'messages'>> }>(
    '/chat-api/chat/sessions',
    { signal },
    true,
  )
}

export function getChatSession(sessionId: string, signal?: AbortSignal) {
  return request<{ session: ChatSession }>(
    `/chat-api/chat/sessions/${encodeURIComponent(sessionId)}`,
    { signal },
    true,
  )
}

export function deleteChat(sessionId: string) {
  return requestBody<void>(
    `/chat-api/chat/${encodeURIComponent(sessionId)}`,
    { method: 'DELETE' },
    true,
  )
}
