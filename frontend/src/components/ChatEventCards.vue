<script setup lang="ts">
import { ElAlert, ElButton, ElTag } from 'element-plus'
import { ArrowRight, ChevronRight } from 'lucide-vue-next'
import ChatFlightResults from './ChatFlightResults.vue'
import { RouterLink, useRouter } from 'vue-router'
import { computed } from 'vue'
import { formatFlightDate, formatMoney, formatTime } from '../lib'
import type { Airport, ChatEvent } from '../types'

const props = defineProps<{ events: ChatEvent[]; passengers: number; interactive: boolean }>()
const emit = defineEmits<{ quick: [string] }>()
const router = useRouter()

const hasBooking = computed(() =>
  props.events.some((event) => event.tool === 'create_booking' && event.result.ok),
)
function airportGroups(airports: Airport[]) {
  const groups = new Map<string, Airport[]>()
  for (const airport of airports) {
    const key = `${airport.cityName}, ${airport.countryCode}`
    const group = groups.get(key) ?? []
    group.push(airport)
    groups.set(key, group)
  }
  return [...groups].map(([city, items]) => ({ city, airports: items }))
}
</script>

<template>
  <div class="grid w-full min-w-0 gap-3">
    <template v-for="(event, eventIndex) in events" :key="`${event.tool}-${eventIndex}`">
      <ElAlert
        v-if="!event.result.ok"
        :title="event.result.error?.message ?? 'The request failed.'"
        type="error"
        :closable="false"
        role="alert"
      />
      <template v-else-if="event.tool === 'search_airports'">
        <section
          v-for="group in airportGroups(event.result.data?.airports ?? [])"
          :key="group.city"
          class="grid gap-2"
          :aria-label="`${group.city} airports`"
        >
          <h3 class="text-xs font-medium text-slate-500">{{ group.city }}</h3>
          <div class="flex flex-wrap gap-2">
            <ElButton
              v-for="airport in group.airports"
              :key="airport.id"
              class="m-0! h-auto! min-h-10 max-w-full py-2! text-left! [&>span]:whitespace-normal"
              :disabled="!interactive"
              @click="emit('quick', `Use ${airport.name} (${airport.iataCode}).`)"
              >{{ airport.iataCode }} · {{ airport.name }}
            </ElButton>
          </div>
        </section>
      </template>
      <div v-else-if="event.tool === 'search_flights' && event.result.data" class="min-w-0">
        <ChatFlightResults
          :result="event.result.data"
          :interactive="interactive"
          @quick="(message) => emit('quick', message)"
        />
      </div>
      <div
        v-else-if="event.tool === 'get_flight' && event.result.data?.flight"
        class="grid justify-items-start gap-3 rounded-xl border border-slate-200 bg-surface
         shadow-sm shadow-slate-900/5 p-5 text-sm"
      >
        <strong>
          {{ event.result.data.flight.flightNumber }} · {{ event.result.data.flight.airline.name }}
        </strong>
        <span class="text-slate-500">
          {{
            formatFlightDate(
              event.result.data.flight.departureAt,
              event.result.data.flight.originAirport.timezone,
            )
          }}
        </span>
        <span class="flex flex-wrap items-center gap-2">
          {{
            formatTime(
              event.result.data.flight.departureAt,
              event.result.data.flight.originAirport.timezone,
            )
          }}
          {{ event.result.data.flight.originAirport.iataCode
          }}<ArrowRight :size="16" aria-hidden="true" />
          {{
            formatTime(
              event.result.data.flight.arrivalAt,
              event.result.data.flight.destinationAirport.timezone,
            )
          }}
          {{ event.result.data.flight.destinationAirport.iataCode }}
        </span>
        <span>
          {{ passengers }} travelers · Total
          <strong class="text-blue-700">
            {{
              formatMoney(
                event.result.data.flight.price.amount,
                event.result.data.flight.price.currency,
                passengers,
              )
            }}
          </strong>
        </span>
        <div v-if="!hasBooking && interactive" class="flex flex-wrap gap-3">
          <ElButton
            type="primary"
            class="m-0!"
            @click="
              router.push({
                path: `/flights/${event.result.data.flight.id}/checkout`,
                query: { passengers },
              })
            "
            >Confirm booking
          </ElButton>
          <ElButton class="m-0!" @click="emit('quick', 'Show other flights for the same search.')">
            Show other flights
          </ElButton>
        </div>
      </div>
      <div
        v-else-if="
          (event.tool === 'create_booking' || event.tool === 'cancel_booking') &&
          event.result.data?.booking
        "
        class="grid max-w-100 justify-items-start gap-3 rounded-xl border border-slate-200
         bg-surface shadow-sm shadow-slate-900/5 p-5 text-sm"
      >
        <ElTag :type="event.result.data.booking.status === 'CANCELLED' ? 'danger' : 'success'">
          {{
            event.result.data.booking.status === 'CANCELLED'
              ? 'Booking cancelled'
              : 'Booking confirmed'
          }}
        </ElTag>
        <strong>{{ event.result.data.booking.bookingReference }}</strong>
        <span>
          {{
            formatMoney(
              event.result.data.booking.pricing.totalAmount,
              event.result.data.booking.pricing.currency,
            )
          }}
        </span>
        <RouterLink
          class="inline-flex items-center gap-1 font-medium text-blue-700 hover:underline"
          :to="`/trips/${event.result.data.booking.id}`"
          >View booking<ChevronRight :size="16" aria-hidden="true" />
        </RouterLink>
      </div>
      <div
        v-else-if="event.tool === 'list_my_bookings'"
        class="max-w-150 max-h-60 overflow-y-auto rounded-xl border border-slate-200 bg-surface p-3 text-sm"
      >
        <RouterLink
          v-for="item in event.result.data?.bookings ?? []"
          :key="item.id"
          class="flex justify-between items-center gap-3 py-1.5 text-blue-700 hover:underline"
          :to="`/trips/${item.id}`"
        >
          <span>
            {{ item.bookingReference }} · {{ item.flight.flightNumber }} ·
            {{ item.flight.originAirport.iataCode }} → {{ item.flight.destinationAirport.iataCode }}
          </span>
          <span class="text-slate-500">{{ item.status.toLowerCase() }}</span>
        </RouterLink>
        <p v-if="!event.result.data?.bookings?.length" class="text-slate-500">No bookings yet.</p>
      </div>
    </template>
  </div>
</template>
