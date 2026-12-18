/**
 * The six-member release set, in nonce order: anchor, social v21, blocks,
 * DM v5, pollr v8 and passkey vault. This is the set selected by default for
 * fresh registrations on every network, mainnet included (owner decision
 * 2026-12-18: the release ships social only). Blog and the storefront are not
 * registered with it: group membership is append-only, so they join later as
 * new members, appended to this list after the passkey vault and created with
 * `--append-after passkeyVault`. Every member has its deployment env key.
 */
const APP_CONNECT_ENTRIES = [
  { name: 'app', file: 'yappr-app-contract.json', envKey: 'NEXT_PUBLIC_APP_CONNECT_APP_ID', sha256: 'd3acd888168f6ee074d2eb7f73442917b255aa0be3b6417698d637844ce41f41' },
  { name: 'social', file: 'yappr-social-contract-v21.json', envKey: 'NEXT_PUBLIC_YAPPR_CONTRACT_ID', sha256: 'a4090fefe353b5b38641b28423bb7718c19490c60640142c2fb0b07517157315' },
  { name: 'blocks', file: 'yappr-blocks-contract.json', envKey: 'NEXT_PUBLIC_YAPPR_BLOCKS_CONTRACT_ID', sha256: 'ba0ef67a458cae5c702612a096a6b71fb0098fa370b3861da6da735dd80d3677' },
  { name: 'dmV5', file: 'yappr-dm-contract-v5.json', envKey: 'NEXT_PUBLIC_YAPPR_DM_V5_CONTRACT_ID', sha256: '4fe2b3f46447d8aff30efcafc0e6235bee97724e34e7c96130951a59b0037c21' },
  { name: 'pollr', file: 'pollr-contract.json', envKey: 'NEXT_PUBLIC_POLLR_CONTRACT_ID', sha256: 'a77afe5f27ad97d80e530551bbd5561ab02b1c622698b1a583a4893b03bd2347' },
  // The passkey vault (docs/PASSKEY_VAULT.md). A member so a wallet sign-in's group key can write its own vault entries.
  { name: 'passkeyVault', file: 'yappr-passkey-vault-contract.json', envKey: 'NEXT_PUBLIC_YAPPR_PASSKEY_VAULT_CONTRACT_ID', sha256: '14094cadcaf6c9b575fcb97ea53b769c5b0d88cfa99b3c5c827da0ab176f73c5' },
];

/**
 * The eight-member set every group registered before 2026-12-18 holds, in its
 * nonce order: anchor, social v20, blocks, DM v5, blog v11, pollr v8,
 * storefront v12 and passkey vault. Nothing registers it any more. It stays
 * because the ids of those groups follow from it: the testnet set registered
 * on 2026-11-12 (social v19, with v20 appended), the 2026-10-21 set (social
 * v17), the mobile write suite's set and the /beta rehearsal group, whose
 * eleven-entry plan keeps these eight (the old elected cuts marked replaced)
 * before its three experimental cuts. Memberships can never be removed: never
 * append those cuts to a release group. Only `--testnet-set rehearsal` selects
 * that separate plan.
 */
const EIGHT_MEMBER_ENTRIES = [
  APP_CONNECT_ENTRIES[0],
  { name: 'social', file: 'yappr-social-contract-v20.json', envKey: 'NEXT_PUBLIC_YAPPR_CONTRACT_ID', sha256: '40614b818a9acfb75a2323981f3edf5dc1adfa74db28eff2157e18b759662e98' },
  APP_CONNECT_ENTRIES[2],
  APP_CONNECT_ENTRIES[3],
  { name: 'blog', file: 'yappr-blog-contract-v11.json', envKey: 'NEXT_PUBLIC_YAPPR_BLOG_CONTRACT_ID', sha256: 'd1a53c31803a2f6f057700b358755b4d927318bfdcd5d2cb5b6718e8942dca6c' },
  APP_CONNECT_ENTRIES[4],
  { name: 'storefront', file: 'yappr-storefront-contract-v12.json', envKey: 'NEXT_PUBLIC_YAPPR_STOREFRONT_CONTRACT_ID', sha256: '873dc5c665c78cbd8390de181d4bb373068d042a405c002620e123b24df0f214' },
  APP_CONNECT_ENTRIES[5],
];

module.exports = { APP_CONNECT_ENTRIES, EIGHT_MEMBER_ENTRIES };
