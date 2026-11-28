import { useEffect, useRef, useState, useCallback } from 'react'
import Peer from 'simple-peer-light'
import {
  ArrowLeft,
  ArrowsClockwise,
  Bell,
  CheckCircle,
  CloudArrowUp,
  DownloadSimple,
  File,
  FileArchive,
  FileImage,
  FileText,
  FileVideo,
  FolderOpen,
  Lightning,
  LockSimple,
  MagnifyingGlass,
  Moon,
  PaperPlaneRight,
  Paperclip,
  PencilSimple,
  SignOut,
  Sun,
  Trash,
  UploadSimple,
  Users,
  WarningCircle,
  X
} from '@phosphor-icons/react'
import { FileTransfers } from './fileTransfers'
import { saveReceivedFile, getAllReceivedFiles, getReceivedFile, markDownloaded, deleteReceivedFile } from './storage/fileStore'

const SIGNALING_URL = import.meta.env.VITE_SIGNALING_URL || 'wss://kirimin-signaling.darfinstar.workers.dev/ws'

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
  const prefersDark = useMediaQuery('(prefers-color-scheme: dark)')
  const [dark, setDark] = useState(prefersDark)
  const savedName = typeof window !== 'undefined' ? sessionStorage.getItem('kirimin_username') : null
  const isAuthenticated = typeof window !== 'undefined' ? sessionStorage.getItem('kirimin_authenticated') === 'true' : false
  const [name, setName] = useState(savedName || '')
  const [pin, setPin] = useState('')
  const [loginError, setLoginError] = useState('')
  const [joined, setJoined] = useState(isAuthenticated && !!savedName)
  const [users, setUsers] = useState([])
  const [contactQuery, setContactQuery] = useState('')
  const [selected, setSelected] = useState(null)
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

  const reconnectAttemptRef = useRef(0)
  const reconnectTimerRef = useRef(null)
  const shouldReconnectRef = useRef(true)
  const nameRef = useRef(name)
  const socketIdRef = useRef(socketId)
  const forceLogoutReceivedRef = useRef(false)
  const profileContainerRef = useRef(null)
  const notificationWrapRef = useRef(null)

  const [chatOpen, setChatOpen] = useState(null)
  const chatOpenRef = useRef(null)
  const [chatMessages, setChatMessages] = useState({})
  const [chatInput, setChatInput] = useState('')
  const [unreadCount, setUnreadCount] = useState({})
  const [typingUsers, setTypingUsers] = useState({})
  const typingTimeoutsRef = useRef({})
  const typingTimerRef = useRef(null)
  const typingStateRef = useRef({ active: false, recipientId: null })
  const turnServersRef = useRef([])
  const turnFetchStateRef = useRef('idle')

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
    setChatMessages(prev => {
      const userMessages = prev[userId] || []
      return {
        ...prev,
        [userId]: [...userMessages, {
          type: 'system',
          systemType: type,
          fileName,
          fileSize,
          recordId,
          timestamp: Date.now()
        }]
      }
    })
    if (chatOpenRef.current !== userId) {
      setUnreadCount(prev => ({
        ...prev,
        [userId]: (prev[userId] || 0) + 1
      }))
    }
  }, [])

  const fetchTurnServers = useCallback(async () => {
    if (turnFetchStateRef.current === 'loading') return
    turnFetchStateRef.current = 'loading'
    let serverServers = []
    let nextState = 'idle'
    try {
      const baseUrl = SIGNALING_URL.replace(/^wss:\/\//i, 'https://').replace(/^ws:\/\//i, 'http://').replace(/\/ws\/?$/i, '')
      if (import.meta.env.DEV) console.log('[WebRTC] Fetching TURN credentials from:', `${baseUrl}/turn`)
      const res = await fetch(`${baseUrl}/turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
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
  }, [])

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
    const targetId = recipientId || chatOpenRef.current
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

    if (!typingStateRef.current.active) {
      typingStateRef.current.active = true
      typingStateRef.current.recipientId = chatOpenRef.current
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

  const handleDeleteFile = useCallback(async (id) => {
    if (!window.confirm('Hapus berkas ini secara permanen?')) return
    try {
      await deleteReceivedFile(id)
      await loadReceivedFiles()
    } catch (err) {
      if (import.meta.env.DEV) console.error('[files] delete failed:', err)
      setNotify({ type: 'error', message: 'Gagal menghapus berkas.' })
    }
  }, [loadReceivedFiles])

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
    }
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') {
        setShowProfile(false)
        setShowNotifications(false)
        setShowRename(false)
        setShowFileManager(false)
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

  useEffect(() => {
    let timer = null
    let lastDate = new Date().toDateString()

    const checkDateAndClear = () => {
      const today = new Date().toDateString()
      if (today !== lastDate) {
        lastDate = today
        setChatMessages({})
      }
    }

    const scheduleMidnightCleanup = () => {
      const now = new Date()
      const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1)
      const ms = Math.max(1000, nextMidnight.getTime() - now.getTime())
      timer = setTimeout(() => {
        checkDateAndClear()
        scheduleMidnightCleanup()
      }, ms)
    }

    scheduleMidnightCleanup()
    const handleFocusOrVisibility = () => checkDateAndClear()
    window.addEventListener('focus', handleFocusOrVisibility)
    document.addEventListener('visibilitychange', handleFocusOrVisibility)

    return () => {
      if (timer) clearTimeout(timer)
      window.removeEventListener('focus', handleFocusOrVisibility)
      document.removeEventListener('visibilitychange', handleFocusOrVisibility)
    }
  }, [])

  useEffect(() => {
    chatOpenRef.current = chatOpen
  }, [chatOpen])

  useEffect(() => {
    nameRef.current = name
  }, [name])

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [chatMessages, chatOpen, typingUsers])

  useEffect(() => {
    if (!joined) return
    if (turnFetchStateRef.current === 'idle') fetchTurnServers()

    const MAX_RECONNECT_DELAY = 30000
    const BASE_DELAY = 1000
    const queue = fileQueueRef.current
    const transfers = new FileTransfers({
      getSocket: () => socketRef.current,
      createPeer: initiator => {
        const peer = new Peer(getPeerConfig(initiator))
        attachIceDiagnostics(peer, initiator ? 'sender' : 'receiver')
        return peer
      },
      nameOf: id => usersRef.current.find(user => user.id === id)?.name || 'Seseorang',
      save: saveReceivedFile,
      progress: (session, info) => {
        if (transfersRef.current !== transfers) return
        if (info) setReceiving({ ...info, session, from: session.from })
        else setReceiving(current => current?.session === session ? null : current)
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
      socketRef.current = null
      wsRef.current = null
      transfers.socketClosed()
      usersRef.current = []
      socketIdRef.current = null
      setSocketId(null)
      setSelected(null)
      setChatOpen(null)
      setUsers([])

      if (event?.code === 4001 || event?.code === 4000) {
        setWsState('disconnected')
        return
      }
      if (shouldReconnectRef.current && !forceLogoutReceivedRef.current) scheduleReconnect()
      else setWsState('disconnected')
    }

    const connect = () => {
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

      console.log('[WS] URL:', SIGNALING_URL)
      console.log('[WS] connecting')
      setWsState('connecting')

      const ws = new WebSocket(SIGNALING_URL)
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
        ws.send(JSON.stringify({ type: 'register', name: nameRef.current }))
      }

      ws.onmessage = (event) => {
        if (socketRef.current !== ws) return
        let message
        try { message = JSON.parse(event.data) } catch { return }

        if (message.type === 'registered') {
          console.log('[WS] registered:', message.id)
          socketIdRef.current = message.id
          setSocketId(message.id)
        } else if (message.type === 'users') {
          const online = message.users || []
          usersRef.current = online
          setUsers(online.filter(user => user.id !== socketIdRef.current))
          setSelected(current => online.find(user => user.id === current?.id) || null)
          setChatOpen(current => online.some(user => user.id === current) ? current : null)
        } else if (message.type === 'typing') {
          const fromId = message.from
          const fromName = message.fromName
          const isTyping = message.isTyping
          if (typingTimeoutsRef.current[fromId]) {
            clearTimeout(typingTimeoutsRef.current[fromId])
            delete typingTimeoutsRef.current[fromId]
          }
          if (isTyping) {
            setTypingUsers(prev => ({ ...prev, [fromId]: { name: fromName, timestamp: Date.now() } }))
            typingTimeoutsRef.current[fromId] = setTimeout(() => {
              setTypingUsers(prev => {
                const next = { ...prev }
                delete next[fromId]
                return next
              })
              delete typingTimeoutsRef.current[fromId]
            }, 3000)
          } else {
            setTypingUsers(prev => {
              const next = { ...prev }
              delete next[fromId]
              return next
            })
          }
        } else if (message.type === 'offer' || message.type === 'answer' || message.type === 'ice-candidate') {
          transfers.handleSignal(message)
        } else if (message.type === 'error') {
          if (import.meta.env.DEV) console.error('[ws] error:', message.message)
          setError(message.message)
        } else if (message.type === 'force_logout') {
          forceLogoutReceivedRef.current = true
          shouldReconnectRef.current = false
          if (reconnectTimerRef.current) {
            clearTimeout(reconnectTimerRef.current)
            reconnectTimerRef.current = null
          }
          sessionStorage.removeItem('kirimin_username')
          sessionStorage.removeItem('kirimin_authenticated')
          setName('')
          setJoined(false)
          setWsState('disconnected')
          setUsers([])
          setSocketId(null)
          wsRef.current?.close(4001, 'Force logout')
        } else if (message.type === 'renamed') {
          setName(message.name)
          setShowRename(false)
        } else if (message.type === 'chat') {
          const senderId = message.from
          setChatMessages(prev => ({
            ...prev,
            [senderId]: [...(prev[senderId] || []), {
              from: message.fromName,
              text: message.message,
              timestamp: message.timestamp,
              fromId: senderId
            }]
          }))
          if (chatOpenRef.current !== senderId) {
            setUnreadCount(prev => ({ ...prev, [senderId]: (prev[senderId] || 0) + 1 }))
          }
        } else if (message.type.startsWith('file-')) {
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
        connect()
      }
    }

    window.addEventListener('online', handleOnline)
    document.addEventListener('visibilitychange', handleVisibility)
    shouldReconnectRef.current = true
    connect()

    return () => {
      shouldReconnectRef.current = false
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
      setSelected(null)
      setChatOpen(null)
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
  }, [joined, fetchTurnServers, getPeerConfig, addSystemMessage])

  const join = async (e) => {
    e.preventDefault()
    if (!name.trim()) {
      setLoginError('Nama tampilan harus diisi.')
      return
    }
    if (!pin.trim()) {
      setLoginError('PIN akses harus diisi.')
      return
    }
    setLoginError('')
    try {
      const baseUrl = SIGNALING_URL.replace('wss://', 'https://').replace('ws://', 'http://').replace(/\/ws$/, '')
      const loginRes = await fetch(`${baseUrl}/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: pin.trim() })
      })
      const loginData = await loginRes.json().catch(() => null)
      if (!loginRes.ok || !loginData?.ok) {
        setLoginError('PIN salah. Periksa kembali lalu coba lagi.')
        return
      }
    } catch {
      setLoginError('Tidak dapat terhubung ke server. Periksa koneksi internet Anda.')
      return
    }
    forceLogoutReceivedRef.current = false
    shouldReconnectRef.current = true
    nameRef.current = name.trim()
    sessionStorage.setItem('kirimin_username', name.trim())
    sessionStorage.setItem('kirimin_authenticated', 'true')
    setJoined(true)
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

  const handleLogout = () => {
    stopTyping()
    shouldReconnectRef.current = false
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    wsRef.current?.close(4000, 'Manual logout')
    sessionStorage.removeItem('kirimin_username')
    sessionStorage.removeItem('kirimin_authenticated')
    setName('')
    setPin('')
    setLoginError('')
    setJoined(false)
    setWsState('disconnected')
    setUsers([])
    setSocketId(null)
    setShowProfile(false)
    setShowNotifications(false)
  }

  const clearHistory = () => {
    if (window.confirm('Hapus semua riwayat transfer?')) {
      localStorage.removeItem('kirimin_transfer_history')
      setHistory([])
    }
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
          if (!transfers || !usersRef.current.some(user => user.id === recipient.id)) {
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

  const handleFiles = useCallback((files, targetRecipient = null) => {
    const recipient = targetRecipient || selected
    if (!recipient) {
      setNotify({ type: 'info', message: 'Pilih kontak online terlebih dahulu sebelum mengirim berkas.' })
      return
    }
    if (!files || files.length === 0) return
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
  }, [processFileQueue, selected])

  const handleFileInputChange = useCallback((event) => {
    const files = event.target.files
    if (files && files.length) {
      handleFiles(files, selected)
    }
    event.target.value = ''
  }, [selected, handleFiles])

  const selectContact = useCallback((user) => {
    if (!user || user.id === socketIdRef.current) return
    if (chatOpenRef.current && chatOpenRef.current !== user.id) stopTyping()
    setSelected(user)
    setChatOpen(user.id)
    setUnreadCount(prev => ({ ...prev, [user.id]: 0 }))
  }, [stopTyping])

  const closeActiveConversation = useCallback(() => {
    stopTyping()
    setSelected(null)
    setChatOpen(null)
  }, [stopTyping])

  const sendChatMessage = () => {
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current)
    stopTyping()
    const text = chatInput.trim()
    const targetId = selected?.id || chatOpen
    if (!text || !targetId) return
    const s = socketRef.current
    if (!s || s.readyState !== WebSocket.OPEN) return
    const recipient = users.find(u => u.id === targetId)
    if (!recipient) return

    s.send(JSON.stringify({ type: 'chat', to: targetId, message: text }))
    setChatMessages(prev => ({
      ...prev,
      [targetId]: [...(prev[targetId] || []), {
        from: nameRef.current,
        text,
        timestamp: Date.now(),
        fromId: socketIdRef.current
      }]
    }))
    setChatInput('')
  }

  const handleStageDragEnter = (e) => {
    e.preventDefault()
    if (!selected) return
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
    if (selected && e.dataTransfer?.files?.length) {
      handleFiles(e.dataTransfer.files, selected)
    }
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
                <span>Pesan instan dan pengiriman banyak berkas dalam satu ruang</span>
              </li>
            </ul>
          </div>

          <div className="login-card">
            <h2 className="login-card-title">Masuk ke Ruang Berbagi</h2>
            <p className="login-card-sub">Masukkan nama tampilan dan PIN akses untuk terhubung dengan pengguna lain.</p>
            <form onSubmit={join}>
              <div className="field-group">
                <label htmlFor="display-name">Nama Tampilan</label>
                <input
                  id="display-name"
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Contoh: Darfin"
                  maxLength="32"
                  autoComplete="off"
                />
              </div>
              <div className="field-group">
                <label htmlFor="display-pin">PIN Akses</label>
                <input
                  id="display-pin"
                  type="password"
                  value={pin}
                  onChange={(e) => setPin(e.target.value)}
                  placeholder="Masukkan PIN"
                  maxLength="8"
                  autoComplete="off"
                />
              </div>
              {loginError && (
                <div className="login-error" role="alert">
                  <WarningCircle size={17} weight="fill" />
                  <span>{loginError}</span>
                </div>
              )}
              <button type="submit" className="btn-primary-full">
                <span>Mulai Berbagi</span>
              </button>
            </form>
          </div>
        </section>

        <footer className="site-footer">
          Kirimin | Berbagi Pesan & Berkas P2P
        </footer>
      </main>
    )
  }

  const activeRecipient = selected
  const undownloadedCount = receivedFiles.filter(f => !f.downloaded).length
  const filteredUsers = users.filter(u =>
    u.name.toLowerCase().includes(contactQuery.trim().toLowerCase())
  )
  const currentChatMessages = activeRecipient ? (chatMessages[activeRecipient.id] || []) : []
  const activeOutgoing = sendingFiles.filter(f =>
    (!activeRecipient || f.recipient.id === activeRecipient.id) &&
    ['connecting', 'sending', 'confirming', 'completed', 'failed'].includes(f.status)
  )
  const queuedCount = sendingFiles.filter(f =>
    (!activeRecipient || f.recipient.id === activeRecipient.id) && f.status === 'queued'
  ).length
  const showIncoming = receiving && (!activeRecipient || receiving.from === activeRecipient.id)

  const recvPercent = receiving?.size ? Math.min(100, Math.round((receiving.received / receiving.size) * 100)) : 0
  const recvSpeed = receiving ? formatSpeed(receiving.speed || 0) : ''
  const recvETA = (receiving && receiving.speed > 0 && receiving.received < receiving.size)
    ? `${Math.ceil((receiving.size - receiving.received) / receiving.speed)}s`
    : ''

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
                          <button className="btn-sm danger" onClick={() => handleDeleteFile(file.id)} aria-label={`Hapus ${file.name}`}>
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
              <span className="avatar-pill">{initials(name)}</span>
              <span className="profile-name">{name}</span>
            </button>
            {showProfile && (
              <div className="dropdown-panel profile-dropdown">
                <div className="dropdown-user">
                  <b>{name}</b>
                  <small><span className="status-dot" /> Online</small>
                </div>
                <button
                  className="dropdown-action"
                  onClick={() => { setShowRename(true); setRenameValue(name); setRenameError(''); setShowProfile(false) }}
                >
                  <PencilSimple size={16} />
                  <span>Ganti Nama</span>
                </button>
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
              <div className="pane-title-row">
                <h2>Pengguna Online</h2>
                <span className="count-chip tabular">{users.length}</span>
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
              {filteredUsers.length === 0 ? (
                <div className="empty-contacts">
                  <Users size={26} weight="duotone" />
                  <p>
                    {users.length === 0
                      ? 'Menunggu pengguna lain bergabung ke ruang yang sama.'
                      : 'Tidak ada nama kontak yang cocok.'}
                  </p>
                </div>
              ) : (
                filteredUsers.map(u => {
                  const msgs = chatMessages[u.id] || []
                  const lastMsg = msgs[msgs.length - 1]
                  const isTyping = !!typingUsers[u.id]
                  const unread = unreadCount[u.id] || 0
                  let preview = 'Online, siap berkirim pesan & file'
                  if (isTyping) preview = 'Sedang mengetik...'
                  else if (lastMsg?.type === 'system') {
                    preview = `${lastMsg.systemType === 'sent' ? 'Terkirim' : 'Diterima'}: ${lastMsg.fileName}`
                  } else if (lastMsg?.text) {
                    preview = lastMsg.text
                  }

                  return (
                    <button
                      key={u.id}
                      className={`contact-item ${activeRecipient?.id === u.id ? 'active' : ''}`}
                      onClick={() => selectContact(u)}
                    >
                      <span className="contact-avatar">
                        {initials(u.name)}
                        <span className="contact-online-dot" />
                      </span>
                      <span className="contact-meta">
                        <span className="contact-top">
                          <span className="contact-name">{u.name}</span>
                          {lastMsg && <span className="contact-time tabular">{formatTime(lastMsg.timestamp)}</span>}
                        </span>
                        <span className={`contact-preview ${isTyping ? 'typing' : ''}`}>
                          {preview}
                        </span>
                      </span>
                      {unread > 0 && <span className="unread-pill tabular">{unread > 9 ? '9+' : unread}</span>}
                    </button>
                  )
                })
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
              disabled={!activeRecipient}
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
                    <span className="contact-avatar" style={{ width: 38, height: 38 }}>
                      {initials(activeRecipient.name)}
                      <span className="contact-online-dot" />
                    </span>
                    <div className="stage-peer-meta">
                      <h2>{activeRecipient.name}</h2>
                      <small className={typingUsers[activeRecipient.id] ? 'typing' : ''}>
                        {typingUsers[activeRecipient.id] ? 'Sedang mengetik...' : 'Online, siap kirim pesan & berkas'}
                      </small>
                    </div>
                  </div>
                  <label htmlFor="main-file-input" className="btn-send-file" style={{ cursor: 'pointer' }}>
                    <UploadSimple size={16} weight="bold" />
                    <span>Kirim Berkas</span>
                  </label>
                </div>

                {error && (
                  <div className="error-banner" role="alert">
                    <span>{error}</span>
                    <button onClick={() => setError(null)} aria-label="Tutup pesan kesalahan">
                      <X size={16} />
                    </button>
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
                      <label htmlFor="main-file-input" className="btn-send-file" style={{ cursor: 'pointer', marginTop: 4 }}>
                        <UploadSimple size={15} weight="bold" />
                        <span>Pilih Berkas</span>
                      </label>
                    </div>
                  ) : (
                    currentChatMessages.map((msg, i) => {
                      if (msg.type === 'system') {
                        const isSent = msg.systemType === 'sent'
                        const downloadable = !isSent && msg.recordId && receivedFiles.some(f => f.id === msg.recordId)
                        return (
                          <div key={i} className={`msg-row ${isSent ? 'sent' : 'received'}`}>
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
                          </div>
                        )
                      }

                      const isSent = msg.fromId === socketId
                      return (
                        <div key={i} className={`msg-row ${isSent ? 'sent' : 'received'}`}>
                          <div className="msg-bubble">
                            <p>{msg.text}</p>
                            <span className="msg-time tabular">{formatTime(msg.timestamp)}</span>
                          </div>
                        </div>
                      )
                    })
                  )}

                  {typingUsers[activeRecipient.id] && (
                    <div className="typing-row">
                      <span className="typing-dots"><span /><span /><span /></span>
                      <span>{typingUsers[activeRecipient.id].name} sedang mengetik...</span>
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
                    htmlFor="main-file-input"
                    className="composer-attach"
                    aria-label="Lampirkan berkas"
                    title="Lampirkan berkas"
                  >
                    <Paperclip size={20} />
                  </label>
                  <input
                    type="text"
                    className="composer-input"
                    placeholder={`Tulis pesan ke ${activeRecipient.name}...`}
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
                    disabled={!chatInput.trim()}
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
                      <button className="btn-sm danger" onClick={() => handleDeleteFile(file.id)}>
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
    </div>
  )
}
