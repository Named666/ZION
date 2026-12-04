import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

test('package publishes ZION-owned NIP entry points without SDK imports', async () => {
    const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
    const localNips = Object.keys(packageJson.exports).filter(name => /^\.\/nip/.test(name));
    for (const name of ['./nip04', './nip06', './nip07', './nip10', './nip11', './nip13', './nip17', './nip18', './nip19', './nip21', './nip22', './nip25', './nip27', './nip28', './nip29', './nip30', './nip39', './nip42', './nip44', './nip45', './nip46', './nip47', './nip49', './nip54', './nip57', './nip58', './nip59', './nip65', './nip70', './nip75', './nip77', './nip94', './nip98', './nipad', './nip99', './nipb7']) {
        assert.ok(localNips.includes(name), `missing ZION entry ${name}`);
        if (name !== './nip07') await import('@named666/zion' + name.slice(1));
    }
    assert.equal(packageJson.dependencies?.['nostr-tools'], undefined);
    assert.equal(packageJson.devDependencies?.['nostr-tools'], undefined);
});

test('Nostr implementation sources contain no competing SDK imports or vendored path references', async () => {
    const { readdir, readFile } = await import('node:fs/promises');
    const sources = ['index.js', 'tools.js', 'filter.js'];
    for (const dir of ['nips']) {
        for (const item of await readdir(new URL('../' + dir, import.meta.url), { withFileTypes: true })) {
            if (item.isFile()) sources.push(dir + '/' + item.name);
        }
    }
    for (const path of sources) {
        if (!path.endsWith('.js') && !path.endsWith('.mjs')) continue;
        const body = await readFile(new URL('../' + path, import.meta.url), 'utf8');
        assert.doesNotMatch(body, /from ['\"]nostr-tools|import\(['\"]nostr-tools|vendor\/nostr-tools/);
    }
});
