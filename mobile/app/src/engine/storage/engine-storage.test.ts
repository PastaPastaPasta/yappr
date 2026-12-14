import * as SecureStore from 'expo-secure-store';
import * as mmkv from 'react-native-mmkv';

import { createEngineStorage } from './engine-storage';
import { decodeSecureKey, encodeSecureKey, identityInKey, isSharedKey, SECURE_CHUNK_CHARS, secureItemName } from './secure-keys';

const keychain = (SecureStore as unknown as { __items: Map<string, string> }).__items;
/** The jest.setup.js MMKV: a new process, or an uninstall (its files go, Keychain items stay). */
const device = mmkv as unknown as { __relaunch: () => void; __uninstall: () => void };
/** A new process: this module loaded afresh (its own instances), on the same Keychain and MMKV files. */
function relaunched(): typeof import('./engine-storage') {
  device.__relaunch();
  let fresh: typeof import('./engine-storage') | undefined;
  jest.isolateModules(() => {
    fresh = jest.requireActual<typeof import('./engine-storage')>('./engine-storage');
  });
  return fresh!;
}
/** Wipes Keychain services as iOS would. */
const wipeKeychain = (services: string[]) => {
  for (const key of [...keychain.keys()]) if (services.some((s) => key.startsWith(`${s}:`))) keychain.delete(key);
};
const ALICE = '5DbLwAxGBzUzo81VewMUwn4b5P4bpv9FNFybi25XB5Bk';
const BOB = 'GWRSAVFMjXx8HpQFaNJMqBV7MBgMK4br5UESsB4S31Ec';
const SERVICE = 'pr.yap.app.secrets.testnet';
const session = (identityId: string) => JSON.stringify({ user: { identityId } });
/** Keychain items holding secrets (not the MMKV key). */
const secretItems = () => [...keychain.keys()].filter((key) => key.startsWith(`${SERVICE}:`));

let storage: ReturnType<typeof createEngineStorage>;

beforeEach(async () => {
  keychain.clear();
  storage = createEngineStorage('testnet');
  await storage.open();
  await storage.reset();
  await storage.open();
});

describe('secure key names', () => {
  it.each([`yappr_secure_pk_${ALICE}`, 'yappr:pf:path_keys:3', 'a-b', 'émoji 🔑 key', "x!~*'()y", ''])(
    'round-trips %j through SecureStore-safe characters',
    (key) => {
      const encoded = encodeSecureKey(key);
      expect(encoded).toMatch(/^[A-Za-z0-9._-]*$/);
      expect(decodeSecureKey(encoded)).toBe(key);
    },
  );

  it('never collides: distinct keys and buckets get distinct items', () => {
    expect(encodeSecureKey('a:b')).not.toBe(encodeSecureKey('a-b'));
    expect(encodeSecureKey('a-3ab')).toBe('a-2d3ab');
    expect(secureItemName(ALICE, 'yappr:pf:feed_seed', 'a', 0)).not.toBe(secureItemName(BOB, 'yappr:pf:feed_seed', 'a', 0));
    expect(secureItemName('', 'k', 'a', 1)).toMatch(/^[A-Za-z0-9._-]+$/);
  });

  it('keeps only App Connect sign-in requests in the shared bucket by name', () => {
    expect(isSharedKey('yappr_secure_ac_secret_testnet_pending_request_login')).toBe(true);
    expect(isSharedKey('staging:yappr_secure_ac_secret_devnet_pending_request_reauth')).toBe(true);
    expect(isSharedKey(`yappr_secure_ac_secret_testnet_pending_request_${ALICE}`)).toBe(false);
    expect(isSharedKey('yappr_secure_ac_secret_testnet_pending_request_login_x')).toBe(false);
    expect(isSharedKey('yappr_secure_ac_secret_testnet_pending_request_active_sign_in')).toBe(true);
    expect(isSharedKey('yappr:pf:feed_seed')).toBe(false);
    expect(isSharedKey('yappr_secure_kx_request')).toBe(true);
    expect(isSharedKey('testing:yappr_secure_kx_request')).toBe(true);
    expect(isSharedKey(`yappr_secure_kx_request_${ALICE}`)).toBe(false);
  });

  it('reads the identity only from lib secret-store keys', () => {
    expect(identityInKey(`yappr_secure_pk_${ALICE}`)).toBe(ALICE);
    expect(identityInKey(`yappr_secure_ek_type_${BOB}`)).toBe(BOB);
    expect(identityInKey(`yappr:pf:path_keys:${BOB}`)).toBeNull();
    expect(identityInKey('yappr:pf:feed_seed')).toBeNull();
  });
});

