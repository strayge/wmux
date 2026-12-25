/**
 * What a WSL distro name may be, in one place for the code that puts one in an argv or reads one out of a
 * `\\wsl.localhost\<distro>\...` path. A name is handed to `wsl.exe -d`, so it must not be able to read as an
 * option (no leading `-`) or carry whitespace, a separator or a control character.
 *
 * The CLI (src/cli/wmux.ts) is a standalone script that imports nothing from here, so it keeps a copy of the
 * same rule for `--wsl-distro`; tests/unit/wsl-distro.test.ts holds the two to the same samples.
 */

/** The longest distro name a target may name (`wslDistro`, `--wsl-distro`). */
export const MAX_WSL_DISTRO_LENGTH = 64;

const DISTRO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** True when `name` has only the characters a distro name may have (the length is the caller's to limit). */
export function isWslDistroName(name: string): boolean {
  return DISTRO_NAME.test(name);
}

/** Unsupported distro spellings must reach a clear launch refusal, not a home-directory fallback. */
export function isWslUncCandidate(p: string): boolean {
  return /^[\\/]{2}(?:wsl\.localhost|wsl\$)(?:[\\/]|$)/i.test(p);
}

/** A WSL share retains its distro identity until the launch selects that distro. */
export function parseWslUnc(p: string): { distro: string; posix: string } | null {
  const match = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)((?:[\\/].*)?)$/i.exec(p);
  if (!match || !isWslDistroName(match[1])) return null;
  const posix = match[2].replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/(.)\/$/, '$1');
  return { distro: match[1], posix: posix === '' ? '/' : posix };
}
