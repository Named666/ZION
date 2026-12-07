export const isRegularKind = kind => Number.isInteger(kind) && (kind >= 1000 && kind < 10000 || kind === 1 || kind === 2);
export const isReplaceableKind = kind => kind === 0 || kind === 3 || kind >= 10000 && kind < 20000;
export const isEphemeralKind = kind => Number.isInteger(kind) && kind >= 20000 && kind < 30000;
export const isParameterizedReplaceableKind = kind => Number.isInteger(kind) && kind >= 30000 && kind < 40000;
