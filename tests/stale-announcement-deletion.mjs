import test from 'node:test';
import assert from 'node:assert/strict';
import { DHT } from '../dht.js';
import { ZION } from '../index.js';
import { createDeletionRequest } from '../signaling.js';
import { generateSecretKey, finalizeEvent, getPublicKey } from '../tools.js';

test('own announcement subscription indexes latest 30600 event by d tag', () => {
  let handler;
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: 'a'.repeat(64),
    myAnnouncements: new Map(),
    _ownAnnouncementSub: null,
    _subscriptions: [],
    _retractedStaleAnnouncements: new Set(),
    relay: {
      status: 1,
      subscribe(_filters, handlers) {
        handler = handlers.onevent;
        return { close() {} };
      }
    },
    pool: null,
    relays: []
  });

  dht._subscribeOwnAnnouncements();
  const oldEvent = { kind: 30600, pubkey: 'a'.repeat(64), id: 'z'.repeat(64),
    created_at: 10, tags: [['d', 'topic']], content: '' };
  const newerEvent = { kind: 30600, pubkey: 'a'.repeat(64), id: 'b'.repeat(64),
    created_at: 11, tags: [['d', 'topic']], content: '' };
  const tiedGreaterEvent = { kind: 30600, pubkey: 'a'.repeat(64), id: 'c'.repeat(64),
    created_at: 11, tags: [['d', 'topic']], content: '' };

  handler(oldEvent);
  handler(newerEvent);
  handler(tiedGreaterEvent);
  dht._retractedStaleAnnouncements.add('topic');
  handler(oldEvent);
  assert.equal(dht.myAnnouncements.get('topic').eventId, 'c'.repeat(64));
  assert.equal(dht.myAnnouncements.get('topic').createdAt, 11);
  assert.equal(dht._retractedStaleAnnouncements.has('topic'), true);
});

test('own announcement subscription ignores malformed d tags', () => {
  let handler;
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: 'a'.repeat(64),
    myAnnouncements: new Map(),
    _ownAnnouncementSub: null,
    _subscriptions: [],
    _retractedStaleAnnouncements: new Set(),
    relay: {
      status: 1,
      subscribe(_filters, handlers) {
        handler = handlers.onevent;
        return { close() {} };
      }
    },
    pool: null,
    relays: []
  });
  dht._subscribeOwnAnnouncements();

  for (const tags of [[null], [['d']], [['d', '']], [['d', 7]], [['d', {}]]]) {
    assert.doesNotThrow(() => handler({
      kind: 30600, pubkey: 'a'.repeat(64), id: 'i'.repeat(64),
      created_at: 1, tags, content: ''
    }));
  }
  assert.equal(dht.myAnnouncements.size, 0);
});

test('own announcement EOSE retracts stale torrents and preserves held torrents', async () => {
  let handlers;
  const held = { eventId: 'h'.repeat(64), identifier: 'held', createdAt: 2 };
  const stale = { eventId: 's'.repeat(64), identifier: 'stale', createdAt: 1 };
  const retracted = [];
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: 'a'.repeat(64),
    torrents: new Map([['held', {}]]),
    myAnnouncements: new Map(),
    _ownAnnouncementSub: null,
    _subscriptions: [],
    _retractedStaleAnnouncements: new Set(),
    relay: {
      status: 1,
      subscribe(_filters, value) { handlers = value; return { close() {} }; }
    },
    pool: null,
    relays: [],
    async unannounce(identifier, reason, snapshot) {
      retracted.push({ identifier, reason, snapshot });
      return { id: 'deleted' };
    }
  });
  dht._subscribeOwnAnnouncements();
  for (const [identifier, record] of [['held', held], ['stale', stale]]) {
    handlers.onevent({ kind: 30600, pubkey: 'a'.repeat(64), id: record.eventId,
      created_at: record.createdAt, tags: [['d', identifier]], content: '' });
  }
  handlers.oneose();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(retracted.map(item => [item.identifier, item.reason]), [
    ['stale', 'No longer hold this torrent']
  ]);
  assert.equal(retracted[0].snapshot.eventId, stale.eventId);
});

