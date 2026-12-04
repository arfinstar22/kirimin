const PIN = '0808'
const JWKS_CACHE_TTL_MS = 5 * 60 * 1000
const jwksCache = new Map()

const json = (body, status = 200, extraHeaders = {}) => new Response(JSON.stringify(body), {
  status,
  headers: { 'content-type': 'application/json; charset=UTF-8', ...extraHeaders }
})

function base64UrlToUint8Array(str) {
  const padded = str.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(str.length / 4) * 4, '=')
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function decodeJwtJson(part) {
  return JSON.parse(new TextDecoder().decode(base64UrlToUint8Array(part)))
}

async function getJwks(issuer, forceRefresh = false) {
  const normalizedIssuer = issuer.replace(/\/+$/, '')
  const cached = jwksCache.get(normalizedIssuer)
  if (!forceRefresh && cached && (Date.now() - cached.fetchedAt) < JWKS_CACHE_TTL_MS) {
    return cached.keys
  }
  const res = await fetch(`${normalizedIssuer}/.well-known/jwks.json`)
  if (!res.ok) throw new Error('Failed to fetch JWKS')
  const data = await res.json()
  const keys = Array.isArray(data?.keys) ? data.keys : []
  jwksCache.set(normalizedIssuer, { keys, fetchedAt: Date.now() })
  return keys
}

export async function verifyClerkToken(token, issuer) {
  if (!token || typeof token !== 'string') throw new Error('Missing token')
  const parts = token.split('.')
  if (parts.length !== 3) throw new Error('Malformed JWT')

  const header = decodeJwtJson(parts[0])
  const payload = decodeJwtJson(parts[1])
  if (header?.alg !== 'RS256' || !header?.kid) throw new Error('Unsupported JWT algorithm')

  const normalizedIssuer = issuer.replace(/\/+$/, '')
  const tokenIssuer = typeof payload?.iss === 'string' ? payload.iss.replace(/\/+$/, '') : ''
  if (!tokenIssuer || tokenIssuer !== normalizedIssuer) throw new Error('Invalid token issuer')

  const nowSec = Math.floor(Date.now() / 1000)
  if (typeof payload.exp !== 'number' || nowSec >= payload.exp) throw new Error('Token expired')
  if (typeof payload.nbf === 'number' && nowSec + 30 < payload.nbf) throw new Error('Token not yet valid')
  if (typeof payload.sub !== 'string' || !payload.sub) throw new Error('Missing subject')

  let keys = await getJwks(normalizedIssuer)
  let jwk = keys.find(k => k.kid === header.kid)
  if (!jwk) {
    keys = await getJwks(normalizedIssuer, true)
    jwk = keys.find(k => k.kid === header.kid)
  }
  if (!jwk) throw new Error('Signing key not found')

  const cryptoKey = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['verify']
  )
  const signedBytes = new TextEncoder().encode(`${parts[0]}.${parts[1]}`)
  const sigBytes = base64UrlToUint8Array(parts[2])
  const valid = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', cryptoKey, sigBytes, signedBytes)
  if (!valid) throw new Error('Invalid token signature')

  const displayName = payload.name || payload.username || (typeof payload.email === 'string' ? payload.email.split('@')[0] : null)
  return { userId: payload.sub, name: displayName }
}

const MAX_PUBLIC_ROOM_USERS = 100
const MAX_PUBLIC_SHARDS = 20

export function resolveRoomObjectName(rawRoom) {
  if (!rawRoom || rawRoom === 'public' || rawRoom === 'public:1') return 'public'
  const clean = String(rawRoom).trim()
  const shardMatch = clean.match(/^public:([1-9]|1[0-9]|20)$/)
  if (shardMatch) return `public:${shardMatch[1]}`
  if (!/^[a-zA-Z0-9_-]{3,48}$/.test(clean)) return null
  return `room:${clean}`
}

export function isPublicRoomObject(roomName) {
  return roomName === 'public' || String(roomName || '').startsWith('public:')
}

export function publicShardId(index) {
  return index <= 1 ? 'public' : `public:${index}`
}

