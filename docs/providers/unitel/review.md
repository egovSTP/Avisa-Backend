# Unitel A2P SMS API — review for T2.1, T2.2 and T2.3

What [a2p-api.md](a2p-api.md) (Unitel's documentation, received 2026-12-14) and Unitel's
covering e-mail of the same day mean for Avisa, and what we still need from Unitel.

## What the e-mail adds

Unitel opened two "SMSGW" accounts for Avisa, one per Sender ID: **GOV.ST** and
**IMPOSTOS**. The Sender ID is bound to the account, which is why `send_sms` has no
sender field.

| Field                                | GOV.ST  | IMPOSTOS |
| ------------------------------------ | ------- | -------- |
| `UserName`, `CanalCode`, `RolesName` | shared  | shared   |
| `Password`                           | shared  | shared   |
| `ClientID`                           | its own | its own  |
| `TokenID`                            | its own | its own  |

The values are **not** recorded in this repository (CLAUDE.md rule 7). They go in
environment variables (the vault in production). The tokens were sent through a separate
private channel. The password was in the e-mail body: ask Unitel to rotate it and to send
the new one through the same private channel as the tokens.

Consequence for Avisa: an `sms_senders` row maps to one Unitel account. The SMS handler
picks the account (ClientID + TokenID) from the delivery's sender, so the credentials are
configured per sender, for example `UNITEL_ACCOUNTS` = a JSON map from Sender ID to the
env var names holding its ClientID and TokenID. T2.2's "three sender ids" are now two
known ones (GOV.ST, IMPOSTOS). The third is **INIC**: INIC's own A2P account, already used
by INIC's earlier SMS gateway (the `sms-gateway` project), with its own ClientID and TokenID.
T2.2 seeds whatever `UNITEL_SENDERS` lists (`npm run senders:seed`).

Open point: that gateway's request uses its own `UserID`, `UserName`, `CanalCode`,
`RolesName` and password, not necessarily the ones shared by GOV.ST and IMPOSTOS. Avisa's
configuration assumes those are shared by every account. If INIC's differ, the credentials
must become per account (`UNITEL_SENDER_<KEY>_*`), or Unitel must move INIC onto Avisa's
SMSGW credentials.

## What the documentation tells us

- One endpoint, `POST {base}/send_sms`, JSON. Credentials travel in the body
  (`RequestHeader`), not in headers. The field names must be spelled as Unitel does
  (`Autorization`).
- **We choose `SerialNo`** and Unitel echoes it back. It comes from the delivery's
  `provider_serial` (unique, assigned when the delivery is stored), so every retry reuses it
  (CLAUDE.md rule 4). It becomes the delivery's `provider_reference` once Unitel accepts.
  It is not stored as the reference before the first attempt, because a reference tells the
  worker to stop sending (T1.4). Whether Unitel de-duplicates on it is question 3.
- The answer is a JSON **array** of one object. `ResponseCode` 1 = accepted. Documented
  failures: `-2` (token does not match the ClientID), `-100` (calling IP rejected), and
  HTTP 400, 401, 404 and 500.
- `Msisdn` is the number with its country code and no `+` (the example answer gives it as
  a JSON number). Avisa stores E.164 (`+2399912345`), so the handler sends `2399912345`.

## Proposed outcome mapping (to confirm)

Implemented in T2.1. The complete table, with the cases below and the ones the
documentation does not cover, is in [status-mapping.md](status-mapping.md).

| Unitel answer                         | Handler outcome | Error code        |
| ------------------------------------- | --------------- | ----------------- |
| HTTP 200, `ResponseCode` 1            | `sent`          |                   |
| `ResponseCode` -2 (token / ClientID)  | `failed`        | `UNITEL_-2`       |
| `ResponseCode` -100 (IP rejected)     | `failed`        | `UNITEL_-100`     |
| any other `ResponseCode`              | `failed`        | `UNITEL_<code>`   |
| HTTP 400                              | `failed`        | `UNITEL_HTTP_400` |
| HTTP 401                              | `failed`        | `UNITEL_HTTP_401` |
| HTTP 404                              | `retry`         | `UNITEL_HTTP_404` |
| HTTP 5xx, connection refused or reset | `retry`         | `UNITEL_HTTP_5xx` |
| Timeout after the request was sent    | `retry` + ref   | `UNITEL_TIMEOUT`  |

`-2`, `-100` and 401 are configuration faults on our side. They fail the message (we never
report success we did not get) and must raise an alert, because every message will fail
until someone fixes the configuration. An unknown `ResponseCode` fails rather than retries,
so that an undocumented refusal can never be sent twice; question 6 asks for the full list.

## Gaps and risks

1. **No delivery status.** There is no status query and no delivery report (DLR). Without
   one, an SMS never becomes `delivered` (CLAUDE.md rule 3): T2.3 built only the
   provider-independent part (a confirmation window that records `unconfirmed`, and
   `settle()` for reports), and every SMS ends unconfirmed until Unitel offers one. The
   live answer `70001 "Queued for later delivery"` (status-mapping.md) shows Unitel knows
   more than `send_sms` tells us. An ambiguous timeout cannot be checked either: the handler has no `poll`, so such a
   delivery stays `queued` with `AWAITING_DELIVERY_REPORT` (see T1.4).
2. **Plain HTTP on port 80** over the internet, with the password and token in every
   request body. Not acceptable for a government service in production: HTTPS, or a
   private link or VPN to Unitel.
   - Update 2026-12-16: the same endpoint answers over HTTPS on 443,
     `https://esb.uniteltmais.cv/smsa2pEmpresarial`, and INIC's existing sms-gateway uses
     it. From INIC's network port 80 does not even connect (UNITEL_CONNECT_TIMEOUT), while
     443 does. Use the HTTPS URL.
3. **The host is in Cabo Verde** (`.cv`, Unitel T+), and the example number starts with
   238, Cabo Verde's country code. Is this the right endpoint for São Tomé and Príncipe
   (239), or a shared group gateway?
4. **IP allowlist.** `-100` means Unitel allows only registered IPs. Avisa's egress IP (the
   INIC data centre) must be registered, and `RemoteHost.RemoteIP` set to it.
