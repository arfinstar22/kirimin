import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  appendMessageToConversations,
  clearAllConversationMessages,
  clearConversationMessages,
  loadConversations,
  markConversationRead,
  markMessageDeletedInConversations,
  migrateConversationOwner,
  reconcileConversationsWithOnlineUsers,
  removeMessageInConversations,
  resolvePeerKey,
  saveConversations
} from '../src/storage/chatStore.js'
import {
  SignalingRoom,
  computePublicRoomsSummary,
  isPublicRoomObject,
  pickAvailablePublicRoom,
  resolveRoomObjectName,
  verifyClerkToken
} from '../../server/src/index.js'

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, val) => map.set(key, String(val)),
    removeItem: key => map.delete(key)
  }
}

test('chat conversations persist across reload and survive peer socket reconnects', () => {
  const storage = createMemoryStorage()
  let state = {}

  const peerSession1 = { id: 'sock-1', clientId: 'cid-budi', name: 'Budi' }
  state = appendMessageToConversations(state, peerSession1, {
    id: 'm1',
    type: 'text',
    direction: 'sent',
    text: 'Halo Budi',
    timestamp: 1000
  }).conversations

  state = appendMessageToConversations(state, peerSession1, {
    id: 'm2',
    type: 'text',
    direction: 'received',
    text: 'Halo juga',
    timestamp: 2000
  }, { incrementUnread: true }).conversations

  assert.equal(saveConversations('Darfin', state, storage), true)

  const reloaded = loadConversations('Darfin', storage)
  const peerSession2 = { id: 'sock-999', clientId: 'cid-budi', name: 'Budi HP' }
  const { conversations: synced } = reconcileConversationsWithOnlineUsers(reloaded, [peerSession2])
  const peerKey = resolvePeerKey(synced, peerSession2)

  assert.equal(peerKey, 'cid:cid-budi')
  assert.equal(synced[peerKey].messages.length, 2)
  assert.equal(synced[peerKey].unreadCount, 1)
  assert.equal(synced[peerKey].peerName, 'Budi HP')
  assert.equal(synced[peerKey].lastSocketId, 'sock-999')

  const afterRead = markConversationRead(synced, peerKey)
  assert.equal(afterRead[peerKey].unreadCount, 0)
})

test('legacy name-keyed conversation upgrades cleanly when clientId arrives and keeps distinct clientIds isolated', () => {
  let state = {}
  const legacyPeer = { id: 'sock-1', name: 'Budi' }
  state = appendMessageToConversations(state, legacyPeer, {
    id: 'm1',
    type: 'text',
    direction: 'sent',
    text: 'Pesan lama',
    timestamp: 1000
  }).conversations

  assert.ok(state['name:budi'])

  const onlineSameBudi = { id: 'sock-2', clientId: 'cid-budi-1', name: 'Budi' }
  const { conversations: migrated, remappedKeys } = reconcileConversationsWithOnlineUsers(state, [onlineSameBudi])
  assert.equal(remappedKeys['name:budi'], 'cid:cid-budi-1')
  assert.equal(migrated['name:budi'], undefined)
  assert.equal(migrated['cid:cid-budi-1'].messages[0].text, 'Pesan lama')

  const anotherBudi = { id: 'sock-3', clientId: 'cid-budi-2', name: 'Budi' }
  const key2 = resolvePeerKey(migrated, anotherBudi)
  assert.equal(key2, 'cid:cid-budi-2')
})

