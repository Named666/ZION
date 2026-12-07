
/** Create a generic NIP-09 kind-5 deletion request template. */
export function createDeletionRequest(authorPubkey, opts = {}, createdAt = Math.floor(Date.now() / 1000)) {
  const tags = [];
  const eventIds = new Set();
  const addEventIds = values => {
    for (const id of values) {
      if (typeof id !== 'string' || !id || eventIds.has(id)) continue;
      eventIds.add(id);
      tags.push(['e', id]);
    }
  };
  if (Array.isArray(opts.eventIds)) addEventIds(opts.eventIds);
  if (Array.isArray(opts.e)) addEventIds(opts.e);
  else if (typeof opts.e === 'string') addEventIds([opts.e]);
  if (Array.isArray(opts.addressableTags)) for (const coordinate of opts.addressableTags) tags.push(['a', coordinate]);
  if (Array.isArray(opts.kinds)) for (const kind of opts.kinds) tags.push(['k', String(kind)]);
  if (typeof opts.identifier === 'string' && opts.identifier.length > 0) tags.push(['d', opts.identifier]);
  const peerPubkeys = new Set();
  const addPeerPubkey = pubkey => {
    if (typeof pubkey === 'string' && /^[0-9a-f]{64}$/i.test(pubkey)) peerPubkeys.add(pubkey);
  };
  addPeerPubkey(opts.p);
  addPeerPubkey(opts.peerPubkey);
  if (Array.isArray(opts.peerPubkeys)) for (const pubkey of opts.peerPubkeys) addPeerPubkey(pubkey);
  for (const pubkey of peerPubkeys) tags.push(['p', pubkey]);
  return { kind: 5, pubkey: authorPubkey, tags, content: typeof opts.reason === 'string' ? opts.reason : '', created_at: createdAt };
}
