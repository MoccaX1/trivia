import { describe, expect, it } from 'vitest';
import { isBuildInformation } from './build-information.js';

describe('diagnostic build information', () => {
  const artifact = {
    version: '0.1.0',
    buildId: 'example-build',
    builtAt: '2026-12-07T01:02:03Z',
    gitSha: 'abcdef123456',
    dirty: false,
  };

  it('accepts a stamped artifact and an unstamped watch process', () => {
    expect(isBuildInformation(artifact)).toBe(true);
    expect(
      isBuildInformation({
        version: '0.1.0',
        buildId: null,
        builtAt: null,
        gitSha: null,
        dirty: null,
      }),
    ).toBe(true);
  });

  it('rejects incomplete stamps, invalid dates, and untyped metadata', () => {
    expect(isBuildInformation({ ...artifact, buildId: null })).toBe(false);
    expect(isBuildInformation({ ...artifact, builtAt: 'yesterday' })).toBe(false);
    expect(isBuildInformation({ ...artifact, dirty: 'false' })).toBe(false);
    expect(isBuildInformation({ ...artifact, gitSha: '/work/tree' })).toBe(false);
    expect(isBuildInformation({ buildId: 'example-build' })).toBe(false);
  });
});
