export type SystemName = 'posix' | 'windows';

export const systemOf = (platform: string): SystemName => platform === 'win32' ? 'windows' : 'posix';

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
    probeMs: 10_000,
  }),
});
