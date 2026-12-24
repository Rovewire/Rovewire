import { appendFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const SIX_PART_VERSION = /^[0-9]{1,6}(\.[0-9]{1,6}){5}$/;

function dateParts(now) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Shanghai', year: '2-digit', month: '2-digit', day: '2-digit',
  }).formatToParts(now);
  const get = type => parts.find(p => p.type === type)?.value;
  return { yy: get('year'), mmdd: get('month') + get('day') };
}

function normalizeTags(remoteTags) {
  const list = typeof remoteTags === 'string' ? remoteTags.split(/\r?\n/) : (remoteTags || []);
  const names = new Set();
  for (const raw of list) {
    let name = String(raw).trim();
    if (/\s/.test(name)) name = name.split(/\s+/).pop();
    if (!name) continue;
    if (name.startsWith('refs/tags/')) name = name.slice('refs/tags/'.length);
    if (name.endsWith('^{}')) name = name.slice(0, -3);
    if (name) names.add(name);
  }
  return names;
}

export function deriveVersions({ baseVersion, now = new Date(), remoteTags = [], pairedVersion }) {
  if (typeof baseVersion !== 'string' || !/^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$/.test(baseVersion)) {
    throw new Error('baseVersion must be three numeric parts such as 0.0.1');
  }
  if (pairedVersion !== undefined && pairedVersion !== null && pairedVersion !== '') {
    if (!SIX_PART_VERSION.test(pairedVersion)) {
      throw new Error('pairedVersion must be six numeric parts such as 0.0.1.26.1224.1');
    }
    if (!pairedVersion.startsWith(baseVersion + '.')) {
      throw new Error('pairedVersion must start with base_version ' + baseVersion);
    }
    const parts = pairedVersion.split('.');
    return {
      baseVersion, releaseVersion: pairedVersion, adapterVersion: pairedVersion,
      yy: parts[3], mmdd: parts[4], n: Number(parts[5]),
    };
  }
  const { yy, mmdd } = dateParts(now);
  const suffix = new RegExp('\\.' + yy + '\\.' + mmdd + '\\.(\\d+)$');
  let max = 0;
  for (const tag of normalizeTags(remoteTags)) {
    const match = tag.match(suffix);
    if (match) max = Math.max(max, Number(match[1]));
  }
  const n = max + 1;
  const releaseVersion = `${baseVersion}.${yy}.${mmdd}.${n}`;
  // The Adapter release shares the full six-part release version; no three-part suffix is derived.
  const adapterVersion = releaseVersion;
  return { baseVersion, releaseVersion, adapterVersion, yy, mmdd, n };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    'github-output': { type: 'string' },
    'tags-file': { type: 'string' },
    'base-version': { type: 'string' },
    'now': { type: 'string' },
    'paired-version': { type: 'string' },
  } });
  const config = JSON.parse(readFileSync(resolve(root, 'release.config.json'), 'utf8'));
  const remoteTags = values['tags-file']
    ? readFileSync(values['tags-file'], 'utf8')
    : execFileSync('git', ['ls-remote', '--tags', 'origin'], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
  const result = deriveVersions({
    baseVersion: values['base-version'] || config.base_version,
    now: values.now ? new Date(values.now) : new Date(),
    remoteTags,
    pairedVersion: values['paired-version'],
  });
  if (values['github-output']) {
    appendFileSync(values['github-output'], `release_version=${result.releaseVersion}\nadapter_version=${result.adapterVersion}\n`);
  }
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
