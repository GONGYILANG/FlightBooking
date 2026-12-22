import { computed, ref } from 'vue'
import { defineStore } from 'pinia'
import * as api from '../api'
import type { User } from '../types'
import { useChatStore } from './chat'

const KEY = 'flight-booking-auth'

export const useAuthStore = defineStore('auth', () => {
  const token = ref<string | null>(null)
  const user = ref<User | null>(null)
  const isAuthenticated = computed(() => Boolean(token.value && user.value))

  function clear() {
    token.value = null
    user.value = null
    sessionStorage.removeItem(KEY)
    localStorage.removeItem(KEY)
    api.setAccessToken(null)
    sessionStorage.removeItem('flight-booking-pending-booking')
    useChatStore().clearAll()
  }

  function persist(data: { accessToken: string; user: User }, remember: boolean) {
    clear()
    token.value = data.accessToken
    user.value = data.user
    api.setAccessToken(data.accessToken)
    ;(remember ? localStorage : sessionStorage).setItem(KEY, data.accessToken)
  }

  async function initialize() {
    const stored = sessionStorage.getItem(KEY) || localStorage.getItem(KEY)
    if (!stored) return
    token.value = stored
    api.setAccessToken(stored)
    try {
      const data = await api.getMe()
      user.value = data.user
    } catch (reason) {
      if (reason instanceof api.ApiError && [401, 403].includes(reason.status)) clear()
    }
  }

  async function signIn(email: string, password: string, remember: boolean) {
    persist(await api.login(email, password), remember)
  }

  async function signUp(displayName: string, email: string, password: string, remember: boolean) {
    persist(await api.register(displayName, email, password), remember)
  }

  async function signOut() {
    await api.logout()
    clear()
  }

  return { token, user, isAuthenticated, clear, initialize, signIn, signUp, signOut }
})
