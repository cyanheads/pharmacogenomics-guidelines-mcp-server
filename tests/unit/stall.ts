/**
 * @fileoverview Fetch fake for a source that never answers.
 * @module tests/unit/stall
 */

/** Never answer; end only when the request is aborted, with the abort reason. */
export function stall(_input: unknown, init: RequestInit): Promise<Response> {
  return new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
  });
}
