/**
 * @fileoverview Operator configuration for page limits and the genetic panel size limit.
 * @module config/server-config
 */
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

const schema = z.object({
  clampLimits: z.stringbool().default(true),
  largeGenePanels: z.stringbool().default(true),
});
let config: z.infer<typeof schema> | undefined;

/** Validate once at startup and reuse the same limits for every request. */
export function getServerConfig() {
  config ??= parseEnvConfig(schema, {
    clampLimits: 'PGX_CLAMP_LIMITS',
    largeGenePanels: 'PGX_LARGE_GENE_PANELS',
  });
  return config;
}
