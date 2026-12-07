/** Create a generic kind 21600 event template. */
export function createNipAcEventTemplate({ pubkey, tags = [], content = '', createdAt, created_at, op }) {
  const eventTags = [...tags];
  if (op) eventTags.push(['op', op]);
  return {
    kind: 21600,
    pubkey,
    tags: eventTags,
    content,
    created_at: createdAt ?? created_at ?? Math.floor(Date.now() / 1000),
  };
}
