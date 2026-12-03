// ZION — Zero-trust Identity On Nostr
import { verifyEvent, matchFilters } from './nostr-core.mjs';

export async function connect(url, { signer = globalThis.nostr, timeout = 10000 } = {}) {
  const socket = new WebSocket(url);
  const subscriptions = new Map();
  const pending = new Map();
  const send = frame => socket.send(JSON.stringify(frame));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { reject(new Error('Connection timed out')); socket.close(); }, timeout);
    socket.onopen = () => { clearTimeout(timer); resolve(); };
    socket.onclose = socket.onerror = () => { clearTimeout(timer); reject(new Error('Relay unavailable')); };
  });
  socket.onclose = () => {
    for (const finish of pending.values()) finish(false, 'Disconnected');
    const active = [...subscriptions.values()];
    subscriptions.clear();
    for (const sub of active) sub.onClose?.('Disconnected');
  };
  socket.onmessage = ({ data }) => {
    let msg;
    try { msg = JSON.parse(data); } catch { return; }
    if (!Array.isArray(msg)) return;
    const [type, id, value, reason] = msg;
    if (type === 'OK' && typeof value === 'boolean') pending.get(id)?.(value, reason);
    const sub = subscriptions.get(id);
    if (!sub) return;
    if (type === 'EVENT') {
      try {
        if (!verifyEvent(value) || !matchFilters(sub.filters, value)) return;
      } catch { return; }
      sub.onEvent(value);
    }
    if (type === 'EOSE') sub.onEose?.();
    if (type === 'CLOSED') { subscriptions.delete(id); sub.onClose?.(value); }
  };
  return {
    subscribe(filters, { onEvent, onEose, onClose }) {
      const id = crypto.randomUUID();
      send(['REQ', id, ...filters]);
      subscriptions.set(id, { filters, onEvent, onEose, onClose });
      return () => {
        if (subscriptions.delete(id) && socket.readyState === WebSocket.OPEN) send(['CLOSE', id]);
      };
    },
    async publish(template) {
      if (!signer) throw new Error('Publishing requires a signer');
      const signed = await signer.signEvent(structuredClone(template));
      const event = JSON.parse(JSON.stringify(signed));
      if (!verifyEvent(event) || event.kind !== template.kind || event.content !== template.content ||
          event.created_at !== template.created_at || JSON.stringify(event.tags) !== JSON.stringify(template.tags))
        throw new Error('Signer returned an invalid or modified event');
      if (pending.has(event.id)) throw new Error('Publication already pending');
      return new Promise((resolve, reject) => {
        const finish = (ok, reason) => {
          clearTimeout(timer);
          pending.delete(event.id);
          if (ok) resolve(event); else reject(new Error(reason || 'Relay rejected event'));
        };
        const timer = setTimeout(() => finish(false, 'Publication timed out'), timeout);
        pending.set(event.id, finish);
        try { send(['EVENT', event]); } catch (err) { finish(false, err.message); }
      });
    },
    close() { socket.close(); }
  };
}
