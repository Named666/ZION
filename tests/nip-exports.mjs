import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFile } from 'node:fs/promises';

test('published NIP module entry points resolve', async () => {
    const packageJson = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
    const localNips = Object.keys(packageJson.exports).filter(name => /^\.\/nip/.test(name));
    for (const name of ['./nip01','./nip02','./nip03','./nip04','./nip05','./nip06','./nip07','./nip08','./nip09','./nip10','./nip11','./nip12','./nip13','./nip14','./nip16','./nip17','./nip18','./nip19','./nip20','./nip21','./nip22','./nip23','./nip24','./nip25','./nip27','./nip28','./nip29','./nip30','./nip31','./nip33','./nip34','./nip35','./nip36','./nip37','./nip38','./nip39','./nip40','./nip42','./nip44','./nip47','./nip49','./nip50','./nip51','./nip53','./nip54','./nip55','./nip56','./nip57','./nip58','./nip59','./nip69','./nip71','./nip72','./nip84','./nip88','./nip89','./nip90','./nip92','./nip94','./nip95','./nip96','./nip98','./nip99','./nipad','./nipb7']) {
        assert.ok(localNips.includes(name), `missing ZION entry ${name}`);
        if (name !== './nip07') await import('zion' + name.slice(1));
    }
});