export function computePublicRoomsSummary(countsByRoom = {}) {
  const getCount = (id) => {
    const val = countsByRoom instanceof Map ? countsByRoom.get(id) : countsByRoom[id]
    return Math.max(0, Number(val) || 0)
  }

  let totalUsers = 0
  let highestNonEmpty = 1
  for (let i = 1; i <= MAX_PUBLIC_SHARDS; i += 1) {
    const count = getCount(publicShardId(i))
    totalUsers += count
    if (count > 0) highestNonEmpty = i
  }

  const byLoad = Math.floor(totalUsers / MAX_PUBLIC_ROOM_USERS) + 1
  const visibleCount = Math.min(MAX_PUBLIC_SHARDS, Math.max(1, byLoad, highestNonEmpty))
  const rooms = []
  for (let i = 1; i <= visibleCount; i += 1) {
    const id = publicShardId(i)
    rooms.push({ id, index: i, count: getCount(id) })
  }
  return { rooms, totalUsers }
}

export function pickAvailablePublicRoom(countsByRoom = {}) {
  const getCount = (id) => {
    const val = countsByRoom instanceof Map ? countsByRoom.get(id) : countsByRoom[id]
    return Math.max(0, Number(val) || 0)
  }

  for (let i = 1; i <= MAX_PUBLIC_SHARDS; i += 1) {
    const id = publicShardId(i)
    if (getCount(id) < MAX_PUBLIC_ROOM_USERS) return id
  }
  return null
}

async function authenticateRequest(request, env, queryToken = null) {
  const issuer = env?.CLERK_ISSUER
  if (!issuer) return null
  const authHeader = request.headers.get('Authorization') || ''
  const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : null
  const token = bearer || queryToken
  return verifyClerkToken(token, issuer)
}

