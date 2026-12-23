import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import { ApiError, deleteChat, getChatSession, listChatSessions, sendChat } from '../api.ts'
import { errorMessage } from '../lib.ts'
import type { ChatSession, ChatTurn } from '../types'

// Sidebar session summary returned by GET /chat/sessions (excludes turns).
type SessionSummary = Omit<ChatSession, 'turns'>

export const useChatStore = defineStore('chat', () => {
  // ===== 1. Sidebar session list (server summaries only; replaced directly on refresh) =====
  const sessions = ref<SessionSummary[]>([])
  const loadingSessions = ref(false)
  const listError = ref('')
  const initialized = ref(false)

  // ===== 2. Active conversation (title, turns, and load state for the current window only) =====
  const currentId = ref('')
  const currentTitle = ref('')
  const turns = ref<ChatTurn[]>([])
  const loadingHistory = ref(false)
  const historyLoaded = ref(false)
  const historyError = ref('')

  // ===== 3. Mutation locks =====
  const sending = ref(false)
  const deleting = ref(false)

  // Whether the active session exists on the server (false for an unsaved local draft).
  const isPersisted = computed(() =>
    sessions.value.some((item) => item.sessionId === currentId.value),
  )

  // Sidebar items: temporarily pin an unsaved local draft at the top without mutating `sessions`.
  const sidebarSessions = computed(() =>
    currentId.value && !isPersisted.value
      ? [{ sessionId: currentId.value, title: currentTitle.value }, ...sessions.value]
      : sessions.value,
  )

  // Lock navigation and mutations while sending or deleting.
  const busy = computed(() => sending.value || deleting.value)

  // Active conversation is interactive (not loading, no history error, not busy).
  const ready = computed(() =>
    Boolean(
      currentId.value &&
      !historyError.value &&
      !busy.value &&
      !loadingSessions.value &&
      !loadingHistory.value,
    ),
  )

  // Allow new messages only after history loads and no turn is still pending.
  const canSend = computed(() =>
    Boolean(
      ready.value &&
      historyLoaded.value &&
      !turns.value.some((turn) => turn.status === 'pending'),
    ),
  )

  // ===== 4. Concurrency & account-switch guards =====
  // Incremented on clearAll() (sign-out) so late callbacks from a previous account are ignored.
  let generation = 0
  let listController: AbortController | undefined
  let historyController: AbortController | undefined

  /** Clear the active conversation window without touching the sidebar list. */
  function resetActive() {
    currentId.value = ''
    currentTitle.value = ''
    turns.value = []
    historyLoaded.value = false
    historyError.value = ''
  }

  /** Sync a full server session snapshot into the active window. */
  function applySession(session: ChatSession) {
    // Keep any unconfirmed local turn not yet saved on the server so retry reuses its requestId.
    const unconfirmed = turns.value.filter(
      (turn) =>
        turn.delivery === 'unconfirmed' &&
        !session.turns.some((saved) => saved.turnId === turn.turnId),
    )
    currentTitle.value = session.title
    turns.value = [...session.turns, ...unconfirmed]
    historyLoaded.value = true
    historyError.value = ''
  }

  /** Start a new local draft, or reuse the current one if it is already an empty draft. */
  function createConversation() {
    if (busy.value || loadingSessions.value || !initialized.value) return
    historyController?.abort()
    loadingHistory.value = false
    if (currentId.value && !isPersisted.value && !turns.value.length) return
    currentId.value = crypto.randomUUID()
    currentTitle.value = 'New conversation'
    turns.value = []
    historyLoaded.value = true
    historyError.value = ''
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

  /** Switch to (or refresh) a saved session and fetch its full turn history. */
  async function select(id: string) {
    if (busy.value) return
    // Clicking the currently open unsaved draft requires no network request.
    if (id === currentId.value && !isPersisted.value) return
    const summary = sessions.value.find((item) => item.sessionId === id)
    if (!summary) return

    const switching = id !== currentId.value
    currentId.value = id
    currentTitle.value = summary.title
    if (switching) {
      turns.value = []
      historyLoaded.value = false
    }
    historyError.value = ''

    // Cancel any previous history request so an older response cannot overwrite a newer selection.
    historyController?.abort()
    const controller = new AbortController()
    historyController = controller
    loadingHistory.value = true
    try {
      const { session } = await getChatSession(id, controller.signal)
      if (controller.signal.aborted) return
      applySession(session)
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

  /** Allow retrying only the latest failed or locally unconfirmed turn (server-pending turns must refresh). */
  function canRetry(turnId: string) {
    const last = turns.value.at(-1)
    return Boolean(
      ready.value &&
      last?.turnId === turnId &&
      (last.status === 'failed' || last.delivery === 'unconfirmed') &&
      !turns.value.some((item) => item.turnId !== turnId && item.status === 'pending'),
    )
  }

  /**
   * Send a user message (or retry idempotently with an existing requestId):
   * 1. Optimistically append the user's turn.
   * 2. Submit to the AI middle layer.
   * 3. On failure only, query GET /chat/sessions/:id to reconcile in case the server saved a turn.
   */
  async function send(text: string, retryRequestId?: string) {
    const content = text.trim()
    if (!currentId.value || !content) return
    if (retryRequestId ? !canRetry(retryRequestId) : !canSend.value) return

    const sessionId = currentId.value
    const scope = generation
    const requestId = retryRequestId ?? crypto.randomUUID()

    let turn = turns.value.find((item) => item.turnId === requestId)
    if (!turn) {
      turns.value.push({
        turnId: requestId,
        status: 'pending',
        error: null,
        view: { userMessage: content, assistantMessage: null, events: [] },
      })
      // Read back through the reactive array so subsequent mutations trigger Vue updates.
      turn = turns.value.at(-1)!
    }
    turn.delivery = 'sending'
    turn.error = null
    if (!isPersisted.value) currentTitle.value = content.slice(0, 80)

    sending.value = true
    historyController?.abort()
    loadingHistory.value = false
    try {
      const reply = await sendChat(content, sessionId, requestId)
      if (scope !== generation) return
      turn.status = 'completed'
      turn.view = { userMessage: content, assistantMessage: reply.message, events: reply.events }
      delete turn.delivery
    } catch (reason) {
      if (scope !== generation) return
      // A failed HTTP call does not prove the server failed to execute; check server state.
      turn.status = 'pending'
      turn.delivery = 'unconfirmed'
      turn.error = errorMessage(reason)
      try {
        const { session } = await getChatSession(sessionId)
        if (scope === generation) applySession(session)
      } catch (checkError) {
        // A 404 is expected when the first message of an unsaved draft failed offline.
        const unsavedNotFound =
          checkError instanceof ApiError && checkError.status === 404 && !isPersisted.value
        if (scope === generation && !unsavedNotFound) {
          historyError.value =
            'Unable to check the saved conversation. Refresh before sending again.'
        }
      }
    } finally {
      if (scope === generation) {
        await loadSessions()
        if (scope === generation) sending.value = false
      }
    }
  }

  /** Resend a failed/unconfirmed turn using its original requestId for backend idempotency. */
  async function retry(turnId: string) {
    const turn = turns.value.find((item) => item.turnId === turnId)
    if (turn) await send(turn.view.userMessage, turnId)
  }

  /** Delete the active conversation (skipping the server for untouched drafts), then open another. */
  async function clearCurrent() {
    if (busy.value || loadingSessions.value || loadingHistory.value || !currentId.value) return
    const sessionId = currentId.value
    const shouldDeleteRemote = isPersisted.value || turns.value.length > 0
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
    turns,
    isPersisted,
    historyLoaded,
    historyError,
    sending,
    deleting,
    busy,
    canSend,
    canRetry,
    loadingSessions,
    loadingHistory,
    listError,
    initialized,
    initialize,
    createConversation,
    select,
    send,
    retry,
    clearCurrent,
    clearAll,
  }
})
