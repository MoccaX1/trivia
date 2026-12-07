import appPackage from '../../../package.json';

export interface BuildInformation {
  version: string;
  buildId: string | null;
  builtAt: string | null;
  gitSha: string | null;
  dirty: boolean | null;
}

declare const TRIVIA_BUILD_INFO: BuildInformation | undefined;

export const frontendBuild: BuildInformation =
  typeof TRIVIA_BUILD_INFO === 'undefined'
    ? { version: appPackage.version, buildId: null, builtAt: null, gitSha: null, dirty: null }
    : TRIVIA_BUILD_INFO;

export function isBuildInformation(value: unknown): value is BuildInformation {
  if (!value || typeof value !== 'object') return false;
  const { version, buildId, builtAt, gitSha, dirty } = value as Record<string, unknown>;
  return (
    typeof version === 'string' &&
    version.length > 0 &&
    version.length <= 64 &&
    ((buildId === null && builtAt === null) ||
      (typeof buildId === 'string' &&
        /^[a-zA-Z0-9._-]{1,128}(?![\s\S])/.test(buildId) &&
        typeof builtAt === 'string' &&
        /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(builtAt) &&
        Number.isFinite(Date.parse(builtAt)))) &&
    (gitSha === null ||
      (typeof gitSha === 'string' && /^[0-9a-f]{7,12}(?![\s\S])/i.test(gitSha))) &&
    (dirty === null || typeof dirty === 'boolean')
  );
}