test('stale connect request rejects peer and retracts known announcement', async () => {
  const calls = [];
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: 'a'.repeat(64),
    torrents: new Map(),
    myAnnouncements: new Map([['topic', { eventId: 'e'.repeat(64), identifier: 'topic', createdAt: 1 }]]),
    _retractedStaleAnnouncements: new Set(),
    _sendRejection: async (peer, topic) => calls.push(['reject', peer, topic]),
    unannounce: async (topic, reason) => calls.push(['retract', topic, reason])
  });
  await dht._handleConnectRequest({ pubkey: 'b'.repeat(64), id: 'i'.repeat(64),
    tags: [['d', 'topic']], kind: 21600 });
  assert.deepEqual(calls, [
    ['reject', 'b'.repeat(64), 'topic'],
    ['retract', 'topic', 'No longer hold this torrent']
  ]);
});

test('stale cleanup retries address-only kind5 until success', async () => {
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  let publishes = 0;
  let fail = true;
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: pubkey,
    torrents: new Map(),
    myAnnouncements: new Map(),
    _announcementSubs: new Map(),
    _subscriptions: [],
    _retractedStaleAnnouncements: new Set(),
    _ensureRelayReady: async () => {},
    signer: { signEvent: async template => finalizeEvent(template, secret) },
    relay: { publish: async event => { publishes++; if (fail) throw new Error('offline'); return event.id; } }
  });
  dht._publishRouted = async event => await dht.relay.publish(event);
  assert.equal(await dht.unannounce('topic', 'No longer hold this torrent'), null);
  assert.equal(publishes, 1);
  assert.equal(dht.myAnnouncements.has('topic'), false);
  fail = false;
  const signed = await dht.unannounce('topic', 'No longer hold this torrent');
  assert.equal(signed?.kind, 5);
  assert.equal(publishes, 2);
  assert.equal(dht._retractedStaleAnnouncements.has(`30600:${pubkey}:topic`), true);
  dht.torrents.delete('topic');
  dht._sendRejection = async () => {};
  await dht._handleConnectRequest({ pubkey: 'b'.repeat(64), id: 'i'.repeat(64), tags: [['d', 'topic']] });
  assert.equal(publishes, 2);
});

test('destroy only retracts the announcement captured in its cleanup snapshot', async () => {
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  const oldEventId = 'o'.repeat(64);
  const newerEventId = 'n'.repeat(64);
  let published;
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: pubkey,
    torrents: new Map(),
    myAnnouncements: new Map([['topic', {
      eventId: oldEventId, identifier: 'topic', createdAt: 1
    }]]),
    peers: new Map(),
    sessions: new Map(),
    sessionByPeer: new Map(),
    _events: new Map(),
    _retractedPeers: new Map(),
    _retractedStaleAnnouncements: new Set(),
    _announcementSubs: new Map(),
    _subscriptions: [],
    _ensureRelayReady: async () => {},
    signer: { signEvent: async template => finalizeEvent(template, secret) },
    relay: {
      publish: async event => {
        published = event;
        dht.myAnnouncements.set('topic', {
          eventId: newerEventId, identifier: 'topic', createdAt: 2
        });
        return event.id;
      }
    }
  });
  dht._publishRouted = async event => await dht.relay.publish(event);

  assert.equal(await dht.destroy(), true);
  assert.deepEqual(published.tags.filter(tag => tag[0] === 'e'), [['e', oldEventId]]);
  assert(published.tags.some(tag => tag[0] === 'a' && tag[1] === `30600:${pubkey}:topic`));
  assert.equal(dht.myAnnouncements.get('topic').eventId, newerEventId);
  assert.equal(dht._retractedStaleAnnouncements.has(`30600:${pubkey}:topic`), false);
});

test('destroy and unannounce support address-only snapshot records', async () => {
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  let published;
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: pubkey,
    torrents: new Map(),
    myAnnouncements: new Map([['topic', {
      identifier: 'topic', createdAt: 1
    }]]),
    peers: new Map(),
    sessions: new Map(),
    sessionByPeer: new Map(),
    _retractedStaleAnnouncements: new Set(),
    _announcementSubs: new Map(),
    _subscriptions: [],
    _ensureRelayReady: async () => {},
    signer: { signEvent: async template => finalizeEvent(template, secret) },
    relay: { publish: async event => { published = event; return event.id; } }
  });
  dht._publishRouted = async event => await dht.relay.publish(event);

  assert.equal(await dht.destroy(), true);
  assert(published.tags.some(tag => tag[0] === 'a' && tag[1] === `30600:${pubkey}:topic`));
  assert.deepEqual(published.tags.filter(tag => tag[0] === 'e'), []);
});

