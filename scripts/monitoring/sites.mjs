import { SITES, contractRoles, siteTopologies, schemaHash } from './config.mjs';

export async function fetchText(url, signal) {
  const response = await fetch(url, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20000)]) : AbortSignal.timeout(20000), headers: { 'cache-control': 'no-cache' } });
  if (response.status !== 200) throw new Error(`${url}: HTTP ${response.status}`);
  return response.text();
}

// Parse webpack's static lazy-chunk filename table as data, never execute it.
export function lazyChunks(source) {
  const match = /\.u=(?:function\([^)]*\)\{([\s\S]*?)\}|[\w$]+=>([\s\S]*?)),[\w$]+\.miniCssF/.exec(source);
  const resolver = match?.[1] ?? match?.[2] ?? '';
  const literals = [...resolver.matchAll(/"(static\/chunks\/[\w./-]+\.js)"/g)].map(match => match[1]);
  const names = new Map([...resolver.matchAll(/(?:[,{])(\d+):"([a-f0-9]{8})"/g)].map(match => [match[1], match[2]]));
  const hashed = [...resolver.matchAll(/(?:[,{])(\d+):"([a-f0-9]{16})"/g)].map(match => `static/chunks/${names.get(match[1]) ?? match[1]}.${match[2]}.js`);
  return [...new Set([...literals, ...hashed])];
}

export async function smokeSite(expected) {
  const signal = AbortSignal.timeout(60000);
  const html = await fetchText(expected.url, signal);
  const build = /(?:\\?"buildId\\?"\s*:\s*\\?")([^"\\]+)/.exec(html)?.[1];
  if (!expected.buildId) throw new Error('Missing deployment buildId expectation');
  if (build !== expected.buildId) throw Object.assign(new Error(`buildId ${build ?? 'missing'}; expected ${expected.buildId} (${expected.commit})`), { build });
  if (!expected.config?.skip) {
    const tag = [...html.matchAll(/<meta\b[^>]*>/g)].map(match => match[0]).find(tag => /name="yappr-contract-config"/.test(tag));
    const encoded = tag && /content="([^"]*)"/.exec(tag)?.[1];
    if (!encoded) throw new Error('Missing effective contract configuration metadata; rebuild this deployment');
    const entities = { '&quot;': '"', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&#x27;': "'" };
    const actual = JSON.parse(encoded.replace(/&quot;|&amp;|&lt;|&gt;|&#x27;/g, entity => entities[entity]));
    const network = { network: expected.config?.network ?? 'testnet' };
    if (schemaHash(actual.$network ?? null) !== schemaHash(network)) throw new Error(`Active network settings ${JSON.stringify(actual.$network)}; expected ${JSON.stringify(network)}`);
    const topologies = siteTopologies(expected.config?.env ?? {});
    if (schemaHash(actual.$topologies ?? null) !== schemaHash(topologies)) throw new Error(`Active query topologies ${JSON.stringify(actual.$topologies)}; expected ${JSON.stringify(topologies)}`);
    const roles = contractRoles(actual);
    for (const [role, value] of Object.entries(contractRoles(expected.config?.env ?? {}))) {
      if (roles[role] !== value) throw new Error(`Active ${role}: ${roles[role] ?? 'missing'}; expected ${value}`);
    }
  }
  const scripts = [...html.matchAll(/<script\b[^>]*src="([^"]+)"/g)].map(match => new URL(match[1].replaceAll('&amp;', '&'), expected.url));
  const base = new URL(expected.url);
  if (!scripts.length) throw new Error('No JavaScript bundles in page');
  // The independently built mirror has its own chunk hashes. Discover its
  // lazy chunks from its webpack runtime; Pages uses the recorded export.
  const bundled = (expected.name === 'mirror' ? [] : expected.bundlePaths ?? []).map(path => new URL(path, base));
  if (bundled.some(url => url.origin !== base.origin || !url.pathname.startsWith(`${base.pathname}_next/static/chunks/`) || !url.pathname.endsWith('.js'))) throw new Error('Invalid deployment bundle path');
  const urls = [...new Set([...scripts, ...bundled].filter(url => url.origin === base.origin && url.pathname.startsWith(`${base.pathname}_next/`)).map(url => url.href))];
  if (!urls.length) throw new Error('No Next.js bundles loaded by page');
  const missing = new Set((expected.config?.pins ?? []).map(pin => pin.id));
  for (let i = 0; i < urls.length;) {
    const batch = urls.slice(i, i + 6);
    const chunks = await Promise.all(batch.map(url => fetchText(url, signal)));
    i += batch.length;
    if (expected.name === 'mirror') for (let j = 0; j < batch.length; j++) {
      if (!new URL(batch[j]).pathname.split('/').at(-1).startsWith('webpack-')) continue;
      for (const path of lazyChunks(chunks[j])) {
        const url = new URL(`${base.pathname}_next/${path}`, base).href;
        if (!urls.includes(url)) urls.push(url);
      }
    }
    for (const id of missing) if (chunks.some(chunk => chunk.includes(id))) missing.delete(id);
  }
  if (missing.size) throw new Error(`Bundle missing configured contract ids: ${[...missing].join(', ')}`);
  return `HTTP 200; buildId ${build}; ${urls.length} bundles; ${expected.config?.pins?.length ?? 0} contract ids${expected.config?.skip ? `; NOTICE ${expected.config.skip}` : ''}`;
}

// Cloudflare builds the mirror on every master push, while Pages deploys only
// after CI, so the two disagree for a while around each merge. Longer than that
// is a mirror that failed to build or to follow a rollback.
export const MIRROR_DEPLOY_GRACE_MS = 60 * 60 * 1000;
const SHA = /^[0-9a-f]{7,40}$/;

async function compare(repo, token, base, head) {
  const response = await fetch(`https://api.github.com/repos/${repo}/compare/${base}...${head}`, {
    signal: AbortSignal.timeout(20000),
    headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  });
  if (response.status !== 200) throw new Error(`GitHub compare ${base}...${head}: HTTP ${response.status}`);
  return response.json();
}

/** Whether `sha` (full) is `build` (a full or short id). */
const isBuild = (sha, build) => typeof sha === 'string' && sha.startsWith(build);

/**
 * The first-parent line from `head` back to `base` (exclusive), newest first
 * (empty when they are the same commit), or undefined unless `head` descends
 * from `base` along it and every commit between them is listed. A branch
 * merged in sits off this line.
 */
async function firstParentLine(repo, token, base, head) {
  const { status, ahead_by: ahead, commits = [] } = await compare(repo, token, base, head);
  if (status === 'identical') return [];
  if (status !== 'ahead' || ahead !== commits.length) return undefined;
  const bySha = new Map(commits.map(commit => [commit.sha, commit]));
  const parents = new Set(commits.flatMap(commit => (commit.parents ?? []).map(parent => parent.sha)));
  const tips = commits.filter(commit => !parents.has(commit.sha));
  if (tips.length !== 1) return undefined;
  const line = [];
  for (let current = tips[0]; current; current = bySha.get(current.parents?.[0]?.sha)) {
    line.push(current);
    if (isBuild(current.parents?.[0]?.sha, base)) return line;
  }
  return undefined;
}

/**
 * Why a mirror on another commit is a deploy in flight, or undefined when it
 * is stale. Ahead: the mirror built a commit on master's own first-parent
 * line past the deployed one, which Pages has not deployed yet. Behind: Pages
 * deployed a master commit whose first-parent line passes the mirror's. Either way
 * the gap is timed from the first commit past the older side on that line
 * (usually a merge), so later merges do not extend it.
 */
export async function mirrorInFlight(expected, build, options = {}) {
  const { repo, token, now } = { repo: process.env.GITHUB_REPOSITORY ?? 'dashpay/yappr', token: process.env.GH_TOKEN, now: Date.now(), ...options };
  if (!/^[\w-]+(?:\.[\w-]+)*\/[\w-]+(?:\.[\w-]+)*$/.test(repo ?? '') || !SHA.test(build ?? '') || !SHA.test(expected.commit ?? '')) return undefined;
  let line = await firstParentLine(repo, token, expected.commit, 'master');
  if (!line) return undefined;
  let ahead = line.findIndex(commit => isBuild(commit.sha, build));
  let gap;
  if (ahead >= 0) {
    gap = line.length - ahead;
  } else {
    line = await firstParentLine(repo, token, build, expected.commit);
    if (!line?.length || !isBuild(line[0].sha, expected.commit)) return undefined;
    gap = line.length;
  }
  const age = now - Date.parse(line.at(-1).commit?.committer?.date ?? '');
  if (!(age >= 0 && age < MIRROR_DEPLOY_GRACE_MS)) return undefined;
  const minutes = Math.round(age / 60000);
  return ahead >= 0
    ? `deploy in flight: mirror buildId ${build} is ${gap} commit(s) ahead of deployed ${expected.buildId} on master, which moved ${minutes} min ago`
    : `deploy in flight: mirror buildId ${build} is ${gap} commit(s) behind deployed ${expected.buildId}, which moved past it ${minutes} min ago`;
}

export async function siteChecks(manifest, record) {
  for (const site of SITES) {
    await record(`site/${site.name}`, async () => {
      const expected = manifest?.sites?.find(entry => entry.name === site.name);
      if (!expected || expected.url !== site.url) throw new Error('Missing trusted deployment expectation; see docs/MONITORING.md');
      try {
        return await smokeSite(expected);
      } catch (error) {
        const inFlight = site.name === 'mirror' && error.build && await mirrorInFlight(expected, error.build).catch(() => undefined);
        if (inFlight) return { skip: `${inFlight}; ${error.message}` };
        throw error;
      }
    });
  }
}
