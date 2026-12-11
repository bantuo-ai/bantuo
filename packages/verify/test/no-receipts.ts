import type { VerifyOptions } from '../src/report.ts';

/**
 * GAP-200 (0.19.0): a log that holds no receipt, checked with no receipts file, is PARTIAL (`LOG_HOLDS_NO_RECEIPT`) unless
 * the person says their edge never got a receipt (`--no-receipts`). The fixtures of the tests that are not about check 7
 * model exactly that person (their edge predates receipts, or never ran), so their helpers give the word whenever no
 * receipts file is given. A test about check 7 itself calls `verifyText` without it.
 */
export const neverGotReceipt = (opts: VerifyOptions = {}): VerifyOptions =>
  opts.receiptsText !== undefined || (opts.receiptsTexts?.length ?? 0) > 0 || opts.noReceipts !== undefined ? opts : { noReceipts: true, ...opts };