test('unannounce builds NIP-09 kind 5 tags for known announcement', async () => {
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  let published;
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: pubkey,
    torrents: new Map([['topic', {}]]),
    myAnnouncements: new Map([['topic', { eventId: 'id', identifier: 'topic', createdAt: 1 }]]),
    _announcementSubs: new Map(),
    _subscriptions: [],
    _retractedStaleAnnouncements: new Set(),
    _ensureRelayReady: async () => {},
    signer: { signEvent: async template => finalizeEvent(template, secret) },
    relay: { publish: async event => { published = event; } }
  });
  dht._publishRouted = async event => await dht.relay.publish(event);
  const signed = await dht.unannounce('topic', 'reason');
  assert.equal(signed.kind, 5);
  assert.equal(signed.pubkey, pubkey);
  assert.equal(signed.content, 'reason');
  assert.equal(published, signed);
  assert.deepEqual(signed.tags.filter(t => t[0] === 'e'), [['e', 'id']]);
  assert(signed.tags.some(t => t[0] === 'a' && t[1] === `30600:${pubkey}:topic`));
  assert(signed.tags.some(t => t[0] === 'k' && t[1] === '30600'));
  assert(signed.tags.some(t => t[0] === 'd' && t[1] === 'topic'));
  assert.equal(dht.myAnnouncements.has('topic'), false);
});

test('unannounce preserves a replacement indexed while deletion is publishing', async () => {
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  const original = { eventId: 'o'.repeat(64), identifier: 'topic', createdAt: 1 };
  const replacement = { eventId: 'n'.repeat(64), identifier: 'topic', createdAt: 2 };
  let published;
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: pubkey,
    torrents: new Map([['topic', {}]]),
    myAnnouncements: new Map([['topic', original]]),
    _announcementSubs: new Map(),
    _subscriptions: [],
    _retractedStaleAnnouncements: new Set(),
    _ensureRelayReady: async () => {},
    signer: { signEvent: async template => finalizeEvent(template, secret) },
    relay: { publish: async event => {
      published = event;
      dht.myAnnouncements.set('topic', replacement);
    } }
  });
  dht._publishRouted = async event => await dht.relay.publish(event);

  const signed = await dht.unannounce('topic', 'reason');
  assert.deepEqual(signed.tags.filter(tag => tag[0] === 'e'), [['e', original.eventId]]);
  assert.equal(dht.myAnnouncements.get('topic'), replacement);
  assert.equal(dht._retractedStaleAnnouncements.has(`30600:${pubkey}:topic`), false);
  assert.equal(published, signed);
});

test('peer rejection includes p and stale address tags', async () => {
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  let published;
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: pubkey,
    _ensureRelayReady: async () => {},
    signer: { signEvent: async template => finalizeEvent(template, secret) },
    relay: { publish: async event => { published = event; } }
  });
  dht._publishRouted = async event => await dht.relay.publish(event);
  const peerPubkey = 'b'.repeat(64);
  const signed = await dht._sendRejection(peerPubkey, 'topic');
  assert.equal(signed.content, 'No longer hold this torrent');
  assert(published.tags.some(t => t[0] === 'p' && t[1] === peerPubkey));
  assert(published.tags.some(t => t[0] === 'a' && t[1] === `30600:${pubkey}:topic`));
  assert(!published.tags.some(t => t[0] === 'e'));
});

test('failed unannounce retains announcement and is retryable', async () => {
  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  let attempts = 0;
  const dht = Object.assign(Object.assign(Object.create(DHT.prototype), {
    npub: pubkey,
    torrents: new Map(),
    myAnnouncements: new Map([['topic', { eventId: 'id', identifier: 'topic', createdAt: 1 }]]),
    _announcementSubs: new Map(),
    _subscriptions: [],
    _retractedStaleAnnouncements: new Set(),
    _ensureRelayReady: async () => {},
    signer: { signEvent: async template => finalizeEvent(template, secret) },
  }), { relay: { publish: async () => { attempts++; throw new Error('relay down'); } } });
  dht._publishRouted = async event => await dht.relay.publish(event);
  assert.equal(await dht.unannounce('topic'), null);
  assert.equal(dht.myAnnouncements.has('topic'), true);
  assert.equal(attempts, 1);
});

