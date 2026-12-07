const GIT_KIND = Object.freeze({ repository: 30617, repositoryState: 30618, patch: 1617,
    pullRequest: 1618, pullRequestUpdate: 1619, issue: 1621,
    statusOpen: 1630, statusApplied: 1631, statusClosed: 1632, statusDraft: 1633,
    graspList: 10317 });
export { GIT_KIND };
export function gitRepository(identifier, name, description = '', extraTags = []) {
    if (typeof identifier !== 'string') throw new TypeError('Expected repository identifier');
    return { kind: 30617, created_at: Math.floor(Date.now() / 1000),
        tags: [['d', identifier], ...(name ? [['name', name]] : []),
            ...(description ? [['description', description]] : []),
            ...extraTags.map(tag => [...tag])], content: '' };
}
export function gitPatch(repository, title, patch, extraTags = []) {
    if (typeof patch !== 'string') throw new TypeError('Expected patch');
    return { kind: 1617, created_at: Math.floor(Date.now() / 1000),
        tags: [['a', repository], ...(title ? [['subject', title]] : []),
            ...extraTags.map(tag => [...tag])], content: patch };
}
