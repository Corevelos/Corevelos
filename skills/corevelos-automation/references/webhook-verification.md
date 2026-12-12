# Corevelos Webhook Signature Verification Reference

## 1. Delivery Headers

| Header | Format & Purpose |
| --- | --- |
| `x-corevelos-signature` | `sha256=<64-char-lowercase-hex>` — HMAC-SHA256 over `${timestamp}.${rawBody}` |
| `x-corevelos-timestamp` | Whole Unix seconds (enforce `<= 300` seconds drift to prevent replay) |
| `x-corevelos-event` | Event type (e.g., `sandbox.created`, `schedule.fired`, `schedule.failed`) |
| `x-corevelos-delivery` | Unique ID for this delivery attempt (use payload `id` to deduplicate logical events across retries) |

## 2. TypeScript Verification (`@corevelos/sdk`)

```ts
import {
  verifyWebhookSignature,
  WEBHOOK_SIGNATURE_HEADER,
  WEBHOOK_TIMESTAMP_HEADER,
} from '@corevelos/sdk'

// Pass the EXACT raw UTF-8 request body (never re-stringify parsed JSON)
const valid = verifyWebhookSignature({
  payload: rawBodyString,
  secret: process.env.COREVELOS_WEBHOOK_SECRET!,
  signature: req.headers[WEBHOOK_SIGNATURE_HEADER] as string,
  timestamp: req.headers[WEBHOOK_TIMESTAMP_HEADER] as string,
  toleranceSeconds: 300,
})
if (!valid) {
  res.statusCode = 401
  res.end('invalid signature')
  return
}
```

## 3. Python Verification (`corevelos`)

```python
from corevelos import (
    verify_webhook_signature,
    WEBHOOK_SIGNATURE_HEADER,
    WEBHOOK_TIMESTAMP_HEADER,
)

valid = verify_webhook_signature(
    payload=raw_body_bytes,
    secret=webhook_secret,
    signature=request.headers.get(WEBHOOK_SIGNATURE_HEADER, ""),
    timestamp=request.headers.get(WEBHOOK_TIMESTAMP_HEADER, ""),
    tolerance_seconds=300,
)
```

## 4. Schedule Cron Validation Rules

- **Format:** 5 space-separated numeric UTC fields: `<minute> <hour> <day-of-month> <month> <day-of-week>`.
- **Allowed:** Numbers, `*`, ranges (`1-5`), lists (`0,30`), steps (`*/15`).
- **Rejected:** 6-field seconds, `@hourly`/`@daily` macros, named months/weekdays (`MON`, `JAN`), or non-UTC timezone annotations.
- **Examples:**
  - Every hour at :00 UTC: `0 * * * *`
  - Weekdays at 02:30 UTC: `30 2 * * 1-5`
