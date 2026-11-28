// file-complete in the reverse direction is the relay receipt. Existing Workers
// already forward this envelope, so the two deployments can roll out separately.
const DIRECT_CONNECT_TIMEOUT = 5000
const RELAY_CANDIDATE_DELAY = 600
const RELAY_CONNECT_TIMEOUT = 15000
const IDLE_TIMEOUT = 180000
const DIRECT_COOLDOWN = 60000
const READ_BLOCK_SIZE = 4 * 1024 * 1024
const DIRECT_HIGH_WATER = 4 * 1024 * 1024
const DIRECT_LOW_WATER = 1024 * 1024
const RELAY_HIGH_WATER = 2 * 1024 * 1024
const RELAY_LOW_WATER = 512 * 1024
const RELAY_CHUNK_SIZE = 262144
const PROGRESS_BYTE_STEP = 262144
const PROGRESS_TIME_STEP = 80
const UNCONFIRMED = 'Penerima belum mengonfirmasi penyimpanan. Periksa perangkat penerima sebelum mengirim ulang.'
const sessionKey = (from, id) => JSON.stringify([from, id])

function encode(bytes) {
  if (typeof bytes.toBase64 === 'function') return bytes.toBase64()
  let text = ''
  for (let i = 0; i < bytes.length; i += 32768) {
    text += String.fromCharCode(...bytes.subarray(i, i + 32768))
  }
  return btoa(text)
}

