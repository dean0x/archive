/** The two sets of rules for a model program. macOS and Linux use the same rules. */
export type SystemName = 'posix' | 'windows';

/** Map the platform name from Node to the rules for that system. */
export const systemOf = (platform: string): SystemName => platform === 'win32' ? 'windows' : 'posix';

/** Search path separator, child variables, temp roots in order of use and time limit for a probe. */
export const SYSTEMS = Object.freeze({
  posix: Object.freeze({
    separator: ':',
    childVariables: Object.freeze(['HOME', 'USER', 'LANG', 'TMPDIR']),
    tempVariables: Object.freeze(['TMPDIR']),
    defaultTempRoot: '/tmp',
    probeMs: 2_000,
  }),
  windows: Object.freeze({
    separator: ';',
    childVariables: Object.freeze([
      'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'SystemDrive', 'LANG',
    ]),
    tempVariables: Object.freeze(['TEMP', 'TMP']),
    defaultTempRoot: 'C:\\Windows\\Temp',
    // The first start of a large program can take longer on Windows.
    probeMs: 10_000,
  }),
});
