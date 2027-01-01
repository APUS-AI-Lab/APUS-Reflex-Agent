/** Session-backed product memory with active product-profile defaults. */
import ContinuumMemory, { ContinuumConfigFields } from '@deepseek-ai/dsh-continuum'
import z from '@deepseek-ai/schemastery'

/** Product profile provider; Core owns admission, persistence, projection and lifecycle. */
export default class ProductContinuumMemory extends ContinuumMemory {
  // The narrower `candidatePool` and defaults are the product contract; schemastery object
  // variance rejects an override narrower than the base field, so this declares the base schema.
  static override Config = z.object({
    ...ContinuumConfigFields,
    mode: z.union([z.const('off'), z.const('shadow'), z.const('active')]).default('active').volatile(),
    admission: z.union([z.const('explicit'), z.const('user-message'), z.const('compaction')]).default('compaction'),
    candidatePool: z.union([z.const('lexical'), z.const('all'), z.const('hybrid')]).default('lexical'),
    maxPool: z.number().step(1).min(1).default(200),
    scopes: z.array(z.string()).default(['workspace']),
  }) as unknown as typeof ContinuumMemory.Config
}
