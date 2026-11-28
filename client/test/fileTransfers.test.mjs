import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { FileTransfers } from '../src/fileTransfers.js'
import { SignalingRoom } from '../../server/src/index.js'

const recipient = 'B'
const noop = () => {}
const waitTurn = () => new Promise(resolve => setImmediate(resolve))

// Use the real Worker router and both transfer controllers. Only browser I/O
// (RTCDataChannel, WebSocket delivery and IndexedDB) is replaced here.
function pair(t, { relayOnly = false, failAfter, storage, dropReceipt = false } = {}) {
  const room = new SignalingRoom({}, {})
  const peers = new Map()
  const saved = []
  const sessions = new Map()
  const sockets = new Map()
  const reported = []
  const messages = []
  let nextOffer = 0

  function createPeer(initiator) {
    if (relayOnly) throw new Error('WebRTC unavailable')
    const peer = new EventEmitter()
    peer.bufferSize = 0
    peer._pc = { sctp: { maxMessageSize: 4096 } }
    peer.destroy = () => {
      if (peer.destroyed) return
      peer.destroyed = true
      queueMicrotask(() => {
        peer.emit('close')
        peer.remote?.destroy()
      })
    }
    peer.send = data => {
      if (peer.destroyed) throw new Error('closed')
      if (typeof data !== 'string') {
        assert.ok(data.byteLength <= 4096)
        peer.chunks = (peer.chunks || 0) + 1
        if (peer.chunks === failAfter) { peer.destroy(); throw new Error('disconnected') }
      } else if (dropReceipt && JSON.parse(data).type === 'file-ack') return
      // Once accepted, a queued message is delivered in order.
      const remote = peer.remote
      queueMicrotask(() => remote.emit('data', data))
    }
    peer.signal = signal => {
      if (signal.type === 'offer') {
        peer.remote = peers.get(signal.sdp)
        peer.remote.remote = peer
        queueMicrotask(() => peer.emit('signal', { type: 'answer', sdp: signal.sdp }))
      } else if (signal.type === 'answer') {
        queueMicrotask(() => peer.emit('connect'))
      }
    }
    if (initiator) {
      const sdp = String(++nextOffer)
      peers.set(sdp, peer)
      queueMicrotask(() => peer.emit('signal', { type: 'offer', sdp }))
    }
    return peer
  }

  for (const id of ['A', 'B']) {
    const user = { id, name: id, socket: { send(raw) {
      const message = JSON.parse(raw)
      queueMicrotask(() => {
        if (message.type.startsWith('file-')) sessions.get(id).handleRelay(message)
        else sessions.get(id).handleSignal(message)
      })
    } } }
    room.users.set(id, user)
    const socket = { readyState: 1, bufferedAmount: 0, send(raw) {
      const message = JSON.parse(raw)
      messages.push({ from: id, type: message.type })
      if (dropReceipt && message.type === 'file-complete' && id === 'B') return
      room.handleMessage(user, raw)
    } }
    sockets.set(id, socket)
    sessions.set(id, new FileTransfers({
      getSocket: () => socket, createPeer,
      progress: noop, receiveError: msg => reported.push(msg),
      received: row => saved.push(row), nameOf: sender => sender,
      save: storage || (async row => row)
    }))
  }
  t.after(() => { for (const s of sessions.values()) s.dispose() })
  return { a: sessions.get('A'), b: sessions.get('B'), sockets, saved, reported, messages }
}

const sample = (size, name = 'test.bin') => new File([Uint8Array.from({length: size}, (_, i) => i % 251)], name, {type: 'application/x-kirimin-test'})

