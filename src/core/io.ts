// Injectable side effects (types only), so tests never spawn cf or touch the network.

/** Runs a program without a shell. `code` is null when the process was killed by a signal. */
export type ExecFn = (
  file: string,
  args: string[],
  opts: { timeoutMs: number; env?: Record<string, string>; cwd?: string },
) => Promise<{ stdout: string; stderr: string; code: number | null; signal: string | null }>;

/** Fetches one URL; `finalUrl` is where redirects ended. */
export type Fetcher = (url: URL) => Promise<{ status: number; contentType: string; body: string; finalUrl: string }>;
