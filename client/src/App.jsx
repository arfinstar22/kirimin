import { useEffect, useMemo, useRef, useState, useCallback } from 'react'
import { SignIn, useAuth, useClerk, useUser } from '@clerk/react'
import Peer from 'simple-peer-light'
import {
  ArrowLeft,
  ArrowsClockwise,
  Bell,
  CaretDown,
  CheckCircle,
  CloudArrowUp,
  Copy,
  DownloadSimple,
  Eye,
  EyeSlash,
  File,
  FileArchive,
  FileImage,
  FileText,
  FileVideo,
  FolderOpen,
  Globe,
  Lightning,
  LinkSimple,
  LockSimple,
  MagnifyingGlass,
  Moon,
  PaperPlaneRight,
  Paperclip,
  PencilSimple,
  Plus,
  Prohibit,
  ShieldCheck,
  SignOut,
  Sun,
  Trash,
  UploadSimple,
  UserCircle,
  Users,
  WarningCircle,
  X
} from '@phosphor-icons/react'
import { FileTransfers } from './fileTransfers'
import { saveReceivedFile, getAllReceivedFiles, getReceivedFile, markDownloaded, deleteReceivedFile } from './storage/fileStore'
import {
  appendMessageToConversations,
  clearAllConversationMessages,
  clearConversationMessages,
  getOrCreateClientId,
  loadConversations,
  markConversationRead,
  markMessageDeletedInConversations,
  reconcileConversationsWithOnlineUsers,
  removeMessageInConversations,
  resolvePeerKey,
  saveActivePeerKey,
  saveConversations
} from './storage/chatStore'

const SIGNALING_URL = import.meta.env.VITE_SIGNALING_URL || 'wss://kirimin-signaling.darfinstar.workers.dev/ws'
const ACTIVE_ROOM_STORAGE_KEY = 'kirimin_active_room'
const PUBLIC_VISIBLE_STORAGE_KEY = 'kirimin_public_visible'
const BLOCKED_USERS_PREFIX = 'kirimin_blocked_v1:'
const APPROVED_PUBLIC_PREFIX = 'kirimin_approved_public_v1:'

function isPublicRoom(roomId) {
  return roomId === 'public' || String(roomId || '').startsWith('public:')
}

function sanitizeRoomCode(raw) {
  const clean = String(raw || '').trim().replace(/\s+/g, '-')
  if (clean === 'public' || /^public:([1-9]|1[0-9]|20)$/.test(clean)) return clean
  return /^[a-zA-Z0-9_-]{3,48}$/.test(clean) ? clean : null
}