for (const relayOnly of [false, true]) {
  const route = relayOnly ? 'relay' : 'langsung'
  test(route + ' waits for storage and preserves all bytes and MIME', async t => {
    let allowSave
    const gate = new Promise(resolve => { allowSave = resolve })
    const { a, saved } = pair(t, { relayOnly, storage: async row => { await gate; return row } })
    const file = sample(1024 * 1024 + 3)
    let confirmed = false
    const pending = a.send('id', file, recipient, noop).then(result => { confirmed = true; return result })
    await waitTurn()
    assert.equal(confirmed, false)
    allowSave()
    assert.equal(await pending, route)
    assert.equal(saved.length, 1)
    assert.equal(saved[0].type, file.type)
    assert.deepEqual(await saved[0].blob.arrayBuffer(), await file.arrayBuffer())
  })

  test(route + ' reports storage errors and allows the next file', async t => {
    let fail = true
    const { a, saved } = pair(t, { relayOnly, storage: async row => {
      if (fail) throw new Error('QuotaExceededError')
      return row
    } })
    await assert.rejects(a.send('bad', sample(42), recipient, noop), /QuotaExceededError|konfirmasi/i)
    assert.equal(saved.length, 0)
    fail = false
    assert.equal(await a.send('next', sample(0), recipient, noop), route)
    assert.equal(saved[0].blob.size, 0)
  })
  test(route + ' missing receipt never becomes success', async t => {
    t.mock.timers.enable({apis:['setTimeout']})
    const { a } = pair(t, { relayOnly, dropReceipt: true })
    const states = []
    const pending = a.send('no-receipt', sample(0), recipient, p => states.push(p.status))
    await waitTurn()
    assert.ok(states.includes('confirming'))
    const result = assert.rejects(pending, /konfirmasi|penyimpanan/)
    t.mock.timers.tick(180001)
    await result
  })
}

test('interrupted direct stream restarts over relay without a duplicate', async t => {
  const { a, saved } = pair(t, { failAfter: 2 })
  const file = sample(262160)
  assert.equal(await a.send('recover', file, recipient, noop), 'relay')
  assert.equal(saved.length, 1)
  assert.deepEqual(await saved[0].blob.arrayBuffer(), await file.arrayBuffer())
})

test('simultaneous bidirectional files and the next queued file stay isolated', async t => {
  const { a, b, saved } = pair(t)
  await Promise.all([a.send('first', sample(256), 'B', noop), b.send('reverse', sample(512), 'A', noop)])
  assert.equal(await a.send('second', sample(34567), 'B', noop), 'langsung')
  assert.deepEqual(saved.map(row => row.blob.size).sort((a,b) => a-b), [256,512,34567])
})

test('relay cancellation during backpressure stops sending and releases sessions', async t => {
  const { a, b, sockets, saved } = pair(t, { relayOnly: true })
  sockets.get('A').bufferedAmount = 2 ** 22
  const pending = a.send('cancel', sample(65536), recipient, noop)
  await waitTurn()
  a.cancel('cancel')
  await assert.rejects(pending, /dibatalkan/)
  await waitTurn()
  assert.equal(a.outgoing.size + b.relay.size + saved.length, 0)
})

test('relay lasting over three minutes survives while chunks keep arriving', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  const { b, saved } = pair(t, { relayOnly: true })
  const msg = (type, extra = {}) => b.handleRelay({ type, from: 'A', sessionId: 'slow', ...extra })
  msg('file-offer', { fileName: 'slow.bin', fileSize: 3 })
  for (let i = 0; i < 3; i++) {
    t.mock.timers.tick(100000)
    msg('file-chunk', { chunk: 'YQ==' })
  }
  msg('file-complete')
  await waitTurn()
  assert.equal(await saved[0].blob.text(), 'aaa')
})

test('relay detects an incomplete final file and never confirms it', async t => {
  const { b, saved, reported, messages } = pair(t)
  const base = { from: 'A', sessionId: 'incomplete' }
  b.handleRelay({ ...base, type: 'file-offer', fileName: 'missing.bin', fileSize: 2 })
  b.handleRelay({ ...base, type: 'file-complete' })
  await waitTurn()
  assert.equal(saved.length, 0)
  assert.match(reported[0], /tidak lengkap/)
  assert.deepEqual(messages.filter(m => m.from === 'B').map(m => m.type), ['file-accept', 'file-error'])
})

