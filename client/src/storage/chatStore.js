const CHAT_STORAGE_PREFIX = 'kirimin_chats_v1:'
const CLIENT_ID_PREFIX = 'kirimin_cid_v1:'
const SESSION_CLIENT_ID_KEY = 'kirimin_tab_client_id'
const ACTIVE_PEER_KEY = 'kirimin_active_peer'
const AUTH_NAME_KEY = 'kirimin_username'
const AUTH_FLAG_KEY = 'kirimin_authenticated'

export function normalizeName(name) {
  return String(name || '').trim().toLowerCase()
}

export function storageKeyForOwner(ownerName) {
  const normalized = normalizeName(ownerName)
  return normalized ? `${CHAT_STORAGE_PREFIX}${normalized}` : null
}

function generateUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

export function getStoredAuth() {
  if (typeof window === 'undefined') return { name: '', authenticated: false }
  const sName = sessionStorage.getItem(AUTH_NAME_KEY)
  const sAuth = sessionStorage.getItem(AUTH_FLAG_KEY) === 'true'
  if (sAuth && sName) {
    return { name: sName, authenticated: true }
  }
  const lName = localStorage.getItem(AUTH_NAME_KEY)
  const lAuth = localStorage.getItem(AUTH_FLAG_KEY) === 'true'
  if (lAuth && lName) {
    // Hydrate tab sessionStorage so independent tabs stay isolated if one switches user later.
    sessionStorage.setItem(AUTH_NAME_KEY, lName)
    sessionStorage.setItem(AUTH_FLAG_KEY, 'true')
    return { name: lName, authenticated: true }
  }
  return { name: sName || '', authenticated: false }
}

export function saveStoredAuth(name) {
  if (typeof window === 'undefined') return
  const clean = String(name || '').trim()
  sessionStorage.setItem(AUTH_NAME_KEY, clean)
  sessionStorage.setItem(AUTH_FLAG_KEY, 'true')
  try {
    localStorage.setItem(AUTH_NAME_KEY, clean)
    localStorage.setItem(AUTH_FLAG_KEY, 'true')
  } catch {
    // Ignore storage quota errors for auth mirror.
  }
}

export function clearStoredAuth() {
  if (typeof window === 'undefined') return
  sessionStorage.removeItem(AUTH_NAME_KEY)
  sessionStorage.removeItem(AUTH_FLAG_KEY)
  sessionStorage.removeItem(ACTIVE_PEER_KEY)
  try {
    localStorage.removeItem(AUTH_NAME_KEY)
    localStorage.removeItem(AUTH_FLAG_KEY)
  } catch {
    // Ignore storage access errors.
  }
}

export function getOrCreateClientId(ownerName) {
  if (typeof window === 'undefined') return generateUuid()
  const existingTabId = sessionStorage.getItem(SESSION_CLIENT_ID_KEY)
  const existingTabOwner = sessionStorage.getItem(`${SESSION_CLIENT_ID_KEY}_owner`)
  const normalized = normalizeName(ownerName)
  if (existingTabId && existingTabOwner === normalized) {
    return existingTabId
  }

  let clientId = null
  if (normalized) {
    try {
      clientId = localStorage.getItem(`${CLIENT_ID_PREFIX}${normalized}`)
    } catch {
      clientId = null
    }
  }
  if (!clientId) {
    clientId = generateUuid()
    if (normalized) {
      try {
        localStorage.setItem(`${CLIENT_ID_PREFIX}${normalized}`, clientId)
      } catch {
        // Ignore storage quota errors.
      }
    }
  }
  sessionStorage.setItem(SESSION_CLIENT_ID_KEY, clientId)
  sessionStorage.setItem(`${SESSION_CLIENT_ID_KEY}_owner`, normalized)
  return clientId
}

export function getSavedActivePeerKey() {
  if (typeof window === 'undefined') return null
  return sessionStorage.getItem(ACTIVE_PEER_KEY) || null
}

export function saveActivePeerKey(peerKey) {
  if (typeof window === 'undefined') return
  if (peerKey) sessionStorage.setItem(ACTIVE_PEER_KEY, peerKey)
  else sessionStorage.removeItem(ACTIVE_PEER_KEY)
}

export function buildPeerKey({ clientId, name }) {
  if (clientId) return `cid:${clientId}`
  return `name:${normalizeName(name)}`
}

