import { finalizeEvent } from '../tools.js';

const encode = content => typeof content === 'string' ? content : JSON.stringify(content);
const withTags = (tags, extra = []) => [...extra.map(tag => [...tag]), ...(tags || []).map(tag => [...tag])];

export function channelCreateEvent(template, secretKey) {
    if (!template || !Number.isSafeInteger(template.created_at)) return undefined;
    return finalizeEvent({ kind: 40, created_at: template.created_at, tags: withTags(template.tags), content: encode(template.content) }, secretKey);
}
export function channelMetadataEvent(template, secretKey) {
    if (!template?.channel_create_event_id || !Number.isSafeInteger(template.created_at)) return undefined;
    return finalizeEvent({ kind: 41, created_at: template.created_at, tags: withTags(template.tags, [['e', template.channel_create_event_id]]), content: encode(template.content) }, secretKey);
}
export function channelMessageEvent(template, secretKey) {
    if (!template?.channel_create_event_id || !Number.isSafeInteger(template.created_at)) throw new TypeError('Invalid channel message');
    const tags = [['e', template.channel_create_event_id, template.relay_url, 'root']];
    if (template.reply_to_channel_message_event_id) tags.push(['e', template.reply_to_channel_message_event_id, template.relay_url, 'reply']);
    return finalizeEvent({ kind: 42, created_at: template.created_at, tags: withTags(template.tags, tags), content: template.content }, secretKey);
}
export function channelHideMessageEvent(template, secretKey) {
    if (!template?.channel_message_event_id || !Number.isSafeInteger(template.created_at)) return undefined;
    return finalizeEvent({ kind: 43, created_at: template.created_at, tags: withTags(template.tags, [['e', template.channel_message_event_id]]), content: encode(template.content) }, secretKey);
}
export function channelMuteUserEvent(template, secretKey) {
    if (!template?.pubkey_to_mute || !Number.isSafeInteger(template.created_at)) return undefined;
    return finalizeEvent({ kind: 44, created_at: template.created_at, tags: withTags(template.tags, [['p', template.pubkey_to_mute]]), content: encode(template.content) }, secretKey);
}
