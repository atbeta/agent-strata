/**
 * An errored Solid resource throws when read, which unmounts the whole window.
 *
 * A refresh that fails must not throw away the last answer. That is what
 * replaced a transcript the reader was in the middle of with a red
 * "can't reach the service" page the moment a probe timed out. The first
 * load has no previous answer, and that one still reads as nothing — the
 * error page is for a view that never arrived, not for one that blinked.
 */
export function settled<T>(resource: {
  error: unknown;
  (): T | undefined;
  /** Last value that resolved. Absent on the stand-ins tests build. */
  latest?: T;
}): T | undefined {
  if (!resource.error) return resource();
  return resource.latest;
}