/**
 * Resolves the canonical conversation key for an online peer, adopting any
 * prior name-keyed conversation when the server starts reporting a clientId.
 */
export function resolvePeerKey(conversations, peer) {
  if (!peer) return null
  const cidKey = peer.clientId ? `cid:${peer.clientId}` : null
  const nameKey = peer.name ? `name:${normalizeName(peer.name)}` : null

  if (cidKey && conversations[cidKey]) return cidKey
  if (cidKey) {
    const matchedByCid = Object.keys(conversations).find(
      key => conversations[key]?.peerClientId && conversations[key].peerClientId === peer.clientId
    )
    if (matchedByCid) return matchedByCid
  }
  if (nameKey && conversations[nameKey]) {
    // Only reuse name-keyed conversation if it is unclaimed or matches the same clientId.
    const existingCid = conversations[nameKey].peerClientId
    if (!existingCid || !peer.clientId || existingCid === peer.clientId) {
      return cidKey || nameKey
    }
  }
  return cidKey || nameKey
}

export function loadConversations(ownerName, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  const key = storageKeyForOwner(ownerName)
  if (!key || !storage) return {}
  try {
    const raw = storage.getItem(key)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const cleaned = {}
    for (const [peerKey, conv] of Object.entries(parsed)) {
      if (!conv || typeof conv !== 'object' || !Array.isArray(conv.messages)) continue
      cleaned[peerKey] = {
        peerKey,
        peerName: String(conv.peerName || 'Pengguna'),
        peerClientId: conv.peerClientId || null,
        lastSocketId: conv.lastSocketId || null,
        updatedAt: Number(conv.updatedAt) || 0,
        unreadCount: Math.max(0, Number(conv.unreadCount) || 0),
        messages: conv.messages.filter(Boolean)
      }
    }
    return cleaned
  } catch {
    return {}
  }
}

export function saveConversations(ownerName, conversations, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  const key = storageKeyForOwner(ownerName)
  if (!key || !storage) return false
  try {
    storage.setItem(key, JSON.stringify(conversations))
    return true
  } catch {
    return false
  }
}

export function migrateConversationOwner(oldName, newName, storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  const oldKey = storageKeyForOwner(oldName)
  const newKey = storageKeyForOwner(newName)
  if (!oldKey || !newKey || oldKey === newKey || !storage) return
  try {
    const oldData = loadConversations(oldName, storage)
    const newData = loadConversations(newName, storage)
    const merged = { ...oldData, ...newData }
    saveConversations(newName, merged, storage)
    const oldCid = storage.getItem(`${CLIENT_ID_PREFIX}${normalizeName(oldName)}`)
    if (oldCid && !storage.getItem(`${CLIENT_ID_PREFIX}${normalizeName(newName)}`)) {
      storage.setItem(`${CLIENT_ID_PREFIX}${normalizeName(newName)}`, oldCid)
    }
    storage.removeItem(oldKey)
  } catch {
    // Ignore storage migration failures.
  }
}

/**
 * Ensures a conversation entry exists for a peer and optionally migrates a legacy
 * name-keyed conversation into its clientId-keyed slot when clientId becomes known.
 */
export function ensureConversation(conversations, peer) {
  const targetKey = resolvePeerKey(conversations, peer)
  if (!targetKey) return { conversations, peerKey: null }

  const nameKey = peer.name ? `name:${normalizeName(peer.name)}` : null
  let base = conversations[targetKey]
  let next = conversations

  if (!base && nameKey && nameKey !== targetKey && conversations[nameKey]) {
    const legacy = conversations[nameKey]
    if (!legacy.peerClientId || legacy.peerClientId === peer.clientId) {
      base = { ...legacy, peerKey: targetKey }
      next = { ...conversations }
      delete next[nameKey]
    }
  }

  const prevMessages = base?.messages || []
  const nextEntry = {
    peerKey: targetKey,
    peerName: peer.name || base?.peerName || 'Pengguna',
    peerClientId: peer.clientId || base?.peerClientId || null,
    lastSocketId: peer.id || base?.lastSocketId || null,
    updatedAt: base?.updatedAt || 0,
    unreadCount: base?.unreadCount || 0,
    messages: prevMessages
  }

  return {
    peerKey: targetKey,
    conversations: {
      ...next,
      [targetKey]: nextEntry
    }
  }
}

