# Combined performance pass review, 25 December 2026

Reviewed the four worker logs and assembled changes from dcf5cde through cf84cce.
The vendored foundation/atum tree is unchanged. This is a local review checkpoint only.

## Corrections

- Stop scheduling uploads on failure and await in-flight workers. Propagate even an undefined rejection from storage. Dispose of the Brotli decoder on upstream read failure and cancel unusable staging responses.
- Limit Mira badge suppression to explicit fee exclusions. Word overlap alone dropped the fee warning for “Contact management for taxes and fees.” and could replace an unrelated numeric fact with its note. Unrecognized phrasing deliberately keeps the warning.
- Release pack memoryviews before exception unwinding closes the mapping. Malformed textures previously raised BufferError over the original decoder error and left a file open. Keep the B6 whole-word scan for Unicode building names that cannot be encoded in Latin-1.
- Preserve seeded frame-to-frame alignment samples while batching the SVDs. Score and round probe locations at the original precision. The previous batched sampler changed inliers on 8 of 10 noisy trials. Both comparisons now match the base.
- Save hero frames inside the extraction workers. Collecting every full-resolution frame before saving retained memory proportional to the walkthrough length. Only the ordered metadata now survives each worker.

## Verification and handoff

Initial serial run passed contracts, ops, all five Python suites, app typecheck, zero-warning lint, all 30 Vitest files with PG17, production build, three static checks and the offline smoke bake. Focused regression cases passed for batch failure, interrupted storage, fee notes, Unicode, malformed packs, sampling and rounding. Differential checks matched 8,192 encoding decisions and 3,205 phrase queries. The engine approval cache assumes the existing immutable inventory contract. A live tour still requires a fresh database lookup.

The final serial gate on this checkpoint repeats these suites, compiles the smoke fixture offline with baked lighting, exports both profiles and runs the full native and Chromium verifier. Use the coordinator's retained result for the exact commit and final counts. Fixture coverage does not establish bitwise equality on every possible camera input, natural-language paraphrase or physical handset.