5. Nothing about message length, encoding (GSM-7 or UCS-2), concatenation or how parts are
   counted and charged. T1.5 and T2.2 assume 160/153.
6. Nothing about rate limits or throttling, or a list of `ResponseCode` values beyond the
   two above.

## Questions for Unitel

1. Is there a delivery report (callback to us) or a status query by `SerialNo`? If a
   callback, how is it authenticated, from which IPs, and with which status codes?
   - What does `ResponseCode` 70001 "Queued for later delivery" mean exactly? How long
     does Unitel keep trying, and is the outcome reported anywhere? Is it billed?
2. Is `esb.uniteltmais.cv` the production endpoint for STP numbers? HTTPS works (see
   above): is it supported for production, and is there a private link? Is there a test
   environment?
3. Format and limits of `SerialNo` (digits only? maximum length?). Must it be unique per
   ClientID? Is a repeated `SerialNo` rejected or ignored (so that a retry never sends
   twice)?
4. The full list of `ResponseCode` values: invalid number, blocked or barred number,
   insufficient balance, throttling, sender not allowed.
5. Is `TokenID` permanent, or does it expire? How do we rotate it?
6. Which IP must go in `RemoteHost.RemoteIP`? Which IPs must we register?
7. Maximum message length; GSM-7 and Unicode support; how multi-part messages are counted
   and billed; is `Msisdn` sent as a string or a number?
   - **When is a message billed?** Avisa counts usage when Unitel accepts it
     (`ResponseCode` 1, status `sent`), per Sender ID account (T2.2). Is that when Unitel
     bills, or only on delivery? Is a message that is accepted but never delivered billed?
     Is each part billed as one SMS?
8. Rate limit per account. Timeout we should use.
9. Rotate the password that came in the e-mail, and send the new one privately.
