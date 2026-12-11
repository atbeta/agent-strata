/**
 * An errored Solid resource throws when read, which unmounts the whole window.
 *
 * A refresh that fails must not throw away the last answer. Successful reads
 * are remembered here because Solid's `latest` getter also throws once the
 * resource is errored. The first load has no previous answer, and that one
 * still reads as nothing — the error page is for a view that never arrived,
 * not for one that blinked.
 */
const previous = new WeakMap<object, unknown>();

export function settled<T>(resource: {
  error: unknown;
  (): T | undefined;
  /** Last value that resolved. Absent on the stand-ins tests build. */
  latest?: T;
}): T | undefined {
  try {
    if (!resource.error) {
      const value = resource();
      previous.set(resource, value);
      return value;
    }
  } catch {
    // Fall through to the last good value.
  }
  if (previous.has(resource)) return previous.get(resource) as T | undefined;
  try {
    return resource.latest;
  } catch {
    // Solid's `latest` throws on an errored first load too.
    return undefined;
  }
}
