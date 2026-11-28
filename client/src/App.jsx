import { useEffect, useRef, useState, useCallback } from 'react'
import Peer from 'simple-peer-light'
import { FileTransfers } from './fileTransfers'
import './index.css'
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
        if (relayFound) {
          console.log(`[ICE] relay candidate discovered (${role})`)
        }
        logIceStats(peer, role)
      }
    })

    pc.addEventListener('iceconnectionstatechange', () => {
      const state = pc.iceConnectionState
      console.log(`[ICE] connection state: ${state} (${role})`)
      if (state === 'checking') {
        console.log(`[ICE] checking (${role})`)
      } else if (state === 'connected') {
        console.log(`[ICE] connected (${role})`)
        logIceStats(peer, role)
      } else if (state === 'completed') {
        console.log(`[ICE] completed (${role})`)
        logIceStats(peer, role)
      } else if (state === 'failed') {
        console.log(`[ICE] failed (${role})`)
      } else if (state === 'disconnected') {
        console.log(`[ICE] disconnected (${role})`)
      }
    })

    pc.addEventListener('signalingstatechange', () => {
      console.log(`[WEBRTC] signaling state: ${pc.signalingState} (${role})`)
    })

    if (typeof pc.connectionState === 'string') {
      pc.addEventListener('connectionstatechange', () => {
        console.log(`[WEBRTC] connection state: ${pc.connectionState} (${role})`)
        if (pc.connectionState === 'connected') {
          console.log(`[WEBRTC] peer connected (${role})`)
        } else if (pc.connectionState === 'disconnected') {
          console.log(`[WEBRTC] peer disconnected (${role})`)
        } else if (pc.connectionState === 'closed') {
          console.log(`[WEBRTC] peer closed (${role})`)
        } else if (pc.connectionState === 'failed') {
          console.log(`[WEBRTC] peer error (${role})`)
        }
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

function IconArrow() {
  return (
    <svg width="28" height="28" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M12 5v14M5 12l7-7 7 7" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/>
    </svg>
  )
}
function IconDownload() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" fill="none"/>
    </svg>
  )
}
function IconCloud() {
  return (
    <svg width="48" height="48" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"/>
    </svg>
  )
}
function IconCheck() {
  return <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="m5 12 4.5 4.5L19 7" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" /></svg>
}
function IconMoon() {
  return <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M20.4 15.1A8.6 8.6 0 0 1 8.9 3.6 8.6 8.6 0 1 0 20.4 15.1Z" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round" /></svg>
}
function IconSun() {
  return <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="3.5" stroke="currentColor" strokeWidth="1.8" /><path d="M12 2.5v2M12 19.5v2M21.5 12h-2M4.5 12h-2M18.7 5.3l-1.4 1.4M6.7 17.3l-1.4 1.4M18.7 18.7l-1.4-1.4M6.7 6.7 5.3 5.3" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" /></svg>
}
function IconRefresh() {
  return <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M23 4v6h-6M1 20v-6h6" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" /></svg>
}
function IconBell() {
  return (
    <svg viewBox="0 0 24 24" fill="none" aria-hidden="true" width="20" height="20">
      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M13.73 21a2 2 0 0 1-3.46 0" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}
function Logo({ dark }) {
  return (
    <img
      src={dark ? "/logo-light.png" : "/logo-dark.png"}
      alt="Kirimin"
      className="brand-logo"
    />
  )
}
function ThemeToggle({ dark, onClick }) {
  return <button className="theme-toggle" onClick={onClick} aria-label={dark ? 'Gunakan tema terang' : 'Gunakan tema gelap'} title={dark ? 'Gunakan tema terang' : 'Gunakan tema gelap'}>{dark ? <IconSun /> : <IconMoon />}</button>
}
function RefreshButton() {
  return <button className="theme-toggle" onClick={() => window.location.reload()} aria-label="Refresh aplikasi" title="Refresh aplikasi"><IconRefresh /></button>
}
function initials(value) {
  return value.trim().split(/\s+/).slice(0, 2).map(part => part[0]).join('').toUpperCase()
}
function formatTime(time) {
  return new Intl.DateTimeFormat('id-ID', { hour: '2-digit', minute: '2-digit' }).format(time)
}
function formatRelativeTime(epoch) {
  const now = Date.now()
  const diff = now - epoch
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
  return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i]
}

function formatDate(timestamp) {
  const date = new Date(timestamp)
  return date.toLocaleDateString('id-ID', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  })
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
  const transfersRef = useRef(null)
  const usersRef = useRef([])
  const socketRef = useRef(null)
  const wsRef = useRef(null)
  const fileQueueRef = useRef([])
  const isSendingRef = useRef(false)
  const urlCacheRef = useRef([])
  const audioRef = useRef(new Audio('data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEARKwAAIhYAQACABAAZGF0YQQAAAA='))
  const [showProfile, setShowProfile] = useState(false)
  const [showNotifications, setShowNotifications] = useState(false)
  const [showDownloadPanel, setShowDownloadPanel] = useState(false)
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
  const chatContainerRef = useRef(null)
  const chatFileInputRef = useRef(null)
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

  const addSystemMessage = useCallback((userId, type, fileName, fileSize) => {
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
    const targetId = recipientId || chatOpen
    if (!targetId) return
    const s = socketRef.current
    if (!s || s.readyState !== WebSocket.OPEN) return
    s.send(JSON.stringify({
      type: 'typing',
      to: targetId,
      isTyping
    }))
  }, [chatOpen])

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
      typingStateRef.current.recipientId = chatOpen
      sendTypingEvent(true)
    }

    if (typingTimerRef.current) clearTimeout(typingTimerRef.current)
    typingTimerRef.current = setTimeout(() => {
      stopTyping()
    }, 1500)
  }, [chatOpen, sendTypingEvent, stopTyping])

  const handleDownloadFile = useCallback(async (id) => {
    try {
      const file = await getReceivedFile(id)
      if (!file) return

      const url = URL.createObjectURL(file.blob)
      const a = document.createElement('a')
      a.href = url
      a.download = file.name
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      URL.revokeObjectURL(url)

      await markDownloaded(id)
      await loadReceivedFiles()
    } catch (err) {
      if (import.meta.env.DEV) console.error('[files] download failed:', err)
    }
  }, [loadReceivedFiles])

  const handleDeleteFile = useCallback(async (id) => {
    if (!window.confirm('Hapus berkas ini secara permanen?')) return
    try {
      await deleteReceivedFile(id)
      await loadReceivedFiles()
    } catch (err) {
      if (import.meta.env.DEV) console.error('[files] delete failed:', err)
    }
  }, [loadReceivedFiles])

  useEffect(() => {
    let active = true
    getAllReceivedFiles()
      .then(files => {
        if (active) {
          const sorted = [...files].sort((a, b) => b.receivedAt - a.receivedAt)
          setReceivedFiles(sorted)
        }
      })
      .catch(err => {
        if (import.meta.env.DEV) console.error('[store] failed to load received files:', err)
      })
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark)
  }, [dark])

  useEffect(() => {
    const handleClickOutside = (event) => {
      if (profileContainerRef.current && !profileContainerRef.current.contains(event.target)) {
        setShowProfile(false)
      }
      if (notificationWrapRef.current && !notificationWrapRef.current.contains(event.target)) {
        setShowNotifications(false)
      }
      if (chatContainerRef.current && !chatContainerRef.current.contains(event.target)) {
        setChatOpen(null)
      }
    }

    document.addEventListener('mousedown', handleClickOutside)
    return () => document.removeEventListener('mousedown', handleClickOutside)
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
      const delay = Math.max(1000, nextMidnight.getTime() - now.getTime())

      timer = setTimeout(() => {
        checkDateAndClear()
        scheduleMidnightCleanup()
      }, delay)
    }

    scheduleMidnightCleanup()

    const handleFocusOrVisibility = () => {
      checkDateAndClear()
    }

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
        if (info) setReceiving({ ...info, session })
        else setReceiving(current => current?.session === session ? null : current)
      },
      receiveError: message => setError(message),
      received: (record, from) => {
        if (transfersRef.current !== transfers) return
        setReceivedFiles(prev => [record, ...prev.filter(item => item.id !== record.id)])
        setShowDownloadPanel(true)
        setNotify({ type: 'info', message: `Berkas "${record.name}" diterima.` })
        setHistory(prev => [{ name: record.name, size: record.size, peer: record.sender, time: Date.now(), type: 'received' }, ...prev].slice(0, 20))
        addSystemMessage(from, 'received', record.name, record.size)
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
      const delay = Math.min(BASE_DELAY * Math.pow(2, attempt), MAX_RECONNECT_DELAY)
      const jitter = Math.random() * 200
      const finalDelay = delay + jitter

      console.log(`[WS] reconnect scheduled: ${Math.round(finalDelay)}ms (attempt ${attempt + 1})`)
      setWsState('reconnecting')

      reconnectTimerRef.current = setTimeout(() => {
        reconnectTimerRef.current = null
        reconnectAttemptRef.current += 1
        connect()
      }, finalDelay)
    }

    const handleSocketClosed = (ws, event) => {
      if (socketRef.current !== ws) return
      console.log('[WS] closed, cleaning up socket')

      socketRef.current = null
      wsRef.current = null

      transfers.socketClosed()
      usersRef.current = []
      socketIdRef.current = null
      setSocketId(null)
      setSelected(null)
      setUsers([])

      if (event?.code === 4001 || event?.code === 4000) {
        setWsState('disconnected')
        return
      }

      if (shouldReconnectRef.current && !forceLogoutReceivedRef.current) {
        scheduleReconnect()
      } else {
        setWsState('disconnected')
      }
    }

    const connect = () => {
      if (!shouldReconnectRef.current || forceLogoutReceivedRef.current) return

      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current)
        reconnectTimerRef.current = null
      }

      const existing = socketRef.current
      if (existing) {
        if (existing.readyState === WebSocket.CONNECTING || existing.readyState === WebSocket.OPEN) {
          return
        }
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
        if (socketRef.current !== ws) {
          ws.close()
          return
        }
        if (forceLogoutReceivedRef.current) {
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
        try {
          message = JSON.parse(event.data)
        } catch {
          return
        }

        if (message.type === 'registered') {
          console.log('[WS] registered:', message.id)
          socketIdRef.current = message.id
          setSocketId(message.id)
        } else if (message.type === 'users') {
          const online = message.users || []
          usersRef.current = online
          setUsers(online.filter(user => user.id !== socketIdRef.current))
          setSelected(current => online.find(user => user.id === current?.id) || null)
        } else if (message.type === 'typing') {
          const fromId = message.from
          const fromName = message.fromName
          const isTyping = message.isTyping

          if (typingTimeoutsRef.current[fromId]) {
            clearTimeout(typingTimeoutsRef.current[fromId])
            delete typingTimeoutsRef.current[fromId]
          }

          if (isTyping) {
            setTypingUsers(prev => ({
              ...prev,
              [fromId]: {
                name: fromName,
                timestamp: Date.now()
              }
            }))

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

          return
        } else if (message.type === 'offer' || message.type === 'answer' || message.type === 'ice-candidate') {
          transfers.handleSignal(message)
        } else if (message.type === 'error') {
          if (import.meta.env.DEV) console.error('[ws] error:', message.message)
          setError(message.message)
        } else if (message.type === 'force_logout') {
          if (import.meta.env.DEV) console.log('[ws] force logout by admin')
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
          if (wsRef.current) {
            wsRef.current.close(4001, 'Force logout')
          }
        } else if (message.type === 'renamed') {
          if (import.meta.env.DEV) console.log('[ws] renamed to:', message.name)
          setName(message.name)
          setShowRename(false)
        } else if (message.type === 'chat') {
          if (import.meta.env.DEV) console.log('[chat] received from:', message.fromName)
          const senderId = message.from
          const senderName = message.fromName
          const text = message.message
          const timestamp = message.timestamp

          setChatMessages(prev => {
            const userMessages = prev[senderId] || []
            return {
              ...prev,
              [senderId]: [...userMessages, { from: senderName, text, timestamp, fromId: senderId }]
            }
          })

          if (chatOpenRef.current !== senderId) {
            setUnreadCount(prev => ({
              ...prev,
              [senderId]: (prev[senderId] || 0) + 1
            }))
          }
        } else if (message.type.startsWith('file-')) {
          transfers.handleRelay(message)
        }
      }

      ws.onclose = (event) => {
        console.log('[WS] close code:', event?.code, 'reason:', event?.reason || 'none')
        handleSocketClosed(ws, event)
      }

      ws.onerror = (err) => {
        console.warn('[WS] error:', err?.message || 'WebSocket encountered an error')
      }
    }

    const handleOnline = () => {
      if (shouldReconnectRef.current && (!socketRef.current || socketRef.current.readyState === WebSocket.CLOSED)) {
        console.log('[WS] online event detected, reconnecting immediately')
        reconnectAttemptRef.current = 0
        connect()
      }
    }

    const handleVisibility = () => {
      if (document.visibilityState === 'visible' && shouldReconnectRef.current && (!socketRef.current || socketRef.current.readyState === WebSocket.CLOSED)) {
        console.log('[WS] tab became visible, checking connection')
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

      const ws = socketRef.current
      if (ws) {
        ws.onclose = null
        ws.onerror = null
        ws.onmessage = null
        ws.onopen = null
        if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
          ws.close()
        }
      }
      socketRef.current = null
      wsRef.current = null
    }
  }, [joined, fetchTurnServers, getPeerConfig, addSystemMessage])

  useEffect(() => {
    const urls = urlCacheRef.current
    return () => {
      urls.forEach(url => URL.revokeObjectURL(url))
    }
  }, [])

  const join = async (e) => {
    e.preventDefault()
    if (!name.trim()) return
    if (!pin.trim()) {
      setLoginError('PIN harus diisi.')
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
        setLoginError('PIN salah. Silakan coba lagi.')
        return
      }
    } catch {
      setLoginError('Tidak dapat terhubung ke server. Silakan coba lagi.')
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
      setRenameError('Nama tidak boleh kosong')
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
      setRenameError('Belum terhubung ke server')
    }
  }

  const handleLogout = () => {
    // Stop typing before logout
    stopTyping()

    // Stop reconnection attempts
    shouldReconnectRef.current = false
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
    // Close WebSocket safely
    if (wsRef.current) {
      wsRef.current.close(4000, 'Manual logout')
    }
    // Clear session storage
    sessionStorage.removeItem('kirimin_username')
    sessionStorage.removeItem('kirimin_authenticated')
    // Reset UI and login state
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
          setHistory(prev => [{ name: file.name, size: file.size, peer: recipient.name, time: Date.now(), type: 'sent' }, ...prev].slice(0, 20))
          addSystemMessage(recipient.id, 'sent', file.name, file.size)
          setNotify({ type: 'success', message: `Berkas "${file.name}" diterima ${recipient.name} via ${route}.` })
          setTimeout(() => setSendingFiles(prev => prev.filter(item => item.id !== id)), 2000)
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
      setNotify({ type: 'info', message: 'Pilih pengguna online terlebih dahulu sebelum mengirim berkas.' })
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
      startTime: null,
      speed: 0,
      error: null
    }))

    fileQueueRef.current.push(...newFiles)
    setSendingFiles(prev => [...prev, ...newFiles])
    processFileQueue()
  }, [processFileQueue, selected])

  const handleMainFileSelect = useCallback((event) => {
    const files = event.target.files
    if (!selected) {
      setNotify({
        type: 'info',
        message: 'Pilih pengguna online terlebih dahulu.'
      })
      event.target.value = ''
      return
    }

    if (files && files.length) {
      handleFiles(files, selected)
    }

    event.target.value = ''
  }, [selected, handleFiles])

  const onDrop = useCallback((e) => { e.preventDefault(); if (e.dataTransfer.files.length) handleFiles(e.dataTransfer.files) }, [handleFiles])
  const onDragOver = useCallback((e) => e.preventDefault(), [])

  const downloadFile = async (file) => {
    try {
      const record = await getReceivedFile(file.id)
      if (!record || !record.blob) {
        setNotify({ type: 'error', message: 'Berkas tidak ditemukan.' })
        return
      }
      const url = URL.createObjectURL(record.blob)
      const a = document.createElement('a')
      a.href = url
      a.download = record.name
      document.body.appendChild(a)
      a.click()
      document.body.removeChild(a)
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      await markDownloaded(record.id)
      loadReceivedFiles()
    } catch {
      setNotify({ type: 'error', message: 'Gagal mengunduh berkas.' })
    }
  }

  const deleteFile = async (file) => {
    if (!window.confirm(`Hapus "${file.name}" dari notifikasi?`)) return
    try {
      await deleteReceivedFile(file.id)
      loadReceivedFiles()
    } catch {
      setNotify({ type: 'error', message: 'Gagal menghapus berkas.' })
    }
  }

  const undownloadedCount = receivedFiles.filter(f => !f.downloaded).length


  const openChat = (user) => {
    if (!user || user.id === socketId) return

    const prevChatId = chatOpen
    if (prevChatId) {
      stopTyping()
    }

    setSelected(user)
    setChatOpen(user.id)
    setUnreadCount(prev => ({ ...prev, [user.id]: 0 }))
  }

  const sendChatMessage = () => {
    if (typingTimerRef.current) clearTimeout(typingTimerRef.current)
    stopTyping()

    const text = chatInput.trim()
    if (!text || !chatOpen) return

    const s = socketRef.current
    if (!s || s.readyState !== WebSocket.OPEN) return

    const recipient = users.find(u => u.id === chatOpen)
    if (!recipient) return

    s.send(JSON.stringify({
      type: 'chat',
      to: chatOpen,
      message: text
    }))

    setChatMessages(prev => {
      const userMessages = prev[chatOpen] || []
      return {
        ...prev,
        [chatOpen]: [...userMessages, { from: nameRef.current, text, timestamp: Date.now(), fromId: socketIdRef.current }]
      }
    })

    setChatInput('')
  }

  const MAX_VISIBLE_PROGRESS = 10
  const activeFiles = sendingFiles.filter(f => ['connecting', 'sending', 'confirming', 'completed', 'failed'].includes(f.status))
  const queuedFiles = sendingFiles.filter(f => f.status === 'queued')
  const visibleProgress = [
    ...activeFiles.filter(item => item.status !== 'failed'),
    ...activeFiles.filter(item => item.status === 'failed').reverse()
  ].slice(0, MAX_VISIBLE_PROGRESS)
  const queuedCount = queuedFiles.length

  const chatUser = users.find(u => u.id === chatOpen)
  const currentChatMessages = chatOpen ? (chatMessages[chatOpen] || []) : []

  const handleChatFileSelect = useCallback((event) => {
    const files = event.target.files
    if (!files || files.length === 0) return

    if (!chatUser) {
      setNotify({
        type: 'error',
        message: 'Penerima chat tidak tersedia.'
      })
      event.target.value = ''
      return
    }

    handleFiles(files, chatUser)
    event.target.value = ''
  }, [chatUser, handleFiles])

  if (!joined) return <main className={`login ${dark ? 'dark' : ''}`}>
    <header className="login-header"><div className="brand-group"><Logo dark={dark} /></div><ThemeToggle dark={dark} onClick={() => setDark(d => !d)} /></header>
    <div className="login-shell">
      <div className="login-kicker"><span className="kicker-dot" /> Berbagi langsung, lebih sederhana</div>
      <h1>Kirim berkas<br /><em>tanpa perantara.</em></h1>
      <p>Transfer file langsung dari browser ke browser. Cepat, aman, tanpa menyimpan file di server.</p>
      <form onSubmit={join}>
        <label htmlFor="display-name">Nama Anda</label>
        <input id="display-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="Masukkan nama Anda" maxLength="32" autoComplete="off" />
        <label htmlFor="display-pin">PIN</label>
        <input id="display-pin" type="password" value={pin} onChange={(e) => setPin(e.target.value)} placeholder="Masukkan PIN" maxLength="8" autoComplete="off" />
        {loginError && <div className="login-error">{loginError}</div>}
        <button type="submit">Mulai Berbagi <span>→</span></button>
      </form>
      <div className="trust-row"><span><IconCheck /> P2P langsung</span><span><IconCheck /> Tanpa upload server</span><span><IconCheck /> Gratis digunakan</span></div>
    </div>
    <div className="login-orbit orbit-one" /><div className="login-orbit orbit-two" />
    <footer className="site-footer"><span>Kirimin — Berbagi Berkas Langsung</span></footer>
  </main>

  const recvPercent = receiving?.size ? Math.min(100, Math.round((receiving.received / receiving.size) * 100)) : 0
  const recvSpeed = receiving ? formatSpeed(receiving.speed || 0) : ''
  const recvETA = (receiving && receiving.speed > 0 && receiving.received < receiving.size) ? Math.ceil((receiving.size - receiving.received) / receiving.speed) + 's' : ''

  return <main className={`app ${dark ? 'dark' : ''}`}>
    <header>
       <div className="brand-wrap"><Logo dark={dark} /></div>
      <div className="profile">
        <span className="connection-status">
          <span className={`dot ${wsState === 'connected' ? '' : 'pulse'}`} style={wsState !== 'connected' ? { background: '#e7a43c', boxShadow: '0 0 0 3px rgba(231,164,60,.14)' } : {}} />
          {wsState === 'connected' ? 'Terhubung' : wsState === 'connecting' || wsState === 'reconnecting' ? 'Menghubungkan...' : 'Terputus'}
        </span>
        <div className="profile-container" ref={profileContainerRef}>
          <button className="profile-trigger" onClick={() => { setShowProfile(!showProfile); setShowNotifications(false); }}>
            <span className="name-badge">{initials(name)} <b>{name}</b></span>
          </button>
          {showProfile && (
            <div className="profile-dropdown">
              <div className="dropdown-info"><b>{name}</b><small><span className="dot" /> Online</small></div>
              <button className="dropdown-item" onClick={() => { setShowRename(true); setRenameValue(name); setShowProfile(false); }}><span>✏️</span> Ganti Nama</button>
              <button className="dropdown-item" onClick={handleLogout}><span>🚪</span> Logout</button>
            </div>
          )}
        </div>
        <div className="notification-wrap" ref={notificationWrapRef}>
          <button className="notification-trigger" onClick={() => { setShowNotifications(!showNotifications); setShowProfile(false); }} aria-label="Notifikasi" title="Notifikasi">
            <IconBell hasNew={undownloadedCount > 0} />
            {undownloadedCount > 0 && <span className="notification-badge">{undownloadedCount > 9 ? '9+' : undownloadedCount}</span>}
          </button>
          {showNotifications && (
            <div className="notification-dropdown">
              <div className="notification-header">
                <b>Notifikasi</b>
                <div className="notification-header-actions">
                  <span className="notification-count">{receivedFiles.length} berkas</span>
                  <button className="notif-close-btn" onClick={() => setShowNotifications(false)} aria-label="Tutup notifikasi">×</button>
                </div>
              </div>
              {receivedFiles.length === 0 ? (
                <div className="notification-empty">Belum ada berkas diterima</div>
              ) : (
                receivedFiles.map((file) => (
                  <div key={file.id} className="notification-item">
                    <div className="notification-file">
                      <span className="notif-file-icon">{file.downloaded ? '🟢' : '🔵'}</span>
                      <div className="notification-file-info">
                        <b>{file.name}</b>
                        <small>Dari: {file.sender}</small>
                        <small>{formatSize(file.size)} • {formatRelativeTime(file.receivedAt)} • {file.downloaded ? 'Sudah diunduh' : 'Belum diunduh'}</small>
                      </div>
                    </div>
                    <div className="notification-actions">
                      <button className="notif-btn download-btn" onClick={() => downloadFile(file)}>Download</button>
                      <button className="notif-btn delete-btn" onClick={() => deleteFile(file)}>Hapus</button>
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
        <ThemeToggle dark={dark} onClick={() => setDark(d => !d)} />
        <RefreshButton />
      </div>
    </header>
    {showRename && (
      <div className="modal-overlay" onClick={() => setShowRename(false)}>
        <div className="modal-content" onClick={e => e.stopPropagation()}>
          <div className="modal-header"><h3>Ganti Nama</h3><button onClick={() => setShowRename(false)}>×</button></div>
          <div className="modal-body">
            <p>Nama saat ini: <b>{name}</b></p>
            <div className="input-group">
              <label>Nama Baru</label>
              <input autoFocus value={renameValue} onChange={e => { setRenameValue(e.target.value); setRenameError(''); }} placeholder="Ketik nama baru..." maxLength="30" onKeyDown={e => { if (e.key === 'Enter') handleRename(); if (e.key === 'Escape') setShowRename(false); }} />
              {renameError && <small className="error-text">{renameError}</small>}
            </div>
          </div>
          <div className="modal-footer"><button className="btn-secondary" onClick={() => setShowRename(false)}>Batal</button><button className="btn-primary" onClick={handleRename}>Simpan Nama</button></div>
        </div>
      </div>
    )}
    <section className="layout">
      <aside>
        <div className="sidebar-section">
          <div className="sidebar-title">
            <span>Berkas Diterima</span>
            <button
              onClick={() => setShowFileManager(true)}
              className="file-manager-btn"
              style={{ border: 'none', background: 'none', cursor: 'pointer', fontSize: 11, fontWeight: 600, color: 'var(--primary)', textTransform: 'normal', letterSpacing: 'normal', padding: 0 }}
            >
              Kelola ({receivedFiles.length})
            </button>
          </div>
        </div>
        <div className="sidebar-section">
          <div className="sidebar-title"><span>Pengguna Online</span><b>{users.length}</b></div>
          {users.length === 0 && <p className="empty-hint">Menunggu pengguna lain bergabung…</p>}
          {users.map((u) => (
            <button key={u.id} className={`user-card ${selected?.id === u.id ? 'active' : ''}`} onClick={() => setSelected(u)}>
              <span className="avatar">{initials(u.name)}</span><span className="user-details"><b>{u.name}</b><small><span className="dot" /> Online</small></span>
              {unreadCount[u.id] > 0 && <span className="chat-unread-badge">{unreadCount[u.id] > 9 ? '9+' : unreadCount[u.id]}</span>}
              <span className="chat-btn" role="button" tabIndex={0} onClick={(e) => { e.stopPropagation(); openChat(u); }} onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); openChat(u); } }}>💬</span>
            </button>
          ))}
        </div>
        <div className="sidebar-section history-section">
          <div className="sidebar-title"><span>Riwayat Transfer</span>{history.length > 0 && <button onClick={clearHistory} className="history-clear" style={{ border: 'none', background: 'none', cursor: 'pointer', fontSize: 11, fontWeight: 600, color: 'var(--muted)', textTransform: 'normal', letterSpacing: 'normal', padding: 0 }}>Hapus Riwayat</button>}</div>
          {history.length === 0 && <p className="empty-hint">Belum ada aktivitas transfer</p>}
          {history.map((h, i) => (
            <div key={i} className={`history-card ${h.type}`}><span className="history-icon">{h.type === 'sent' ? '↑' : '↓'}</span><div><b>{h.name}</b><small>{h.type === 'sent' ? `Ke ${h.peer}` : `Dari ${h.peer}`} · {formatSize(h.size)} · {formatTime(h.time)}</small></div></div>
          ))}
        </div>
      </aside>
      <article>
        <div className="eyebrow">TRANSFER AMAN P2P</div>
        <h1>{selected ? <>Kirim ke <strong>{selected.name}</strong></> : <><span className="hero-icon"><IconCloud /></span>Pilih penerima</>}</h1>
        <p className="sub">{selected ? 'Pilih satu atau beberapa berkas dari perangkat Anda.' : 'Pilih pengguna online untuk memulai transfer berkas langsung.'}</p>
        <label
          htmlFor="main-file-input"
          className={`dropzone ${!selected ? 'disabled' : ''}`}
          onDrop={onDrop}
          onDragOver={onDragOver}
          onClick={(e) => {
            if (!selected) {
              e.preventDefault()
              setNotify({ type: 'info', message: 'Pilih pengguna online terlebih dahulu sebelum memilih berkas.' })
            }
          }}
        >
          <input
            id="main-file-input"
            type="file"
            multiple
            disabled={!selected}
            className="main-file-input"
            onChange={handleMainFileSelect}
          />
          <div className="drop-icon"><IconArrow /></div>
          <div className="drop-content">
            <b>{selected ? 'Tarik berkas ke sini' : 'Pilih penerima terlebih dahulu'}</b>
            <span>{selected ? 'atau pilih berkas dari perangkat' : 'Daftar pengguna online ada di samping'}</span>
            <small>Transfer langsung antar perangkat · Ukuran bebas</small>
          </div>
        </label>
        {error && <div className="error-banner"><span>{error}</span><button onClick={() => setError(null)} aria-label="Tutup pesan kesalahan">×</button></div>}
        {visibleProgress.length > 0 && (
          <div className="progress-list">
            {visibleProgress.map(transfer => {
              const percent = transfer.size > 0 ? Math.min(100, Math.round((transfer.sent / transfer.size) * 100)) : 0
              const speed = transfer.speed > 0 ? formatSpeed(transfer.speed) : ''
              const eta = transfer.speed > 0 && transfer.sent < transfer.size
                ? Math.ceil((transfer.size - transfer.sent) / transfer.speed) + 's'
                : ''

              return (
                <div key={transfer.id} className={`progress-card status-${transfer.status}`}>
                  <div className="progress-head">
                    <div className="progress-label">
                      <span className={`dot ${transfer.connected ? 'ok' : 'pulse'}`} />
                      <div>
                        <span>
                          {transfer.status === 'queued' && 'Menunggu'}
                          {transfer.status === 'connecting' && (transfer.fallback ? 'Menghubungkan via relay' : 'Menghubungkan')}
                          {transfer.status === 'sending' && (transfer.fallback ? 'Mengirim via Relay' : 'Mengirim berkas')}
                          {transfer.status === 'confirming' && 'Menunggu konfirmasi penyimpanan'}
                          {transfer.status === 'completed' && '✓ Selesai'}
                          {transfer.status === 'failed' && '✗ Gagal'}
                        </span>
                        <b>{transfer.name}</b>
                      </div>
                    </div>
                    {transfer.status === 'sending' && <strong>{percent}%</strong>}
                    {transfer.status === 'completed' && <strong>100%</strong>}
                    {transfer.status === 'failed' && (
                      <button className="cancel-btn" onClick={() => cancelFile(transfer.id)}>Tutup</button>
                    )}
                    {['connecting', 'sending'].includes(transfer.status) && (
                      <button
                        onClick={() => cancelFile(transfer.id)}
                        className="cancel-btn"
                        style={{ fontSize: 10, padding: '2px 6px', background: 'var(--danger)', color: '#fff', border: 'none', borderRadius: 4, cursor: 'pointer', fontWeight: 600 }}
                      >
                        Batal
                      </button>
                    )}
                  </div>
                  {(transfer.status === 'sending' || transfer.status === 'completed') && (
                    <>
                      <div className="track"><div style={{ width: `${percent}%` }} /></div>
                      <div className="progress-meta">
                        <span>{formatSize(transfer.sent)} dari {formatSize(transfer.size)}</span>
                        {speed && <span>{speed}</span>}
                        {eta && <span className="eta">Sisa {eta}</span>}
                        {transfer.connected && (
                          <span className={`conn ${transfer.routeType === 'turn' ? 'pulse' : 'ok'}`}>
                            {transfer.routeType === 'lan' ? 'P2P Lokal (LAN)' : transfer.routeType === 'turn' ? 'P2P via TURN' : 'P2P Langsung'}
                          </span>
                        )}
                        {transfer.fallback && <span className="conn pulse">Relay Server</span>}
                      </div>
                    </>
                  )}
                  {transfer.status === 'failed' && transfer.error && (
                    <div className="progress-error">{transfer.error}</div>
                  )}
                </div>
              )
            })}
            {queuedCount > 0 && visibleProgress.length >= MAX_VISIBLE_PROGRESS && (
              <div className="queue-indicator">+ {queuedCount} file dalam antrean</div>
            )}
          </div>
        )}
        {receiving && (
          <div className="progress-card">
            <div className="progress-head"><div className="progress-label"><span className={`dot ${receiving?.connected ? 'ok' : 'pulse'}`} /><div><span>{receiving?.connected ? 'Menerima berkas' : receiving?.fallback ? 'Menerima via Relay' : 'Menunggu koneksi'}</span><b>{receiving?.name || 'Menyiapkan transfer'}</b></div></div><strong>{recvPercent}%</strong></div>
            <div className="track"><div style={{ width: `${recvPercent}%` }} /></div>
            <div className="progress-meta"><span>{formatSize(receiving.received)} dari {formatSize(receiving.size)}</span><span>{recvSpeed}</span>{recvETA && <span className="eta">Sisa {recvETA}</span>}<span className={`conn ${receiving?.connected && receiving.routeType !== 'turn' ? 'ok' : 'pulse'}`}>{receiving?.connected ? (receiving.routeType === 'lan' ? 'P2P Lokal (LAN)' : receiving.routeType === 'turn' ? 'P2P via TURN' : 'P2P Langsung') : receiving?.fallback ? 'Relay Server' : 'Menghubungkan…'}</span></div>
          </div>
        )}
      </article>
    </section>
    <footer className="site-footer"><span>Kirimin — Berbagi Berkas Langsung</span></footer>
    {notify && <div className={`toast ${notify.type}`} onClick={() => setNotify(null)}><span><IconCheck /></span>{notify.message}</div>}
    {chatOpen && chatUser && (
      <div className="chat-window" ref={chatContainerRef}>
        <div className="chat-header">
          <div className="chat-user-info">
            <span className="avatar-small">{initials(chatUser.name)}</span>
            <div>
              <b>{chatUser.name}</b>
              <small><span className="dot" /> Online</small>
            </div>
          </div>
          <button onClick={() => setChatOpen(null)} className="chat-close">×</button>
        </div>
        <div className="chat-messages">
          {currentChatMessages.length === 0 && (
            <div className="chat-empty">Mulai percakapan dengan {chatUser.name}</div>
          )}
          {currentChatMessages.map((msg, i) => {
            if (msg.type === 'system') {
              return (
                <div key={i} className="chat-message system">
                  <div className="chat-message-content">
                    <div className="system-icon">{msg.systemType === 'sent' ? '📎' : '📥'}</div>
                    <div className="system-text">
                      <b>{msg.systemType === 'sent' ? 'File dikirim' : 'File diterima'}</b>
                      <span>{msg.fileName} · {formatSize(msg.fileSize)}</span>
                    </div>
                    <small className="chat-time">{formatTime(msg.timestamp)}</small>
                  </div>
                </div>
              )
            }
            return (
              <div key={i} className={`chat-message ${msg.fromId === socketId ? 'sent' : 'received'}`}>
                <div className="chat-message-content">
                  <small className="chat-sender">{msg.from}</small>
                  <p>{msg.text}</p>
                  <small className="chat-time">{formatTime(msg.timestamp)}</small>
                </div>
              </div>
            )
          })}
          {chatOpen && typingUsers[chatOpen] && (
            <div className="typing-indicator">
              <span className="typing-dot"></span>
              <span className="typing-dot"></span>
              <span className="typing-dot"></span>
              <span className="typing-text">{typingUsers[chatOpen].name} sedang mengetik.</span>
            </div>
          )}
        </div>
        <div className="chat-input-container">
          <label
            htmlFor="chat-file-input"
            className="chat-attach-btn"
            aria-label="Kirim berkas"
            title="Kirim berkas"
          >
            📎
          </label>
          <input
            id="chat-file-input"
            ref={chatFileInputRef}
            type="file"
            multiple
            className="chat-file-input"
            onChange={handleChatFileSelect}
          />
          <input
            type="text"
            placeholder="Tulis pesan..."
            value={chatInput}
            onChange={handleChatInput}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                sendChatMessage()
              }
            }}
            autoFocus
          />
          <button onClick={sendChatMessage} disabled={!chatInput.trim()} className="chat-send-btn">Kirim</button>
        </div>
      </div>
    )}
    {showDownloadPanel && receivedFiles.length > 0 && (
      <div className="download-panel">
        <div className="download-panel-header"><div><span className="received-check"><IconCheck /></span><div><b>Berkas berhasil diterima</b><small>{receivedFiles.length} berkas tersedia di notifikasi</small></div></div><button onClick={() => { setShowDownloadPanel(false); }} aria-label="Tutup panel">×</button></div>
        {receivedFiles.map((file) => (
          <div key={file.id} className="download-item">
            <div className="download-info"><b>{file.name}</b><small>{formatSize(file.size)} · Dari: {file.sender}</small></div>
            <button className="download-btn" onClick={() => downloadFile(file)}>Download <IconDownload /></button>
          </div>
        ))}
        <div className="download-panel-hint">Berkas sudah tersimpan dan bisa kamu lihat kembali di notifikasi.</div>
      </div>
    )}
    {showFileManager && (
      <div className="modal-overlay" onClick={() => setShowFileManager(false)}>
        <div className="modal-content file-manager-modal" onClick={e => e.stopPropagation()}>
          <div className="modal-header">
            <div>
              <h3 className="file-manager-title">Kelola Berkas</h3>
              <small className="file-manager-meta">
                {receivedFiles.length} berkas · {formatBytes(receivedFiles.reduce((acc, f) => acc + (f.size || 0), 0))}
              </small>
            </div>
            <button onClick={() => setShowFileManager(false)} aria-label="Tutup kelola berkas">×</button>
          </div>
          <div className="file-manager-search-wrap">
            <input
              type="text"
              placeholder="Cari berkas..."
              value={fileSearchQuery}
              onChange={(e) => setFileSearchQuery(e.target.value)}
              className="file-manager-search-input"
            />
          </div>
          <div className="modal-body file-manager-body">
            {(() => {
              const filtered = receivedFiles.filter(f =>
                f.name.toLowerCase().includes(fileSearchQuery.toLowerCase())
              )

              if (filtered.length === 0) {
                return (
                  <div className="file-manager-empty">
                    {receivedFiles.length === 0 ? 'Belum ada file tersimpan' : 'Tidak ada berkas yang cocok'}
                  </div>
                )
              }

              return (
                <div className="file-manager-list">
                  {filtered.map((file) => (
                    <div key={file.id} className="file-manager-item">
                      <div className="file-manager-info">
                        <b>{file.name}</b>
                        <small>
                          {formatBytes(file.size)} · {formatDate(file.receivedAt)} · Dari: {file.sender}
                        </small>
                      </div>
                      <div className="file-manager-actions">
                        <button
                          onClick={() => handleDownloadFile(file.id)}
                          className="file-manager-download-btn"
                        >
                          Download
                        </button>
                        <button
                          onClick={() => handleDeleteFile(file.id)}
                          className="file-manager-delete-btn"
                        >
                          Hapus
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              )
            })()}
          </div>
        </div>
      </div>
    )}
  </main>
}