export function appendMessageToConversations(conversations, peer, message, { incrementUnread = false } = {}) {
  const ensured = ensureConversation(conversations, peer)
  const { peerKey } = ensured
  if (!peerKey) return { conversations, peerKey: null }

  const conv = ensured.conversations[peerKey]
  if (message.id && conv.messages.some(m => m.id === message.id)) {
    return { conversations: ensured.conversations, peerKey }
  }

  const normalizedMsg = {
    id: message.id || generateUuid(),
    ...message,
    timestamp: message.timestamp || Date.now()
  }

  return {
    peerKey,
    conversations: {
      ...ensured.conversations,
      [peerKey]: {
        ...conv,
        peerName: peer.name || conv.peerName,
        peerClientId: peer.clientId || conv.peerClientId,
        lastSocketId: peer.id || conv.lastSocketId,
        updatedAt: Math.max(conv.updatedAt || 0, normalizedMsg.timestamp),
        unreadCount: incrementUnread ? (conv.unreadCount || 0) + 1 : (conv.unreadCount || 0),
        messages: [...conv.messages, normalizedMsg]
      }
    }
  }
}

export function markConversationRead(conversations, peerKey) {
  const conv = conversations[peerKey]
  if (!conv || !conv.unreadCount) return conversations
  return {
    ...conversations,
    [peerKey]: {
      ...conv,
      unreadCount: 0
    }
  }
}

export function markMessageDeletedInConversations(
  conversations,
  peerKey,
  messageId,
  deletedBy = 'me',
  { expectedDirection = null } = {}
) {
  const conv = conversations[peerKey]
  if (!conv) return { conversations, changed: false }

  let changed = false
  const nextMessages = conv.messages.map(msg => {
    if (msg.id !== messageId || msg.deleted) return msg
    if (expectedDirection && msg.direction !== expectedDirection) return msg
    changed = true
    return {
      ...msg,
      text: '',
      deleted: true,
      deletedAt: Date.now(),
      deletedBy
    }
  })

  if (!changed) return { conversations, changed: false }
  return {
    changed: true,
    conversations: {
      ...conversations,
      [peerKey]: {
        ...conv,
        messages: nextMessages
      }
    }
  }
}

export function reconcileConversationsWithOnlineUsers(conversations, onlineUsers) {
  if (!onlineUsers?.length) return { conversations, remappedKeys: {} }
  let next = conversations
  let changed = false
  const remappedKeys = {}

  for (const peer of onlineUsers) {
    if (!peer) continue
    const targetKey = resolvePeerKey(next, peer)
    if (!targetKey) continue
    const nameKey = peer.name ? `name:${normalizeName(peer.name)}` : null

    if (nameKey && nameKey !== targetKey && next[nameKey] && !next[targetKey]) {
      const legacy = next[nameKey]
      if (!legacy.peerClientId || legacy.peerClientId === peer.clientId) {
        if (!changed) next = { ...next }
        changed = true
        remappedKeys[nameKey] = targetKey
        next[targetKey] = {
          ...legacy,
          peerKey: targetKey,
          peerName: peer.name || legacy.peerName,
          peerClientId: peer.clientId || legacy.peerClientId,
          lastSocketId: peer.id || legacy.lastSocketId
        }
        delete next[nameKey]
        continue
      }
    }

    const existing = next[targetKey]
    if (existing && (
      existing.peerName !== (peer.name || existing.peerName) ||
      existing.lastSocketId !== (peer.id || existing.lastSocketId) ||
      (peer.clientId && existing.peerClientId !== peer.clientId)
    )) {
      if (!changed) next = { ...next }
      changed = true
      next[targetKey] = {
        ...existing,
        peerName: peer.name || existing.peerName,
        peerClientId: peer.clientId || existing.peerClientId,
        lastSocketId: peer.id || existing.lastSocketId
      }
    }
  }

  return { conversations: next, remappedKeys }
}

export function removeMessageInConversations(conversations, peerKey, messageId) {
  const conv = conversations[peerKey]
  if (!conv) return conversations
  const nextMessages = conv.messages.filter(msg => msg.id !== messageId)
  if (nextMessages.length === conv.messages.length) return conversations
  return {
    ...conversations,
    [peerKey]: {
      ...conv,
      messages: nextMessages
    }
  }
}

export function clearConversationMessages(conversations, peerKey) {
  if (!conversations[peerKey]) return conversations
  const next = { ...conversations }
  delete next[peerKey]
  return next
}

export function clearAllConversationMessages() {
  return {}
}
