// file-complete in the reverse direction is the relay receipt. Existing Workers
// already forward this envelope, so the two deployments can roll out separately.
const CONNECT_TIMEOUT = 15000
const IDLE_TIMEOUT = 180000
const UNCONFIRMED = 'Penerima belum mengonfirmasi penyimpanan. Periksa perangkat penerima sebelum mengirim ulang.'
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const sessionKey = (from, id) => JSON.stringify([from, id])

function encode(bytes) {
  let text = ''
  for (let i = 0; i < bytes.length; i += 32768) {
    text += String.fromCharCode(...bytes.subarray(i, i + 32768))
  }
  return btoa(text)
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
    peer.on('error', err => s.finish(err))
    peer.on('close', () => s.finish(new Error(s.ended ? UNCONFIRMED : 'Koneksi langsung terputus.')))
    peer.on('signal', data => {
      if (s.closed) return
      try {
        writeSocket(this.getSocket(), {
          type: data.type === 'candidate' ? 'ice-candidate' : data.type,
          target: from, data: { ...data, transferId: id }
        })
      } catch (err) { s.finish(err) }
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
    this.receiveProgress(s)
  }

  receiveProgress(s) {
    s.watch(IDLE_TIMEOUT, 'Penerimaan terhenti karena tidak ada kemajuan.')
    if (s.bytes && s.bytes !== s.meta.size && s.bytes - s.lastUpdate < 262144) return
    s.lastUpdate = s.bytes
    this.progress(s, {
      name: s.meta.name, size: s.meta.size, received: s.bytes,
      speed: 1000 * s.bytes / Math.max(1, Date.now() - s.started),
      connected: !!s.peer, fallback: !s.peer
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
        s.watch(CONNECT_TIMEOUT, 'Koneksi langsung kedaluwarsa.')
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
          queued = { items: [], timer: setTimeout(() => this.earlyIce.delete(key), CONNECT_TIMEOUT) }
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
        if (type === 'file-chunk') this.append(s, Uint8Array.from(atob(msg.chunk), c => c.charCodeAt(0)))
        if (type === 'file-complete') void this.completeReceive(s)
      } catch (err) { this.rejectReceive(s, err) }
    } else if (type === 'file-accept') {
      s.start()
    } else if (type === 'file-complete' && s.ended) {
      s.finish()
    }
  }

  async stream(s, file, chunkSize, buffered, write, end, update) {
    if (s.started || s.closed) return
    s.started = Date.now()
    let offset = 0
    let lastUpdate = 0
    const activity = () => s.watch(IDLE_TIMEOUT, 'Pengiriman terhenti karena tidak ada kemajuan.')
    try {
      activity()
      update({ status: 'sending', sent: 0, speed: 0, connected: !!s.peer, fallback: !s.peer })
      while (offset < file.size && !s.closed) {
        let previous = buffered()
        while (!s.closed && previous > 1024 * 1024) {
          await delay(20)
          if (s.closed) return
          const current = buffered()
          if (current < previous) activity()
          previous = current
        }
        if (s.closed) return
        const chunk = await file.slice(offset, offset + chunkSize).arrayBuffer()
        if (s.closed) return
        write(chunk)
        offset += chunk.byteLength
        activity()
        if (offset === file.size || offset - lastUpdate >= 262144) {
          lastUpdate = offset
          update({ sent: offset, speed: 1000 * offset / Math.max(1, Date.now() - s.started) })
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
    const s = this.session(this.direct, key)
    s.from = recipient
    this.outgoing.set(id, s)
    try {
      update({ status: 'connecting' })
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
            peer.send(JSON.stringify({ type: 'file-meta', name: file.name, size: file.size, mime: file.type }))
            const max = peer._pc?.sctp?.maxMessageSize
            const size = max > 0 ? Math.min(65536, max) : 16384
            void this.stream(s, file, size, () => peer.bufferSize,
              chunk => peer.send(chunk), () => peer.send(JSON.stringify({ type: 'file-end' })), update)
          } catch (err) { s.finish(err) }
        })
        s.watch(CONNECT_TIMEOUT, 'Koneksi langsung tidak tersedia.')
        await s.done
        return 'langsung'
      } catch (err) {
        s.finish(err)
        // After file-end the receiver may already have committed the file.
        if (s.cancelled || s.remoteError || s.ended) throw err
      }

      const relay = this.session(this.relay, key)
      this.outgoing.set(id, relay)
      const socket = this.getSocket()
      const send = (type, payload) => writeSocket(socket, { type, target: recipient, sessionId: id, ...payload })
      try {
        update({ status: 'connecting', fallback: true, connected: false, sent: 0, speed: 0 })
        relay.start = () => this.stream(relay, file, 65536, () => socket.bufferedAmount,
          chunk => send('file-chunk', { chunk: encode(new Uint8Array(chunk)) }), () => send('file-complete'), update)
        relay.watch(CONNECT_TIMEOUT, 'Penerima tidak menjawab tawaran relay.')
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
  }
}