test('single message delete supports tombstone, ownership guard, local remove, and clear all', () => {
  const peer = { id: 'sock-b', clientId: 'cid-b', name: 'Budi' }
  let state = {}
  state = appendMessageToConversations(state, peer, {
    id: 'sent-1',
    type: 'text',
    direction: 'sent',
    text: 'Rahasia',
    timestamp: 1000
  }).conversations
  state = appendMessageToConversations(state, peer, {
    id: 'recv-1',
    type: 'text',
    direction: 'received',
    text: 'Siap',
    timestamp: 2000
  }).conversations

  const key = 'cid:cid-b'

  // Peer cannot spoof-delete sender's own sent message.
  const spoofAttempt = markMessageDeletedInConversations(state, key, 'sent-1', 'peer', {
    expectedDirection: 'received'
  })
  assert.equal(spoofAttempt.changed, false)

  // Peer deletes their own received message for everyone.
  const peerDeleted = markMessageDeletedInConversations(state, key, 'recv-1', 'peer', {
    expectedDirection: 'received'
  })
  assert.equal(peerDeleted.changed, true)
  assert.equal(peerDeleted.conversations[key].messages[1].deleted, true)
  assert.equal(peerDeleted.conversations[key].messages[1].text, '')
  assert.equal(peerDeleted.conversations[key].messages[1].deletedBy, 'peer')

  // Sender deletes own message as tombstone.
  const senderDeleted = markMessageDeletedInConversations(peerDeleted.conversations, key, 'sent-1', 'me')
  assert.equal(senderDeleted.conversations[key].messages[0].deleted, true)
  assert.equal(senderDeleted.conversations[key].messages[0].deletedBy, 'me')

  // Delete for me removes the message/tombstone row completely.
  const removedOne = removeMessageInConversations(senderDeleted.conversations, key, 'sent-1')
  assert.equal(removedOne[key].messages.length, 1)

  // Clear single conversation & clear all conversations.
  const clearedOne = clearConversationMessages(removedOne, key)
  assert.equal(clearedOne[key], undefined)
  assert.deepEqual(clearAllConversationMessages(), {})
})

test('rename migrates saved chat history to the new owner name', () => {
  const storage = createMemoryStorage()
  const { conversations } = appendMessageToConversations({}, { id: 's1', name: 'Budi' }, {
    id: 'm1',
    type: 'text',
    direction: 'sent',
    text: 'Hai',
    timestamp: 1000
  })
  saveConversations('Darfin', conversations, storage)
  migrateConversationOwner('Darfin', 'Darfin Baru', storage)
  assert.deepEqual(loadConversations('Darfin', storage), {})
  assert.equal(loadConversations('Darfin Baru', storage)['name:budi'].messages[0].text, 'Hai')
})

test('SignalingRoom handles clientId, ping/pong, chat id, and chat-delete forwarding', () => {
  const room = new SignalingRoom({}, {})
  const inbox = { A: [], B: [] }
  const userA = {
    id: 'sock-A',
    name: null,
    clientId: null,
    socket: { send: raw => inbox.A.push(JSON.parse(raw)) }
  }
  const userB = {
    id: 'sock-B',
    name: null,
    clientId: null,
    socket: { send: raw => inbox.B.push(JSON.parse(raw)) }
  }

  room.handleMessage(userA, JSON.stringify({ type: 'register', name: 'Darfin', clientId: 'cid-A' }))
  room.handleMessage(userB, JSON.stringify({ type: 'register', name: 'Budi', clientId: 'cid-B' }))

  const regA = inbox.A.find(m => m.type === 'registered')
  assert.equal(regA.clientId, 'cid-A')
  assert.ok(regA.capabilities.includes('chat-delete'))
  assert.ok(regA.capabilities.includes('ping'))

  const usersForB = inbox.B.filter(m => m.type === 'users').at(-1)
  assert.deepEqual(usersForB.users, [
    { id: 'sock-A', name: 'Darfin', clientId: 'cid-A' },
    { id: 'sock-B', name: 'Budi', clientId: 'cid-B' }
  ])

  room.handleMessage(userA, JSON.stringify({ type: 'ping' }))
  assert.equal(inbox.A.at(-1).type, 'pong')

  room.handleMessage(userA, JSON.stringify({ type: 'chat', id: 'msg-123', to: 'sock-B', message: 'Tes pesan' }))
  const forwardedChat = inbox.B.at(-1)
  assert.equal(forwardedChat.type, 'chat')
  assert.equal(forwardedChat.id, 'msg-123')
  assert.equal(forwardedChat.fromClientId, 'cid-A')
  assert.equal(forwardedChat.message, 'Tes pesan')

  room.handleMessage(userA, JSON.stringify({ type: 'chat-delete', to: 'sock-B', messageId: 'msg-123' }))
  const forwardedDelete = inbox.B.at(-1)
  assert.equal(forwardedDelete.type, 'chat-delete')
  assert.equal(forwardedDelete.from, 'sock-A')
  assert.equal(forwardedDelete.fromClientId, 'cid-A')
  assert.equal(forwardedDelete.messageId, 'msg-123')
})

