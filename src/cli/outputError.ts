// A pipeline consumer may close its end after reading enough output. The command status still applies.
export function handleOutputError(error: NodeJS.ErrnoException): void {
  // macOS pipe-backed stdio may report ENOTCONN after the reader disconnects.
  if (error.code !== 'EPIPE' && error.code !== 'ENOTCONN') throw error;
}