function loadJsonArray(key) {
  if (typeof window === 'undefined' || !key) return []
  try {
    const raw = localStorage.getItem(key)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

function saveJsonArray(key, list) {
  if (typeof window === 'undefined' || !key) return
  try {
    localStorage.setItem(key, JSON.stringify(list))
  } catch {
    // Ignore storage quota errors.
  }
}

function getApiBaseUrl() {
  return SIGNALING_URL.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://').replace(/\/ws\/?$/i, '')
}

const formatSize = (bytes) => {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

const formatSpeed = (bps) => `${formatSize(bps)}/s`

const generateId = () => {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function useMediaQuery(q) {
  const [m, setM] = useState(() => window.matchMedia(q).matches)
  useEffect(() => {
    const x = window.matchMedia(q)
    const h = () => setM(x.matches)
    x.addEventListener('change', h)
    return () => x.removeEventListener('change', h)
  }, [q])
  return m
}

const DEFAULT_STUN_SERVERS = [
  { urls: 'stun:stun.cloudflare.com:3478' },
  { urls: 'stun:stun.l.google.com:19302' }
]

async function logIceStats(peer, label) {
  const pc = peer?._pc
  if (!pc) return
  try {
    const stats = await pc.getStats()
    let pairFound = false
    stats.forEach(report => {
      if (report.type === 'candidate-pair' && (report.state === 'succeeded' || report.selected || report.nominated)) {
        pairFound = true
        const local = stats.get(report.localCandidateId)
        const remote = stats.get(report.remoteCandidateId)
        const localType = local?.candidateType || local?.type || 'unknown'
        const remoteType = remote?.candidateType || remote?.type || 'unknown'
        console.log(`[ICE] selected candidate pair (${label}): state=${report.state} protocol=${report.protocol || 'udp'} local=${localType} remote=${remoteType}`)
        if (localType === 'relay' || remoteType === 'relay') {
          console.log(`[ICE] TURN relay active (${label})`)
        } else {
          console.log(`[ICE] direct P2P active (${label}: ${localType} <-> ${remoteType})`)
        }
      }
    })
    if (!pairFound) {
      console.log(`[ICE] no active candidate pair yet (${label})`)
    }
  } catch (e) {
    console.warn(`[ICE] failed to get stats (${label}):`, e?.message || e)
  }
}

function attachIceDiagnostics(peer, role) {
  try {
    const pc = peer._pc
    if (!pc) return

    let hostFound = false
    let srflxFound = false
    let relayFound = false

    pc.addEventListener('icegatheringstatechange', () => {
      console.log(`[ICE] gathering state: ${pc.iceGatheringState} (${role})`)
      if (pc.iceGatheringState === 'complete') {
        console.log(`[ICE] gathering complete (${role}): host=${hostFound} srflx=${srflxFound} relay=${relayFound}`)
        if (relayFound) console.log(`[ICE] relay candidate discovered (${role})`)
        logIceStats(peer, role)
      }
    })

    pc.addEventListener('iceconnectionstatechange', () => {
      const state = pc.iceConnectionState
      console.log(`[ICE] connection state: ${state} (${role})`)
      if (state === 'connected' || state === 'completed') {
        logIceStats(peer, role)
      }
    })

    pc.addEventListener('signalingstatechange', () => {
      console.log(`[WEBRTC] signaling state: ${pc.signalingState} (${role})`)
    })

    if (typeof pc.connectionState === 'string') {
      pc.addEventListener('connectionstatechange', () => {
        console.log(`[WEBRTC] connection state: ${pc.connectionState} (${role})`)
      })
    }

    pc.addEventListener('icecandidateerror', (e) => {
      console.warn(`[ICE] candidate error (${role}): url=${e.url ?? 'none'} code=${e.errorCode ?? 'none'} text=${e.errorText ?? 'none'}`)
    })

    pc.addEventListener('icecandidate', (e) => {
      if (!e.candidate) {
        console.log(`[ICE] gathering end (null candidate) (${role})`)
        return
      }
      const type = e.candidate.type || 'unknown'
      if (type === 'relay') relayFound = true
      else if (type === 'srflx') srflxFound = true
      else if (type === 'host') hostFound = true
      const proto = e.candidate.protocol || 'udp'
      console.log(`[ICE] candidate: type=${type} protocol=${proto} (${role})`)
    })
  } catch (err) {
    console.warn('[WEBRTC] diagnostics attachment failed:', err)
  }
}

function Logo({ dark }) {
  return (
    <img
      src={dark ? '/logo-light.png' : '/logo-dark.png'}
      alt="Kirimin"
      className="brand-logo"
    />
  )
}

function FileTypeIcon({ name, size = 18 }) {
  const ext = (name?.split('.').pop() || '').toLowerCase()
  if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'heic'].includes(ext)) return <FileImage size={size} weight="duotone" />
  if (['mp4', 'mov', 'mkv', 'webm', 'avi'].includes(ext)) return <FileVideo size={size} weight="duotone" />
  if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return <FileArchive size={size} weight="duotone" />
  if (['pdf', 'doc', 'docx', 'txt', 'md', 'csv', 'xlsx', 'ppt', 'pptx'].includes(ext)) return <FileText size={size} weight="duotone" />
  return <File size={size} weight="duotone" />
}

function initials(value) {
  return value.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase()
}

function formatTime(time) {
  return new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit' }).format(time)
}

function formatRelativeTime(epoch) {
  const diff = Date.now() - epoch
  const sec = Math.floor(diff / 1000)
  if (sec < 60) return 'Baru diterima'
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} menit lalu`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} jam lalu`
  const d = Math.floor(h / 24)
  return `${d} hari lalu`
}

function formatBytes(bytes, decimals = 2) {
  if (!bytes || bytes === 0) return '0 Bytes'
  const k = 1024
  const dm = decimals < 0 ? 0 : decimals
  const sizes = ['Bytes', 'KB', 'MB', 'GB', 'TB']
  const i = Math.floor(Math.log(bytes) / Math.log(k))
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`
}

function formatDate(timestamp) {
  return new Date(timestamp).toLocaleDateString('id-ID', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
}

function routeLabel(routeType) {
  if (routeType === 'lan') return 'P2P Lokal (LAN)'
  if (routeType === 'turn') return 'P2P via TURN'
  return 'P2P Langsung'
}

export default function App() {
  const { isLoaded, isSignedIn, getToken } = useAuth()
  const { user } = useUser()
  const { signOut, openUserProfile } = useClerk()

  const prefersDark = useMediaQuery('(prefers-color-scheme: dark)')
  const [dark, setDark] = useState(prefersDark)
  const clerkDisplayName = user?.fullName || user?.username || user?.primaryEmailAddress?.emailAddress?.split('@')[0] || ''
  const [customName, setCustomName] = useState('')
  const name = customName || clerkDisplayName || 'Pengguna'
  const joined = Boolean(isLoaded && isSignedIn && user)

  const [roomId, setRoomId] = useState(() => {
    if (typeof window === 'undefined') return 'public'
    const saved = sanitizeRoomCode(localStorage.getItem(ACTIVE_ROOM_STORAGE_KEY))
    return saved || 'public'
  })
  const [rooms, setRooms] = useState([])
  const [publicRooms, setPublicRooms] = useState([{ id: 'public', index: 1, count: 0 }])
  const [roomMembers, setRoomMembers] = useState([])
  const [showRoomModal, setShowRoomModal] = useState(false)
  const [roomModalTab, setRoomModalTab] = useState('create')
  const [roomCodeInput, setRoomCodeInput] = useState('')
  const [roomLabelInput, setRoomLabelInput] = useState('')
  const [roomModalError, setRoomModalError] = useState('')
  const [roomActionBusy, setRoomActionBusy] = useState(false)
  const [publicVisible, setPublicVisible] = useState(() => (
    typeof window === 'undefined' ? true : localStorage.getItem(PUBLIC_VISIBLE_STORAGE_KEY) !== 'false'
  ))
  const [blockedUsers, setBlockedUsers] = useState([])
  const [approvedPublicPeers, setApprovedPublicPeers] = useState([])
  const [showBlockedModal, setShowBlockedModal] = useState(false)

  const [users, setUsers] = useState([])
  const [contactQuery, setContactQuery] = useState('')
  const [conversations, setConversations] = useState({})
  const [activePeerKey, setActivePeerKey] = useState(null)
  const [sendingFiles, setSendingFiles] = useState([])
  const [receiving, setReceiving] = useState(null)
  const [history, setHistory] = useState(() => {
    try {
      const saved = localStorage.getItem('kirimin_transfer_history')
      return saved ? JSON.parse(saved) : []
    } catch {
      return []
    }
  })
  const [notify, setNotify] = useState(null)
  const [error, setError] = useState(null)
  const [receivedFiles, setReceivedFiles] = useState([])
  const [socketId, setSocketId] = useState(null)
  const [wsState, setWsState] = useState('disconnected')
  const [showFileManager, setShowFileManager] = useState(false)
  const [fileSearchQuery, setFileSearchQuery] = useState('')
  const [isDraggingOver, setIsDraggingOver] = useState(false)

  const transfersRef = useRef(null)
  const usersRef = useRef([])
  const socketRef = useRef(null)
  const wsRef = useRef(null)
  const fileQueueRef = useRef([])
  const isSendingRef = useRef(false)
  const dragDepthRef = useRef(0)
  const messagesEndRef = useRef(null)
  const audioRef = useRef(new Audio('data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQQAAAA='))

  const [showProfile, setShowProfile] = useState(false)
  const [showNotifications, setShowNotifications] = useState(false)
  const [showRename, setShowRename] = useState(false)
  const [renameValue, setRenameValue] = useState('')
  const [renameError, setRenameError] = useState('')
  const [openMsgMenuId, setOpenMsgMenuId] = useState(null)
  const [confirmModal, setConfirmModal] = useState(null)

  const reconnectAttemptRef = useRef(0)
  const reconnectTimerRef = useRef(null)
  const shouldReconnectRef = useRef(true)
  const nameRef = useRef(name)
  const socketIdRef = useRef(socketId)
  const clientIdRef = useRef(null)
  const chatScopeRef = useRef(null)
  const serverCapabilitiesRef = useRef([])
  const forceLogoutReceivedRef = useRef(false)
  const profileContainerRef = useRef(null)
  const notificationWrapRef = useRef(null)

  const conversationsRef = useRef(conversations)
  const activePeerKeyRef = useRef(activePeerKey)
  const activeSocketIdRef = useRef(null)
  const publicVisibleRef = useRef(publicVisible)
  const blockedUsersRef = useRef(blockedUsers)
  const approvedPublicPeersRef = useRef(approvedPublicPeers)
  const prevChatScrollMetaRef = useRef({ peerKey: null, count: 0 })
  const [chatInput, setChatInput] = useState('')
  const [typingUsers, setTypingUsers] = useState({})
  const typingTimeoutsRef = useRef({})
  const typingTimerRef = useRef(null)
  const typingStateRef = useRef({ active: false, recipientId: null })
  const turnServersRef = useRef([])
  const turnFetchStateRef = useRef('idle')

  const chatScopeKey = user?.id ? `${user.id}:${roomId}` : null

  const findPeerMeta = useCallback((socketUserId, fallbackName = 'Seseorang', fallbackClientId = null) => {
    const matched = usersRef.current.find(user => user.id === socketUserId)
    if (matched) return matched
    const convMatch = Object.values(conversationsRef.current).find(conv => conv.lastSocketId === socketUserId)
    return {
      id: socketUserId,
      name: convMatch?.peerName || fallbackName,
      clientId: fallbackClientId || convMatch?.peerClientId || null
    }
  }, [])

  const loadReceivedFiles = useCallback(async () => {
    try {
      const files = await getAllReceivedFiles()
      const sorted = [...files].sort((a, b) => b.receivedAt - a.receivedAt)
      setReceivedFiles(sorted)
    } catch (err) {
      if (import.meta.env.DEV) console.error('[store] failed to load received files:', err)
    }
  }, [])

  const addSystemMessage = useCallback((userId, type, fileName, fileSize, recordId = null) => {
    if (!userId) return
    const peer = findPeerMeta(userId)
    setConversations(prev => {
      const targetKey = resolvePeerKey(prev, peer)
      const isActive = activePeerKeyRef.current === targetKey
      const { conversations: next } = appendMessageToConversations(prev, peer, {
        id: generateId(),
        type: 'system',
        direction: type === 'sent' ? 'sent' : 'received',
        systemType: type,
        fileName,
        fileSize,
        recordId,
        timestamp: Date.now(),
        deleted: false
      }, { incrementUnread: !isActive })
      return next
    })
  }, [findPeerMeta])

  const fetchTurnServers = useCallback(async () => {
    if (!joined) return
    if (turnFetchStateRef.current === 'loading') return
    turnFetchStateRef.current = 'loading'
    let serverServers = []
    let nextState = 'idle'
    try {
      const baseUrl = SIGNALING_URL.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://').replace(/\/ws\/?$/i, '')
      const token = await getToken().catch(() => null)
      if (import.meta.env.DEV) console.log('[WebRTC] Fetching TURN credentials from:', `${baseUrl}/turn`)
      const res = await fetch(`${baseUrl}/turn`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        }
      })
      if (res.ok) {
        const data = await res.json()
        if (data && data.iceServers) {
          const raw = data.iceServers
          const list = Array.isArray(raw) ? raw.flat() : [raw]
          const valid = list.filter(s => s && (s.urls || s.url))
          if (valid.length > 0) {
            serverServers = valid
            if (import.meta.env.DEV) console.log('[WebRTC] TURN configuration loaded from server:', valid.length, 'servers')
          }
        }
        nextState = 'loaded'
      } else {
        if (res.status === 501) nextState = 'unconfigured'
        if (import.meta.env.DEV) console.log('[WebRTC] Server /turn returned status:', res.status)
      }
    } catch (err) {
      if (import.meta.env.DEV) console.warn('[WebRTC] Server /turn endpoint unreachable:', err?.message || err)
    }

    if (import.meta.env.VITE_TURN_URL) {
      const rawUrls = import.meta.env.VITE_TURN_URL.split(',').map(u => u.trim()).filter(Boolean)
      const envServer = { urls: rawUrls }
      if (import.meta.env.VITE_TURN_USERNAME) envServer.username = import.meta.env.VITE_TURN_USERNAME
      if (import.meta.env.VITE_TURN_CREDENTIAL) envServer.credential = import.meta.env.VITE_TURN_CREDENTIAL
      serverServers = [...serverServers, envServer]
      if (import.meta.env.DEV) console.log('[WebRTC] Loaded TURN from VITE env')
    }
    if (serverServers.length > 0) turnServersRef.current = serverServers
    turnFetchStateRef.current = nextState
  }, [joined, getToken])

  const getPeerConfig = useCallback((initiator = false) => {
    const rawTurn = turnServersRef.current || []
    const normalizedTurn = rawTurn.map(s => {
      if (!s) return null
      const urls = s.urls || s.url
      if (!urls) return null
      const item = { urls }
      if (s.username) item.username = s.username
      if (s.credential) item.credential = s.credential
      return item
    }).filter(Boolean)

    const hasCloudflareStun = normalizedTurn.some(s => {
      const urls = Array.isArray(s.urls) ? s.urls : [s.urls]
      return urls.some(u => typeof u === 'string' && u.includes('stun.cloudflare.com'))
    })
    const stunServers = hasCloudflareStun
      ? DEFAULT_STUN_SERVERS.filter(s => !s.urls.includes('stun.cloudflare.com'))
      : DEFAULT_STUN_SERVERS
    const iceServers = [...stunServers, ...normalizedTurn]
    return {
      initiator,
      trickle: true,
      config: {
        iceServers,
        iceCandidatePoolSize: 2
      }
    }
  }, [])

  const sendTypingEvent = useCallback((isTyping, recipientId = null) => {
    const targetId = recipientId || activeSocketIdRef.current
    if (!targetId) return
    const s = socketRef.current
    if (!s || s.readyState !== WebSocket.OPEN) return
    s.send(JSON.stringify({
      type: 'typing',
      to: targetId,
      isTyping
    }))
  }, [])

  const stopTyping = useCallback(() => {
    const state = typingStateRef.current
    if (!state.active) return
    const targetId = state.recipientId
    sendTypingEvent(false, targetId)
    state.active = false
    state.recipientId = null
    if (typingTimerRef.current) {
      clearTimeout(typingTimerRef.current)
      typingTimerRef.current = null
    }
  }, [sendTypingEvent])

  const handleChatInput = useCallback((e) => {
    const value = e.target.value
    setChatInput(value)

    if (!value.trim()) {
      stopTyping()
      return
    }

    if (!activeSocketIdRef.current) return

    if (!typingStateRef.current.active) {
      typingStateRef.current.active = true
      typingStateRef.current.recipientId = activeSocketIdRef.current
      sendTypingEvent(true)
    }

    if (typingTimerRef.current) clearTimeout(typingTimerRef.current)
    typingTimerRef.current = setTimeout(() => {
      stopTyping()
    }, 1500)
  }, [sendTypingEvent, stopTyping])

  const handleDownloadFile = useCallback(async (id) => {
    try {
      const file = await getReceivedFile(id)
      if (!file || !file.blob) {
        setNotify({ type: 'error', message: 'Berkas sudah dihapus atau tidak ditemukan.' })
        return
      }
      const url = URL.createObjectURL(file.blob)
      const a = document.createElement('a')
      a.href = url
      a.download = file.name
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      setTimeout(() => URL.revokeObjectURL(url), 1000)

      await markDownloaded(id)
      await loadReceivedFiles()
    } catch (err) {
      if (import.meta.env.DEV) console.error('[files] download failed:', err)
      setNotify({ type: 'error', message: 'Gagal mengunduh berkas.' })
    }
  }, [loadReceivedFiles])

  const executeDeleteFile = useCallback(async (id) => {
    try {
      await deleteReceivedFile(id)
      await loadReceivedFiles()
      setNotify({ type: 'success', message: 'Berkas berhasil dihapus.' })
    } catch (err) {
      if (import.meta.env.DEV) console.error('[files] delete failed:', err)
      setNotify({ type: 'error', message: 'Gagal menghapus berkas.' })
    }
  }, [loadReceivedFiles])

  const handleDeleteFile = useCallback((file) => {
    setConfirmModal({ kind: 'delete-file', id: file.id, name: file.name })
  }, [])

  useEffect(() => {
    let active = true
    getAllReceivedFiles()
      .then(files => {
        if (active) setReceivedFiles([...files].sort((a, b) => b.receivedAt - a.receivedAt))
      })
      .catch(err => {
        if (import.meta.env.DEV) console.error('[store] failed to load received files:', err)
      })
    return () => { active = false }
  }, [])

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
  }, [dark])

  useEffect(() => {
    if (!notify) return
    const timer = setTimeout(() => setNotify(null), 4500)
    return () => clearTimeout(timer)
  }, [notify])

  useEffect(() => {
    const handleClickOutside = (event) => {
      if (profileContainerRef.current && !profileContainerRef.current.contains(event.target)) {
        setShowProfile(false)
      }
      if (notificationWrapRef.current && !notificationWrapRef.current.contains(event.target)) {
        setShowNotifications(false)
      }
      if (!event.target.closest?.('.msg-menu-wrap')) {
        setOpenMsgMenuId(null)
      }
    }
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        setShowProfile(false)
        setShowNotifications(false)
        setShowRename(false)
        setShowFileManager(false)
        setShowRoomModal(false)
        setShowBlockedModal(false)
        setOpenMsgMenuId(null)
        setConfirmModal(null)
      }
    }
    document.addEventListener('mousedown', handleClickOutside)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [])

  useEffect(() => {
    fetchTurnServers()
  }, [fetchTurnServers])

  useEffect(() => {
    const preventDragDefaults = (e) => {
      e.preventDefault()
      e.stopPropagation()
    }
    window.addEventListener('dragenter', preventDragDefaults, false)
    window.addEventListener('dragover', preventDragDefaults, false)
    window.addEventListener('dragleave', preventDragDefaults, false)
    window.addEventListener('drop', preventDragDefaults, false)
    return () => {
      window.removeEventListener('dragenter', preventDragDefaults)
      window.removeEventListener('dragover', preventDragDefaults)
      window.removeEventListener('dragleave', preventDragDefaults)
      window.removeEventListener('drop', preventDragDefaults)
    }
  }, [])

  const apiFetch = useCallback(async (path, { method = 'GET', body } = {}) => {
    const token = await getToken().catch(() => null)
    const res = await fetch(`${getApiBaseUrl()}${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    })
    const data = await res.json().catch(() => null)
    if (!res.ok) {
      throw new Error(data?.error || `Permintaan gagal (${res.status})`)
    }
    return data
  }, [getToken])

  useEffect(() => {
    if (!joined || !user?.id || !chatScopeKey) return
    let active = true
    chatScopeRef.current = chatScopeKey
    clientIdRef.current = user.id || getOrCreateClientId(nameRef.current)
    const loadedConversations = loadConversations(chatScopeKey)
    const loadedBlocked = loadJsonArray(`${BLOCKED_USERS_PREFIX}${user.id}`)
    const loadedApproved = loadJsonArray(`${APPROVED_PUBLIC_PREFIX}${user.id}`)
    try {
      localStorage.setItem(ACTIVE_ROOM_STORAGE_KEY, roomId)
    } catch {
      // Ignore storage errors.
    }
    queueMicrotask(() => {
      if (!active) return
      setConversations(loadedConversations)
      setBlockedUsers(loadedBlocked)
      setApprovedPublicPeers(loadedApproved)
      setActivePeerKey(null)
      setTypingUsers({})
      setOpenMsgMenuId(null)
    })
    return () => { active = false }
  }, [joined, user?.id, roomId, chatScopeKey])

  useEffect(() => {
    if (!joined || !user?.id) return
    let active = true
    const syncRooms = async () => {
      try {
        const data = await apiFetch('/rooms')
        if (!active) return
        let list = Array.isArray(data?.rooms) ? data.rooms : []
        const paramCode = typeof window !== 'undefined'
          ? sanitizeRoomCode(new URLSearchParams(window.location.search).get('room'))
          : null

        if (paramCode && paramCode !== 'public') {
          const existing = list.find(r => r.id === paramCode || r.inviteCode.toLowerCase() === paramCode.toLowerCase())
          if (existing) {
            setRooms(list)
            setRoomId(existing.id)
          } else {
            try {
              const joinedRes = await apiFetch('/rooms/join', {
                method: 'POST',
                body: { inviteCode: paramCode, userName: nameRef.current }
              })
              if (!active) return
              if (joinedRes?.room) {
                list = [joinedRes.room, ...list.filter(r => r.id !== joinedRes.room.id)]
                setRooms(list)
                setRoomId(joinedRes.room.id)
                setNotify({ type: 'success', message: `Bergabung ke ruang "${joinedRes.room.name}".` })
              }
            } catch (err) {
              if (active) setNotify({ type: 'error', message: err.message })
              setRooms(list)
            }
          }
          if (typeof window !== 'undefined') {
            const cleanUrl = new URL(window.location.href)
            cleanUrl.searchParams.delete('room')
            window.history.replaceState({}, '', cleanUrl.toString())
          }
        } else {
          setRooms(list)
          setRoomId(current => (!isPublicRoom(current) && !list.some(r => r.id === current) ? 'public' : current))
        }
      } catch (err) {
        if (import.meta.env.DEV) console.warn('[rooms] failed to load:', err?.message || err)
      }
    }
    void syncRooms()
    return () => { active = false }
  }, [joined, user?.id, apiFetch])

  useEffect(() => {
    if (!joined || isPublicRoom(roomId)) {
      queueMicrotask(() => setRoomMembers([]))
      return
    }
    let active = true
    apiFetch(`/rooms/${encodeURIComponent(roomId)}/members`)
      .then(data => {
        if (active) setRoomMembers(Array.isArray(data?.members) ? data.members : [])
      })
      .catch(() => {
        if (active) setRoomMembers([])
      })
    return () => { active = false }
  }, [joined, roomId, users.length, apiFetch])

  useEffect(() => {
    conversationsRef.current = conversations
    if (joined && chatScopeRef.current) {
      saveConversations(chatScopeRef.current, conversations)
    }
  }, [conversations, joined])

  useEffect(() => {
    activePeerKeyRef.current = activePeerKey
    if (joined) saveActivePeerKey(activePeerKey)
  }, [activePeerKey, joined])

  useEffect(() => {
    nameRef.current = name
  }, [name])

  useEffect(() => {
    publicVisibleRef.current = publicVisible
    try {
      localStorage.setItem(PUBLIC_VISIBLE_STORAGE_KEY, String(publicVisible))
    } catch {
      // Ignore storage errors.
    }
  }, [publicVisible])

  useEffect(() => {
    blockedUsersRef.current = blockedUsers
    if (joined && user?.id) saveJsonArray(`${BLOCKED_USERS_PREFIX}${user.id}`, blockedUsers)
  }, [blockedUsers, joined, user?.id])

  useEffect(() => {
    approvedPublicPeersRef.current = approvedPublicPeers
    if (joined && user?.id) saveJsonArray(`${APPROVED_PUBLIC_PREFIX}${user.id}`, approvedPublicPeers)
  }, [approvedPublicPeers, joined, user?.id])

  const isPeerBlocked = useCallback((peer) => {
    if (!peer) return false
    const key = resolvePeerKey(conversationsRef.current, peer)
    const cidKey = peer.clientId ? `cid:${peer.clientId}` : null
    return blockedUsersRef.current.some(b => b.key === key || (cidKey && b.key === cidKey))
  }, [])

  const isPeerApprovedInPublic = useCallback((peerKey) => {
    if (!isPublicRoom(roomId)) return true
    if (!peerKey) return false
    if (approvedPublicPeersRef.current.includes(peerKey)) return true
    return Boolean(conversationsRef.current[peerKey]?.messages?.some(m => m.direction === 'sent'))
  }, [roomId])

  const approvePublicPeer = useCallback((peerKey) => {
    if (!peerKey) return
    setApprovedPublicPeers(prev => (prev.includes(peerKey) ? prev : [...prev, peerKey]))
  }, [])

  const rejectPublicPeer = useCallback((peerKey) => {
    if (!peerKey) return
    setConversations(prev => clearConversationMessages(prev, peerKey))
    if (activePeerKeyRef.current === peerKey) setActivePeerKey(null)
    setNotify({ type: 'info', message: 'Permintaan obrolan ditolak.' })
  }, [])

  const blockPeer = useCallback((peer) => {
    if (!peer) return
    const key = peer.peerKey || resolvePeerKey(conversationsRef.current, peer)
    if (!key) return
    setBlockedUsers(prev => {
      if (prev.some(b => b.key === key)) return prev
      return [{ key, name: peer.name || 'Pengguna', blockedAt: Date.now() }, ...prev]
    })
    setConversations(prev => clearConversationMessages(prev, key))
    if (activePeerKeyRef.current === key) setActivePeerKey(null)
    setNotify({ type: 'info', message: `${peer.name || 'Pengguna'} diblokir.` })
  }, [])

  const unblockPeer = useCallback((key) => {
    setBlockedUsers(prev => prev.filter(b => b.key !== key))
    setNotify({ type: 'success', message: 'Blokir pengguna dibuka.' })
  }, [])

  const togglePublicVisibility = useCallback(() => {
    setPublicVisible(prev => {
      const next = !prev
      const s = socketRef.current
      if (isPublicRoom(roomId) && s && s.readyState === WebSocket.OPEN) {
        s.send(JSON.stringify({ type: 'set-visibility', visible: next }))
      }
      setNotify({
        type: 'info',
        message: next ? 'Anda sekarang tampil di daftar Publik.' : 'Mode sembunyi aktif: Anda tidak tampil di daftar Publik.'
      })
      return next
    })
  }, [roomId])

  useEffect(() => {
    if (!joined) return
    if (turnFetchStateRef.current === 'idle') fetchTurnServers()

    const MAX_RECONNECT_DELAY = 30000
    const BASE_DELAY = 1000
    const HEARTBEAT_INTERVAL = 25000
    const PONG_TIMEOUT = 10000
    const queue = fileQueueRef.current
    let heartbeatTimer = null
    let pongTimeoutTimer = null

    const clearHeartbeat = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer)
        heartbeatTimer = null
      }
      if (pongTimeoutTimer) {
        clearTimeout(pongTimeoutTimer)
        pongTimeoutTimer = null
      }
    }

    const clearAllTyping = () => {
      for (const timer of Object.values(typingTimeoutsRef.current)) {
        clearTimeout(timer)
      }
      typingTimeoutsRef.current = {}
      setTypingUsers({})
    }

    const transfers = new FileTransfers({
      getSocket: () => socketRef.current,
      createPeer: initiator => {
        const peer = new Peer(getPeerConfig(initiator))
        attachIceDiagnostics(peer, initiator ? 'sender' : 'receiver')
        return peer
      },
      nameOf: id => findPeerMeta(id).name || 'Seseorang',
      save: saveReceivedFile,
      progress: (session, info) => {
        if (transfersRef.current !== transfers) return
        if (info) {
          const peer = findPeerMeta(session.from)
          const peerKey = resolvePeerKey(conversationsRef.current, peer)
          setReceiving({ ...info, session, from: session.from, peerKey })
        } else {
          setReceiving(current => current?.session === session ? null : current)
        }
      },
      receiveError: message => setError(message),
      received: (record, from) => {
        if (transfersRef.current !== transfers) return
        setReceivedFiles(prev => [record, ...prev.filter(item => item.id !== record.id)])
        setNotify({ type: 'info', message: `Berkas "${record.name}" diterima dari ${record.sender}.` })
        setHistory(prev => {
          const next = [{ name: record.name, size: record.size, peer: record.sender, time: Date.now(), type: 'received' }, ...prev].slice(0, 20)
          try { localStorage.setItem('kirimin_transfer_history', JSON.stringify(next)) } catch { /* ignore */ }
          return next
        })
        addSystemMessage(from, 'received', record.name, record.size, record.id)
        audioRef.current.play().catch(() => {})
      }
    })
    transfersRef.current = transfers

    const scheduleReconnect = () => {
      if (!shouldReconnectRef.current || forceLogoutReceivedRef.current) return
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
      const attempt = reconnectAttemptRef.current
      const waitMs = Math.min(BASE_DELAY * Math.pow(2, attempt), MAX_RECONNECT_DELAY) + Math.random() * 200
      setWsState('reconnecting')
      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null
        reconnectAttemptRef.current += 1
        connect()
      }, waitMs)
    }

    const handleSocketClosed = (ws, event) => {
      if (socketRef.current !== ws) return
      clearHeartbeat()
      clearAllTyping()
      socketRef.current = null
      wsRef.current = null
      serverCapabilitiesRef.current = []
      transfers.socketClosed()
      usersRef.current = []
      socketIdRef.current = null
      setSocketId(null)
      setUsers([])

      if (event?.code === 4001 || event?.code === 4000) {
        setWsState('disconnected')
        return
      }
      if (shouldReconnectRef.current && !forceLogoutReceivedRef.current) scheduleReconnect()
      else setWsState('disconnected')
    }

    const connect = async () => {
      if (!shouldReconnectRef.current || forceLogoutReceivedRef.current) return
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
      const existing = socketRef.current
      if (existing) {
        if (existing.readyState === WebSocket.CONNECTING || existing.readyState === WebSocket.OPEN) return
        existing.onopen = null
        existing.onmessage = null
        existing.onerror = null
        existing.onclose = null
        try { existing.close() } catch { /* ignore */ }
        socketRef.current = null
        wsRef.current = null
      }

      setWsState('connecting')
      const token = await getToken().catch(() => null)
      if (!shouldReconnectRef.current || forceLogoutReceivedRef.current) return

      const wsUrl = new URL(SIGNALING_URL)
      wsUrl.searchParams.set('room', roomId)
      if (nameRef.current) wsUrl.searchParams.set('name', nameRef.current)
      if (token) wsUrl.searchParams.set('token', token)

      console.log('[WS] connecting room:', roomId)
      const ws = new WebSocket(wsUrl.toString())
      socketRef.current = ws
      wsRef.current = ws

      ws.onopen = () => {
        if (socketRef.current !== ws || forceLogoutReceivedRef.current) {
          ws.close()
          return
        }
        console.log('[WS] open')
        reconnectAttemptRef.current = 0
        setWsState('connected')
        const cid = clientIdRef.current || getOrCreateClientId(nameRef.current)
        clientIdRef.current = cid
        ws.send(JSON.stringify({
          type: 'register',
          name: nameRef.current,
          clientId: cid,
          visible: isPublicRoom(roomId) ? publicVisibleRef.current : true
        }))
      }

      ws.onmessage = (event) => {
        if (socketRef.current !== ws) return
        let message
        try { message = JSON.parse(event.data) } catch { return }

        if (message.type === 'pong') {
          if (pongTimeoutTimer) {
            clearTimeout(pongTimeoutTimer)
            pongTimeoutTimer = null
          }
          return
        }

        if (message.type === 'registered') {
          console.log('[WS] registered:', message.id)
          socketIdRef.current = message.id
          setSocketId(message.id)
          serverCapabilitiesRef.current = Array.isArray(message.capabilities) ? message.capabilities : []
          if (Array.isArray(message.publicRooms) && message.publicRooms.length > 0) {
            setPublicRooms(message.publicRooms)
          }
          if (message.room && isPublicRoom(message.room) && message.room !== roomId) {
            const targetIdx = message.room === 'public' ? 1 : Number(message.room.split(':')[1] || 1)
            setRoomId(message.room)
            setNotify({ type: 'info', message: `Ruang penuh, otomatis masuk ke Publik #${targetIdx}.` })
            return
          }
          clearHeartbeat()
          if (serverCapabilitiesRef.current.includes('ping')) {
            heartbeatTimer = setInterval(() => {
              if (socketRef.current !== ws || ws.readyState !== WebSocket.OPEN) return
              try {
                ws.send(JSON.stringify({ type: 'ping' }))
                if (pongTimeoutTimer) clearTimeout(pongTimeoutTimer)
                pongTimeoutTimer = setTimeout(() => {
                  if (socketRef.current === ws && ws.readyState === WebSocket.OPEN) {
                    try { ws.close(4002, 'Heartbeat timeout') } catch { /* ignore */ }
                  }
                }, PONG_TIMEOUT)
              } catch { /* ignore */ }
            }, HEARTBEAT_INTERVAL)
          }
        } else if (message.type === 'public-rooms') {
          if (Array.isArray(message.rooms) && message.rooms.length > 0) {
            setPublicRooms(message.rooms)
          }
        } else if (message.type === 'users') {
          const online = message.users || []
          usersRef.current = online
          if (Array.isArray(message.publicRooms) && message.publicRooms.length > 0) {
            setPublicRooms(message.publicRooms)
          }
          const peers = online.filter(user => user.id !== socketIdRef.current)
          setUsers(peers)
          setConversations(prev => {
            const { conversations: next, remappedKeys } = reconcileConversationsWithOnlineUsers(prev, peers)
            const currentActive = activePeerKeyRef.current
            if (currentActive && remappedKeys[currentActive]) {
              setActivePeerKey(remappedKeys[currentActive])
            }
            return next
          })
        } else if (message.type === 'typing') {
          const peer = findPeerMeta(message.from, message.fromName || 'Pengguna', message.fromClientId || null)
          if (isPeerBlocked(peer)) return
          const tKey = resolvePeerKey(conversationsRef.current, peer)
          const fromName = message.fromName || peer.name
          const isTyping = message.isTyping
          if (typingTimeoutsRef.current[tKey]) {
            clearTimeout(typingTimeoutsRef.current[tKey])
            delete typingTimeoutsRef.current[tKey]
          }
          if (isTyping) {
            setTypingUsers(prev => ({ ...prev, [tKey]: { name: fromName, timestamp: Date.now() } }))
            typingTimeoutsRef.current[tKey] = setTimeout(() => {
              setTypingUsers(prev => {
                const next = { ...prev }
                delete next[tKey]
                return next
              })
              delete typingTimeoutsRef.current[tKey]
            }, 3000)
          } else {
            setTypingUsers(prev => {
              const next = { ...prev }
              delete next[tKey]
              return next
            })
          }
        } else if (message.type === 'offer' || message.type === 'answer' || message.type === 'ice-candidate') {
          const peer = findPeerMeta(message.from)
          if (isPeerBlocked(peer)) return
          const pKey = resolvePeerKey(conversationsRef.current, peer)
          if (message.type === 'offer' && isPublicRoom(roomId) && !isPeerApprovedInPublic(pKey)) {
            setNotify({ type: 'info', message: `${peer.name} di Ruang Publik ingin mengirim berkas. Setujui obrolan terlebih dahulu.` })
            return
          }
          transfers.handleSignal(message)
        } else if (message.type === 'error') {
          if (import.meta.env.DEV) console.error('[ws] error:', message.message)
          setError(message.message)
        } else if (message.type === 'room_deleted') {
          setRooms(prev => prev.filter(r => r.id !== roomId))
          setRoomId('public')
          setActivePeerKey(null)
          setUsers([])
          setNotify({ type: 'info', message: 'Ruang privat ini telah dihapus oleh admin.' })
        } else if (message.type === 'force_logout') {
          forceLogoutReceivedRef.current = true
          shouldReconnectRef.current = false
          clearHeartbeat()
          if (reconnectTimerRef.current) {
            clearTimeout(reconnectTimerRef.current)
            reconnectTimerRef.current = null
          }
          setConversations({})
          setActivePeerKey(null)
          setWsState('disconnected')
          setUsers([])
          setSocketId(null)
          wsRef.current?.close(4001, 'Force logout')
          void signOut()
        } else if (message.type === 'renamed') {
          nameRef.current = message.name
          setCustomName(message.name)
          setShowRename(false)
        } else if (message.type === 'chat') {
          const peer = findPeerMeta(message.from, message.fromName || 'Pengguna', message.fromClientId || null)
          if (isPeerBlocked(peer)) return
          setConversations(prev => {
            const targetKey = resolvePeerKey(prev, peer)
            const isActive = activePeerKeyRef.current === targetKey
            const { conversations: next } = appendMessageToConversations(prev, peer, {
              id: message.id || generateId(),
              type: 'text',
              direction: 'received',
              from: message.fromName || peer.name,
              fromId: message.from,
              text: message.message,
              timestamp: message.timestamp || Date.now(),
              deleted: false
            }, { incrementUnread: !isActive })
            return next
          })
        } else if (message.type === 'chat-delete') {
          const peer = findPeerMeta(message.from, message.fromName || 'Pengguna', message.fromClientId || null)
          if (isPeerBlocked(peer)) return
          setConversations(prev => {
            const targetKey = resolvePeerKey(prev, peer)
            const { conversations: next, changed } = markMessageDeletedInConversations(
              prev,
              targetKey,
              message.messageId,
              'peer',
              { expectedDirection: 'received' }
            )
            return changed ? next : prev
          })
          setOpenMsgMenuId(current => (current === message.messageId ? null : current))
        } else if (message.type.startsWith('file-')) {
          const peer = findPeerMeta(message.from)
          if (isPeerBlocked(peer)) return
          const pKey = resolvePeerKey(conversationsRef.current, peer)
          if (message.type === 'file-offer' && isPublicRoom(roomId) && !isPeerApprovedInPublic(pKey)) {
            try {
              ws.send(JSON.stringify({
                type: 'file-error',
                target: message.from,
                sessionId: message.sessionId,
                error: 'Menunggu persetujuan penerima di ruang publik.'
              }))
            } catch { /* ignore */ }
            setConversations(prev => {
              const targetKey = resolvePeerKey(prev, peer)
              const isActive = activePeerKeyRef.current === targetKey
              return appendMessageToConversations(prev, peer, {
                id: generateId(),
                type: 'text',
                direction: 'received',
                from: peer.name,
                fromId: message.from,
                text: `[Permintaan kirim berkas: ${message.fileName || 'berkas'}]`,
                timestamp: Date.now(),
                deleted: false
              }, { incrementUnread: !isActive }).conversations
            })
            setNotify({ type: 'info', message: `${peer.name} ingin mengirim berkas. Buka obrolan untuk menyetujui.` })
            return
          }
          transfers.handleRelay(message)
        }
      }

      ws.onclose = (event) => handleSocketClosed(ws, event)
      ws.onerror = (err) => console.warn('[WS] error:', err?.message || 'WebSocket encountered an error')
    }

    const handleOnline = () => {
      if (shouldReconnectRef.current && (!socketRef.current || socketRef.current.readyState === WebSocket.CLOSED)) {
        reconnectAttemptRef.current = 0
        connect()
      }
    }

    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && shouldReconnectRef.current && (!socketRef.current || socketRef.current.readyState === WebSocket.CLOSED)) {
        reconnectAttemptRef.current = 0
        connect()
      }
    }

    window.addEventListener('online', handleOnline)
    document.addEventListener('visibilitychange', handleVisibility)
    shouldReconnectRef.current = true
    connect()

    return () => {
      shouldReconnectRef.current = false
      clearHeartbeat()
      clearAllTyping()
      window.removeEventListener('online', handleOnline)
      document.removeEventListener('visibilitychange', handleVisibility)
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }
      transfersRef.current = null
      queue.length = 0
      transfers.dispose()
      setSendingFiles([])
      setReceiving(null)
      const ws = socketRef.current
      if (ws) {
        ws.onclose = null
        ws.onerror = null
        ws.onmessage = null
        ws.onopen = null
        if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) ws.close()
      }
      socketRef.current = null
      wsRef.current = null
    }
  }, [joined, roomId, getToken, signOut, fetchTurnServers, getPeerConfig, addSystemMessage, findPeerMeta, isPeerBlocked, isPeerApprovedInPublic])

  const switchRoom = useCallback((nextRoom) => {
    const clean = nextRoom === 'public' ? 'public' : sanitizeRoomCode(nextRoom)
    if (!clean || clean === roomId) return
    stopTyping()
    setRoomId(clean)
    setUsers([])
    setActivePeerKey(null)
    setOpenMsgMenuId(null)
  }, [roomId, stopTyping])

  const activeRoom = useMemo(() => (
    isPublicRoom(roomId) ? null : rooms.find(r => r.id === roomId) || null
  ), [rooms, roomId])

  const visiblePublicRooms = useMemo(() => {
    const base = Array.isArray(publicRooms) && publicRooms.length > 0
      ? publicRooms
      : [{ id: 'public', index: 1, count: 0 }]
    if (isPublicRoom(roomId) && !base.some(r => r.id === roomId)) {
      const idx = roomId === 'public' ? 1 : Number(roomId.split(':')[1] || 1)
      return [...base, { id: roomId, index: idx, count: users.length + 1 }].sort((a, b) => a.index - b.index)
    }
    return base
  }, [publicRooms, roomId, users.length])

  const handleRoomModalSubmit = async (e) => {
    e.preventDefault()
    if (roomActionBusy) return
    setRoomModalError('')
    setRoomActionBusy(true)
    try {
      if (roomModalTab === 'create') {
        const roomName = roomLabelInput.trim()
        if (!roomName) {
          setRoomModalError('Nama ruang harus diisi.')
          return
        }
        const data = await apiFetch('/rooms', {
          method: 'POST',
          body: { name: roomName, userName: nameRef.current }
        })
        if (data?.room) {
          setRooms(prev => [data.room, ...prev.filter(r => r.id !== data.room.id)])
          setShowRoomModal(false)
          setRoomLabelInput('')
          switchRoom(data.room.id)
          setNotify({ type: 'success', message: `Ruang "${data.room.name}" dibuat. Kode: ${data.room.inviteCode}` })
        }
      } else {
        const code = roomCodeInput.trim()
        if (!code) {
          setRoomModalError('Kode undangan harus diisi.')
          return
        }
        const data = await apiFetch('/rooms/join', {
          method: 'POST',
          body: { inviteCode: code, userName: nameRef.current }
        })
        if (data?.room) {
          setRooms(prev => [data.room, ...prev.filter(r => r.id !== data.room.id)])
          setShowRoomModal(false)
          setRoomCodeInput('')
          switchRoom(data.room.id)
          setNotify({ type: 'success', message: `Berhasil bergabung ke ruang "${data.room.name}".` })
        }
      }
    } catch (err) {
      setRoomModalError(err.message || 'Gagal memproses ruang.')
    } finally {
      setRoomActionBusy(false)
    }
  }

  const handleCopyInviteLink = async () => {
    if (isPublicRoom(roomId) || !activeRoom?.inviteCode) return
    const inviteUrl = new URL(window.location.href)
    inviteUrl.searchParams.set('room', activeRoom.inviteCode)
    try {
      await navigator.clipboard.writeText(inviteUrl.toString())
      setNotify({ type: 'success', message: `Link undangan disalin (${activeRoom.inviteCode}).` })
    } catch {
      setNotify({ type: 'error', message: 'Gagal menyalin link undangan.' })
    }
  }

  const cancelFile = useCallback(id => {
    transfersRef.current?.cancel(id)
    setSendingFiles(prev => prev.filter(item => item.id !== id))
  }, [])

  const handleRename = () => {
    const newName = renameValue.trim()
    if (!newName) {
      setRenameError('Nama tidak boleh kosong.')
      return
    }
    if (newName === name) {
      setShowRename(false)
      setRenameValue('')
      return
    }
    const s = socketRef.current
    if (s && s.readyState === WebSocket.OPEN) {
      s.send(JSON.stringify({ type: 'rename', name: newName }))
    } else {
      setRenameError('Belum terhubung ke server.')
    }
  }

  const handleLogout = async () => {
    stopTyping()
    shouldReconnectRef.current = false
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    wsRef.current?.close(4000, 'Manual logout')
    setCustomName('')
    setConversations({})
    setActivePeerKey(null)
    setWsState('disconnected')
    setUsers([])
    setSocketId(null)
    setShowProfile(false)
    setShowNotifications(false)
    setOpenMsgMenuId(null)
    setConfirmModal(null)
    await signOut()
  }

  const clearHistory = () => {
    setConfirmModal({ kind: 'clear-history' })
  }

  const processFileQueue = useCallback(async () => {
    if (isSendingRef.current) return
    isSendingRef.current = true
    try {
      while (fileQueueRef.current.length) {
        const { id, file, recipient } = fileQueueRef.current.shift()
        const transfers = transfersRef.current
        const update = patch => setSendingFiles(prev => prev.map(item =>
          item.id === id ? { ...item, ...patch } : item
        ))
        try {
          if (!transfers || !recipient.id || !usersRef.current.some(user => user.id === recipient.id)) {
            throw new Error('Penerima sudah offline. Pilih kembali pengguna yang online.')
          }
          setError(null)
          const route = await transfers.send(id, file, recipient.id, update)
          if (transfers !== transfersRef.current) continue
          update({ status: 'completed', sent: file.size })
          setHistory(prev => {
            const next = [{ name: file.name, size: file.size, peer: recipient.name, time: Date.now(), type: 'sent' }, ...prev].slice(0, 20)
            try { localStorage.setItem('kirimin_transfer_history', JSON.stringify(next)) } catch { /* ignore */ }
            return next
          })
          addSystemMessage(recipient.id, 'sent', file.name, file.size)
          setNotify({ type: 'success', message: `Berkas "${file.name}" diterima ${recipient.name} via ${route}.` })
          setTimeout(() => setSendingFiles(prev => prev.filter(item => item.id !== id)), 2200)
        } catch (err) {
          if (transfers !== transfersRef.current) continue
          update({ status: 'failed', error: err.message })
          setError(`${file.name}: ${err.message}`)
        }
      }
    } finally {
      isSendingRef.current = false
    }
  }, [addSystemMessage])

  const { onlineContacts, offlineContacts, allContacts, activeRecipient } = useMemo(() => {
    const blockedKeys = new Set(blockedUsers.map(b => b.key))
    const memberRoleByUserId = new Map(roomMembers.map(m => [m.userId, m.role]))
    const online = users
      .map(u => {
        const peerKey = resolvePeerKey(conversations, u)
        const conv = conversations[peerKey]
        return {
          peerKey,
          id: u.id,
          name: u.name,
          clientId: u.clientId || conv?.peerClientId || null,
          role: u.clientId ? memberRoleByUserId.get(u.clientId) || null : null,
          online: true,
          conv
        }
      })
      .filter(c => !blockedKeys.has(c.peerKey) && !(c.clientId && blockedKeys.has(`cid:${c.clientId}`)))
      .sort((a, b) => (b.conv?.updatedAt || 0) - (a.conv?.updatedAt || 0) || a.name.localeCompare(b.name))

    const onlinePeerKeySet = new Set(online.map(c => c.peerKey))
    const offlineMap = new Map()

    for (const conv of Object.values(conversations)) {
      if (onlinePeerKeySet.has(conv.peerKey) || blockedKeys.has(conv.peerKey)) continue
      if (conv.peerClientId && blockedKeys.has(`cid:${conv.peerClientId}`)) continue
      if (conv.messages.length > 0 || conv.peerKey === activePeerKey) {
        offlineMap.set(conv.peerKey, {
          peerKey: conv.peerKey,
          id: conv.lastSocketId || null,
          name: conv.peerName,
          clientId: conv.peerClientId || null,
          role: conv.peerClientId ? memberRoleByUserId.get(conv.peerClientId) || null : null,
          online: false,
          conv
        })
      }
    }

    if (!isPublicRoom(roomId)) {
      for (const m of roomMembers) {
        if (m.userId === user?.id) continue
        const pKey = `cid:${m.userId}`
        if (onlinePeerKeySet.has(pKey) || offlineMap.has(pKey) || blockedKeys.has(pKey)) continue
        offlineMap.set(pKey, {
          peerKey: pKey,
          id: null,
          name: m.userName,
          clientId: m.userId,
          role: m.role,
          online: false,
          conv: conversations[pKey] || null
        })
      }
    }

    const offline = [...offlineMap.values()]
      .sort((a, b) => (b.conv?.updatedAt || 0) - (a.conv?.updatedAt || 0) || a.name.localeCompare(b.name))

    const combined = [...online, ...offline]
    const active = combined.find(c => c.peerKey === activePeerKey) || null
    return {
      onlineContacts: online,
      offlineContacts: offline,
      allContacts: combined,
      activeRecipient: active
    }
  }, [users, conversations, activePeerKey, roomMembers, roomId, user?.id, blockedUsers])

  useEffect(() => {
    activeSocketIdRef.current = activeRecipient?.online ? activeRecipient.id : null
  }, [activeRecipient])

  const handleFiles = useCallback((files, targetRecipient = null) => {
    const recipient = targetRecipient || activeRecipient
    if (!recipient || !recipient.online || !recipient.id) {
      setNotify({ type: 'info', message: 'Pilih kontak yang sedang online sebelum mengirim berkas.' })
      return
    }
    if (!files || files.length === 0) return
    if (isPublicRoom(roomId) && recipient.peerKey) approvePublicPeer(recipient.peerKey)
    const newFiles = Array.from(files).map(file => ({
      id: generateId(),
      file,
      recipient,
      name: file.name,
      size: file.size,
      sent: 0,
      connected: false,
      status: 'queued',
      speed: 0,
      error: null
    }))
    fileQueueRef.current.push(...newFiles)
    setSendingFiles(prev => [...prev, ...newFiles])
    processFileQueue()
  }, [processFileQueue, activeRecipient, roomId, approvePublicPeer])

  const handleFileInputChange = useCallback((event) => {
    const files = event.target.files
    if (files && files.length) {
      handleFiles(files, activeRecipient)
    }
    event.target.value = ''
  }, [activeRecipient, handleFiles])

  const selectContact = useCallback((contact) => {
    if (!contact || (contact.id && contact.id === socketIdRef.current)) return
    if (activePeerKeyRef.current && activePeerKeyRef.current !== contact.peerKey) stopTyping()
    setOpenMsgMenuId(null)
    setActivePeerKey(contact.peerKey)
    setConversations(prev => markConversationRead(prev, contact.peerKey))
  }, [stopTyping])

  const closeActiveConversation = useCallback(() => {
    stopTyping()
    setOpenMsgMenuId(null)
    setActivePeerKey(null)
  }, [stopTyping])

  const sendChatMessage = () => {
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current)
    stopTyping()
    const text = chatInput.trim()
    if (!text || !activeRecipient || !activeRecipient.online || !activeRecipient.id) return
    const s = socketRef.current
    if (!s || s.readyState !== WebSocket.OPEN) return

    if (isPublicRoom(roomId) && activeRecipient.peerKey) approvePublicPeer(activeRecipient.peerKey)
    const msgId = generateId()
    s.send(JSON.stringify({ type: 'chat', id: msgId, to: activeRecipient.id, message: text }))
    setConversations(prev => {
      const { conversations: next } = appendMessageToConversations(prev, activeRecipient, {
        id: msgId,
        type: 'text',
        direction: 'sent',
        from: nameRef.current,
        fromId: socketIdRef.current,
        text,
        timestamp: Date.now(),
        deleted: false
      })
      return next
    })
    setChatInput('')
  }

  const handleCopyMessage = async (text) => {
    setOpenMsgMenuId(null)
    try {
      await navigator.clipboard.writeText(text)
      setNotify({ type: 'success', message: 'Pesan disalin ke papan klip.' })
    } catch {
      setNotify({ type: 'error', message: 'Gagal menyalin pesan.' })
    }
  }

  const handleDeleteMessageForEveryone = (recipient, msg) => {
    setOpenMsgMenuId(null)
    if (!recipient || !msg?.id) return
    setConversations(prev => {
      const { conversations: next, changed } = markMessageDeletedInConversations(prev, recipient.peerKey, msg.id, 'me')
      return changed ? next : prev
    })

    const s = socketRef.current
    const canSync = recipient.online && recipient.id && s && s.readyState === WebSocket.OPEN && serverCapabilitiesRef.current.includes('chat-delete')
    if (canSync) {
      s.send(JSON.stringify({ type: 'chat-delete', to: recipient.id, messageId: msg.id }))
      setNotify({ type: 'success', message: 'Pesan dihapus untuk semua.' })
    } else if (!recipient.online) {
      setNotify({ type: 'info', message: 'Kontak sedang offline. Pesan ditandai dihapus di perangkat ini.' })
    } else {
      setNotify({ type: 'info', message: 'Pesan ditandai dihapus di perangkat ini.' })
    }
  }

  const handleDeleteMessageForMe = (peerKey, messageId) => {
    setOpenMsgMenuId(null)
    if (!peerKey || !messageId) return
    setConversations(prev => removeMessageInConversations(prev, peerKey, messageId))
    setNotify({ type: 'success', message: 'Pesan dihapus dari tampilan Anda.' })
  }

  const executeConfirmModal = async () => {
    const action = confirmModal
    if (!action) return
    setConfirmModal(null)
    if (action.kind === 'clear-chat') {
      setConversations(prev => clearConversationMessages(prev, action.peerKey))
      if (!action.online && activePeerKeyRef.current === action.peerKey) {
        setActivePeerKey(null)
      }
      setNotify({ type: 'success', message: `Semua pesan dengan ${action.peerName} telah dihapus.` })
    } else if (action.kind === 'clear-all-chats') {
      setConversations(clearAllConversationMessages())
      setActivePeerKey(null)
      setShowProfile(false)
      setNotify({ type: 'success', message: 'Seluruh riwayat chat telah dihapus.' })
    } else if (action.kind === 'clear-history') {
      localStorage.removeItem('kirimin_transfer_history')
      setHistory([])
      setNotify({ type: 'success', message: 'Riwayat transfer telah dihapus.' })
    } else if (action.kind === 'delete-file') {
      await executeDeleteFile(action.id)
    } else if (action.kind === 'delete-room') {
      try {
        await apiFetch(`/rooms/${encodeURIComponent(action.roomId)}`, { method: 'DELETE' })
        setRooms(prev => prev.filter(r => r.id !== action.roomId))
        switchRoom('public')
        setNotify({ type: 'success', message: `Ruang "${action.roomName}" berhasil dihapus.` })
      } catch (err) {
        setNotify({ type: 'error', message: err.message || 'Gagal menghapus ruang.' })
      }
    } else if (action.kind === 'leave-room') {
      try {
        await apiFetch(`/rooms/${encodeURIComponent(action.roomId)}/leave`, { method: 'POST' })
        setRooms(prev => prev.filter(r => r.id !== action.roomId))
        switchRoom('public')
        setNotify({ type: 'success', message: `Anda keluar dari ruang "${action.roomName}".` })
      } catch (err) {
        setNotify({ type: 'error', message: err.message || 'Gagal keluar dari ruang.' })
      }
    } else if (action.kind === 'block-user') {
      blockPeer(action.peer)
    }
  }

  const handleStageDragEnter = (e) => {
    e.preventDefault()
    if (!activeRecipient?.online) return
    dragDepthRef.current += 1
    setIsDraggingOver(true)
  }

  const handleStageDragLeave = (e) => {
    e.preventDefault()
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1)
    if (dragDepthRef.current === 0) setIsDraggingOver(false)
  }

  const handleStageDragOver = (e) => {
    e.preventDefault()
  }

  const handleStageDrop = (e) => {
    e.preventDefault()
    dragDepthRef.current = 0
    setIsDraggingOver(false)
    if (activeRecipient?.online && e.dataTransfer?.files?.length) {
      handleFiles(e.dataTransfer.files, activeRecipient)
    }
  }

  const currentChatMessages = activeRecipient ? (activeRecipient.conv?.messages || []) : []
  const isActiveTyping = !!(activeRecipient && typingUsers[activeRecipient.peerKey])
  const needsPublicApproval = Boolean(
    activeRecipient &&
    isPublicRoom(roomId) &&
    currentChatMessages.length > 0 &&
    !approvedPublicPeers.includes(activeRecipient.peerKey) &&
    !currentChatMessages.some(m => m.direction === 'sent')
  )

  useEffect(() => {
    const prev = prevChatScrollMetaRef.current
    const currentLen = currentChatMessages.length
    const switchedPeer = prev.peerKey !== activePeerKey
    const addedMessage = currentLen > prev.count
    prevChatScrollMetaRef.current = { peerKey: activePeerKey, count: currentLen }
    if (activePeerKey && (switchedPeer || addedMessage || isActiveTyping)) {
      messagesEndRef.current?.scrollIntoView({ behavior: switchedPeer ? 'auto' : 'smooth' })
    }
  }, [activePeerKey, currentChatMessages.length, isActiveTyping])

  if (!isLoaded) {
    return (
      <main className={`login-page ${dark ? 'dark' : ''}`}>
        <div className="auth-loading">
          <Logo dark={dark} />
          <p>Memuat sesi...</p>
        </div>
      </main>
    )
  }

  if (!joined) {
    return (
      <main className={`login-page ${dark ? 'dark' : ''}`}>
        <header className="login-header">
          <Logo dark={dark} />
          <button
            className="icon-btn"
            onClick={() => setDark(d => !d)}
            aria-label={dark ? 'Gunakan tema terang' : 'Gunakan tema gelap'}
            title={dark ? 'Gunakan tema terang' : 'Gunakan tema gelap'}
          >
            {dark ? <Sun size={18} /> : <Moon size={18} />}
          </button>
        </header>

        <section className="login-main">
          <div className="login-copy">
            <h1>
              Kirim pesan dan berkas <strong>tanpa perantara.</strong>
            </h1>
            <p className="login-lead">
              Berbagi berkas dan bertukar pesan langsung antar browser dengan koneksi WebRTC terenkripsi, tanpa mengunggah file ke server.
            </p>
            <ul className="login-points">
              <li>
                <span className="login-point-icon"><Lightning size={18} weight="duotone" /></span>
                <span>Koneksi langsung kecepatan penuh di jaringan lokal maupun internet</span>
              </li>
              <li>
                <span className="login-point-icon"><LockSimple size={18} weight="duotone" /></span>
                <span>Transfer end-to-end tanpa menyimpan berkas di server</span>
              </li>
              <li>
                <span className="login-point-icon"><PaperPlaneRight size={18} weight="duotone" /></span>
                <span>Lobby Publik atau Ruang Privat terpisah sesuai kebutuhan</span>
              </li>
            </ul>
          </div>

          <div className="clerk-auth-wrap">
            <SignIn
              routing="hash"
              appearance={{
                variables: {
                  colorPrimary: '#005ce6',
                  borderRadius: '14px',
                  fontFamily: "'Plus Jakarta Sans', ui-sans-serif, system-ui, sans-serif",
                  ...(dark ? {
                    colorBackground: '#0d1c30',
                    colorText: '#f0f6ff',
                    colorTextSecondary: '#96adc8',
                    colorInputBackground: '#07111e',
                    colorInputText: '#f0f6ff'
                  } : {})
                }
              }}
            />
          </div>
        </section>

        <footer className="site-footer">
          Kirimin | Berbagi Pesan & Berkas P2P
        </footer>
      </main>
    )
  }

  const undownloadedCount = receivedFiles.filter(f => !f.downloaded).length
  const totalChatThreads = Object.values(conversations).filter(c => c.messages.length > 0).length
  const queryLower = contactQuery.trim().toLowerCase()
  const filteredOnline = onlineContacts.filter(c => c.name.toLowerCase().includes(queryLower))
  const filteredOffline = offlineContacts.filter(c => c.name.toLowerCase().includes(queryLower))
  const activeOutgoing = sendingFiles.filter(f =>
    (!activeRecipient || f.recipient.peerKey === activeRecipient.peerKey || f.recipient.id === activeRecipient.id) &&
    ['connecting', 'sending', 'confirming', 'completed', 'failed'].includes(f.status)
  )
  const queuedCount = sendingFiles.filter(f =>
    (!activeRecipient || f.recipient.peerKey === activeRecipient.peerKey || f.recipient.id === activeRecipient.id) && f.status === 'queued'
  ).length
  const showIncoming = receiving && (
    !activeRecipient ||
    receiving.peerKey === activeRecipient.peerKey ||
    receiving.from === activeRecipient.id
  )

  const recvPercent = receiving?.size ? Math.min(100, Math.round((receiving.received / receiving.size) * 100)) : 0
  const recvSpeed = receiving ? formatSpeed(receiving.speed || 0) : ''
  const recvETA = (receiving && receiving.speed > 0 && receiving.received < receiving.size)
    ? `${Math.ceil((receiving.size - receiving.received) / receiving.speed)}s`
    : ''

  const renderContactItem = (contact) => {
    const msgs = contact.conv?.messages || []
    const lastMsg = msgs[msgs.length - 1]
    const isTyping = !!(contact.online && typingUsers[contact.peerKey])
    const unread = contact.conv?.unreadCount || 0

    let preview = contact.online
      ? 'Online, siap berkirim pesan & file'
      : 'Offline · riwayat chat tersimpan'
    let previewDeleted = false

    if (isTyping) {
      preview = 'Sedang mengetik...'
    } else if (lastMsg?.deleted) {
      preview = lastMsg.deletedBy === 'me' ? 'Anda menghapus pesan ini' : 'Pesan ini telah dihapus'
      previewDeleted = true
    } else if (lastMsg?.type === 'system') {
      preview = `${lastMsg.systemType === 'sent' ? 'Terkirim' : 'Diterima'}: ${lastMsg.fileName}`
    } else if (lastMsg?.text) {
      preview = lastMsg.text
    }

    return (
      <button
        key={contact.peerKey}
        className={`contact-item ${activeRecipient?.peerKey === contact.peerKey ? 'active' : ''} ${contact.online ? '' : 'is-offline'}`}
        onClick={() => selectContact(contact)}
      >
        <span className={`contact-avatar ${contact.online ? '' : 'offline'}`}>
          {initials(contact.name)}
          <span className={`contact-online-dot ${contact.online ? '' : 'offline'}`} />
        </span>
        <span className="contact-meta">
          <span className="contact-top">
            <span className="contact-name">{contact.name}</span>
            {lastMsg && <span className="contact-time tabular">{formatTime(lastMsg.timestamp)}</span>}
          </span>
          <span className={`contact-preview ${isTyping ? 'typing' : ''} ${previewDeleted ? 'deleted' : ''}`}>
            {previewDeleted && <Prohibit size={12} weight="bold" style={{ flexShrink: 0 }} />}
            <span>{preview}</span>
          </span>
        </span>
        {unread > 0 && <span className="unread-pill tabular">{unread > 9 ? '9+' : unread}</span>}
      </button>
    )
  }

  return (
    <div className={`app-shell ${dark ? 'dark' : ''}`}>
      <header className="topbar">
        <Logo dark={dark} />
        <div className="topbar-actions">
          <span className="status-pill" title="Status koneksi server signaling">
            <span className={`status-dot ${wsState === 'connected' ? '' : wsState === 'disconnected' ? 'offline' : 'reconnecting'}`} />
            <span className="status-text">
              {wsState === 'connected' ? 'Terhubung' : wsState === 'disconnected' ? 'Terputus' : 'Menghubungkan...'}
            </span>
          </span>

          <button
            className="icon-btn"
            onClick={() => { setShowFileManager(true); setShowNotifications(false); setShowProfile(false) }}
            aria-label="Kelola berkas diterima"
            title="Kelola berkas diterima"
          >
            <FolderOpen size={19} />
            {receivedFiles.length > 0 && (
              <span className="badge-count">{receivedFiles.length > 99 ? '99+' : receivedFiles.length}</span>
            )}
          </button>

          <div className="notification-wrap" ref={notificationWrapRef}>
            <button
              className="icon-btn"
              onClick={() => { setShowNotifications(v => !v); setShowProfile(false) }}
              aria-label="Notifikasi berkas"
              title="Notifikasi berkas"
            >
              <Bell size={19} />
              {undownloadedCount > 0 && (
                <span className="badge-count">{undownloadedCount > 9 ? '9+' : undownloadedCount}</span>
              )}
            </button>
            {showNotifications && (
              <div className="dropdown-panel notification-dropdown">
                <div className="notif-head">
                  <b>Berkas Diterima ({receivedFiles.length})</b>
                  <button className="modal-close" onClick={() => setShowNotifications(false)} aria-label="Tutup notifikasi">
                    <X size={15} />
                  </button>
                </div>
                {receivedFiles.length === 0 ? (
                  <p className="login-card-sub" style={{ textAlign: 'center', margin: '18px 0' }}>
                    Belum ada berkas yang diterima.
                  </p>
                ) : (
                  <div className="notif-list">
                    {receivedFiles.map(file => (
                      <div key={file.id} className="notif-item">
                        <div className="notif-item-row">
                          <span className="file-bubble-icon" style={{ width: 32, height: 32 }}>
                            <FileTypeIcon name={file.name} size={16} />
                          </span>
                          <div className="notif-item-info">
                            <b>{file.name}</b>
                            <small>Dari: {file.sender} · {formatSize(file.size)}</small>
                            <small>{formatRelativeTime(file.receivedAt)} · {file.downloaded ? 'Sudah diunduh' : 'Belum diunduh'}</small>
                          </div>
                        </div>
                        <div className="notif-actions">
                          <button className="btn-sm primary" onClick={() => handleDownloadFile(file.id)}>
                            <DownloadSimple size={14} weight="bold" />
                            <span>Unduh</span>
                          </button>
                          <button className="btn-sm danger" onClick={() => handleDeleteFile(file)} aria-label={`Hapus ${file.name}`}>
                            <Trash size={14} />
                            <span>Hapus</span>
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>

          <button
            className="icon-btn"
            onClick={() => setDark(d => !d)}
            aria-label={dark ? 'Gunakan tema terang' : 'Gunakan tema gelap'}
            title={dark ? 'Gunakan tema terang' : 'Gunakan tema gelap'}
          >
            {dark ? <Sun size={19} /> : <Moon size={19} />}
          </button>

          <button
            className="icon-btn"
            onClick={() => window.location.reload()}
            aria-label="Muat ulang aplikasi"
            title="Muat ulang aplikasi"
          >
            <ArrowsClockwise size={19} />
          </button>

          <div className="profile-wrap" ref={profileContainerRef}>
            <button
              className="profile-btn"
              onClick={() => { setShowProfile(v => !v); setShowNotifications(false) }}
              aria-label="Menu profil"
            >
              {user?.imageUrl
                ? <img src={user.imageUrl} alt={name} className="avatar-img" />
                : <span className="avatar-pill">{initials(name)}</span>}
              <span className="profile-name">{name}</span>
            </button>
            {showProfile && (
              <div className="dropdown-panel profile-dropdown">
                <div className="dropdown-user">
                  <b>{name}</b>
                  <small><span className="status-dot" /> {user?.primaryEmailAddress?.emailAddress || 'Online'}</small>
                </div>
                <button
                  className="dropdown-action"
                  onClick={() => { setShowProfile(false); openUserProfile() }}
                >
                  <UserCircle size={16} />
                  <span>Kelola Akun</span>
                </button>
                <button
                  className="dropdown-action"
                  onClick={() => { setShowRename(true); setRenameValue(name); setRenameError(''); setShowProfile(false) }}
                >
                  <PencilSimple size={16} />
                  <span>Ganti Nama Tampilan</span>
                </button>
                {blockedUsers.length > 0 && (
                  <button
                    className="dropdown-action"
                    onClick={() => { setShowProfile(false); setShowBlockedModal(true) }}
                  >
                    <Prohibit size={16} />
                    <span>Pengguna Diblokir ({blockedUsers.length})</span>
                  </button>
                )}
                {totalChatThreads > 0 && (
                  <button
                    className="dropdown-action danger"
                    onClick={() => { setShowProfile(false); setConfirmModal({ kind: 'clear-all-chats' }) }}
                  >
                    <Trash size={16} />
                    <span>Hapus Semua Chat</span>
                  </button>
                )}
                <button className="dropdown-action danger" onClick={handleLogout}>
                  <SignOut size={16} />
                  <span>Keluar</span>
                </button>
              </div>
            )}
          </div>
        </div>
      </header>

      <main className="workspace-frame">
        <div className={`workspace ${activeRecipient ? 'has-active' : ''}`}>
          {/* Left Pane: Contacts & Activity */}
          <aside className="contacts-pane" aria-label="Daftar pengguna online">
            <div className="pane-head">
              <div className="room-switcher" role="tablist" aria-label="Mode ruang berbagi">
                <button
                  type="button"
                  role="tab"
                  aria-selected={isPublicRoom(roomId)}
                  className={`room-tab ${isPublicRoom(roomId) ? 'active' : ''}`}
                  onClick={() => { if (!isPublicRoom(roomId)) switchRoom('public') }}
                >
                  <Globe size={14} weight="bold" />
                  <span>Publik</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={!isPublicRoom(roomId)}
                  className={`room-tab ${!isPublicRoom(roomId) ? 'active' : ''}`}
                  onClick={() => {
                    if (isPublicRoom(roomId)) {
                      if (rooms.length > 0) switchRoom(rooms[0].id)
                      else {
                        setRoomModalTab('create')
                        setRoomCodeInput('')
                        setRoomLabelInput('')
                        setRoomModalError('')
                        setShowRoomModal(true)
                      }
                    } else {
                      setRoomModalTab('create')
                      setRoomCodeInput('')
                      setRoomLabelInput('')
                      setRoomModalError('')
                      setShowRoomModal(true)
                    }
                  }}
                >
                  <LockSimple size={14} weight="bold" />
                  <span>{!isPublicRoom(roomId) ? 'Privat' : 'Ruang Privat'}</span>
                </button>
              </div>

              {isPublicRoom(roomId) ? (
                <div className="public-privacy-bar">
                  {visiblePublicRooms.length <= 1 ? (
                    <div
                      className="room-static-label"
                      title="Ruang Publik utama (kanal tambahan otomatis terbuka setiap 100 pengguna aktif)"
                    >
                      <Globe size={14} weight="bold" />
                      <span>Ruang Publik</span>
                    </div>
                  ) : (
                    <select
                      className="room-select"
                      value={roomId}
                      onChange={(e) => switchRoom(e.target.value)}
                      aria-label="Pilih kanal ruang publik"
                    >
                      {visiblePublicRooms.map(r => (
                        <option key={r.id} value={r.id}>
                          {r.index === 1 ? 'Publik #1 (Utama)' : `Publik #${r.index}`}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    className={`public-vis-btn ${publicVisible ? 'visible' : 'hidden'}`}
                    onClick={togglePublicVisibility}
                    title={publicVisible ? 'Tampil di daftar Publik (klik untuk sembunyi)' : 'Tersembunyi dari daftar Publik (klik untuk tampil)'}
                    aria-label="Ubah visibilitas di ruang publik"
                  >
                    {publicVisible ? <Eye size={14} weight="bold" /> : <EyeSlash size={14} weight="bold" />}
                    <span>{publicVisible ? 'Tampil' : 'Sembunyi'}</span>
                  </button>
                </div>
              ) : (
                <div className="private-room-bar">
                  <select
                    className="room-select"
                    value={roomId}
                    onChange={(e) => switchRoom(e.target.value)}
                    aria-label="Pilih ruang privat"
                  >
                    {rooms.map(r => (
                      <option key={r.id} value={r.id}>
                        {r.name}{r.role === 'admin' ? ' · Admin' : ''}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="room-mini-btn"
                    onClick={handleCopyInviteLink}
                    title="Salin link undangan"
                    aria-label="Salin link undangan ruang privat"
                  >
                    <LinkSimple size={15} weight="bold" />
                  </button>
                  <button
                    type="button"
                    className="room-mini-btn"
                    onClick={() => {
                      setRoomModalTab('create')
                      setRoomCodeInput('')
                      setRoomLabelInput('')
                      setRoomModalError('')
                      setShowRoomModal(true)
                    }}
                    title="Buat atau gabung ruang privat"
                    aria-label="Buat atau gabung ruang privat"
                  >
                    <Plus size={15} weight="bold" />
                  </button>
                  {activeRoom?.role === 'admin' && (
                    <button
                      type="button"
                      className="room-mini-btn danger"
                      onClick={() => setConfirmModal({
                        kind: 'delete-room',
                        roomId: activeRoom.id,
                        roomName: activeRoom.name
                      })}
                      title="Hapus ruang (Admin)"
                      aria-label="Hapus ruang privat"
                    >
                      <Trash size={15} weight="bold" />
                    </button>
                  )}
                  {activeRoom?.role === 'member' && (
                    <button
                      type="button"
                      className="room-mini-btn danger"
                      onClick={() => setConfirmModal({
                        kind: 'leave-room',
                        roomId: activeRoom.id,
                        roomName: activeRoom.name
                      })}
                      title="Keluar dari ruang"
                      aria-label="Keluar dari ruang privat"
                    >
                      <SignOut size={15} weight="bold" />
                    </button>
                  )}
                </div>
              )}

              <div className="pane-title-row">
                <h2>{isPublicRoom(roomId) ? 'Pengguna Online (Publik)' : 'Anggota Ruang'}</h2>
                <span className="count-chip tabular">{onlineContacts.length}</span>
              </div>
              <div className="search-box">
                <span className="search-box-icon"><MagnifyingGlass size={15} /></span>
                <input
                  type="text"
                  value={contactQuery}
                  onChange={(e) => setContactQuery(e.target.value)}
                  placeholder="Cari kontak..."
                  aria-label="Cari pengguna online"
                />
              </div>
            </div>

            <div className="contacts-scroll">
              {filteredOnline.length === 0 && filteredOffline.length === 0 ? (
                <div className="empty-contacts">
                  <Users size={26} weight="duotone" />
                  <p>
                    {allContacts.length === 0
                      ? 'Menunggu pengguna lain bergabung ke ruang yang sama.'
                      : 'Tidak ada nama kontak yang cocok.'}
                  </p>
                </div>
              ) : (
                <>
                  {filteredOnline.map(renderContactItem)}
                  {filteredOffline.length > 0 && (
                    <>
                      <div className="contacts-section-label">Riwayat Tersimpan</div>
                      {filteredOffline.map(renderContactItem)}
                    </>
                  )}
                </>
              )}
            </div>

            {(history.length > 0 || receivedFiles.length > 0) && (
              <div className="sidebar-footer">
                <div className="sidebar-footer-head">
                  <span>Aktivitas Terbaru</span>
                  <div style={{ display: 'flex', gap: 10 }}>
                    {receivedFiles.length > 0 && (
                      <button className="text-link-btn" onClick={() => setShowFileManager(true)}>
                        Berkas ({receivedFiles.length})
                      </button>
                    )}
                    {history.length > 0 && (
                      <button className="text-link-btn muted" onClick={clearHistory}>
                        Hapus
                      </button>
                    )}
                  </div>
                </div>
                {history.length > 0 && (
                  <div className="history-mini-list">
                    {history.slice(0, 4).map((h, i) => (
                      <div key={i} className="history-mini-item">
                        <span className={`history-dir ${h.type}`}>
                          {h.type === 'sent' ? <UploadSimple size={13} weight="bold" /> : <DownloadSimple size={13} weight="bold" />}
                        </span>
                        <span className="history-mini-text">
                          <b>{h.name}</b>
                          <small className="tabular">
                            {h.type === 'sent' ? `Ke ${h.peer}` : `Dari ${h.peer}`} · {formatSize(h.size)} · {formatTime(h.time)}
                          </small>
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </aside>

          {/* Right Pane: Unified Messaging + File Dropzone Stage */}
          <section
            className="stage-pane"
            onDragEnter={handleStageDragEnter}
            onDragLeave={handleStageDragLeave}
            onDragOver={handleStageDragOver}
            onDrop={handleStageDrop}
          >
            <input
              id="main-file-input"
              type="file"
              multiple
              disabled={!activeRecipient?.online}
              className="sr-only-input"
              onChange={handleFileInputChange}
            />

            {!activeRecipient ? (
              <>
                {showIncoming && (
                  <div className="transfers-strip">
                    <div className="transfer-card">
                      <div className="transfer-top">
                        <div className="transfer-title">
                          <span className="transfer-title-icon"><FileTypeIcon name={receiving.name} /></span>
                          <div className="transfer-title-text">
                            <b>{receiving.name || 'Menyiapkan transfer'}</b>
                            <small>{receiving.connected ? 'Menerima berkas' : receiving.fallback ? 'Menerima via Relay' : 'Menunggu koneksi'}</small>
                          </div>
                        </div>
                        <strong className="transfer-percent tabular">{recvPercent}%</strong>
                      </div>
                      <div className="track"><div style={{ width: `${recvPercent}%` }} /></div>
                      <div className="transfer-meta tabular">
                        <div className="transfer-meta-left">
                          <span>{formatSize(receiving.received)} / {formatSize(receiving.size)}</span>
                          {recvSpeed && <span>{recvSpeed}</span>}
                          {recvETA && <span>Sisa {recvETA}</span>}
                        </div>
                        <span className={`route-badge ${receiving.connected && receiving.routeType !== 'turn' ? '' : 'indirect'}`}>
                          {receiving.connected ? routeLabel(receiving.routeType) : receiving.fallback ? 'Relay Server' : 'Menghubungkan...'}
                        </span>
                      </div>
                    </div>
                  </div>
                )}

                <div className="stage-empty">
                  <div className="stage-empty-icon">
                    <PaperPlaneRight size={28} weight="duotone" />
                  </div>
                  <h2>Pilih kontak untuk mulai berbagi</h2>
                  <p>
                    Klik pengguna online di panel kiri untuk bertukar pesan dan mengirim berkas langsung dari browser ke browser.
                  </p>
                  {receivedFiles.length > 0 && (
                    <button className="btn-secondary" onClick={() => setShowFileManager(true)}>
                      Lihat Berkas Diterima ({receivedFiles.length})
                    </button>
                  )}
                </div>
              </>
            ) : (
              <>
                <div className="stage-header">
                  <div className="stage-peer">
                    <button
                      className="mobile-back-btn"
                      onClick={closeActiveConversation}
                      aria-label="Kembali ke daftar kontak"
                    >
                      <ArrowLeft size={18} />
                    </button>
                    <span className={`contact-avatar ${activeRecipient.online ? '' : 'offline'}`} style={{ width: 38, height: 38 }}>
                      {initials(activeRecipient.name)}
                      <span className={`contact-online-dot ${activeRecipient.online ? '' : 'offline'}`} />
                    </span>
                    <div className="stage-peer-meta">
                      <h2>{activeRecipient.name}</h2>
                      <small className={isActiveTyping ? 'typing' : ''}>
                        {isActiveTyping
                          ? 'Sedang mengetik...'
                          : activeRecipient.online
                            ? 'Online, siap kirim pesan & berkas'
                            : 'Sedang offline - riwayat chat tersimpan'}
                      </small>
                    </div>
                  </div>
                  <div className="stage-actions">
                    {isPublicRoom(roomId) && (
                      <button
                        type="button"
                        className="btn-clear-chat"
                        onClick={() => setConfirmModal({ kind: 'block-user', peer: activeRecipient })}
                        aria-label={`Blokir ${activeRecipient.name}`}
                        title="Blokir pengguna ini"
                      >
                        <Prohibit size={16} />
                        <span>Blokir</span>
                      </button>
                    )}
                    {currentChatMessages.length > 0 && (
                      <button
                        type="button"
                        className="btn-clear-chat"
                        onClick={() => setConfirmModal({
                          kind: 'clear-chat',
                          peerKey: activeRecipient.peerKey,
                          peerName: activeRecipient.name,
                          online: activeRecipient.online
                        })}
                        aria-label="Hapus semua pesan di obrolan ini"
                        title="Hapus semua pesan"
                      >
                        <Trash size={16} />
                        <span>Hapus Chat</span>
                      </button>
                    )}
                    <label
                      htmlFor={activeRecipient.online ? 'main-file-input' : undefined}
                      className={`btn-send-file ${activeRecipient.online ? '' : 'disabled'}`}
                      style={{ cursor: activeRecipient.online ? 'pointer' : 'not-allowed' }}
                      title={activeRecipient.online ? 'Kirim berkas' : 'Kontak sedang offline'}
                    >
                      <UploadSimple size={16} weight="bold" />
                      <span>Kirim Berkas</span>
                    </label>
                  </div>
                </div>

                {error && (
                  <div className="error-banner" role="alert">
                    <span>{error}</span>
                    <button onClick={() => setError(null)} aria-label="Tutup pesan kesalahan">
                      <X size={16} />
                    </button>
                  </div>
                )}

                {needsPublicApproval && (
                  <div className="approval-banner" role="region" aria-label="Persetujuan obrolan publik">
                    <div className="approval-copy">
                      <ShieldCheck size={20} weight="duotone" color="var(--primary)" />
                      <div>
                        <b>Permintaan dari {activeRecipient.name}</b>
                        <small>Di Ruang Publik, setujui dulu sebelum membalas atau menerima berkas.</small>
                      </div>
                    </div>
                    <div className="approval-actions">
                      <button
                        type="button"
                        className="btn-sm primary"
                        onClick={() => approvePublicPeer(activeRecipient.peerKey)}
                      >
                        Terima
                      </button>
                      <button
                        type="button"
                        className="btn-sm secondary"
                        onClick={() => rejectPublicPeer(activeRecipient.peerKey)}
                      >
                        Tolak
                      </button>
                      <button
                        type="button"
                        className="btn-sm danger"
                        onClick={() => blockPeer(activeRecipient)}
                      >
                        Blokir
                      </button>
                    </div>
                  </div>
                )}

                {(activeOutgoing.length > 0 || showIncoming || queuedCount > 0) && (
                  <div className="transfers-strip">
                    {activeOutgoing.map(transfer => {
                      const percent = transfer.size > 0 ? Math.min(100, Math.round((transfer.sent / transfer.size) * 100)) : 0
                      const speed = transfer.speed > 0 ? formatSpeed(transfer.speed) : ''
                      const eta = transfer.speed > 0 && transfer.sent < transfer.size
                        ? `${Math.ceil((transfer.size - transfer.sent) / transfer.speed)}s`
                        : ''

                      return (
                        <div key={transfer.id} className={`transfer-card status-${transfer.status}`}>
                          <div className="transfer-top">
                            <div className="transfer-title">
                              <span className="transfer-title-icon"><FileTypeIcon name={transfer.name} /></span>
                              <div className="transfer-title-text">
                                <b>{transfer.name}</b>
                                <small>
                                  {transfer.status === 'connecting' && (transfer.fallback ? 'Menghubungkan via relay...' : 'Menghubungkan langsung...')}
                                  {transfer.status === 'sending' && 'Mengirim berkas'}
                                  {transfer.status === 'confirming' && 'Menunggu konfirmasi penyimpanan'}
                                  {transfer.status === 'completed' && 'Terkirim dan tersimpan'}
                                  {transfer.status === 'failed' && 'Pengiriman gagal'}
                                </small>
                              </div>
                            </div>
                            <div className="transfer-right">
                              {['sending', 'confirming', 'completed'].includes(transfer.status) && (
                                <strong className="transfer-percent tabular">
                                  {transfer.status === 'completed' ? '100%' : `${percent}%`}
                                </strong>
                              )}
                              {['connecting', 'sending', 'failed'].includes(transfer.status) && (
                                <button
                                  className="transfer-cancel-btn"
                                  onClick={() => cancelFile(transfer.id)}
                                  aria-label={transfer.status === 'failed' ? 'Tutup kartu gagal' : 'Batalkan pengiriman'}
                                  title={transfer.status === 'failed' ? 'Tutup' : 'Batal'}
                                >
                                  <X size={14} weight="bold" />
                                </button>
                              )}
                            </div>
                          </div>

                          {['sending', 'confirming', 'completed'].includes(transfer.status) && (
                            <>
                              <div className="track"><div style={{ width: `${transfer.status === 'completed' ? 100 : percent}%` }} /></div>
                              <div className="transfer-meta tabular">
                                <div className="transfer-meta-left">
                                  <span>{formatSize(transfer.sent)} / {formatSize(transfer.size)}</span>
                                  {speed && <span>{speed}</span>}
                                  {eta && <span>Sisa {eta}</span>}
                                </div>
                                {transfer.connected && (
                                  <span className={`route-badge ${transfer.routeType === 'turn' ? 'indirect' : ''}`}>
                                    {routeLabel(transfer.routeType)}
                                  </span>
                                )}
                                {transfer.fallback && <span className="route-badge indirect">Relay Server</span>}
                              </div>
                            </>
                          )}

                          {transfer.status === 'failed' && transfer.error && (
                            <div className="transfer-error-text">{transfer.error}</div>
                          )}
                        </div>
                      )
                    })}

                    {showIncoming && (
                      <div className="transfer-card">
                        <div className="transfer-top">
                          <div className="transfer-title">
                            <span className="transfer-title-icon"><FileTypeIcon name={receiving.name} /></span>
                            <div className="transfer-title-text">
                              <b>{receiving.name || 'Menyiapkan transfer'}</b>
                              <small>{receiving.connected ? 'Menerima berkas' : receiving.fallback ? 'Menerima via Relay' : 'Menunggu koneksi'}</small>
                            </div>
                          </div>
                          <strong className="transfer-percent tabular">{recvPercent}%</strong>
                        </div>
                        <div className="track"><div style={{ width: `${recvPercent}%` }} /></div>
                        <div className="transfer-meta tabular">
                          <div className="transfer-meta-left">
                            <span>{formatSize(receiving.received)} / {formatSize(receiving.size)}</span>
                            {recvSpeed && <span>{recvSpeed}</span>}
                            {recvETA && <span>Sisa {recvETA}</span>}
                          </div>
                          <span className={`route-badge ${receiving.connected && receiving.routeType !== 'turn' ? '' : 'indirect'}`}>
                            {receiving.connected ? routeLabel(receiving.routeType) : receiving.fallback ? 'Relay Server' : 'Menghubungkan...'}
                          </span>
                        </div>
                      </div>
                    )}

                    {queuedCount > 0 && (
                      <div className="queue-note">+{queuedCount} berkas dalam antrean pengiriman</div>
                    )}
                  </div>
                )}

                <div className="feed-scroll">
                  {currentChatMessages.length === 0 ? (
                    <div className="drop-hint-card">
                      <span className="drop-hint-icon">
                        <CloudArrowUp size={24} weight="duotone" />
                      </span>
                      <b>Tarik berkas ke sini atau mulai chat</b>
                      <p>
                        Kirim pesan teks lewat kolom di bawah, atau jatuhkan foto, video, dan dokumen apa saja langsung ke area ini untuk {activeRecipient.name}.
                      </p>
                      <label
                        htmlFor={activeRecipient.online ? 'main-file-input' : undefined}
                        className={`btn-send-file ${activeRecipient.online ? '' : 'disabled'}`}
                        style={{ cursor: activeRecipient.online ? 'pointer' : 'not-allowed', marginTop: 4 }}
                      >
                        <UploadSimple size={15} weight="bold" />
                        <span>Pilih Berkas</span>
                      </label>
                    </div>
                  ) : (
                    currentChatMessages.map((msg, i) => {
                      const msgKey = msg.id || `${msg.timestamp}-${i}`
                      const isMenuOpen = openMsgMenuId === msgKey
                      const openUp = currentChatMessages.length > 2 && i >= currentChatMessages.length - 2
                      const isSent = msg.type === 'system'
                        ? msg.systemType === 'sent'
                        : (msg.direction ? msg.direction === 'sent' : msg.fromId === socketId)

                      const actionMenu = (
                        <div className={`msg-menu-wrap ${isMenuOpen ? 'open' : ''}`}>
                          <button
                            type="button"
                            className="msg-action-btn"
                            onClick={(e) => {
                              e.stopPropagation()
                              setOpenMsgMenuId(current => (current === msgKey ? null : msgKey))
                            }}
                            aria-label="Opsi pesan"
                            aria-expanded={isMenuOpen}
                          >
                            <CaretDown size={13} weight="bold" />
                          </button>
                          {isMenuOpen && (
                            <div className={`msg-menu ${isSent ? 'align-right' : 'align-left'} ${openUp ? 'open-up' : ''}`} role="menu">
                              {msg.type === 'text' && !msg.deleted && (
                                <button
                                  type="button"
                                  className="msg-menu-item"
                                  role="menuitem"
                                  onClick={() => handleCopyMessage(msg.text)}
                                >
                                  <Copy size={14} />
                                  <span>Salin Pesan</span>
                                </button>
                              )}
                              {msg.type === 'text' && isSent && !msg.deleted && (
                                <button
                                  type="button"
                                  className="msg-menu-item danger"
                                  role="menuitem"
                                  onClick={() => handleDeleteMessageForEveryone(activeRecipient, msg)}
                                >
                                  <Prohibit size={14} />
                                  <span>{activeRecipient.online ? 'Hapus untuk Semua' : 'Tandai Dihapus'}</span>
                                </button>
                              )}
                              <button
                                type="button"
                                className="msg-menu-item danger"
                                role="menuitem"
                                onClick={() => handleDeleteMessageForMe(activeRecipient.peerKey, msg.id)}
                              >
                                <Trash size={14} />
                                <span>{msg.deleted ? 'Hapus dari Chat' : 'Hapus untuk Saya'}</span>
                              </button>
                            </div>
                          )}
                        </div>
                      )

                      if (msg.type === 'system') {
                        const downloadable = !isSent && msg.recordId && receivedFiles.some(f => f.id === msg.recordId)
                        return (
                          <div key={msgKey} className={`msg-row ${isSent ? 'sent' : 'received'} ${isMenuOpen ? 'menu-open' : ''}`}>
                            <div className="msg-row-inner">
                              {isSent && actionMenu}
                              <div className={`file-bubble ${isSent ? 'sent' : 'received'}`}>
                                <span className="file-bubble-icon">
                                  <FileTypeIcon name={msg.fileName} size={20} />
                                </span>
                                <div className="file-bubble-info">
                                  <b>{msg.fileName}</b>
                                  <small className="tabular">
                                    {isSent ? 'Berkas terkirim' : 'Berkas diterima'} · {formatSize(msg.fileSize)} · {formatTime(msg.timestamp)}
                                  </small>
                                </div>
                                {downloadable && (
                                  <button
                                    className="file-bubble-dl"
                                    onClick={() => handleDownloadFile(msg.recordId)}
                                  >
                                    <DownloadSimple size={14} weight="bold" />
                                    <span>Unduh</span>
                                  </button>
                                )}
                              </div>
                              {!isSent && actionMenu}
                            </div>
                          </div>
                        )
                      }

                      return (
                        <div key={msgKey} className={`msg-row ${isSent ? 'sent' : 'received'} ${isMenuOpen ? 'menu-open' : ''}`}>
                          <div className="msg-row-inner">
                            {isSent && actionMenu}
                            <div className={`msg-bubble ${msg.deleted ? 'deleted' : ''}`}>
                              {msg.deleted ? (
                                <p className="msg-deleted-text">
                                  <Prohibit size={14} weight="bold" />
                                  <span>{msg.deletedBy === 'me' ? 'Anda menghapus pesan ini' : 'Pesan ini telah dihapus'}</span>
                                </p>
                              ) : (
                                <p>{msg.text}</p>
                              )}
                              <span className="msg-time tabular">{formatTime(msg.timestamp)}</span>
                            </div>
                            {!isSent && actionMenu}
                          </div>
                        </div>
                      )
                    })
                  )}

                  {isActiveTyping && (
                    <div className="typing-row">
                      <span className="typing-dots"><span /><span /><span /></span>
                      <span>{typingUsers[activeRecipient.peerKey].name} sedang mengetik...</span>
                    </div>
                  )}
                  <div ref={messagesEndRef} />
                </div>

                {isDraggingOver && (
                  <div className="drag-overlay">
                    <CloudArrowUp size={40} weight="duotone" color="var(--primary)" />
                    <b>Lepas berkas untuk dikirim ke {activeRecipient.name}</b>
                    <span>Mendukung pengiriman beberapa berkas sekaligus</span>
                  </div>
                )}

                <div className="composer">
                  <label
                    htmlFor={activeRecipient.online ? 'main-file-input' : undefined}
                    className={`composer-attach ${activeRecipient.online ? '' : 'disabled'}`}
                    aria-label="Lampirkan berkas"
                    title={activeRecipient.online ? 'Lampirkan berkas' : 'Kontak sedang offline'}
                    onClick={(e) => {
                      if (!activeRecipient.online) {
                        e.preventDefault()
                        setNotify({ type: 'info', message: 'Kontak sedang offline. Tunggu hingga online untuk mengirim berkas.' })
                      }
                    }}
                  >
                    <Paperclip size={20} />
                  </label>
                  <input
                    type="text"
                    className="composer-input"
                    disabled={!activeRecipient.online || needsPublicApproval}
                    placeholder={!activeRecipient.online
                      ? `${activeRecipient.name} sedang offline (hanya mode baca)`
                      : needsPublicApproval
                        ? 'Setujui permintaan di atas untuk membalas'
                        : `Tulis pesan ke ${activeRecipient.name}...`}
                    value={chatInput}
                    onChange={handleChatInput}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' && !e.shiftKey) {
                        e.preventDefault()
                        sendChatMessage()
                      }
                    }}
                  />
                  <button
                    onClick={sendChatMessage}
                    disabled={!activeRecipient.online || needsPublicApproval || !chatInput.trim()}
                    className="composer-send"
                    aria-label="Kirim pesan"
                  >
                    <PaperPlaneRight size={17} weight="fill" />
                    <span>Kirim</span>
                  </button>
                </div>
              </>
            )}
          </section>
        </div>
      </main>

      {notify && (
        <div className={`toast ${notify.type}`} onClick={() => setNotify(null)} role="status">
          {notify.type === 'error'
            ? <WarningCircle size={20} weight="fill" color="var(--danger)" />
            : <CheckCircle size={20} weight="fill" color={notify.type === 'info' ? 'var(--primary)' : 'var(--success)'} />}
          <span>{notify.message}</span>
        </div>
      )}

      {showRename && (
        <div className="modal-overlay" onClick={() => setShowRename(false)}>
          <div className="modal-card" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="rename-title">
            <div className="modal-head">
              <div>
                <h3 id="rename-title">Ganti Nama</h3>
                <small>Nama saat ini: {name}</small>
              </div>
              <button className="modal-close" onClick={() => setShowRename(false)} aria-label="Tutup">
                <X size={16} />
              </button>
            </div>
            <div className="field-group" style={{ marginBottom: 0 }}>
              <label htmlFor="rename-input">Nama Baru</label>
              <input
                id="rename-input"
                autoFocus
                value={renameValue}
                onChange={e => { setRenameValue(e.target.value); setRenameError('') }}
                placeholder="Ketik nama baru..."
                maxLength="30"
                onKeyDown={e => {
                  if (e.key === 'Enter') handleRename()
                  if (e.key === 'Escape') setShowRename(false)
                }}
              />
              {renameError && <span className="transfer-error-text" style={{ marginTop: 4 }}>{renameError}</span>}
            </div>
            <div className="modal-actions">
              <button className="btn-secondary" onClick={() => setShowRename(false)}>Batal</button>
              <button className="btn-primary" onClick={handleRename}>Simpan Nama</button>
            </div>
          </div>
        </div>
      )}

      {showFileManager && (
        <div className="modal-overlay" onClick={() => setShowFileManager(false)}>
          <div className="modal-card wide" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="fm-title">
            <div className="modal-head">
              <div>
                <h3 id="fm-title">Berkas Diterima</h3>
                <small className="tabular">
                  {receivedFiles.length} berkas · {formatBytes(receivedFiles.reduce((acc, f) => acc + (f.size || 0), 0))}
                </small>
              </div>
              <button className="modal-close" onClick={() => setShowFileManager(false)} aria-label="Tutup kelola berkas">
                <X size={16} />
              </button>
            </div>

            <div className="search-box">
              <span className="search-box-icon"><MagnifyingGlass size={15} /></span>
              <input
                type="text"
                placeholder="Cari berkas..."
                value={fileSearchQuery}
                onChange={(e) => setFileSearchQuery(e.target.value)}
                aria-label="Cari berkas diterima"
              />
            </div>

            <div className="file-manager-list">
              {(() => {
                const filtered = receivedFiles.filter(f =>
                  f.name.toLowerCase().includes(fileSearchQuery.toLowerCase())
                )
                if (filtered.length === 0) {
                  return (
                    <div className="empty-contacts" style={{ margin: '12px 0' }}>
                      <FolderOpen size={24} weight="duotone" />
                      <p>{receivedFiles.length === 0 ? 'Belum ada berkas tersimpan di perangkat ini.' : 'Tidak ada berkas yang cocok.'}</p>
                    </div>
                  )
                }
                return filtered.map(file => (
                  <div key={file.id} className="file-manager-row">
                    <span className="file-bubble-icon">
                      <FileTypeIcon name={file.name} size={18} />
                    </span>
                    <div className="file-manager-row-info">
                      <b>{file.name}</b>
                      <small className="tabular">
                        {formatBytes(file.size)} · {formatDate(file.receivedAt)} · Dari: {file.sender}
                      </small>
                    </div>
                    <div className="file-manager-row-actions">
                      <button className="btn-sm primary" onClick={() => handleDownloadFile(file.id)}>
                        <DownloadSimple size={14} weight="bold" />
                        <span>Unduh</span>
                      </button>
                      <button className="btn-sm danger" onClick={() => handleDeleteFile(file)}>
                        <Trash size={14} />
                        <span>Hapus</span>
                      </button>
                    </div>
                  </div>
                ))
              })()}
            </div>
          </div>
        </div>
      )}

      {confirmModal && (
        <div className="modal-overlay" onClick={() => setConfirmModal(null)}>
          <div className="modal-card" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="confirm-title">
            <div className="modal-head">
              <div>
                <h3 id="confirm-title">
                  {confirmModal.kind === 'clear-chat' && 'Hapus Semua Pesan'}
                  {confirmModal.kind === 'clear-all-chats' && 'Hapus Semua Chat'}
                  {confirmModal.kind === 'clear-history' && 'Hapus Riwayat Transfer'}
                  {confirmModal.kind === 'delete-file' && 'Hapus Berkas'}
                  {confirmModal.kind === 'delete-room' && 'Hapus Ruang Privat'}
                  {confirmModal.kind === 'leave-room' && 'Keluar dari Ruang'}
                  {confirmModal.kind === 'block-user' && 'Blokir Pengguna'}
                </h3>
                {confirmModal.kind === 'clear-chat' && (
                  <small>Obrolan dengan {confirmModal.peerName}</small>
                )}
                {confirmModal.kind === 'clear-all-chats' && (
                  <small>{totalChatThreads} obrolan tersimpan</small>
                )}
                {(confirmModal.kind === 'delete-room' || confirmModal.kind === 'leave-room') && (
                  <small>{confirmModal.roomName}</small>
                )}
                {confirmModal.kind === 'block-user' && (
                  <small>{confirmModal.peer?.name}</small>
                )}
              </div>
              <button className="modal-close" onClick={() => setConfirmModal(null)} aria-label="Tutup">
                <X size={16} />
              </button>
            </div>
            <p className="confirm-copy">
              {confirmModal.kind === 'clear-chat' &&
                'Semua pesan dan notifikasi di ruang chat ini akan dihapus permanen dari perangkat Anda. Berkas yang sudah diterima tetap aman di Kelola Berkas.'}
              {confirmModal.kind === 'clear-all-chats' &&
                'Seluruh riwayat percakapan dari semua kontak akan dihapus permanen dari perangkat ini. Berkas yang sudah diterima tetap tersimpan.'}
              {confirmModal.kind === 'clear-history' &&
                'Semua catatan aktivitas pengiriman dan penerimaan terbaru di bilah samping akan dihapus.'}
              {confirmModal.kind === 'delete-file' &&
                `Berkas "${confirmModal.name}" akan dihapus permanen dari penyimpanan perangkat ini.`}
              {confirmModal.kind === 'delete-room' &&
                `Ruang "${confirmModal.roomName}" beserta daftar anggotanya akan dihapus permanen untuk semua orang.`}
              {confirmModal.kind === 'leave-room' &&
                `Anda akan keluar dari ruang "${confirmModal.roomName}". Anda bisa bergabung lagi nanti lewat kode undangan.`}
              {confirmModal.kind === 'block-user' &&
                `${confirmModal.peer?.name} tidak akan bisa mengirim pesan maupun berkas ke Anda. Anda bisa membuka blokir kapan saja lewat menu profil.`}
            </p>
            <div className="modal-actions">
              <button className="btn-secondary" onClick={() => setConfirmModal(null)}>Batal</button>
              <button className="btn-danger" onClick={executeConfirmModal}>
                {confirmModal.kind === 'clear-chat' && 'Hapus Semua Pesan'}
                {confirmModal.kind === 'clear-all-chats' && 'Hapus Semua Chat'}
                {confirmModal.kind === 'clear-history' && 'Hapus Riwayat'}
                {confirmModal.kind === 'delete-file' && 'Hapus Permanen'}
                {confirmModal.kind === 'delete-room' && 'Hapus Ruang'}
                {confirmModal.kind === 'leave-room' && 'Keluar Ruang'}
                {confirmModal.kind === 'block-user' && 'Blokir Pengguna'}
              </button>
            </div>
          </div>
        </div>
      )}

      {showRoomModal && (
        <div className="modal-overlay" onClick={() => setShowRoomModal(false)}>
          <div className="modal-card" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="room-modal-title">
            <div className="modal-head">
              <div>
                <h3 id="room-modal-title">Ruang Privat Permanen</h3>
                <small>Buat workspace baru sebagai admin atau gabung via kode undangan</small>
              </div>
              <button className="modal-close" onClick={() => setShowRoomModal(false)} aria-label="Tutup">
                <X size={16} />
              </button>
            </div>
            <div className="room-switcher" style={{ marginBottom: 14 }}>
              <button
                type="button"
                className={`room-tab ${roomModalTab === 'create' ? 'active' : ''}`}
                onClick={() => { setRoomModalTab('create'); setRoomModalError('') }}
              >
                Buat Ruang Baru
              </button>
              <button
                type="button"
                className={`room-tab ${roomModalTab === 'join' ? 'active' : ''}`}
                onClick={() => { setRoomModalTab('join'); setRoomModalError('') }}
              >
                Gabung Kode
              </button>
            </div>
            <form onSubmit={handleRoomModalSubmit}>
              {roomModalTab === 'create' ? (
                <div className="field-group" style={{ marginBottom: 0 }}>
                  <label htmlFor="room-label-input">Nama Ruang</label>
                  <input
                    id="room-label-input"
                    autoFocus
                    value={roomLabelInput}
                    onChange={e => { setRoomLabelInput(e.target.value); setRoomModalError('') }}
                    placeholder="Contoh: Tim Desain / Keluarga"
                    maxLength="40"
                  />
                  {roomModalError && <span className="transfer-error-text" style={{ marginTop: 4 }}>{roomModalError}</span>}
                </div>
              ) : (
                <div className="field-group" style={{ marginBottom: 0 }}>
                  <label htmlFor="room-code-input">Kode Undangan</label>
                  <input
                    id="room-code-input"
                    autoFocus
                    value={roomCodeInput}
                    onChange={e => { setRoomCodeInput(e.target.value); setRoomModalError('') }}
                    placeholder="Contoh: ruang-k8m4p2"
                    maxLength="48"
                  />
                  {roomModalError && <span className="transfer-error-text" style={{ marginTop: 4 }}>{roomModalError}</span>}
                </div>
              )}
              <div className="modal-actions">
                <button type="button" className="btn-secondary" onClick={() => setShowRoomModal(false)}>Batal</button>
                <button type="submit" className="btn-primary" disabled={roomActionBusy}>
                  {roomActionBusy ? 'Memproses...' : roomModalTab === 'create' ? 'Buat Ruang' : 'Gabung Ruang'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {showBlockedModal && (
        <div className="modal-overlay" onClick={() => setShowBlockedModal(false)}>
          <div className="modal-card" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="blocked-title">
            <div className="modal-head">
              <div>
                <h3 id="blocked-title">Pengguna Diblokir</h3>
                <small>{blockedUsers.length} pengguna diblokir</small>
              </div>
              <button className="modal-close" onClick={() => setShowBlockedModal(false)} aria-label="Tutup">
                <X size={16} />
              </button>
            </div>
            {blockedUsers.length === 0 ? (
              <p className="confirm-copy" style={{ textAlign: 'center', margin: '12px 0' }}>
                Tidak ada pengguna yang diblokir.
              </p>
            ) : (
              <div className="file-manager-list" style={{ maxHeight: 280 }}>
                {blockedUsers.map(item => (
                  <div key={item.key} className="file-manager-row">
                    <div className="file-manager-row-info">
                      <b>{item.name}</b>
                      <small className="tabular">Diblokir {formatDate(item.blockedAt)}</small>
                    </div>
                    <button className="btn-sm secondary" style={{ flex: 'none' }} onClick={() => unblockPeer(item.key)}>
                      Buka Blokir
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  )
}