test('resolveRoomObjectName isolates public shards and valid private room codes', () => {
  assert.equal(resolveRoomObjectName(null), 'public')
  assert.equal(resolveRoomObjectName('public'), 'public')
  assert.equal(resolveRoomObjectName('public:1'), 'public')
  assert.equal(resolveRoomObjectName('public:2'), 'public:2')
  assert.equal(resolveRoomObjectName('public:20'), 'public:20')
  assert.equal(resolveRoomObjectName('public:21'), null)
  assert.equal(isPublicRoomObject('public'), true)
  assert.equal(isPublicRoomObject('public:2'), true)
  assert.equal(isPublicRoomObject('room:tim-desain_1'), false)
  assert.equal(resolveRoomObjectName('tim-desain_1'), 'room:tim-desain_1')
  assert.equal(resolveRoomObjectName('ab'), null)
  assert.equal(resolveRoomObjectName('bad/room?x'), null)
})

test('SignalingRoom set-visibility hides and restores user in users broadcast', () => {
  const room = new SignalingRoom({}, {})
  const inbox = { A: [], B: [] }
  const userA = { id: 'sA', name: null, clientId: null, visible: true, socket: { send: raw => inbox.A.push(JSON.parse(raw)) } }
  const userB = { id: 'sB', name: null, clientId: null, visible: true, socket: { send: raw => inbox.B.push(JSON.parse(raw)) } }

  room.handleMessage(userA, JSON.stringify({ type: 'register', name: 'Darfin', clientId: 'cA', visible: false }))
  room.handleMessage(userB, JSON.stringify({ type: 'register', name: 'Budi', clientId: 'cB', visible: true }))

  assert.deepEqual(inbox.B.filter(m => m.type === 'users').at(-1).users, [
    { id: 'sB', name: 'Budi', clientId: 'cB' }
  ])

  room.handleMessage(userA, JSON.stringify({ type: 'set-visibility', visible: true }))
  assert.equal(inbox.B.filter(m => m.type === 'users').at(-1).users.length, 2)
})

test('verifyClerkToken rejects missing or malformed tokens', async () => {
  await assert.rejects(verifyClerkToken('', 'https://example.clerk.accounts.dev'), /Missing token/)
  await assert.rejects(verifyClerkToken('abc.def', 'https://example.clerk.accounts.dev'), /Malformed JWT/)
})

test('computePublicRoomsSummary scales public shards dynamically by active user load', () => {
  assert.deepEqual(computePublicRoomsSummary({ public: 0 }).rooms.map(r => r.id), ['public'])
  assert.deepEqual(computePublicRoomsSummary({ public: 99 }).rooms.map(r => r.id), ['public'])
  assert.deepEqual(computePublicRoomsSummary({ public: 100 }).rooms.map(r => r.id), ['public', 'public:2'])
  assert.deepEqual(
    computePublicRoomsSummary({ public: 100, 'public:2': 45 }).rooms.map(r => r.id),
    ['public', 'public:2']
  )
  assert.deepEqual(
    computePublicRoomsSummary({ public: 100, 'public:2': 100 }).rooms.map(r => r.id),
    ['public', 'public:2', 'public:3']
  )
  assert.deepEqual(
    computePublicRoomsSummary({ public: 100, 'public:2': 100, 'public:3': 100 }).rooms.map(r => r.id),
    ['public', 'public:2', 'public:3', 'public:4']
  )
  // Keep higher shard visible if users are still connected there even when total drops < 100.
  assert.deepEqual(
    computePublicRoomsSummary({ public: 20, 'public:3': 4 }).rooms.map(r => r.id),
    ['public', 'public:2', 'public:3']
  )

  assert.equal(pickAvailablePublicRoom({ public: 99 }), 'public')
  assert.equal(pickAvailablePublicRoom({ public: 100 }), 'public:2')
  assert.equal(pickAvailablePublicRoom({ public: 100, 'public:2': 100 }), 'public:3')
})
