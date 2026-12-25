import fs from 'fs';
import { randomUUID } from 'crypto';

export const MAX_INTEGRATION_FILE_BYTES = 2 * 1024 * 1024;

/** Never block the desktop on a FIFO or load an arbitrarily large agent file. */
export function readIntegrationFile(file: string, followLinks = false): string | null {
  try {
    const stat = followLinks ? fs.statSync(file) : fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_INTEGRATION_FILE_BYTES) throw new Error('Expected a regular integration file up to 2 MiB');
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`Cannot read integration file ${file}: ${(error as Error).message}`, { cause: error });
  }
}

/** Replace shared config only after the complete file has been written beside it. */
export function writeIntegrationFile(file: string, text: string): void {
  const existing = fs.lstatSync(file, { throwIfNoEntry: false });
  if (existing && !existing.isFile()) throw new Error(`Not a regular integration file: ${file}`);
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx', mode: 0o600 });
    if (existing) fs.chmodSync(tmp, existing.mode & 0o777);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
