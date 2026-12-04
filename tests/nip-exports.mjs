import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

test('published NIP module entry points resolve', async () => {
    const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
    const localNips = Object.keys(packageJson.exports).filter(name => /^\.\/nip/.test(name));
    for (const name of ['./nip04', './nip06', './nip07', './nip10', './nip11', './nip13', './nip17', './nip18', './nip19', './nip21', './nip22', './nip25', './nip27', './nip28', './nip29', './nip30', './nip39', './nip42', './nip44', './nip45', './nip46', './nip47', './nip49', './nip54', './nip57', './nip58', './nip59', './nip65', './nip70', './nip75', './nip77', './nip94', './nip98', './nipad', './nip99', './nipb7']) {
        assert.ok(localNips.includes(name), `missing ZION entry ${name}`);
        if (name !== './nip07') await import('@named666/zion' + name.slice(1));
    }
});