test('destroy awaits deletions and aggregates success before closing', async () => {
  let closeCalls = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const dht = Object.assign(Object.create(DHT.prototype), {
    myAnnouncements: new Map([['one', { eventId: 'e1', identifier: 'one', createdAt: 1 }],
      ['two', { eventId: 'e2', identifier: 'two', createdAt: 2 }]]),
    torrents: new Map(),
    peers: new Map([['b'.repeat(64), { connectionState: 'connected', dc: { readyState: 'open' }, wire: {} }]]),
    sessions: new Map(),
    sessionByPeer: new Map(),
    _events: new Map(),
    _retractedPeers: new Map(),
    _subscriptions: [{ close: () => { closeCalls++; } }],
    _announcementSubs: new Map(),
    _retractedStaleAnnouncements: new Set(),
    unannounce: async identifier => {
      await gate;
      dht.myAnnouncements.delete(identifier);
      return identifier === 'one' ? { id: 'signed1' } : null;
    }
  });
  const pending = dht.destroy();
  const concurrent = dht.destroy();
  assert.equal(pending, concurrent);
  release();
  assert.equal(await pending, false);
  assert.equal(closeCalls, 1);
});

test('NostrClient close and destroy share the base cleanup and settle once', async () => {
  let publishes = 0;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const client = Object.assign(Object.create(ZION.prototype), {
    myAnnouncements: new Map([['topic', { eventId: 'event', identifier: 'topic' }]]),
    torrents: new Map(),
    peers: new Map(),
    sessions: new Map(),
    sessionByPeer: new Map(),
    _events: new Map(),
    _retractedPeers: new Map(),
    _retractedStaleAnnouncements: new Set(),
    _subscriptions: [],
    _announcementSubs: new Map(),
    pendingQueries: new Set(),
    feedSubscriptions: new Set(),
    opts: {},
    unannounce: async identifier => {
      publishes++;
      await gate;
      client.myAnnouncements.delete(identifier);
      return { id: 'signed' };
    }
  });

  const destroying = client.destroy();
  const closing = client.close();
  assert.equal(destroying, closing);
  release();
  assert.equal(await destroying, true);
  assert.equal(publishes, 1);
});

test('held torrent is preserved and stale success is deduplicated', async () => {
  let retracts = 0;
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: 'a'.repeat(64),
    torrents: new Map([['held', {}]]),
    peers: new Map([['b'.repeat(64), { connectionState: 'connected', dc: { readyState: 'open' }, wire: {} }]]),
    sessions: new Map(),
    sessionByPeer: new Map(),
    myAnnouncements: new Map(),
    _retractedStaleAnnouncements: new Set(),
    unannounce: async () => { retracts++; return { id: 'signed' }; },
    _sendRejection: async () => {}
  });
  await dht._handleConnectRequest({ pubkey: 'b'.repeat(64), tags: [['d', 'held']] });
  assert.equal(retracts, 0);

  dht.torrents.delete('held');
  dht._sendRejection = async () => {};
  dht.unannounce = async () => { retracts++; dht._retractedStaleAnnouncements.add(`30600:${'a'.repeat(64)}:held`); return { id: 'signed' }; };
  await dht._handleConnectRequest({ pubkey: 'b'.repeat(64), tags: [['d', 'held']] });
  await dht._handleConnectRequest({ pubkey: 'c'.repeat(64), tags: [['d', 'held']] });
  assert.equal(retracts, 1);
});

test('newer announcement clears stale dedup and lifecycle retries failures', async () => {
  let handlers;
  let attempts = 0;
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: 'a'.repeat(64),
    myAnnouncements: new Map(),
    _retractedStaleAnnouncements: new Set(['30600:' + 'a'.repeat(64) + ':topic']),
    _subscriptions: [],
    _ownAnnouncementSub: null,
    pool: null,
    relays: [],
    relay: { status: 1, subscribe(_filters, handlersArg) { handlers = handlersArg.onevent; return { close() {} }; } }
  });
  dht._subscribeOwnAnnouncements();
  handlers({ kind: 30600, pubkey: 'a'.repeat(64), id: 'n'.repeat(64), created_at: 5,
    tags: [['d', 'topic']], content: '' });
  assert.equal(dht._retractedStaleAnnouncements.has(`30600:${'a'.repeat(64)}:topic`), false);
  dht.unannounce = async () => { attempts++; return null; };
  dht.torrents = new Map();
  dht.peers = new Map();
  dht.sessions = new Map();
  dht.sessionByPeer = new Map();
  dht._announcementSubs = new Map();
  const first = await dht.destroy();
  assert.equal(first, false);
  assert.equal(attempts, 1);
  assert.equal(dht.myAnnouncements.has('topic'), true);
  const second = await dht.destroy();
  assert.equal(second, false);
  assert.equal(attempts, 2);
});

