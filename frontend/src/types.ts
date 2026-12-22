export type DeparturePeriod = 'MORNING' | 'AFTERNOON'

export interface User {
  id: string
  email: string
  displayName: string
  status: 'ACTIVE' | 'LOCKED' | 'DISABLED'
  role: 'USER' | 'ADMIN'
}

export interface Airport {
  id: string
  iataCode: string
  name: string
  cityName: string
  countryCode: string
  timezone: string
}

export interface Flight {
  id: string
  flightNumber: string
  airline: { code: string; name: string }
  originAirport: Airport
  destinationAirport: Airport
  departureAt: string
  arrivalAt: string
  scheduledDepartureAt: string
  scheduledArrivalAt: string
  scheduleChanged: boolean
  durationMinutes: number
  price: { amount: string; currency: string }
  availableSeats: number
  status: 'SCHEDULED' | 'DELAYED' | 'CANCELLED' | 'DEPARTED' | 'ARRIVED'
}

export interface FlightSeats {
  flightId: string
  totalSeats: number
  availableSeats: number
  layout: { columns: string[] }
  claimedSeatNumbers: string[]
}

export interface Booking {
  id: string
  bookingReference: string
  flight: Flight
  seatCount: number
  pricing: { unitAmount: string; totalAmount: string; currency: string }
  source: 'UI' | 'AI'
  status: 'CONFIRMED' | 'CANCELLED'
  createdAt: string
  cancelledAt: string | null
}

export interface Pagination {
  page: number
  limit: number
  totalItems: number
  totalPages: number
}

export type FlightSearchParams = {
  origin: string
  destination: string
  departureDate: string
  passengers: number
  departurePeriod?: DeparturePeriod
  airlineCode?: string
  page?: number
  limit?: number
  sortBy?: 'departureAt' | 'arrivalAt' | 'availableSeats' | 'price'
  sortOrder?: 'asc' | 'desc'
}

export type FlightRangeSearchParams = Omit<FlightSearchParams, 'departureDate'> & {
  departureDateFrom: string
  departureDateTo: string
}

export interface FlightSearchResult {
  flights: Flight[]
  pagination: Pagination
  search: (FlightSearchParams | FlightRangeSearchParams) & { departureTimezone: string }
}

interface ChatToolResult<T> {
  ok: boolean
  status: number
  data?: T
  error?: { code: string; message: string }
}

export type ChatEvent =
  | { tool: 'search_airports'; result: ChatToolResult<{ airports: Airport[] }> }
  | { tool: 'search_flights'; result: ChatToolResult<FlightSearchResult> }
  | { tool: 'get_flight'; result: ChatToolResult<{ flight: Flight }> }
  | { tool: 'create_booking' | 'cancel_booking'; result: ChatToolResult<{ booking: Booking }> }
  | { tool: 'list_my_bookings'; result: ChatToolResult<{ bookings: Booking[] }> }

export interface ChatTurn {
  turnId: string
  // Only the server assigns ordering keys; optimistic messages have no sequence yet.
  sequence?: number
  status: 'pending' | 'completed' | 'failed'
  view: { userMessage: string; assistantMessage: string | null; events: ChatEvent[] }
  error: string | null
  delivery?: 'sending' | 'unconfirmed'
}

export interface ChatSession {
  sessionId: string
  title: string
  updatedAt: string
  lastAccess: string
  turns: ChatTurn[]
}
