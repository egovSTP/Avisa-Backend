# Unitel A2P: how every answer maps to a delivery outcome

How the SMS handler ([src/channels/sms/unitel-handler.ts](../../../src/channels/sms/unitel-handler.ts),
`mapUnitelResult`) turns each Unitel answer into a handler outcome (T1.4 contract,
[src/channels/handler.ts](../../../src/channels/handler.ts)). Source: [a2p-api.md](a2p-api.md);
open questions: [review.md](review.md). The unit test
`src/channels/sms/unitel-handler.test.ts` checks this table row by row.

Outcomes: **sent** = Unitel accepted it (never "delivered": Unitel gives no proof of delivery);
**failed** = final, not retried; **retry** = the job runs again with back-off, up to
`DELIVERY_SMS_MAX_ATTEMPTS`. **Ambiguous** = Unitel may have taken the message although no
answer says so (see below). **Alert** = a fault in Avisa's own configuration: every SMS will
fail the same way until someone fixes it, so it is logged at `error` with
`alert: "unitel-config"`.

`providerStatus` (stored on the delivery event) is the `ResponseCode` when Unitel answered
with one, otherwise `HTTP <status>`, otherwise the transport problem (`timeout`,
`connection ECONNRESET`, ...).

## Answers from Unitel

| Unitel answer                                 | Outcome | Error code                 | Ambiguous | Alert | Documented?                      |
| --------------------------------------------- | ------- | -------------------------- | --------- | ----- | -------------------------------- |
| HTTP 2xx, `ResponseCode` 1                    | sent    |                            |           |       | yes                              |
| `ResponseCode` -2 (token / ClientID mismatch) | failed  | `UNITEL_-2`                |           | yes   | yes                              |
| `ResponseCode` -100 (calling IP rejected)     | failed  | `UNITEL_-100`              |           | yes   | yes                              |
| any other `ResponseCode` with HTTP 2xx        | failed  | `UNITEL_<code>`            |           |       | **no** (see Q1)                  |
| HTTP 2xx, body unreadable or not this shape   | retry   | `UNITEL_UNREADABLE_ANSWER` | yes       |       | no                               |
| HTTP 400                                      | failed  | `UNITEL_HTTP_400`          |           | yes   | yes (malformed request)          |
| HTTP 401                                      | failed  | `UNITEL_HTTP_401`          |           | yes   | yes (invalid credentials)        |
| HTTP 403                                      | failed  | `UNITEL_HTTP_403`          |           | yes   | no                               |
| HTTP 404                                      | retry   | `UNITEL_HTTP_404`          |           | yes   | yes (resource not found; see Q2) |
| HTTP 408                                      | retry   | `UNITEL_HTTP_408`          |           |       | no                               |
| HTTP 429 (throttled)                          | retry   | `UNITEL_HTTP_429`          |           |       | **no** (see Q3)                  |
| any other HTTP 4xx                            | failed  | `UNITEL_HTTP_<status>`     |           |       | no                               |
| HTTP 500, 502, 503 and other 5xx              | retry   | `UNITEL_HTTP_<status>`     |           |       | 500 yes; the rest no (see Q4)    |
| HTTP 504                                      | retry   | `UNITEL_HTTP_504`          | yes       |       | no                               |
| HTTP 1xx / 3xx (redirects are not followed)   | retry   | `UNITEL_HTTP_<status>`     |           | yes   | no                               |

A documented refusal (`-2`, `-100`) is final whatever HTTP status it comes with. Anything
else is read by HTTP status first.

## No answer

The client knows whether the whole request had been written to the connection. Before
that, Unitel cannot have it, and a retry is safe; after that, it may have sent the SMS.

