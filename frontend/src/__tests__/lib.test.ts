import assert from 'node:assert/strict'
import test from 'node:test'

import {
  bookingAttempt,
  boundedInteger,
  errorMessage,
  formatMoney,
  formatShortDate,
  formatTime,
  isBookable,
  isCalendarDate,
  shiftDate,
  today,
  toQueryParams,
} from '../lib.ts'
import type { Flight } from '../types.ts'

test('money formatting supports integer-cent multiplication for multiple passengers', () => {
  assert.equal(formatMoney('380.00', 'USD', 2), 'USD\u00A0760.00')
  assert.equal(formatMoney('0.29', 'USD', 3), 'USD\u00A00.87')
  assert.equal(formatMoney('123.45', 'USD'), 'USD\u00A0123.45')
})

test('airport-local time formatting uses the supplied timezone', () => {
  assert.equal(formatTime('2026-12-08T00:30:00.000Z', 'Asia/Shanghai'), '08:30')
})

test('URL input is normalized and flight state controls availability', () => {
  assert.equal(isCalendarDate(today()), true)
  assert.equal(isCalendarDate('2026-02-29'), false)
  assert.equal(isCalendarDate('2028-02-29'), true)
  assert.equal(formatShortDate('2026-99-99'), 'Select a date')
  assert.equal(formatShortDate('2026-12-08'), 'Tue, Dec 8')
  assert.equal(boundedInteger('1.5', 1, 9), 1)
  assert.equal(boundedInteger('2', 1, 9), 2)
  const flight = {
    status: 'SCHEDULED',
    availableSeats: 2,
    departureAt: '2026-12-08T00:30:00Z',
  } as Flight
  const now = Date.parse('2026-12-07T00:00:00Z')
  assert.equal(isBookable(flight, 2, now), true)
  assert.equal(isBookable(flight, 3, now), false)
  assert.equal(isBookable({ ...flight, status: 'CANCELLED' }, 2, now), false)
  assert.equal(isBookable(flight, 2, Date.parse(flight.departureAt)), false)
})

test('errorMessage extracts Error messages and stringifies non-Error values', () => {
  assert.equal(errorMessage(new Error('Boom')), 'Boom')
  assert.equal(errorMessage('plain error'), 'plain error')
})

test('shared query encoding preserves values and omits unused filters', () => {
  const params = toQueryParams({
    q: 'Hong Kong & Macau',
    limit: 20,
    page: 0,
    airlineCode: '',
    departurePeriod: undefined,
    extra: null,
  })
  assert.equal(params.toString(), 'q=Hong+Kong+%26+Macau&limit=20&page=0')
  assert.equal(new URLSearchParams(params.toString()).get('q'), 'Hong Kong & Macau')
})

test('a booking retry reuses its key for the same seats and gets a new key for a changed selection', () => {
  let next = 0
  const create = () => `key-${++next}`
  const first = bookingAttempt(null, 'flight-a', 2, ['1A', '1B'], create)
  assert.equal(bookingAttempt(first, 'flight-a', 2, ['1B', '1A'], create), first)
  assert.notEqual(bookingAttempt(first, 'flight-a', 2, ['1A', '1C'], create).idempotencyKey, first.idempotencyKey)
  assert.equal(shiftDate('2026-12-08', 2), '2026-12-10')
})