describe('engine storage', () => {
  it('keeps the MMKV key in the secure store and reuses it', async () => {
    const key = keychain.get('pr.yap.app.engine-keys:yappr.mmkv-key.testnet');
    expect(key).toMatch(/^[A-Za-z0-9_-]{32}$/);
    await createEngineStorage('testnet').open();
    expect(keychain.get('pr.yap.app.engine-keys:yappr.mmkv-key.testnet')).toBe(key);
  });

  it('applies plain batches synchronously and returns them in the snapshot', async () => {
    expect(storage.apply({ area: 'local', seq: 1, ops: [['set', 'a', '1'], ['set', 'b', '2'], ['del', 'a']] })).toBeUndefined();
    expect((await storage.snapshot(null)).local).toEqual({ b: '2' });
    storage.apply({ area: 'local', seq: 2, ops: [['clear']] });
    expect((await storage.snapshot(null)).local).toEqual({});
  });

  it('files private-feed keys under the account signed in when they were written', async () => {
    storage.apply({ area: 'local', seq: 1, ops: [['set', 'yappr_session', session(ALICE)]] });
    await storage.apply({
      area: 'secure',
      seq: 2,
      ops: [
        ['set', `yappr_secure_pk_${ALICE}`, '"alice-wif"'],
        ['set', 'yappr:pf:feed_seed', 'alice-seed'],
        ['set', `yappr:pf:path_keys:${BOB}`, 'alice-follows-bob'],
      ],
    });
    storage.apply({ area: 'local', seq: 3, ops: [['set', 'yappr_session', session(BOB)]] });
    await storage.apply({ area: 'secure', seq: 4, ops: [['set', 'yappr:pf:feed_seed', 'bob-seed']] });

    expect((await storage.snapshot(ALICE)).secure).toEqual({
      [`yappr_secure_pk_${ALICE}`]: '"alice-wif"',
      'yappr:pf:feed_seed': 'alice-seed',
      [`yappr:pf:path_keys:${BOB}`]: 'alice-follows-bob',
    });
    expect((await storage.snapshot()).secure).toEqual({ 'yappr:pf:feed_seed': 'bob-seed' });
    expect(storage.stats()).toMatchObject({ secureKeys: 4, identities: 2 });
  });

  it('keeps pending wallet sign-ins in the shared bucket, even from a boot bound to an account', async () => {
    storage.apply({ area: 'local', seq: 1, ops: [['set', 'yappr_session', session(ALICE)]] });
    await storage.snapshot(ALICE);
    const login = 'yappr_secure_ac_secret_testnet_pending_request_login';
    const reauth = 'yappr_secure_ac_secret_testnet_pending_request_reauth';
    const active = 'yappr_secure_ac_secret_testnet_pending_request_active_sign_in';
    const renewal = `yappr_secure_ac_secret_testnet_pending_request_${ALICE}`;
    const legacy = 'yappr_secure_kx_request';
    await storage.apply({
      area: 'secure',
      seq: 2,
      ops: [
        ['set', login, 'login'],
        ['set', reauth, 'reauth'],
        ['set', active, 'login'],
        ['set', renewal, 'renewal'],
        ['set', legacy, 'legacy'],
      ],
    });
    storage.apply({ area: 'local', seq: 3, ops: [['del', 'yappr_session']] });

    const signedOut = { [login]: 'login', [reauth]: 'reauth', [active]: 'login', [legacy]: 'legacy' };
    expect((await storage.snapshot(null)).secure).toEqual(signedOut);
    expect((await storage.snapshot(BOB)).secure).toEqual(signedOut);
    expect((await storage.snapshot(ALICE)).secure).toMatchObject({ [renewal]: 'renewal' });
    await storage.apply({ area: 'secure', seq: 4, ops: [['del', reauth]] });
    expect((await storage.snapshot(null)).secure).toEqual({ [login]: 'login', [active]: 'login', [legacy]: 'legacy' });
  });

  it('reads and deletes a pending sign-in only as the shared copy, and deletes one an older build left with an account', async () => {
    const login = 'yappr_secure_ac_secret_testnet_pending_request_login';
    // An older build filed it under the account the boot was bound to.
    const mmkvKey = keychain.get('pr.yap.app.engine-keys:yappr.mmkv-key.testnet');
    const index = mmkv.createMMKV({ id: 'yappr.engine-index.testnet', encryptionKey: mmkvKey });
    index.set('index', JSON.stringify({ [ALICE]: { [login]: { n: 1, slot: 'a' } } }));
    keychain.set(`${SERVICE}:${secureItemName(ALICE, login, 'a', 0)}`, 'legacy');

    storage.apply({ area: 'local', seq: 1, ops: [['set', 'yappr_session', session(ALICE)]] });
    await storage.snapshot(ALICE);
    await storage.apply({ area: 'secure', seq: 2, ops: [['set', login, 'fresh']] });
    expect((await storage.snapshot(ALICE)).secure).toEqual({ [login]: 'fresh' });

    await storage.apply({ area: 'secure', seq: 3, ops: [['del', login]] });
    expect((await storage.snapshot(null)).secure).toEqual({});
    expect((await storage.snapshot(ALICE)).secure).toEqual({});
    expect(secretItems()).toEqual([]);
  });

  it('deletes a parked account’s renewal from its bucket when a boot that did not load it signs the account out', async () => {
    const renewal = `yappr_secure_ac_secret_testnet_pending_request_${ALICE}`;
    storage.apply({ area: 'local', seq: 1, ops: [['set', 'yappr_session', session(ALICE)]] });
    await storage.apply({
      area: 'secure',
      seq: 2,
      ops: [['set', `yappr_secure_pk_${ALICE}`, 'alice-key'], ['set', renewal, 'renewal']],
    });
    // Alice is parked by "Add account", and Bob's engine boots with only his and the shared bucket.
    storage.apply({ area: 'local', seq: 3, ops: [['set', 'yappr_session', session(BOB)]] });
    expect((await storage.snapshot(BOB)).secure).toEqual({});
    const renewalItem = `${SERVICE}:${secureItemName(ALICE, renewal, 'a', 0)}`;
    expect(keychain.get(renewalItem)).toBe('renewal');

    await storage.apply({ area: 'secure', seq: 4, ops: [['del', renewal]] });
    expect(keychain.has(renewalItem)).toBe(false);
    expect(secretItems()).toEqual([`${SERVICE}:${secureItemName(ALICE, `yappr_secure_pk_${ALICE}`, 'a', 0)}`]);

    await storage.apply({ area: 'secure', seq: 5, ops: [['del', `yappr_secure_pk_${ALICE}`]] });
    expect(secretItems()).toEqual([]);
  });

  it('deletes a pending sign-in an older build left with an account that is neither the boot’s nor the last active', async () => {
    const login = 'yappr_secure_ac_secret_testnet_pending_request_login';
    const mmkvKey = keychain.get('pr.yap.app.engine-keys:yappr.mmkv-key.testnet');
    const index = mmkv.createMMKV({ id: 'yappr.engine-index.testnet', encryptionKey: mmkvKey });
    const aliceKey = `yappr_secure_pk_${ALICE}`;
    index.set('index', JSON.stringify({ [ALICE]: { [login]: { n: 1, slot: 'a' }, [aliceKey]: { n: 1, slot: 'a' } } }));
    keychain.set(`${SERVICE}:${secureItemName(ALICE, login, 'a', 0)}`, 'legacy');
    keychain.set(`${SERVICE}:${secureItemName(ALICE, aliceKey, 'a', 0)}`, 'alice-key');

    storage.apply({ area: 'local', seq: 1, ops: [['set', 'yappr_session', session(BOB)]] });
    await storage.snapshot(BOB);
    await storage.apply({ area: 'secure', seq: 2, ops: [['set', login, 'fresh']] });
    await storage.apply({ area: 'secure', seq: 3, ops: [['del', login]] });
    expect(secretItems()).toEqual([`${SERVICE}:${secureItemName(ALICE, aliceKey, 'a', 0)}`]);
    expect((await storage.snapshot(ALICE)).secure).toEqual({ [aliceKey]: 'alice-key' });
  });

  it('chunks long values and replaces them without leaving items behind', async () => {
    const long = 'x'.repeat(SECURE_CHUNK_CHARS * 2 + 5);
    await storage.apply({ area: 'secure', seq: 1, ops: [['set', 'yappr:pf:k', long]] });
    expect(secretItems()).toHaveLength(3);
    expect((await storage.snapshot(null)).secure).toEqual({ 'yappr:pf:k': long });
    await storage.apply({ area: 'secure', seq: 2, ops: [['set', 'yappr:pf:k', 'short']] });
    expect(secretItems()).toHaveLength(1);
    expect((await storage.snapshot(null)).secure).toEqual({ 'yappr:pf:k': 'short' });
    await storage.apply({ area: 'secure', seq: 3, ops: [['del', 'yappr:pf:k']] });
    expect(secretItems()).toHaveLength(0);
  });

  it('keeps the old value whole if a replacement is interrupted', async () => {
    await storage.apply({ area: 'secure', seq: 1, ops: [['set', 'yappr:pf:k', 'old']] });
    const spy = jest
      .spyOn(SecureStore, 'setItemAsync')
      .mockImplementationOnce(async () => undefined) // first chunk lands
      .mockRejectedValueOnce(new Error('killed')); // then the app dies
    await expect(
      storage.apply({ area: 'secure', seq: 2, ops: [['set', 'yappr:pf:k', 'n'.repeat(SECURE_CHUNK_CHARS + 1)]] }),
    ).rejects.toThrow('killed');
    spy.mockRestore();
    expect((await storage.snapshot(null)).secure).toEqual({ 'yappr:pf:k': 'old' });
  });

  it('files a new sign-in’s secrets under it after the boot account signs out (same engine)', async () => {
    storage.apply({ area: 'local', seq: 1, ops: [['set', 'yappr_session', session(ALICE)]] });
    await storage.apply({ area: 'secure', seq: 2, ops: [['set', `yappr_secure_pk_${ALICE}`, 'a']] });
    await storage.snapshot(); // the engine boots as ALICE
    // ALICE signs out, then BOB signs in, without a restart.
    storage.apply({ area: 'local', seq: 3, ops: [['del', 'yappr_session']] });
    await storage.apply({ area: 'secure', seq: 4, ops: [['del', `yappr_secure_pk_${ALICE}`]] });
    storage.apply({ area: 'local', seq: 5, ops: [['set', 'yappr_session', session(BOB)]] });
    await storage.apply({
      area: 'secure',
      seq: 6,
      ops: [['set', `yappr_secure_pk_${BOB}`, 'b'], ['set', 'yappr:pf:feed_seed', 'bob-seed']],
    });

    expect((await storage.snapshot(BOB)).secure).toEqual({ [`yappr_secure_pk_${BOB}`]: 'b', 'yappr:pf:feed_seed': 'bob-seed' });
    expect((await storage.snapshot(ALICE)).secure).toEqual({});
  });

  it('keeps an in-engine account switch’s late writes with the boot account', async () => {
    storage.apply({ area: 'local', seq: 1, ops: [['set', 'yappr_session', session(ALICE)]] });
    await storage.snapshot(); // booted as ALICE
    // switchAccount puts BOB's session in place before the restart; ALICE's engine still writes.
    storage.apply({ area: 'local', seq: 2, ops: [['set', 'yappr_session', session(BOB)]] });
    await storage.apply({ area: 'secure', seq: 3, ops: [['set', 'yappr:pf:cached_cek:x', 'alice-cek']] });
    expect((await storage.snapshot(ALICE)).secure).toEqual({ 'yappr:pf:cached_cek:x': 'alice-cek' });
    expect((await storage.snapshot(BOB)).secure).toEqual({});
  });

  it('wipes what an uninstalled copy left in the Keychain on the first launch of a new install', async () => {
    await storage.apply({ area: 'secure', seq: 1, ops: [['set', `yappr_secure_pk_${ALICE}`, 'old-key']] });
    const oldMmkvKey = keychain.get('pr.yap.app.engine-keys:yappr.mmkv-key.testnet');
    // Relaunch: nothing is wiped.
    const wipe = jest.fn();
    await relaunched().createEngineStorage('testnet', { wipeServices: wipe }).open();
    expect(wipe).not.toHaveBeenCalled();
    expect(secretItems()).toHaveLength(1);

    // Uninstall deletes app data (the MMKV files) but not Keychain items; then reinstall.
    device.__uninstall();
    const wipeServices = jest.fn(wipeKeychain);
    const fresh = relaunched().createEngineStorage('testnet', { wipeServices });
    await fresh.open();
    expect(wipeServices).toHaveBeenCalledWith([SERVICE]);
    expect(secretItems()).toHaveLength(0);
    expect(keychain.get('pr.yap.app.engine-keys:yappr.mmkv-key.testnet')).not.toBe(oldMmkvKey);
    expect(await fresh.snapshot(ALICE)).toEqual({ local: {}, secure: {} });
  });

  it('keeps what the reinstalled copy saves: its store is re-keyed to the key it saved, so later launches read it', async () => {
    device.__uninstall();
    // The first launch after the reinstall opens the index with the old copy's key, then starts over.
    const first = relaunched().createEngineStorage('testnet', { wipeServices: jest.fn(wipeKeychain) });
    await first.open();
    first.apply({ area: 'local', seq: 1, ops: [['set', 'yappr_session', session(ALICE)]] });
    await first.apply({ area: 'secure', seq: 2, ops: [['set', `yappr_secure_pk_${ALICE}`, 'new-key']] });

    for (let launch = 0; launch < 2; launch += 1) {
      const wipeServices = jest.fn(wipeKeychain);
      const next = relaunched().createEngineStorage('testnet', { wipeServices });
      await next.open();
      expect(wipeServices).not.toHaveBeenCalled();
      expect(await next.snapshot(ALICE)).toEqual({
        local: { yappr_session: session(ALICE) },
        secure: { [`yappr_secure_pk_${ALICE}`]: 'new-key' },
      });
    }
  });

  it('never deletes a store this process opened: the native store would go from under it (D-902)', async () => {
    // Reinstalled: the Keychain still has the old copy's MMKV key, so the index is opened to look,
    // then emptied and re-keyed in place (deleting it under that instance crashed the app).
    device.__uninstall();
    const fresh = relaunched().createEngineStorage('testnet', { wipeServices: jest.fn(wipeKeychain) });
    await expect(fresh.open()).resolves.toBeUndefined();
    await fresh.apply({ area: 'secure', seq: 1, ops: [['set', `yappr_secure_pk_${ALICE}`, 'k']] });
    // Diagnostics' "Reset engine data", then the engine boots again in the same process.
    await expect(fresh.reset()).resolves.toBeUndefined();
    await expect(fresh.open()).resolves.toBeUndefined();
    expect(await fresh.snapshot(ALICE)).toEqual({ local: {}, secure: {} });
    // Reset again, then a relaunch: no key, and stores this process never opened, deleted and made anew.
    await fresh.reset();
    const next = relaunched().createEngineStorage('testnet', { wipeServices: jest.fn(wipeKeychain) });
    await expect(next.open()).resolves.toBeUndefined();
    expect(await next.snapshot(ALICE)).toEqual({ local: {}, secure: {} });
  });

  it('purges every secret of an account signed out while not active', async () => {
    storage.apply({ area: 'local', seq: 1, ops: [['set', 'yappr_session', session(BOB)]] });
    await storage.apply({
      area: 'secure',
      seq: 2,
      ops: [['set', `yappr_secure_pk_${BOB}`, 'k'], ['set', 'yappr:pf:feed_seed', 'bob-seed']],
    });
    storage.apply({ area: 'local', seq: 3, ops: [['set', 'yappr_session', session(ALICE)]] });
    await storage.apply({ area: 'secure', seq: 4, ops: [['del', `yappr_secure_pk_${BOB}`]] });
    expect(secretItems()).toHaveLength(0);
    expect(storage.stats().identities).toBe(0);
  });

  it('deletes the signed-out active account’s private-feed keys even after its session is gone', async () => {
    storage.apply({ area: 'local', seq: 1, ops: [['set', 'yappr_session', session(ALICE)]] });
    await storage.apply({ area: 'secure', seq: 2, ops: [['set', 'yappr:pf:feed_seed', 'alice-seed']] });
    storage.apply({ area: 'local', seq: 3, ops: [['del', 'yappr_session']] });
    await storage.apply({ area: 'secure', seq: 4, ops: [['del', 'yappr:pf:feed_seed']] });
    expect(secretItems()).toHaveLength(0);
  });

  it('serializes secure batches and reports a failed write', async () => {
    const spy = jest.spyOn(SecureStore, 'setItemAsync').mockRejectedValueOnce(new Error('keychain locked'));
    const failed = storage.apply({ area: 'secure', seq: 1, ops: [['set', 'yappr:pf:a', '1']] });
    const next = storage.apply({ area: 'secure', seq: 2, ops: [['set', 'yappr:pf:b', '2']] });
    await expect(failed).rejects.toThrow('keychain locked');
    await expect(next).resolves.toBeUndefined();
    spy.mockRestore();
    expect((await storage.snapshot(null)).secure).toEqual({ 'yappr:pf:b': '2' });
  });

  it('reset empties the stores and deletes their key and every secret', async () => {
    storage.apply({ area: 'local', seq: 1, ops: [['set', 'a', '1']] });
    await storage.apply({ area: 'secure', seq: 2, ops: [['set', `yappr_secure_pk_${ALICE}`, 'k']] });
    await storage.reset();
    expect(keychain.size).toBe(0);
    await storage.open();
    expect(await storage.snapshot(ALICE)).toEqual({ local: {}, secure: {} });
  });
});
