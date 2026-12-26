<script setup lang="ts">
import { ElAlert, ElButton, ElDrawer, ElForm, ElFormItem, ElInput } from 'element-plus'
import { LoaderCircle, Menu, RefreshCw, Send, Square, Trash2, X } from 'lucide-vue-next'
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ConversationList from '../components/ConversationList.vue'
import AppShell from '../components/AppShell.vue'
import ChatEventCards from '../components/ChatEventCards.vue'
import { errorMessage, formatMessageTime } from '../lib'
import { useChatStore } from '../stores/chat'

const chat = useChatStore()
const input = ref('')
const messageList = ref<HTMLElement | null>(null)
const messageContent = ref<HTMLElement | null>(null)
const sidebarOpen = ref(false)
const sidebarCollapsed = ref(false)
const error = ref('')
let followLatest = true
let lastScrollTop = 0
let contentObserver: ResizeObserver | undefined

const toolStatusLabels: Record<string, string> = {
  search_airports: 'Searching airports…',
  search_flights: 'Searching flights…',
  get_flight: 'Checking flight details…',
  create_booking: 'Creating booking…',
  list_my_bookings: 'Loading your bookings…',
  cancel_booking: 'Cancelling booking…',
}

const streamingStatus = computed(() =>
  chat.activeTool ? (toolStatusLabels[chat.activeTool] ?? 'Assistant is working…') : 'Assistant is working…',
)

const showWorkingIndicator = computed(() => {
  if (!chat.sending) return false
  const last = chat.messages.at(-1)
  return Boolean(chat.activeTool || !last || last.role !== 'assistant' || !last.content)
})

function scrollToLatest() {
  const list = messageList.value
  if (!list || !followLatest) return
  list.scrollTo({ top: list.scrollHeight, behavior: 'instant' })
  lastScrollTop = list.scrollTop
}

function trackScroll() {
  const list = messageList.value
  if (!list) return
  if (list.scrollHeight - list.clientHeight - list.scrollTop <= 2) followLatest = true
  else if (list.scrollTop < lastScrollTop) followLatest = false
  lastScrollTop = list.scrollTop
}

onMounted(() => {
  // Tables and streaming deltas resize content; observe content, not the fixed-height viewport.
  contentObserver = new ResizeObserver(scrollToLatest)
  if (messageContent.value) contentObserver.observe(messageContent.value)
  void chat.initialize()
})
onBeforeUnmount(() => contentObserver?.disconnect())

function passengersFor(messageIndex: number) {
  for (let index = messageIndex; index >= 0; index--) {
    const event = chat.messages[index]?.events?.find(
      (item) => item.tool === 'search_flights' && item.result.ok,
    )
    if (event?.tool === 'search_flights' && event.result.data) {
      return event.result.data.search.passengers
    }
  }
  return 1
}

async function clearSession() {
  error.value = ''
  try {
    await chat.clearCurrent()
  } catch (reason) {
    error.value = errorMessage(reason)
  }
}

async function submit(value = input.value) {
  const message = value.trim()
  if (!message || !chat.canSend) return
  input.value = ''
  await chat.send(message)
}

watch(
  () => chat.currentId,
  () => {
    input.value = ''
    error.value = ''
  },
)

watch(
  [
    () => chat.currentId,
    () => chat.messages.length,
    () => chat.loadingHistory,
    () => chat.sending,
    () => chat.sendError,
  ],
  async () => {
    followLatest = true
    await nextTick()
    scrollToLatest()
  },
)
</script>