test('failed direct connect cools down so next file uses relay immediately until socket resets', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 })
  let peerCalls = 0
  const room = new SignalingRoom({}, {})
  const sessions = new Map()
  const saved = []
  for (const id of ['A', 'B']) {
    const user = { id, name: id, socket: { send(raw) {
      const message = JSON.parse(raw)
      queueMicrotask(() => {
        if (message.type.startsWith('file-')) sessions.get(id).handleRelay(message)
        else sessions.get(id).handleSignal(message)
      })
    } } }
    room.users.set(id, user)
    const socket = { readyState: 1, bufferedAmount: 0, send: raw => room.handleMessage(user, raw) }
    sessions.set(id, new FileTransfers({
      getSocket: () => socket,
      createPeer: () => {
        peerCalls++
        const peer = new EventEmitter()
        peer._pc = { sctp: { maxMessageSize: 4096 } }
        peer.destroy = () => { peer.destroyed = true }
        return peer
      },
      progress: noop, receiveError: noop,
      received: row => saved.push(row), nameOf: sender => sender,
      save: async row => row
    }))
  }
  t.after(() => { for (const s of sessions.values()) s.dispose() })
  const a = sessions.get('A')

  const first = a.send('f1', sample(10), recipient, noop)
  await waitTurn()
  t.mock.timers.tick(5001)
  await waitTurn()
  assert.equal(await first, 'relay')
  assert.equal(peerCalls, 1)

  assert.equal(await a.send('f2', sample(10), recipient, noop), 'relay')
  assert.equal(peerCalls, 1)

  a.socketClosed()
  const third = a.send('f3', sample(10), recipient, noop)
  await waitTurn()
  t.mock.timers.tick(5001)
  await waitTurn()
  assert.equal(await third, 'relay')
  assert.equal(peerCalls, 2)
  assert.equal(saved.length, 3)
})

test('multi-block relay transfer (>1MB) preserves exact bytes across 256KB chunks', async t => {
  const { a, saved } = pair(t, { relayOnly: true })
  const file = sample(1024 * 1024 + 300003, 'big.bin')
  assert.equal(await a.send('big-relay', file, recipient, noop), 'relay')
  assert.equal(saved.length, 1)
  assert.deepEqual(await saved[0].blob.arrayBuffer(), await file.arrayBuffer())
})

test('non-fatal addIceCandidate failure does not abort direct connection', async t => {
  const room = new SignalingRoom({}, {})
  const peers = new Map()
  const sessions = new Map()
  const saved = []
  let nextOffer = 0
  for (const id of ['A', 'B']) {
    const user = { id, name: id, socket: { send(raw) {
      const message = JSON.parse(raw)
      queueMicrotask(() => {
        if (message.type.startsWith('file-')) sessions.get(id).handleRelay(message)
        else sessions.get(id).handleSignal(message)
      })
    } } }
    room.users.set(id, user)
    const socket = { readyState: 1, bufferedAmount: 0, send: raw => room.handleMessage(user, raw) }
    sessions.set(id, new FileTransfers({
      getSocket: () => socket,
      createPeer: initiator => {
        const peer = new EventEmitter()
        peer.bufferSize = 0
        peer._pc = {
          sctp: { maxMessageSize: 4096 },
          addIceCandidate: () => Promise.reject(new Error('bad candidate'))
        }
        peer.destroy = () => { peer.destroyed = true }
        peer.send = data => {
          const remote = peer.remote
          queueMicrotask(() => remote.emit('data', data))
        }
        peer.signal = signal => {
          if (signal.candidate) void peer._pc.addIceCandidate(signal.candidate)
          if (signal.type === 'offer') {
            peer.remote = peers.get(signal.sdp)
            peer.remote.remote = peer
            queueMicrotask(() => peer.emit('signal', { type: 'answer', sdp: signal.sdp }))
          } else if (signal.type === 'answer') {
            queueMicrotask(() => peer.emit('connect'))
          }
        }
        if (initiator) {
          const sdp = String(++nextOffer)
          peers.set(sdp, peer)
          queueMicrotask(() => peer.emit('signal', { type: 'offer', sdp }))
        }
        return peer
      },
      progress: noop, receiveError: noop,
      received: row => saved.push(row), nameOf: sender => sender,
      save: async row => row
    }))
  }
  t.after(() => { for (const s of sessions.values()) s.dispose() })
  const a = sessions.get('A')
  a.handleSignal({ type: 'ice-candidate', from: 'B', data: { transferId: 'ice', candidate: { candidate: 'bad' } } })
  assert.equal(await a.send('ice', sample(128), recipient, noop), 'langsung')
  assert.equal(saved.length, 1)
})

