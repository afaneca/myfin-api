import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { version } = require('../../package.json');

export type BuildInfo = {
  version: string;
  commit?: string;
  buildDate?: string;
};

/**
 * Reads the optional build-info.json written at deploy time (see scripts/write-build-info.sh).
 * Missing or invalid files are ignored, so Docker images and local dev report only the version.
 */
export function loadBuildInfo(
  path: string | URL = new URL('../../build-info.json', import.meta.url),
  appVersion: string = version
): BuildInfo {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    const commit =
      typeof data?.commit === 'string' && data.commit.trim() ? data.commit.trim() : undefined;
    const buildDate =
      typeof data?.date === 'string' && data.date.trim() ? data.date.trim() : undefined;
    return { version: appVersion, ...(commit && { commit }), ...(buildDate && { buildDate }) };
  } catch {
    return { version: appVersion };
  }
}

/** Version plus commit as SemVer build metadata, e.g. 5.6.0+abc1234. */
export function displayVersion(info: BuildInfo): string {
  return info.commit ? `${info.version}+${info.commit}` : info.version;
}

export const buildInfo = loadBuildInfo();
