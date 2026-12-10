import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { displayVersion, loadBuildInfo } from '../../src/config/buildInfo.js';
import { isSameMajorVersion } from '../../src/utils/textUtils.js';

const writeTmp = (content: string) => {
  const file = join(mkdtempSync(join(tmpdir(), 'build-info-')), 'build-info.json');
  writeFileSync(file, content);
  return file;
};

describe('buildInfo', () => {
  it('returns only the version when the file is missing', () => {
    const info = loadBuildInfo(join(tmpdir(), 'does-not-exist', 'build-info.json'), '5.6.0');
    expect(info).toEqual({ version: '5.6.0' });
    expect(displayVersion(info)).toBe('5.6.0');
  });

  it('adds commit and build date from the file', () => {
    const info = loadBuildInfo(writeTmp('{"commit":"abc1234","date":"2026-12-10"}'), '5.6.0');
    expect(info).toEqual({ version: '5.6.0', commit: 'abc1234', buildDate: '2026-12-10' });
    expect(displayVersion(info)).toBe('5.6.0+abc1234');
  });

  it('ignores an invalid file', () => {
    expect(loadBuildInfo(writeTmp('not json'), '5.6.0')).toEqual({ version: '5.6.0' });
  });

  it('keeps the displayed version compatible with the backup major check', () => {
    expect(isSameMajorVersion('5.6.0+abc1234', '5.7.0')).toBe(true);
  });
});