function decode(base64) {
  if (typeof Uint8Array.fromBase64 === 'function') return Uint8Array.fromBase64(base64)
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

async function detectIceRoute(peer) {
  const pc = peer?._pc
  if (typeof pc?.getStats !== 'function') return null
  try {
    const stats = await pc.getStats()
    let selected = null
    stats.forEach(report => {
      if (report.type === 'transport' && report.selectedCandidatePairId) {
        selected = stats.get(report.selectedCandidatePairId) || selected
      } else if (!selected && report.type === 'candidate-pair' && (report.selected || report.nominated)) {
        selected = report
      }
    })
    if (!selected) return null
    const localType = stats.get(selected.localCandidateId)?.candidateType
    const remoteType = stats.get(selected.remoteCandidateId)?.candidateType
    if (localType === 'relay' || remoteType === 'relay') return 'turn'
    if (localType === 'host' && remoteType === 'host') return 'lan'
    return 'p2p'
  } catch { return null }
}

function writeSocket(socket, message) {
  if (socket?.readyState !== 1) throw new Error('Koneksi ke server terputus.')
  socket.send(JSON.stringify(message))
}

function bestEffort(send) {
  try { send() } catch { /* The transport may already be closed. */ }
}

class Session {
  constructor(onFinish) {
    this.onFinish = onFinish
    this.closed = false
    this.done = new Promise((resolve, reject) => {
      this.resolve = resolve
      this.reject = reject
    })
    // Inbound sessions report their failures directly through the UI.
    this.done.catch(() => {})
  }

  watch(ms, message) {
    clearTimeout(this.timer)
    if (!this.closed) this.timer = setTimeout(() => this.finish(new Error(message)), ms)
  }

  finish(error) {
    if (this.closed) return
    this.closed = true
    clearTimeout(this.timer)
    this.cleanup?.()
    this.cleanup = null
    this.wake?.()
    this.wake = null
    this.onFinish(error)
    if (error) this.reject(error)
    else this.resolve()
  }
}

export class FileTransfers {
  constructor({ getSocket, createPeer, save, progress, received, receiveError, nameOf }) {
    Object.assign(this, { getSocket, createPeer, save, progress, received, receiveError, nameOf })
    this.direct = new Map()
    this.relay = new Map()
    this.outgoing = new Map()
    this.earlyIce = new Map()
    this.directCooldown = new Map()
  }

  session(map, key) {
    const s = new Session(error => {
      if (map.get(key) === s) map.delete(key)
      if (s.peer) bestEffort(() => s.peer.destroy())
      if (s.inbound && s.meta) {
        this.progress(s, null)
        if (error && !s.silent) this.receiveError(error.message)
      }
      s.chunks = []
    })
    map.set(key, s)
    return s
  }

  bindPeer(s, from, id, initiator) {
    const peer = this.createPeer(initiator)
    s.peer = peer
    // simple-peer-light destroys the whole peer if a single addIceCandidate call rejects.
    if (peer._pc?.addIceCandidate) {
      const addIce = peer._pc.addIceCandidate.bind(peer._pc)
      peer._pc.addIceCandidate = candidate => addIce(candidate).catch(() => {})
    }
    const relayQueue = []
    let relayTimer = null
    let relayUnlocked = false
    const clearRelayDelay = () => {
      clearTimeout(relayTimer)
      relayTimer = null
      relayQueue.length = 0
    }
    s.cleanup = clearRelayDelay
    const sendSignal = data => {
      if (s.closed) return
      try {
        writeSocket(this.getSocket(), {
          type: data.type === 'candidate' ? 'ice-candidate' : data.type,
          target: from, data: { ...data, transferId: id }
        })
      } catch (err) { s.finish(err) }
    }
    peer.on('connect', () => {
      s.connected = true
      clearRelayDelay()
      this.directCooldown.delete(from)
    })
    peer.on('error', err => s.finish(err))
    peer.on('close', () => s.finish(new Error(s.ended ? UNCONFIRMED : 'Koneksi langsung terputus.')))
    peer.on('signal', data => {
      if (s.closed) return
      const isRelay = data.type === 'candidate' && /\btyp\s+relay\b/i.test(data.candidate?.candidate || '')
      if (isRelay && !relayUnlocked) {
        if (s.connected) return
        relayQueue.push(data)
        if (!relayTimer) {
          relayTimer = setTimeout(() => {
            relayTimer = null
            relayUnlocked = true
            if (s.closed || s.connected) { relayQueue.length = 0; return }
            while (relayQueue.length) sendSignal(relayQueue.shift())
          }, RELAY_CANDIDATE_DELAY)
        }
        return
      }
      sendSignal(data)
    })
    return peer
  }

  beginReceive(s, name, size, mime) {
    if (s.meta || typeof name !== 'string' || !Number.isSafeInteger(size) || size < 0) {
      throw new Error('Informasi berkas tidak valid.')
    }
    s.meta = { name, size, type: mime || 'application/octet-stream', sender: this.nameOf(s.from) }
    s.chunks = []
    s.bytes = 0
    s.started = Date.now()
    s.lastUpdate = 0
    s.lastUpdateTime = 0
    s.lastWatch = 0
    s.lastWatchTime = 0
    this.receiveProgress(s)
  }

  receiveProgress(s, force = false) {
    const now = Date.now()
    if (s.bytes === 0 || s.bytes === s.meta.size || now - s.lastWatchTime >= 1000 || s.bytes - s.lastWatch >= PROGRESS_BYTE_STEP) {
      s.lastWatch = s.bytes
      s.lastWatchTime = now
      s.watch(IDLE_TIMEOUT, 'Penerimaan terhenti karena tidak ada kemajuan.')
    }
    if (!force && s.bytes && s.bytes !== s.meta.size &&
        (now - s.lastUpdateTime < PROGRESS_TIME_STEP || s.bytes - s.lastUpdate < PROGRESS_BYTE_STEP) &&
        now - s.lastUpdateTime < 250) return
    s.lastUpdate = s.bytes
    s.lastUpdateTime = now
    this.progress(s, {
      name: s.meta.name, size: s.meta.size, received: s.bytes,
      speed: 1000 * s.bytes / Math.max(1, now - s.started),
      connected: !!s.peer, fallback: !s.peer, routeType: s.routeType || null
    })
  }

  append(s, bytes) {
    if (!s.meta || s.saving || !Number.isSafeInteger(bytes?.byteLength) ||
        s.bytes + bytes.byteLength > s.meta.size) throw new Error('Ukuran berkas tidak sesuai.')
    s.chunks.push(bytes)
    s.bytes += bytes.byteLength
    this.receiveProgress(s)
  }

  rejectReceive(s, err) {
    bestEffort(() => s.reply('file-error', err.message))
    s.finish(err)
  }

  async completeReceive(s) {
    if (s.saving || s.closed) return
    s.saving = true
    try {
      if (!s.meta || s.meta.size !== s.bytes) throw new Error('Berkas yang diterima tidak lengkap.')
      const blob = new Blob(s.chunks, { type: s.meta.type })
      s.chunks = []
      const record = await this.save({ ...s.meta, blob })
      s.silent = true
      if (!s.closed) bestEffort(() => s.reply(s.peer ? 'file-ack' : 'file-complete'))
      this.received(record, s.from)
      if (s.peer) {
        // The sender closes after reading the receipt. Only expire this peer.
        this.progress(s, null)
        s.meta = null
        if (!s.closed) s.watch(15000, 'Sesi penerimaan selesai.')
      } else s.finish()
    } catch (err) {
      this.rejectReceive(s, new Error('Gagal menyimpan berkas: ' + err.message))
    }
  }

  handleSignal({ type, from, data }) {
    const id = data?.transferId
    const key = sessionKey(from, id || 'legacy')
    let s = this.direct.get(key)
    if (!id && !s && type !== 'offer') {
      s = [...this.direct.values()].find(item => !item.inbound && item.from === from)
    }
    try {
      if (type === 'offer') {
        if (s) s.finish(new Error('Sesi koneksi diperbarui.'))
        s = this.session(this.direct, key)
        s.inbound = true
        s.from = from
        const peer = this.bindPeer(s, from, id, false)
        s.reply = (type, error) => peer.send(JSON.stringify({ type, error }))
        peer.on('connect', () => {
          void detectIceRoute(peer).then(routeType => {
            if (!routeType || s.closed) return
            s.routeType = routeType
            if (s.meta) this.receiveProgress(s, true)
          })
        })
        peer.on('data', value => {
          if (s.closed || s.saving) return
          try {
            if (typeof value !== 'string') this.append(s, value)
            else {
              const msg = JSON.parse(value)
              if (msg.type === 'file-meta') this.beginReceive(s, msg.name, msg.size, msg.mime)
              if (msg.type === 'file-end') void this.completeReceive(s)
            }
          } catch (err) { this.rejectReceive(s, err) }
        })
        s.watch(DIRECT_CONNECT_TIMEOUT + 2000, 'Koneksi langsung kedaluwarsa.')
      }
      if (s) {
        s.peer.signal(data)
        const queued = this.earlyIce.get(key)
        if (queued) {
          clearTimeout(queued.timer)
          this.earlyIce.delete(key)
          for (const candidate of queued.items) s.peer.signal(candidate)
        }
      } else if (type === 'ice-candidate') {
        let queued = this.earlyIce.get(key)
        if (!queued) {
          queued = { items: [], timer: setTimeout(() => this.earlyIce.delete(key), DIRECT_CONNECT_TIMEOUT + 2000) }
          this.earlyIce.set(key, queued)
        }
        queued.items.push(data)
      }
    } catch (err) { s?.finish(err) }
  }

  handleRelay(msg) {
    const { from, sessionId: id, type } = msg
    const key = sessionKey(from, id)
    let s = this.relay.get(key)
    if (type === 'file-offer') {
      if (s) return
      s = this.session(this.relay, key)
      s.inbound = true
      s.from = from
      const socket = this.getSocket()
      s.reply = (type, error) => writeSocket(socket, { type, error, target: from, sessionId: id })
      try {
        this.beginReceive(s, msg.fileName, msg.fileSize, msg.mime)
        s.reply('file-accept')
      } catch (err) { this.rejectReceive(s, err) }
      return
    }
    if (!s) return
    if (type === 'file-error') {
      s.finish(new Error(msg.error || 'Transfer dibatalkan.'))
    } else if (s.inbound) {
      try {
        if (type === 'file-chunk') this.append(s, decode(msg.chunk))
        if (type === 'file-complete') void this.completeReceive(s)
      } catch (err) { this.rejectReceive(s, err) }
    } else if (type === 'file-accept') {
      s.start()
    } else if (type === 'file-complete' && s.ended) {
      s.finish()
    }
  }

  async stream(s, file, chunkSize, highWater, lowWater, channel, buffered, write, end, update) {
    if (s.started || s.closed) return
    s.started = Date.now()
    let offset = 0
    let lastUpdate = 0
    let lastUpdateTime = s.started
    let lastWatch = 0
    let lastWatchTime = s.started
    const blockSize = Math.max(chunkSize, READ_BLOCK_SIZE)
    if (typeof channel?.bufferedAmountLowThreshold === 'number') {
      channel.bufferedAmountLowThreshold = lowWater
    }
    const activity = (force = false) => {
      const now = Date.now()
      if (!force && now - lastWatchTime < 1000 && offset - lastWatch < PROGRESS_BYTE_STEP) return
      lastWatch = offset
      lastWatchTime = now
      s.watch(IDLE_TIMEOUT, 'Pengiriman terhenti karena tidak ada kemajuan.')
    }
    const waitDrain = () => new Promise(resolve => {
      if (s.closed) return resolve()
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        channel?.removeEventListener?.('bufferedamountlow', finish)
        if (s.wake === finish) s.wake = null
        resolve()
      }
      s.wake = finish
      channel?.addEventListener?.('bufferedamountlow', finish, { once: true })
      const timer = setTimeout(finish, channel ? 50 : 15)
    })
    try {
      activity(true)
      update({ status: 'sending', sent: 0, speed: 0, connected: !!s.peer, fallback: !s.peer })
      while (offset < file.size && !s.closed) {
        const block = new Uint8Array(await file.slice(offset, offset + blockSize).arrayBuffer())
        if (s.closed || !block.byteLength) break
        for (let pos = 0; pos < block.byteLength && !s.closed; pos += chunkSize) {
          let previous = buffered()
          if (previous > highWater) {
            while (!s.closed && previous > lowWater) {
              await waitDrain()
              if (s.closed) return
              const current = buffered()
              if (current < previous) activity()
              previous = current
            }
          }
          if (s.closed) return
          const piece = block.subarray(pos, Math.min(pos + chunkSize, block.byteLength))
          write(piece)
          offset += piece.byteLength
          activity()
          const now = Date.now()
          if (offset === file.size ||
              (offset - lastUpdate >= PROGRESS_BYTE_STEP && now - lastUpdateTime >= PROGRESS_TIME_STEP) ||
              now - lastUpdateTime >= 250) {
            lastUpdate = offset
            lastUpdateTime = now
            update({ sent: offset, speed: 1000 * offset / Math.max(1, now - s.started) })
          }
        }
      }
      if (s.closed) return
      // Both transports are ordered. The end marker follows the final chunk.
      s.ended = true
      update({ status: 'confirming' })
      s.watch(IDLE_TIMEOUT, UNCONFIRMED)
      end()
    } catch (err) { s.finish(err) }
  }

  async send(id, file, recipient, update) {
    const key = sessionKey(recipient, id)
    const failedAt = this.directCooldown.get(recipient)
    const skipDirect = failedAt !== undefined && (Date.now() - failedAt) < DIRECT_COOLDOWN
    try {
      update({ status: 'connecting' })
      if (!skipDirect) {
        const s = this.session(this.direct, key)
        s.from = recipient
        this.outgoing.set(id, s)
        try {
          const peer = this.bindPeer(s, recipient, id, true)
          peer.on('data', value => {
            if (typeof value !== 'string' || s.closed) return
            let msg
            try { msg = JSON.parse(value) } catch { return }
            if (msg?.type === 'file-ack' && s.ended) s.finish()
            if (msg?.type === 'file-error') {
              s.remoteError = true
              s.finish(new Error(msg.error || 'Penerima gagal menyimpan berkas.'))
            }
          })
          peer.on('connect', () => {
            if (s.closed) return
            try {
              void detectIceRoute(peer).then(routeType => {
                if (routeType && !s.closed) update({ routeType })
              })
              peer.send(JSON.stringify({ type: 'file-meta', name: file.name, size: file.size, mime: file.type }))
              const max = peer._pc?.sctp?.maxMessageSize
              const size = max > 0 ? Math.min(262144, max) : 65536
              void this.stream(s, file, size, DIRECT_HIGH_WATER, DIRECT_LOW_WATER, peer._channel, () => peer.bufferSize,
                chunk => peer.send(chunk), () => peer.send(JSON.stringify({ type: 'file-end' })), update)
            } catch (err) { s.finish(err) }
          })
          s.watch(DIRECT_CONNECT_TIMEOUT, 'Koneksi langsung tidak tersedia.')
          await s.done
          return 'langsung'
        } catch (err) {
          const preConnectFailure = !s.started
          s.finish(err)
          // After file-end the receiver may already have committed the file.
          if (s.cancelled || s.remoteError || s.ended) throw err
          if (preConnectFailure) this.directCooldown.set(recipient, Date.now())
        }
      }

      const relay = this.session(this.relay, key)
      this.outgoing.set(id, relay)
      const socket = this.getSocket()
      const send = (type, payload) => writeSocket(socket, { type, target: recipient, sessionId: id, ...payload })
      try {
        update({ status: 'connecting', fallback: true, connected: false, sent: 0, speed: 0 })
        relay.start = () => this.stream(relay, file, RELAY_CHUNK_SIZE, RELAY_HIGH_WATER, RELAY_LOW_WATER, null, () => socket.bufferedAmount,
          chunk => send('file-chunk', { chunk: encode(chunk) }), () => send('file-complete'), update)
        relay.watch(RELAY_CONNECT_TIMEOUT, 'Penerima tidak menjawab tawaran relay.')
        send('file-offer', { fileName: file.name, fileSize: file.size, mime: file.type })
        await relay.done
        return 'relay'
      } catch (err) {
        bestEffort(() => send('file-error', { error: err.message }))
        relay.finish(err)
        throw err
      }
    } finally { this.outgoing.delete(id) }
  }

  cancel(id) {
    const s = this.outgoing.get(id)
    if (s) {
      s.cancelled = true
      s.finish(new Error('Pengiriman dibatalkan.'))
    }
  }

  socketClosed() {
    this.directCooldown.clear()
    for (const s of this.relay.values()) s.finish(new Error(s.ended ? UNCONFIRMED : 'Koneksi relay terputus.'))
  }

  dispose() {
    for (const id of this.outgoing.keys()) this.cancel(id)
    for (const map of [this.direct, this.relay]) {
      for (const s of map.values()) {
        s.silent = true
        s.finish(new Error('Sesi berakhir.'))
      }
    }
    for (const entry of this.earlyIce.values()) clearTimeout(entry.timer)
    this.earlyIce.clear()
    this.directCooldown.clear()
  }
}