function generateInviteCode() {
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789'
  let out = 'ruang-'
  for (let i = 0; i < 6; i++) out += chars[Math.floor(Math.random() * chars.length)]
  return out
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url)

    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization'
    }

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders })
    }

    if (request.method === 'GET' && url.pathname === '/health') {
      return json({ ok: true })
    }

    if (request.method === 'POST' && url.pathname === '/login') {
      try {
        const body = await request.json()
        const expectedPin = env.APP_PIN || PIN
        if (body.pin === expectedPin) {
          return json({ ok: true }, 200, corsHeaders)
        } else {
          return json({ ok: false, error: 'Invalid PIN' }, 401, corsHeaders)
        }
      } catch {
        return json({ error: 'Invalid request' }, 400, corsHeaders)
      }
    }

    if (url.pathname === '/turn') {
      if (request.method !== 'GET' && request.method !== 'POST') {
        return json({ error: 'Method not allowed' }, 405, corsHeaders)
      }

      try {
        await authenticateRequest(request, env)
      } catch {
        return json({ error: 'Unauthorized' }, 401, corsHeaders)
      }

      try {
        if (env.TURN_KEY_ID && env.TURN_API_TOKEN) {
          const ttl = 86400
          const cfUrl = `https://rtc.live.cloudflare.com/v1/turn/keys/${env.TURN_KEY_ID}/credentials/generate`
          const response = await fetch(cfUrl, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${env.TURN_API_TOKEN}`,
              'Content-Type': 'application/json'
            },
            body: JSON.stringify({ ttl })
          })
          if (response.ok) {
            const data = await response.json()
            return json(data, 200, corsHeaders)
          }
        }

        if (env.TURN_URL || env.TURN_URLS) {
          const rawUrls = env.TURN_URLS || env.TURN_URL
          const urls = rawUrls.split(',').map(u => u.trim()).filter(Boolean)
          const serverConfig = { urls }
          if (env.TURN_USERNAME) serverConfig.username = env.TURN_USERNAME
          if (env.TURN_CREDENTIAL || env.TURN_PASSWORD) {
            serverConfig.credential = env.TURN_CREDENTIAL || env.TURN_PASSWORD
          }
          return json({ iceServers: [serverConfig] }, 200, corsHeaders)
        }

        if (env.METERED_API_KEY) {
          const domain = env.METERED_DOMAIN || 'kirimin'
          const meteredUrl = `https://${domain}.metered.ca/api/v1/turn/credentials?apiKey=${env.METERED_API_KEY}`
          const response = await fetch(meteredUrl)
          if (response.ok) {
            const data = await response.json()
            return json({ iceServers: data }, 200, corsHeaders)
          }
        }

        return json({ error: 'TURN not configured on server', iceServers: [] }, 501, corsHeaders)
      } catch (err) {
        return json({ error: 'Failed to obtain TURN credentials', message: err?.message }, 500, corsHeaders)
      }
    }

    if (url.pathname === '/rooms') {
      let authUser = null
      try {
        authUser = await authenticateRequest(request, env)
      } catch {
        return json({ error: 'Unauthorized' }, 401, corsHeaders)
      }
      if (!authUser?.userId) return json({ error: 'Unauthorized' }, 401, corsHeaders)
      if (!env.DB) return json({ error: 'Database not configured' }, 503, corsHeaders)

      if (request.method === 'GET') {
        const { results } = await env.DB.prepare(
          `SELECT r.id, r.name, r.invite_code AS inviteCode, r.owner_id AS ownerId,
                  m.role, r.created_at AS createdAt,
                  (SELECT COUNT(*) FROM room_members rm WHERE rm.room_id = r.id) AS memberCount
           FROM rooms r
           JOIN room_members m ON m.room_id = r.id
           WHERE m.user_id = ?
           ORDER BY r.created_at DESC`
        ).bind(authUser.userId).all()
        return json({ rooms: results || [] }, 200, corsHeaders)
      }

      if (request.method === 'POST') {
        const body = await request.json().catch(() => null)
        const roomName = String(body?.name || '').trim().replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 40)
        if (!roomName) {
          return json({ error: 'Nama ruang harus diisi.' }, 400, corsHeaders)
        }
        const roomId = crypto.randomUUID()
        const inviteCode = generateInviteCode()
        const now = Date.now()
        const userName = String(authUser.name || body?.userName || 'Pengguna').trim().slice(0, 32) || 'Pengguna'

        await env.DB.batch([
          env.DB.prepare(
            'INSERT INTO rooms (id, name, invite_code, owner_id, created_at) VALUES (?, ?, ?, ?, ?)'
          ).bind(roomId, roomName, inviteCode, authUser.userId, now),
          env.DB.prepare(
            'INSERT INTO room_members (room_id, user_id, user_name, role, joined_at) VALUES (?, ?, ?, ?, ?)'
          ).bind(roomId, authUser.userId, userName, 'admin', now)
        ])

        return json({
          room: {
            id: roomId,
            name: roomName,
            inviteCode,
            ownerId: authUser.userId,
            role: 'admin',
            createdAt: now,
            memberCount: 1
          }
        }, 201, corsHeaders)
      }

      return json({ error: 'Method not allowed' }, 405, corsHeaders)
    }

    if (url.pathname === '/rooms/join' && request.method === 'POST') {
      let authUser = null
      try {
        authUser = await authenticateRequest(request, env)
      } catch {
        return json({ error: 'Unauthorized' }, 401, corsHeaders)
      }
      if (!authUser?.userId) return json({ error: 'Unauthorized' }, 401, corsHeaders)
      if (!env.DB) return json({ error: 'Database not configured' }, 503, corsHeaders)

      const body = await request.json().catch(() => null)
      const code = String(body?.inviteCode || '').trim().toLowerCase()
      if (!code) return json({ error: 'Kode undangan harus diisi.' }, 400, corsHeaders)

      const room = await env.DB.prepare(
        'SELECT id, name, invite_code AS inviteCode, owner_id AS ownerId, created_at AS createdAt FROM rooms WHERE LOWER(invite_code) = ?'
      ).bind(code).first()
      if (!room) {
        return json({ error: 'Kode undangan ruang tidak ditemukan.' }, 404, corsHeaders)
      }

      const userName = String(authUser.name || body?.userName || 'Pengguna').trim().slice(0, 32) || 'Pengguna'
      const existing = await env.DB.prepare(
        'SELECT role FROM room_members WHERE room_id = ? AND user_id = ?'
      ).bind(room.id, authUser.userId).first()

      let role = existing?.role
      if (!existing) {
        role = 'member'
        await env.DB.prepare(
          'INSERT INTO room_members (room_id, user_id, user_name, role, joined_at) VALUES (?, ?, ?, ?, ?)'
        ).bind(room.id, authUser.userId, userName, role, Date.now()).run()
      } else {
        await env.DB.prepare(
          'UPDATE room_members SET user_name = ? WHERE room_id = ? AND user_id = ?'
        ).bind(userName, room.id, authUser.userId).run()
      }

      const countRow = await env.DB.prepare(
        'SELECT COUNT(*) AS count FROM room_members WHERE room_id = ?'
      ).bind(room.id).first()

      return json({
        room: {
          ...room,
          role,
          memberCount: Number(countRow?.count || 1)
        }
      }, 200, corsHeaders)
    }

    const roomMembersMatch = url.pathname.match(/^\/rooms\/([a-zA-Z0-9_-]{3,64})\/members$/)
    if (roomMembersMatch && request.method === 'GET') {
      let authUser = null
      try {
        authUser = await authenticateRequest(request, env)
      } catch {
        return json({ error: 'Unauthorized' }, 401, corsHeaders)
      }
      if (!authUser?.userId) return json({ error: 'Unauthorized' }, 401, corsHeaders)
      if (!env.DB) return json({ error: 'Database not configured' }, 503, corsHeaders)

      const targetRoomId = roomMembersMatch[1]
      const membership = await env.DB.prepare(
        'SELECT role FROM room_members WHERE room_id = ? AND user_id = ?'
      ).bind(targetRoomId, authUser.userId).first()
      if (!membership) return json({ error: 'Forbidden' }, 403, corsHeaders)

      const { results } = await env.DB.prepare(
        `SELECT user_id AS userId, user_name AS userName, role, joined_at AS joinedAt
         FROM room_members
         WHERE room_id = ?
         ORDER BY CASE WHEN role = 'admin' THEN 0 ELSE 1 END, joined_at ASC`
      ).bind(targetRoomId).all()

      return json({ members: results || [] }, 200, corsHeaders)
    }

    const roomLeaveMatch = url.pathname.match(/^\/rooms\/([a-zA-Z0-9_-]{3,64})\/leave$/)
    if (roomLeaveMatch && request.method === 'POST') {
      let authUser = null
      try {
        authUser = await authenticateRequest(request, env)
      } catch {
        return json({ error: 'Unauthorized' }, 401, corsHeaders)
      }
      if (!authUser?.userId) return json({ error: 'Unauthorized' }, 401, corsHeaders)
      if (!env.DB) return json({ error: 'Database not configured' }, 503, corsHeaders)

      const targetRoomId = roomLeaveMatch[1]
      const membership = await env.DB.prepare(
        'SELECT role FROM room_members WHERE room_id = ? AND user_id = ?'
      ).bind(targetRoomId, authUser.userId).first()
      if (!membership) return json({ error: 'Bukan anggota ruang.' }, 404, corsHeaders)
      if (membership.role === 'admin') {
        return json({ error: 'Admin tidak dapat keluar. Gunakan Hapus Ruang.' }, 400, corsHeaders)
      }

      await env.DB.prepare(
        'DELETE FROM room_members WHERE room_id = ? AND user_id = ?'
      ).bind(targetRoomId, authUser.userId).run()
      return json({ ok: true }, 200, corsHeaders)
    }

    const roomDeleteMatch = url.pathname.match(/^\/rooms\/([a-zA-Z0-9_-]{3,64})$/)
    if (roomDeleteMatch && request.method === 'DELETE') {
      let authUser = null
      try {
        authUser = await authenticateRequest(request, env)
      } catch {
        return json({ error: 'Unauthorized' }, 401, corsHeaders)
      }
      if (!authUser?.userId) return json({ error: 'Unauthorized' }, 401, corsHeaders)
      if (!env.DB) return json({ error: 'Database not configured' }, 503, corsHeaders)

      const targetRoomId = roomDeleteMatch[1]
      const membership = await env.DB.prepare(
        'SELECT role FROM room_members WHERE room_id = ? AND user_id = ?'
      ).bind(targetRoomId, authUser.userId).first()
      if (!membership || membership.role !== 'admin') {
        return json({ error: 'Hanya admin yang dapat menghapus ruang.' }, 403, corsHeaders)
      }

      await env.DB.batch([
        env.DB.prepare('DELETE FROM room_members WHERE room_id = ?').bind(targetRoomId),
        env.DB.prepare('DELETE FROM rooms WHERE id = ?').bind(targetRoomId)
      ])

      const doId = env.SIGNALING.idFromName(`room:${targetRoomId}`)
      await env.SIGNALING.get(doId).fetch(new Request('https://internal/room-deleted', { method: 'POST' }))

      return json({ ok: true, deleted: true }, 200, corsHeaders)
    }

    if (url.pathname === '/reset') {
      if (request.method !== 'POST') {
        return json({ error: 'Method not allowed' }, 405)
      }
      const roomName = resolveRoomObjectName(url.searchParams.get('room')) || 'public'
      const id = env.SIGNALING.idFromName(roomName)
      return env.SIGNALING.get(id).fetch(request)
    }

    if (url.pathname === '/public-rooms' && request.method === 'GET') {
      try {
        await authenticateRequest(request, env)
      } catch {
        return json({ error: 'Unauthorized' }, 401, corsHeaders)
      }
      const pubId = env.SIGNALING.idFromName('public')
      const pubRes = await env.SIGNALING.get(pubId).fetch(new Request('https://internal/public-rooms'))
      const data = await pubRes.json().catch(() => ({ rooms: [{ id: 'public', index: 1, count: 0 }], totalUsers: 0 }))
      return json(data, 200, corsHeaders)
    }

    if (url.pathname === '/ws') {
      if (request.method !== 'GET') {
        return json({ error: 'Method not allowed' }, 405)
      }

      const upgrade = request.headers.get('upgrade')
      if (upgrade?.toLowerCase() !== 'websocket') {
        return json({ error: 'WebSocket upgrade required' }, 426)
      }

      const roomName = resolveRoomObjectName(url.searchParams.get('room'))
      if (!roomName) {
        return json({ error: 'Invalid room code' }, 400)
      }

      let authUser = null
      try {
        authUser = await authenticateRequest(request, env, url.searchParams.get('token'))
      } catch {
        return json({ error: 'Unauthorized' }, 401)
      }

      if (!isPublicRoomObject(roomName) && env.DB && authUser?.userId) {
        const rawRoomId = url.searchParams.get('room')
        const membership = await env.DB.prepare(
          'SELECT role FROM room_members WHERE room_id = ? AND user_id = ?'
        ).bind(rawRoomId, authUser.userId).first()
        if (!membership) {
          return json({ error: 'Anda bukan anggota ruang ini.' }, 403)
        }
        const qsName = String(authUser.name || url.searchParams.get('name') || '').trim().slice(0, 32)
        if (qsName) {
          await env.DB.prepare(
            'UPDATE room_members SET user_name = ? WHERE room_id = ? AND user_id = ?'
          ).bind(qsName, rawRoomId, authUser.userId).run()
        }
      }

      let targetRoom = roomName
      const baseHeaders = new Headers(request.headers)
      if (authUser?.userId) baseHeaders.set('x-verified-user-id', authUser.userId)
      if (authUser?.name) baseHeaders.set('x-verified-user-name', authUser.name)
      baseHeaders.set('x-room-name', targetRoom)

      let doRes = await env.SIGNALING.get(env.SIGNALING.idFromName(targetRoom)).fetch(
        new Request(request.url, { method: request.method, headers: baseHeaders })
      )

      if (doRes.status === 429 && isPublicRoomObject(targetRoom)) {
        const pubRes = await env.SIGNALING.get(env.SIGNALING.idFromName('public')).fetch(
          new Request('https://internal/public-rooms')
        )
        const pubData = await pubRes.json().catch(() => null)
        const counts = Object.fromEntries((pubData?.rooms || []).map(r => [r.id, r.count]))
        counts[targetRoom] = MAX_PUBLIC_ROOM_USERS

        for (let attempt = 0; attempt < MAX_PUBLIC_SHARDS; attempt += 1) {
          const fallbackRoom = pickAvailablePublicRoom(counts)
          if (!fallbackRoom || fallbackRoom === targetRoom) break
          targetRoom = fallbackRoom
          const retryHeaders = new Headers(baseHeaders)
          retryHeaders.set('x-room-name', targetRoom)
          doRes = await env.SIGNALING.get(env.SIGNALING.idFromName(targetRoom)).fetch(
            new Request(request.url, { method: request.method, headers: retryHeaders })
          )
          if (doRes.status !== 429) break
          counts[targetRoom] = MAX_PUBLIC_ROOM_USERS
        }
      }

      return doRes
    }

    return json({ error: 'Not found' }, 404)
  }
}

