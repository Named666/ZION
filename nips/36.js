export function sensitiveContentTag(reason = '') { return ['content-warning', reason]; }
export function getContentWarning(event) {
    const tag = event?.tags?.find(item => item[0] === 'content-warning');
    return tag ? tag[1] || '' : null;
}
