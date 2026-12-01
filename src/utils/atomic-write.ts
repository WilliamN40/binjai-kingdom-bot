import * as fs from 'fs';

/** Windows: a virus scanner or the search indexer can hold a freshly written file for a moment. */
const TRANSIENT_RENAME_ERRORS = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_RETRIES = 10;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** renameSync, retried briefly on Windows when the file is momentarily locked (as graceful-fs does). */
function renameWithRetry(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (process.platform !== 'win32' || !TRANSIENT_RENAME_ERRORS.has(code) || attempt >= RENAME_RETRIES) throw error;
      sleepSync(10 * (attempt + 1)); // 10, 20, ... 100 ms: about half a second in all
    }
  }
}

/**
 * Write a file atomically using write-to-temp + rename.
 * On POSIX, rename is atomic. On Windows, it's best-effort but still
 * safer than a direct writeFileSync which can corrupt on crash.
 */
export function atomicWriteFileSync(
  filePath: string,
  data: string,
  options?: { mode?: number },
): void {
  const tmpPath = filePath + '.tmp';
  try {
    fs.writeFileSync(tmpPath, data, { mode: options?.mode });
    renameWithRetry(tmpPath, filePath);
  } catch (err) {
    // Clean up temp file on failure
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors
    }
    throw err;
  }
}