export class SignalingRoom {
  constructor(state, env) {
    this.state = state
    this.env = env
    this.roomName = null
    this.users = new Map()
    this.sockets = new Map()
    this.publicShardCounts = new Map()
    this.cachedPublicRooms = null
  }

  getPublicRoomsSummary() {
    if (this.roomName === 'public') {
      const counts = new Map(this.publicShardCounts)
      counts.set('public', this.users.size)
      return computePublicRoomsSummary(counts)
    }
    if (Array.isArray(this.cachedPublicRooms)) {
      let totalUsers = 0
      const rooms = this.cachedPublicRooms.map((item) => {
        const count = item.id === this.roomName ? this.users.size : item.count
        totalUsers += count
        return { ...item, count }
      })
      return { rooms, totalUsers }
    }
    return null
  }

  broadcastPublicRooms(summary = this.getPublicRoomsSummary()) {
    if (!summary?.rooms) return
    const payload = { type: 'public-rooms', rooms: summary.rooms, totalUsers: summary.totalUsers }
    for (const user of this.users.values()) this.send(user, payload)
  }

  async reportShardCount() {
    if (!isPublicRoomObject(this.roomName) || this.roomName === 'public' || !this.env?.SIGNALING) return
    try {
      const pubId = this.env.SIGNALING.idFromName('public')
      const res = await this.env.SIGNALING.get(pubId).fetch(new Request('https://internal/internal/shard-count', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ room: this.roomName, count: this.users.size })
      }))
      const data = await res.json().catch(() => null)
      if (Array.isArray(data?.rooms)) {
        this.cachedPublicRooms = data.rooms
        this.broadcastPublicRooms({ rooms: data.rooms, totalUsers: data.totalUsers ?? 0 })
      }
    } catch {
      // Ignore transient DO-to-DO reporting error; next join/leave retries.
    }
  }

  scheduleShardReport() {
    if (!isPublicRoomObject(this.roomName) || this.roomName === 'public' || !this.env?.SIGNALING) return
    const task = this.reportShardCount()
    if (this.state && typeof this.state.waitUntil === 'function') {
      this.state.waitUntil(task)
    }
  }

  closeAllSockets(payload, closeCode, closeReason) {
    for (const [, user] of this.sockets) {
      try {
        if (user.socket.readyState === WebSocket.OPEN) {
          user.socket.send(JSON.stringify(payload))
          user.socket.close(closeCode, closeReason)
        } else if (user.socket.readyState === WebSocket.CONNECTING) {
          user.socket.close(closeCode, closeReason)
        }
      } catch {
        // socket already closed; ignore safely
      }
    }
    this.users = new Map()
    this.sockets = new Map()
    this.broadcastUsers()
  }

  async fetch(request) {
    const url = new URL(request.url)

    const headerRoom = resolveRoomObjectName(request.headers.get('x-room-name'))
    const queryRoom = url.searchParams.has('room') ? resolveRoomObjectName(url.searchParams.get('room')) : null
    if (headerRoom || queryRoom) {
      this.roomName = headerRoom || queryRoom
    }

    if (url.pathname === '/public-rooms') {
      if (!this.roomName) this.roomName = 'public'
      return json(this.getPublicRoomsSummary() || computePublicRoomsSummary({ public: this.users.size }))
    }

    if (url.pathname === '/internal/shard-count') {
      if (request.method !== 'POST') {
        return json({ error: 'Method not allowed' }, 405)
      }
      if (!this.roomName) this.roomName = 'public'
      const body = await request.json().catch(() => null)
      const shard = resolveRoomObjectName(body?.room)
      if (shard && shard !== 'public' && isPublicRoomObject(shard)) {
        const count = Math.max(0, Number(body?.count) || 0)
        if (count > 0) this.publicShardCounts.set(shard, count)
        else this.publicShardCounts.delete(shard)
      }
      const summary = this.getPublicRoomsSummary()
      this.broadcastPublicRooms(summary)
      return json({ ok: true, ...summary })
    }

    if (url.pathname === '/reset') {
      if (request.method !== 'POST') {
        return json({ error: 'Method not allowed' }, 405)
      }
      this.closeAllSockets({ type: 'force_logout', reason: 'admin_reset' }, 4001, 'Force logout by admin reset')
      return json({ ok: true, reset: true })
    }

    if (url.pathname === '/room-deleted') {
      if (request.method !== 'POST') {
        return json({ error: 'Method not allowed' }, 405)
      }
      this.closeAllSockets({ type: 'room_deleted' }, 4003, 'Room deleted by admin')
      return json({ ok: true, deleted: true })
    }

    const upgrade = request.headers.get('upgrade')
    if (upgrade?.toLowerCase() !== 'websocket') {
      return new Response('WebSocket upgrade required', { status: 426 })
    }

    const reqRoom = this.roomName || resolveRoomObjectName(url.searchParams.get('room'))
    if (reqRoom && !this.roomName) this.roomName = reqRoom
    if (isPublicRoomObject(reqRoom) && this.sockets.size >= MAX_PUBLIC_ROOM_USERS) {
      return json({ error: 'Ruang publik sedang penuh (maks. 100 pengguna).' }, 429)
    }

    const pair = new WebSocketPair()
    const client = pair[0]
    const server = pair[1]

    server.accept()

    const verifiedUserId = request.headers.get('x-verified-user-id')
    const verifiedUserName = request.headers.get('x-verified-user-name')
    const user = {
      socket: server,
      id: crypto.randomUUID(),
      name: null,
      clientId: null,
      visible: true,
      verifiedUserId: verifiedUserId || null,
      verifiedUserName: verifiedUserName || null
    }
    this.sockets.set(server, user)
    console.log('[DO-WS] Socket registered');

    server.addEventListener('message', (event) => this.handleMessage(user, event.data))
    server.addEventListener('close', () => {
      console.log('[DO-WS] Socket closed');
      this.disconnect(user);
    })
    server.addEventListener('error', () => {
      console.log('[DO-WS] Socket error');
      this.disconnect(user);
    })

    return new Response(null, { status: 101, webSocket: client })
  }

  handleMessage(user, raw) {
    if (typeof raw !== 'string') {
      this.sendError(user, 'Binary messages are not supported')
      return
    }

    if (raw.length > 1024 * 1024) {
      this.sendError(user, 'Message too large')
      return
    }

    let message
    try {
      message = JSON.parse(raw)
    } catch {
      this.sendError(user, 'Invalid JSON')
      return
    }

    if (!message || typeof message.type !== 'string') {
      this.sendError(user, 'Message type is required')
      return
    }

    if (message.type === 'register') {
      this.register(user, message.name, message.clientId, message.visible)
      return
    }

    if (message.type === 'set-visibility') {
      if (!user.name) return
      user.visible = message.visible !== false
      this.broadcastUsers()
      return
    }

    if (message.type === 'ping') {
      this.send(user, { type: 'pong', timestamp: Date.now() })
      return
    }

    if (message.type === 'rename') {
      this.rename(user, message.name)
      return
    }

    if (message.type === 'offer' || message.type === 'answer' || message.type === 'ice-candidate') {
      this.forwardSignal(user, message)
      return
    }

    if (message.type === 'file-offer' || message.type === 'file-accept' || message.type === 'file-chunk' || message.type === 'file-complete' || message.type === 'file-error') {
      this.forwardFileMessage(user, message)
      return
    }

    if (message.type === 'chat') {
      this.forwardChat(user, message)
      return
    }

    if (message.type === 'chat-delete') {
      this.forwardChatDelete(user, message)
      return
    }

    if (message.type === 'typing') {
      if (typeof message.to !== 'string' || typeof message.isTyping !== 'boolean') {
        this.sendError(user, 'Invalid typing payload')
        return
      }
      const recipient = this.users.get(message.to)
      if (recipient) {
        this.send(recipient, {
          type: 'typing',
          from: user.id,
          fromName: user.name,
          isTyping: message.isTyping
        })
      }
      return
    }

    this.sendError(user, 'Unknown message type')
  }

  register(user, name, clientId = null, visible = true) {
    if (typeof name !== 'string') {
      this.sendError(user, 'Username is required')
      return
    }

    const cleanName = name.trim().replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 32)
    if (!cleanName) {
      this.sendError(user, 'Username cannot be empty')
      return
    }

    const cleanClientId = typeof clientId === 'string'
      ? clientId.trim().replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 64)
      : ''

    if (user.name) this.users.delete(user.id)
    user.name = cleanName
    user.clientId = user.verifiedUserId || cleanClientId || null
    user.visible = visible !== false
    this.users.set(user.id, user)
    const summary = isPublicRoomObject(this.roomName) ? this.getPublicRoomsSummary() : null
    this.send(user, {
      type: 'registered',
      id: user.id,
      ...(this.roomName ? { room: this.roomName } : {}),
      clientId: user.clientId,
      capabilities: ['chat-id', 'chat-delete', 'ping', 'visibility'],
      ...(summary?.rooms ? { publicRooms: summary.rooms } : {})
    })
    this.broadcastUsers(summary)
    this.scheduleShardReport()
  }

  forwardSignal(user, message) {
    if (!user.name) {
      this.sendError(user, 'Register before sending signals')
      return
    }

    if (typeof message.target !== 'string' || !message.target) {
      this.sendError(user, 'Target is required')
      return
    }

    if (!message.data || typeof message.data !== 'object' || Array.isArray(message.data)) {
      this.sendError(user, 'Invalid signal payload')
      return
    }

    const target = this.users.get(message.target)
    if (!target) {
      this.sendError(user, 'Target user not found')
      return
    }

    this.send(target, { type: message.type, from: user.id, data: message.data })
  }

  forwardFileMessage(user, message) {
    if (!user.name) {
      this.sendError(user, 'Register before file transfer')
      return
    }

    if (typeof message.target !== 'string' || !message.target) {
      this.sendError(user, 'Target is required')
      return
    }

    if (typeof message.sessionId !== 'string' || !message.sessionId) {
      this.sendError(user, 'Session ID is required')
      return
    }

    const target = this.users.get(message.target)
    if (!target) {
      this.sendError(user, 'Target user not found')
      return
    }

    const forward = {
      type: message.type,
      from: user.id,
      sessionId: message.sessionId
    }
    if (typeof message.fileName === 'string') forward.fileName = message.fileName.slice(0, 255)
    if (typeof message.mime === 'string') forward.mime = message.mime.slice(0, 255)
    if (typeof message.fileSize === 'number') forward.fileSize = message.fileSize
    if (typeof message.checksum === 'string') forward.checksum = message.checksum.slice(0, 128)
    if (typeof message.chunk === 'string') forward.chunk = message.chunk
    if (typeof message.error === 'string') forward.error = message.error.slice(0, 500)

    this.send(target, forward)
  }

  broadcastUsers(summary = isPublicRoomObject(this.roomName) ? this.getPublicRoomsSummary() : null) {
    const users = [...this.users.values()]
      .filter(u => u.visible !== false)
      .map(({ id, name, clientId }) => (
        clientId ? { id, name, clientId } : { id, name }
      ))
    const payload = summary?.rooms ? { type: 'users', users, publicRooms: summary.rooms } : { type: 'users', users }
    for (const user of this.users.values()) this.send(user, payload)
  }

  disconnect(user) {
    if (!this.sockets.has(user.socket)) return
    this.sockets.delete(user.socket)
    if (user.name) {
      this.users.delete(user.id)
      this.broadcastUsers()
      this.scheduleShardReport()
    }
  }

  send(user, message) {
    try {
      user.socket.send(JSON.stringify(message))
    } catch {
      this.disconnect(user)
    }
  }

  sendError(user, message) {
    this.send(user, { type: 'error', message })
  }

  rename(user, name) {
    if (!user.name) {
      this.sendError(user, 'Register before renaming')
      return
    }

    const cleanName = name.trim().replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 30)
    if (!cleanName) {
      this.sendError(user, 'Username cannot be empty')
      return
    }

    user.name = cleanName
    this.send(user, { type: 'renamed', name: cleanName })
    this.broadcastUsers()
  }

  forwardChat(user, message) {
    if (!user.name) {
      this.sendError(user, 'Register before sending chat')
      return
    }

    if (typeof message.to !== 'string' || !message.to) {
      return
    }

    if (typeof message.message !== 'string' || !message.message.trim()) {
      return
    }

    const cleanMessage = message.message.trim().slice(0, 2000)
    const cleanId = typeof message.id === 'string'
      ? message.id.trim().replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 64)
      : ''
    const recipient = this.users.get(message.to)
    if (!recipient) {
      return
    }

    this.send(recipient, {
      type: 'chat',
      id: cleanId || crypto.randomUUID(),
      from: user.id,
      ...(user.clientId ? { fromClientId: user.clientId } : {}),
      fromName: user.name,
      message: cleanMessage,
      timestamp: Date.now()
    })
  }

  forwardChatDelete(user, message) {
    if (!user.name) {
      this.sendError(user, 'Register before deleting chat')
      return
    }

    if (typeof message.to !== 'string' || !message.to) {
      return
    }

    const cleanMessageId = typeof message.messageId === 'string'
      ? message.messageId.trim().replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 64)
      : ''
    if (!cleanMessageId) {
      return
    }

    const recipient = this.users.get(message.to)
    if (!recipient) {
      return
    }

    this.send(recipient, {
      type: 'chat-delete',
      from: user.id,
      ...(user.clientId ? { fromClientId: user.clientId } : {}),
      fromName: user.name,
      messageId: cleanMessageId,
      timestamp: Date.now()
    })
  }
}
