// Injectable side effects and ordered reads. Tests can supply local process and network substitutes.

/** Runs a program without a shell. `code` is null when the process was killed by a signal. */
export type ExecFn = (
  file: string,
  args: string[],
  opts: { timeoutMs: number; env?: Record<string, string>; cwd?: string },
) => Promise<{ stdout: string; stderr: string; code: number | null; signal: string | null }>;

/** Fetches one URL; `finalUrl` is where redirects ended. */
export type Fetcher = (url: URL) => Promise<{ status: number; contentType: string; body: string; finalUrl: string }>;

/** Each reader takes its next item only after its previous read settles. Readers may share an iterator. */
export function readInOrder<T>(pending: Iterator<T>, read: (item: T) => Promise<unknown>): Promise<void> {
  const item = pending.next();
  if (item.done) return Promise.resolve();
  return read(item.value).then(() => readInOrder(pending, read));
}
