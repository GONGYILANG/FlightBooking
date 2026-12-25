import type { Flight } from './types'

export interface PendingBooking {
  flightId: string
  seatCount: number
  idempotencyKey: string
  seatNumbers: string[]
}

export function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

export function formatMoney(amount: string, currency = 'USD', count = 1): string {
  const cents = Math.round(Number(amount) * 100) * count
  return new Intl.NumberFormat('en-US', {
    style: 'currency',
    currency,
    currencyDisplay: 'code',
  }).format(cents / 100)
}

export function formatTime(value: string, timezone: string): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(value))
}

export function formatMessageTime(value: string): string {
  if (!value) return ''
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) return ''
  const now = new Date()
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate()
  return new Intl.DateTimeFormat(
    'en-US',
    sameDay
      ? { hour: '2-digit', minute: '2-digit', hour12: false }
      : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false },
  ).format(date)
}

export function formatFlightDate(value: string, timezone: string): string {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(value))
}

export function formatShortDate(date: string): string {
  if (!isCalendarDate(date)) return 'Select a date'
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  }).format(new Date(`${date}T12:00:00Z`))
}

export function isCalendarDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date = new Date(`${value}T12:00:00Z`)
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
}

export function boundedInteger(value: unknown, fallback: number, maximum: number): number {
  const number = Number(value)
  return Number.isInteger(number) && number >= 1 && number <= maximum ? number : fallback
}

// Callers normalize passengers to 1-9; only flight state needs checking here.
export function isBookable(flight: Flight, passengers: number, now = Date.now()): boolean {
  return (
    flight.availableSeats >= passengers &&
    ['SCHEDULED', 'DELAYED'].includes(flight.status) &&
    new Date(flight.departureAt).getTime() > now
  )
}

export function formatDuration(minutes: number): string {
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

export function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T12:00:00Z`)
  value.setUTCDate(value.getUTCDate() + days)
  return value.toISOString().slice(0, 10)
}

export function today(): string {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

export function toQueryParams(
  values: Record<string, string | number | null | undefined>,
): URLSearchParams {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(values)) {
    if (value != null && value !== '') params.set(key, String(value))
  }
  return params
}

export function bookingAttempt(
  existing: PendingBooking | null,
  flightId: string,
  seatCount: number,
  seatNumbers: readonly string[],
  createKey: () => string = () => crypto.randomUUID(),
): PendingBooking {
  if (
    existing?.flightId === flightId &&
    existing.seatCount === seatCount &&
    existing.seatNumbers.length === seatNumbers.length &&
    seatNumbers.every((seat) => existing.seatNumbers.includes(seat))
  )
    return existing
  return { flightId, seatCount, seatNumbers: [...seatNumbers], idempotencyKey: createKey() }
}