| What happened                                                    | Outcome | Error code               | Ambiguous |
| ---------------------------------------------------------------- | ------- | ------------------------ | --------- |
| No connection within `UNITEL_CONNECT_TIMEOUT_MS` (or DNS hangs)  | retry   | `UNITEL_CONNECT_TIMEOUT` |           |
| `UNITEL_TIMEOUT_MS` reached before the request was fully written | retry   | `UNITEL_CONNECT_TIMEOUT` |           |
| Connection refused, DNS failure, reset before the request left   | retry   | `UNITEL_UNREACHABLE`     |           |
| `UNITEL_TIMEOUT_MS` reached after the request was sent           | retry   | `UNITEL_TIMEOUT`         | yes       |
| Connection dropped after the request was sent, before the answer | retry   | `UNITEL_CONNECTION_LOST` | yes       |
| The worker gave up on the job (pg-boss expiry) after sending     | retry   | `UNITEL_ABORTED`         | yes       |
| The worker gave up on the job before sending                     | retry   | `UNITEL_ABORTED`         |           |

## Errors Avisa sets without calling Unitel

| Situation                                                   | Outcome | Error code           | Alert |
| ----------------------------------------------------------- | ------- | -------------------- | ----- |
| The delivery's Sender ID has no account in `UNITEL_SENDERS` | failed  | `UNITEL_NO_ACCOUNT`  | yes   |
| No recipient phone                                          | failed  | `SMS_NO_RECIPIENT`   |       |
| Phone not 8 to 15 digits once the `+` is removed            | failed  | `SMS_INVALID_NUMBER` |       |
| Content purged before the first attempt                     | failed  | `CONTENT_PURGED`     |       |

## Ambiguous answers: at most one resend

Unitel has no status query and no delivery report (review.md, gap 1), so the handler has no
`poll()`. An ambiguous answer is handled like this:

1. The first ambiguous attempt is `retry` with `ambiguous: true` and no reference. The worker
   counts it (`deliveries.ambiguous_attempts`) and runs the job again. The next run sends the
   SMS once more **with the same SerialNo**. The possible duplicate is logged
   ("resending once").
2. After that, any `retry` (ambiguous or not) carries the SerialNo as `providerRef`. The
   worker stores it, and on the next run, finding a reference and no `poll()`, leaves the
   delivery `queued` with `last_error = AWAITING_DELIVERY_REPORT`. It is never sent a third
   time. Only a delivery report (T2.3, if Unitel ever offers one) or an operator settles it.
3. If the attempts run out on an ambiguous answer, the worker does the same instead of
   marking the delivery `failed`: the SMS may have gone, so `failed` would report a failure
   Avisa did not get.

If Unitel de-duplicates on SerialNo (review.md, question 3), the resend in step 1 is
harmless. If it does not, a recipient can receive the same SMS twice in that one case.

## SerialNo and providerRef

Avisa chooses the SerialNo: `UNITEL_SERIAL_PREFIX` (default `1`) followed by the
delivery's `provider_serial`, zero-padded to 12 digits, e.g. `1000000000042`. It is unique,
the same on every attempt, at most 15 digits (exact even if Unitel reads it as a number),
and never starts with 0. When Unitel accepts, the SerialNo becomes the delivery's
`provider_reference`. If Unitel echoes a different one, Avisa keeps its own and logs a
warning.

## Questions for you (codes the documentation does not explain)

- **Q1. Undocumented `ResponseCode`s** (invalid number, barred number, insufficient balance,
  sender not allowed, throttling...). Mapped to `failed UNITEL_<code>` so that an unknown
  refusal is never retried and never sent twice. Some of these may be temporary
  (balance, throttling) and should be `retry` once Unitel lists them (review.md, question 4).
- **Q2. HTTP 404** retries (as proposed in review.md). The endpoint is fixed, so a 404 most
  likely means a wrong `UNITEL_BASE_URL`, which retrying will not fix; it only delays the
  failure by the back-off. Keep as retry, or fail at once?
- **Q3. Throttling.** Unitel documents no throttling signal. 429 is mapped to retry in case
  their ESB uses it. If Unitel throttles with a `ResponseCode` instead, it would fall under Q1
  and fail.
- **Q4. HTTP 500** is a plain retry: up to `DELIVERY_SMS_MAX_ATTEMPTS` sends if each one
  answers 500. If their ESB can answer 500 after the SMS has gone to the SMSC, it should be
  ambiguous (at most one resend), like 504.
- **Q5. JSON types.** Avisa sends `SerialNo` and `Msisdn` as JSON strings. The documentation's
  example leaves them unquoted and answers with numbers. Unitel should confirm strings are
  accepted (review.md, question 7).
