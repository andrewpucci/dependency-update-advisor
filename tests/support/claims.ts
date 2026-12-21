import type { ReviewBinding, ReviewIdentity } from '../../src/event.js';

/**
 * A binding that carries only an identity, for tests of the in-memory claim store, which reads
 * nothing else from it.
 */
export function bindingOf(identity: ReviewIdentity): ReviewBinding {
  return { identity } as unknown as ReviewBinding;
}
