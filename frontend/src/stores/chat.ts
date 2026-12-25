import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { deleteChat, getChatSession, listChatSessions, streamChat } from '../api.ts'
import { errorMessage } from '../lib.ts'
import type { ChatMessage, ChatSession } from '../types'

// Sidebar session summary returned by GET /chat/sessions (excludes messages).
type SessionSummary = Omit<ChatSession, 'messages'>

export const useChatStore = defineStore('chat', () => {
  // ===== 1. Sidebar session list (server summaries only; replaced directly on refresh) =====
  const sessions = ref<SessionSummary[]>([])
  const loadingSessions = ref(false)
  const listError = ref('')
  const initialized = ref(false)

  // ===== 2. Active conversation (flat messages, derived title, and load/stream state) =====
  const currentId = ref('')
  const messages = ref<ChatMessage[]>([])
  const loadingHistory = ref(false)
  const historyLoaded = ref(false)
  const historyError = ref('')
  const sendError = ref('')
  const activeTool = ref('')

  // Whether the active session exists on the server (false for an unsaved local draft).
  const isPersisted = computed(() =>
    sessions.value.some((item) => item.sessionId === currentId.value),
  )

  // Title always comes from server `sessions` (via loadSessions), falling back to draft label.
  const currentTitle = computed(() => {
    if (!currentId.value) return ''
    return (
      sessions.value.find((item) => item.sessionId === currentId.value)?.title ?? 'New conversation'
    )
  })

  // Sidebar items: temporarily pin an unsaved local draft at the top without mutating `sessions`.
  const sidebarSessions = computed(() =>
    currentId.value && !isPersisted.value
      ? [{ sessionId: currentId.value, title: currentTitle.value }, ...sessions.value]
      : sessions.value,
  )

  // ===== 3. Mutation locks & readiness =====
  const sending = ref(false)
  const deleting = ref(false)

  // Lock navigation and mutations while streaming or deleting.
  const busy = computed(() => sending.value || deleting.value)

  // Allow new messages when a conversation is active, history is loaded, and nothing is busy.
  const canSend = computed(() =>
    Boolean(
      currentId.value &&
      historyLoaded.value &&
      !historyError.value &&
      !busy.value &&
      !loadingSessions.value &&
      !loadingHistory.value,
    ),
  )

  // ===== 4. Concurrency & account-switch guards =====
  // Incremented on clearAll() (sign-out) so late callbacks from a previous account are ignored.
  let generation = 0
  let listController: AbortController | undefined
  let historyController: AbortController | undefined
  let streamController: AbortController | undefined

  /** Clear the active conversation window without touching the sidebar list. */
  function resetActive() {
    currentId.value = ''
    messages.value = []
    historyLoaded.value = false
    historyError.value = ''
    sendError.value = ''
    activeTool.value = ''
  }

  /** Start a new local draft, or reuse the current one if it is already an empty draft. */
  function createConversation() {
    if (busy.value || loadingSessions.value || !initialized.value) return
    historyController?.abort()
    loadingHistory.value = false
    if (currentId.value && !isPersisted.value && !messages.value.length) return
    currentId.value = crypto.randomUUID()
    messages.value = []
    historyLoaded.value = true
    historyError.value = ''
    sendError.value = ''
    activeTool.value = ''
  }

  /** Fetch sidebar summaries from the server and replace `sessions` directly. */
  async function loadSessions() {
    listController?.abort()
    const controller = new AbortController()
    listController = controller
    loadingSessions.value = true
    listError.value = ''
    try {
      const { sessions: summaries } = await listChatSessions(controller.signal)
      if (controller.signal.aborted) return false
      sessions.value = summaries
      initialized.value = true
      return true
    } catch (reason) {
      if (!controller.signal.aborted) listError.value = errorMessage(reason)
      return false
    } finally {
      if (!controller.signal.aborted) loadingSessions.value = false
    }
  }

  /** Switch to (or refresh) a saved session and fetch its ordered message history. */
  async function select(id: string) {
    if (busy.value) return
    // Clicking the currently open unsaved draft requires no network request.
    if (id === currentId.value && !isPersisted.value) return
    const summary = sessions.value.find((item) => item.sessionId === id)
    if (!summary) return

    const switching = id !== currentId.value
    currentId.value = id
    if (switching) {
      messages.value = []
      historyLoaded.value = false
    }
    historyError.value = ''
    sendError.value = ''
    activeTool.value = ''

    // Cancel any previous history request so an older response cannot overwrite a newer selection.
    historyController?.abort()
    const controller = new AbortController()
    historyController = controller
    loadingHistory.value = true
    try {
      const { session } = await getChatSession(id, controller.signal)
      if (controller.signal.aborted) return
      messages.value = [...session.messages]
      historyLoaded.value = true
      historyError.value = ''
    } catch (reason) {
      if (controller.signal.aborted) return
      historyError.value = errorMessage(reason)
    } finally {
      if (!controller.signal.aborted) loadingHistory.value = false
    }
  }

  /** Load or refresh the sidebar, then restore the selected/first session or open a new draft. */
  async function initialize() {
    if (busy.value) return
    // Remove legacy browser-only chat keys left by older versions.
    sessionStorage.removeItem('flight-booking-chat')
    sessionStorage.removeItem('flight-booking-chat-active')
    const scope = generation
    if (!(await loadSessions()) || scope !== generation) return
    const target =
      sessions.value.find((item) => item.sessionId === currentId.value) ?? sessions.value[0]
    if (target) await select(target.sessionId)
    else createConversation()
  }

  /** Abort the currently streaming assistant reply (Option 1: keep user message, drop partial reply). */
  function stop() {
    streamController?.abort()
  }

  /**
   * Send a user message and stream the assistant's reply via SSE:
   * 1. Optimistically append the user bubble and a streaming assistant placeholder.
   * 2. Stream tool progress (`tool_start`), incremental text (`delta`), and final cards (`done`).
   * 3. If stopped or failed mid-stream, drop only the unsaved assistant placeholder and keep the saved user message.
   */
  async function send(text: string) {
    const content = text.trim()
    if (!content || !canSend.value) return

    const sessionId = currentId.value
    const scope = generation
    const requestId = crypto.randomUUID()
    const userId = crypto.randomUUID()
    const assistantId = crypto.randomUUID()

    messages.value.push(
      {
        id: userId,
        role: 'user',
        content,
        createdAt: new Date().toISOString(),
      },
      {
        id: assistantId,
        role: 'assistant',
        content: '',
        events: [],
        createdAt: '',
      },
    )
    // Read back through the reactive array so incremental delta appends trigger Vue updates.
    const assistant = messages.value.at(-1)!

    sending.value = true
    sendError.value = ''
    activeTool.value = ''
    historyController?.abort()
    loadingHistory.value = false

    const controller = new AbortController()
    streamController = controller
    let userSaved = false

    try {
      await streamChat(
        content,
        sessionId,
        requestId,
        {
          onOpen() {
            if (scope === generation) userSaved = true
          },
          onEvent(event) {
            if (scope !== generation) return
            if (event.type === 'tool_start') {
              activeTool.value = event.tool
            } else if (event.type === 'delta') {
              activeTool.value = ''
              assistant.content += event.content
            } else if (event.type === 'done') {
              activeTool.value = ''
              assistant.events = event.events
              assistant.createdAt = event.createdAt
            }
          },
        },
        controller.signal,
      )
      if (scope !== generation) return
      await loadSessions()
    } catch (reason) {
      if (scope !== generation) return
      // Discard the unsaved assistant placeholder; roll back the user bubble only if it never reached the server.
      messages.value = messages.value.filter(
        (item) => item.id !== assistantId && (userSaved || item.id !== userId),
      )
      const aborted =
        controller.signal.aborted || (reason instanceof DOMException && reason.name === 'AbortError')
      if (!aborted) sendError.value = errorMessage(reason)
      if (userSaved) await loadSessions()
    } finally {
      if (streamController === controller) streamController = undefined
      if (scope === generation) {
        activeTool.value = ''
        sending.value = false
      }
    }
  }

  /** Delete the active conversation (skipping the server for untouched drafts), then open another. */
  async function clearCurrent() {
    if (busy.value || loadingSessions.value || loadingHistory.value || !currentId.value) return
    const sessionId = currentId.value
    const shouldDeleteRemote = isPersisted.value || messages.value.length > 0
    const scope = generation
    deleting.value = true
    try {
      if (shouldDeleteRemote) await deleteChat(sessionId)
      if (scope !== generation) return
      sessions.value = sessions.value.filter((item) => item.sessionId !== sessionId)
      resetActive()
    } finally {
      if (scope === generation) deleting.value = false
    }
    if (scope === generation) {
      const first = sessions.value[0]
      if (first) await select(first.sessionId)
      else createConversation()
    }
  }

  /** Reset local chat state on sign-out and invalidate all in-flight requests without deleting server data. */
  function clearAll() {
    generation++
    listController?.abort()
    historyController?.abort()
    streamController?.abort()
    streamController = undefined
    sessions.value = []
    resetActive()
    sending.value = false
    deleting.value = false
    loadingSessions.value = false
    loadingHistory.value = false
    listError.value = ''
    initialized.value = false
    sessionStorage.removeItem('flight-booking-chat')
    sessionStorage.removeItem('flight-booking-chat-active')
  }

  return {
    sessions,
    sidebarSessions,
    currentId,
    currentTitle,
    messages,
    isPersisted,
    historyLoaded,
    historyError,
    sendError,
    activeTool,
    sending,
    deleting,
    busy,
    canSend,
    loadingSessions,
    loadingHistory,
    listError,
    initialized,
    initialize,
    createConversation,
    select,
    send,
    stop,
    clearCurrent,
    clearAll,
  }
})
