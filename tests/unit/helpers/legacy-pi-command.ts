import { detectShellFamily } from '../../../src/shared/agent-launcher';

/** Preserve retired output bytes independently from the production migration. */
export function legacyPiCommand(args = '', shell?: string): string {
  const suffix = args ? ` ${args}` : '';
  switch (detectShellFamily(shell)) {
    case 'powershell': return `if ($env:WMUX_PI_EXTENSION) { pi --extension "$env:WMUX_PI_EXTENSION"${suffix} } else { pi${suffix} }`;
    case 'cmd': return `if defined WMUX_PI_EXTENSION (pi --extension "%WMUX_PI_EXTENSION%"${suffix}) else (pi${suffix})`;
    case 'posix': return `sh -c 'if test -n "$WMUX_PI_EXTENSION"; then exec pi --extension "$WMUX_PI_EXTENSION" "$@"; else exec pi "$@"; fi' sh${suffix}`;
  }
}