<template>
  <AppShell flush>
    <section
      class="grid h-[calc(100dvh-6.25rem)] min-h-0 grid-cols-1 sm:h-[calc(100dvh-4rem)]"
      :class="{ 'md:grid-cols-[280px_minmax(0,1fr)]': !sidebarCollapsed }"
    >
      <aside
        id="conversation-sidebar"
        class="hidden overflow-y-auto border-r border-slate-200 bg-surface p-5"
        :class="{ 'md:block': !sidebarCollapsed }"
      >
        <ConversationList />
      </aside>
      <ElDrawer
        v-model="sidebarOpen"
        title="Conversations"
        direction="ltr"
        size="min(320px, 90vw)"
        :close-icon="X"
      >
        <ConversationList @selected="sidebarOpen = false" />
      </ElDrawer>
      <div class="grid min-h-0 min-w-0 grid-cols-1 grid-rows-[auto_minmax(0,1fr)_auto]">
        <header
          class="flex items-center justify-between gap-3 border-b border-slate-200
           px-4 py-2 lg:px-8"
        >
          <div class="flex min-w-0 items-center gap-2.5">
            <ElButton
              class="size-9! shrink-0 p-0! md:hidden!"
              :icon="Menu"
              aria-label="Toggle conversations"
              :aria-expanded="sidebarOpen"
              @click="sidebarOpen = true"
            />
            <ElButton
              class="m-0! hidden! size-9! shrink-0 p-0! md:inline-flex!"
              :icon="Menu"
              :aria-label="sidebarCollapsed ? 'Show conversations' : 'Hide conversations'"
              :aria-expanded="!sidebarCollapsed"
              aria-controls="conversation-sidebar"
              @click="sidebarCollapsed = !sidebarCollapsed"
            />
            <div class="flex min-w-0 flex-col sm:flex-row sm:items-baseline sm:gap-2.5">
              <h1 class="shrink-0 text-base font-semibold tracking-tight sm:text-lg">
                AI Assistant
              </h1>
              <p class="truncate text-xs text-slate-500">
                {{ chat.sending ? streamingStatus : (chat.currentTitle || 'Your conversations') }}
              </p>
            </div>
          </div>
          <div class="flex shrink-0 gap-1">
            <ElButton
              text
              :icon="RefreshCw"
              class="m-0! size-9! p-0!"
              aria-label="Refresh conversation"
              :disabled="chat.busy || chat.loadingHistory || chat.loadingSessions"
              @click="chat.initialize()"
            />
            <ElButton
              text
              :icon="Trash2"
              class="m-0! size-9! p-0! sm:w-auto! sm:px-2.5!"
              aria-label="Delete conversation"
              :loading="chat.deleting"
              :disabled="!chat.currentId || chat.busy || chat.loadingHistory || chat.loadingSessions"
              @click="clearSession"
              ><span class="hidden sm:inline">Delete conversation</span>
            </ElButton>
          </div>
        </header>
        <div
          ref="messageList"
          class="min-h-0 overflow-y-auto px-4 py-6 lg:px-8"
          aria-live="polite"
          :aria-busy="chat.loadingHistory"
          @scroll.passive="trackScroll"
        >
          <div ref="messageContent" class="flow-root">
            <ElAlert
              v-if="error || chat.historyError"
              :title="error || chat.historyError"
              type="error"
              :closable="false"
              class="mb-4"
              role="alert"
            />
            <p
              v-if="chat.loadingHistory || (chat.loadingSessions && !chat.currentId)"
              class="flex items-center gap-2 text-sm text-slate-500"
              role="status"
            >
              <LoaderCircle
                :size="16"
                class="animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              Loading conversation…
            </p>
            <div
              v-else-if="chat.historyLoaded && !chat.messages.length"
              class="animate-fade-up py-12 text-center"
            >
              <h2 class="text-base font-semibold">Where would you like to go?</h2>
              <p class="mt-2 text-sm text-slate-500">
                Tell me your origin, destination, and travel date.
              </p>
              <p class="mt-3 text-xs text-slate-500">
                Your conversation is saved when you send a message.
              </p>
            </div>
            <template v-if="!chat.loadingHistory">
              <template v-for="(message, index) in chat.messages" :key="message.id">
                <article
                  v-if="message.role === 'user' || message.content || message.events?.length"
                  class="mb-5 grid min-w-0 gap-3"
                >
                  <div v-if="message.role === 'user'" class="grid justify-items-end gap-1">
                    <div class="flex items-center gap-2 text-xs text-slate-500">
                      <span v-if="message.createdAt">{{ formatMessageTime(message.createdAt) }}</span>
                      <span>You</span>
                    </div>
                    <div
                      class="max-w-full rounded-xl bg-[#1d4ed8] px-4 py-3 text-sm leading-6
                       wrap-anywhere whitespace-pre-wrap text-white shadow-sm sm:max-w-[85%]"
                    >
                      {{ message.content }}
                    </div>
                  </div>
                  <div v-else class="grid min-w-0 justify-items-start gap-3">
                    <div class="flex items-center gap-2 text-xs text-slate-500">
                      <span>Assistant</span>
                      <span v-if="message.createdAt">{{ formatMessageTime(message.createdAt) }}</span>
                    </div>
                    <div
                      v-if="message.content"
                      class="max-w-full rounded-xl border border-slate-200 bg-surface px-4 py-3
                       text-sm leading-6 wrap-anywhere whitespace-pre-wrap text-slate-800 shadow-sm
                       shadow-slate-900/5 sm:max-w-[85%]"
                    >
                      {{ message.content }}
                    </div>
                    <ChatEventCards
                      v-if="message.events?.length"
                      :events="message.events"
                      :passengers="passengersFor(index)"
                      :interactive="index === chat.messages.length - 1 && chat.canSend"
                      @quick="submit"
                    />
                  </div>
                </article>
              </template>
              <p
                v-if="showWorkingIndicator"
                class="mb-4 flex items-center gap-2 text-sm text-slate-500"
                role="status"
              >
                <LoaderCircle
                  :size="16"
                  class="animate-spin motion-reduce:animate-none"
                  aria-hidden="true"
                />{{ streamingStatus }}
              </p>
              <ElAlert
                v-if="chat.sendError"
                :title="chat.sendError"
                type="error"
                :closable="false"
                class="mb-4"
                role="alert"
              />
            </template>
          </div>
        </div>
        <ElForm
          class="grid grid-cols-[minmax(0,1fr)_auto] gap-3 border-t border-slate-200 px-4 py-4 lg:px-8"
          @submit.prevent="submit()"
        >
          <ElFormItem class="mb-0! min-w-0">
            <ElInput
              v-model="input"
              maxlength="4000"
              placeholder="Type a message"
              aria-label="Message"
              :disabled="!chat.canSend"
            />
          </ElFormItem>
          <ElButton
            v-if="chat.sending"
            type="danger"
            :icon="Square"
            aria-label="Stop generating"
            @click="chat.stop()"
            >Stop
          </ElButton>
          <ElButton
            v-else
            type="primary"
            native-type="submit"
            :icon="Send"
            :disabled="!chat.canSend || !input.trim()"
            >Send
          </ElButton>
        </ElForm>
      </div>
    </section>
  </AppShell>
</template>