test('direct stream uses up to 256KB chunks and wakes via bufferedamountlow hysteresis', async t => {
  const room = new SignalingRoom({}, {})
  const peers = new Map()
  const sessions = new Map()
  const saved = []
  const chunkSizes = []
  let nextOffer = 0
  for (const id of ['A', 'B']) {
    const user = { id, name: id, socket: { send(raw) {
      const message = JSON.parse(raw)
      queueMicrotask(() => {
        if (message.type.startsWith('file-')) sessions.get(id).handleRelay(message)
        else sessions.get(id).handleSignal(message)
      })
    } } }
    room.users.set(id, user)
    const socket = { readyState: 1, bufferedAmount: 0, send: raw => room.handleMessage(user, raw) }
    sessions.set(id, new FileTransfers({
      getSocket: () => socket,
      createPeer: initiator => {
        const peer = new EventEmitter()
        const channel = new EventTarget()
        channel.bufferedAmountLowThreshold = 65536
        peer._channel = channel
        peer.bufferSize = 0
        peer._pc = { sctp: { maxMessageSize: 262144 } }
        peer.destroy = () => { peer.destroyed = true }
        peer.send = data => {
          if (typeof data !== 'string') {
            chunkSizes.push(data.byteLength)
            peer.bufferSize += data.byteLength
            if (peer.bufferSize > 4 * 1024 * 1024) {
              queueMicrotask(() => {
                peer.bufferSize = 1024 * 1024
                channel.dispatchEvent(new Event('bufferedamountlow'))
              })
            }
          }
          const remote = peer.remote
          queueMicrotask(() => remote.emit('data', data))
        }
        peer.signal = signal => {
          if (signal.type === 'offer') {
            peer.remote = peers.get(signal.sdp)
            peer.remote.remote = peer
            queueMicrotask(() => peer.emit('signal', { type: 'answer', sdp: signal.sdp }))
          } else if (signal.type === 'answer') {
            queueMicrotask(() => peer.emit('connect'))
          }
        }
        if (initiator) {
          const sdp = String(++nextOffer)
          peers.set(sdp, peer)
          queueMicrotask(() => peer.emit('signal', { type: 'offer', sdp }))
        }
        return peer
      },
      progress: noop, receiveError: noop,
      received: row => saved.push(row), nameOf: sender => sender,
      save: async row => row
    }))
  }
  t.after(() => { for (const s of sessions.values()) s.dispose() })
  const file = sample(5 * 1024 * 1024 + 123, 'burst.bin')
  assert.equal(await sessions.get('A').send('burst', file, recipient, noop), 'langsung')
  assert.equal(chunkSizes[0], 262144)
  assert.equal(saved.length, 1)
  assert.deepEqual(await saved[0].blob.arrayBuffer(), await file.arrayBuffer())
})

test('bindPeer prioritizes host/srflx and delays relay candidates by 600ms', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const sentSignals = []
  let peerInstance
  const transfers = new FileTransfers({
    getSocket: () => ({ readyState: 1, send: raw => sentSignals.push(JSON.parse(raw)) }),
    createPeer: () => {
      peerInstance = new EventEmitter()
      peerInstance.destroy = () => { peerInstance.destroyed = true }
      return peerInstance
    },
    progress: noop, receiveError: noop, received: noop, nameOf: x => x, save: async x => x
  })
  t.after(() => transfers.dispose())

  const s = transfers.session(transfers.direct, 'k')
  transfers.bindPeer(s, 'B', 't1', true)

  peerInstance.emit('signal', { type: 'candidate', candidate: { candidate: 'candidate:1 1 udp 2122260223 192.168.1.2 5000 typ host' } })
  peerInstance.emit('signal', { type: 'candidate', candidate: { candidate: 'candidate:2 1 udp 1686052607 1.2.3.4 5000 typ srflx' } })
  peerInstance.emit('signal', { type: 'candidate', candidate: { candidate: 'candidate:3 1 udp 41885439 5.6.7.8 5000 typ relay' } })
  assert.equal(sentSignals.length, 2)

  t.mock.timers.tick(599)
  assert.equal(sentSignals.length, 2)

  t.mock.timers.tick(1)
  assert.equal(sentSignals.length, 3)
  assert.match(sentSignals[2].data.candidate.candidate, /typ relay/)

  // Once unlocked, subsequent relay candidates emit immediately.
  peerInstance.emit('signal', { type: 'candidate', candidate: { candidate: 'candidate:4 1 udp 41885439 5.6.7.9 5001 typ relay' } })
  assert.equal(sentSignals.length, 4)

  // If peer connects before 600ms, queued relay candidates are dropped.
  const s2 = transfers.session(transfers.direct, 'k2')
  transfers.bindPeer(s2, 'B', 't2', true)
  const beforeConnect = sentSignals.length
  peerInstance.emit('signal', { type: 'candidate', candidate: { candidate: 'candidate:5 1 udp 41885439 5.6.7.10 5002 typ relay' } })
  peerInstance.emit('connect')
  t.mock.timers.tick(700)
  assert.equal(sentSignals.length, beforeConnect)
})