test('empty d tags are not stale and modified signer events are rejected', async () => {
  let staleCalls = 0;
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: 'a'.repeat(64),
    torrents: new Map(),
    myAnnouncements: new Map(),
    peers: new Map([['b'.repeat(64), { connectionState: 'connected', dc: { readyState: 'open' }, wire: {} }]]),
    _retractedStaleAnnouncements: new Set(),
    _sendRejection: async () => { staleCalls++; },
    unannounce: async () => { staleCalls++; }
  });
  await dht._handleConnectRequest({ pubkey: 'b'.repeat(64), tags: [] });
  await dht._handleConnectRequest({ pubkey: 'b'.repeat(64), tags: [['d']] });
  await dht._handleConnectRequest({ pubkey: 'b'.repeat(64), tags: [['d', '']] });
  assert.equal(staleCalls, 0);

  const secret = generateSecretKey();
  const pubkey = getPublicKey(secret);
  dht.npub = pubkey;
  dht._ensureRelayReady = async () => {};
  dht.signer = { signEvent: async template => ({ ...finalizeEvent(template, secret), content: 'modified' }) };
  dht.relay = { publish: async () => { throw new Error('must not publish'); } };
  const template = createDeletionRequest(pubkey, { identifier: 'topic', reason: '' });
  assert.equal(await dht._signAndPublish(template), null);
});

test('connect requests with missing or malformed requester pubkeys are ignored', async () => {
  let staleCalls = 0;
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: 'a'.repeat(64),
    torrents: new Map(),
    _sendRejection: async () => { staleCalls++; },
    unannounce: async () => { staleCalls++; }
  });
  await dht._handleConnectRequest({ tags: [['d', 'topic']] });
  await dht._handleConnectRequest({ pubkey: 7, tags: [['d', 'topic']] });
  await dht._handleConnectRequest({ pubkey: 'short', tags: [['d', 'topic']] });
  assert.equal(staleCalls, 0);
});

test('connect requests with malformed d tags are not stale', async () => {
  let staleCalls = 0;
  const dht = Object.assign(Object.create(DHT.prototype), {
    npub: 'a'.repeat(64),
    torrents: new Map(),
    peers: new Map([['b'.repeat(64), {
      connectionState: 'connected', dc: { readyState: 'open' }, wire: {}
    }]]),
    sessionByPeer: new Map(),
    sessions: new Map(),
    _sendRejection: async () => { staleCalls++; },
    unannounce: async () => { staleCalls++; }
  });
  for (const tags of [[null], [['d']], [['d', '']], [['d', 7]], [['d', {}]]]) {
    await assert.doesNotReject(() => dht._handleConnectRequest({
      pubkey: 'b'.repeat(64), tags
    }));
  }
  assert.equal(staleCalls, 0);
});

test('deletion template deduplicates event ids and accepts only valid peer keys', () => {
  const template = createDeletionRequest('a'.repeat(64), {
    identifier: 'topic',
    reason: '',
    eventIds: ['event-id', 'event-id', ''],
    e: ['event-id', 'other-event-id'],
    p: 'b'.repeat(64),
    peerPubkey: 'invalid',
    peerPubkeys: ['b'.repeat(64), 'c'.repeat(64), 7]
  }, 12);
  assert.equal(template.kind, 5);
  assert.equal(template.content, '');
  assert.equal(template.created_at, 12);
  assert.deepEqual(template.tags.filter(tag => tag[0] === 'e'), [
    ['e', 'event-id'], ['e', 'other-event-id']
  ]);
  assert.deepEqual(template.tags.filter(tag => tag[0] === 'p'), [
    ['p', 'b'.repeat(64)], ['p', 'c'.repeat(64)]
  ]);
  assert(!template.tags.some(tag => tag[0] === 'reason'));
});

test('remove rejects invalid identifiers without deleting or retracting', async () => {
  let unannounces = 0;
  let destroyed = 0;
  const dht = Object.assign(Object.create(DHT.prototype), {
    torrents: new Map(),
    unannounce: async () => { unannounces++; return { id: 'signed' }; }
  });
  const malformedTorrent = { info_hash: 7, destroy: () => { destroyed++; } };
  for (const value of ['', null, 7, {}, malformedTorrent]) {
    assert.equal(await dht.remove(value), null);
  }
  assert.equal(unannounces, 0);
  assert.equal(destroyed, 0);
});
