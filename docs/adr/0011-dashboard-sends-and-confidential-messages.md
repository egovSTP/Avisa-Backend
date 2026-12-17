# 0011. Sending from the dashboard, and confidential messages

- Status: proposed
- Date: 2026-12-16 (T9.1 and T9.2 decisions added 2026-12-16)

## Context

Until now only State systems create notifications, through the PDI with their API key
(ADR 0003, ADR 0004); people use the dashboard to configure and to look (ADR 0006). INIC
and the institutions also need to send a message by hand: one person, now, without a
system integration. Some of these messages are confidential (a decision, a personal
situation, a document reference) and go to one named person.

SMS and e-mail are not confidential channels: the text crosses operators and mail
servers, sits in inboxes on phones and computers others may share, and a mistyped address
sends it to a stranger. The in-app inbox is the one place where only the right person,
signed in with Autentica, reads a message (rule 5: identity from the token).

## Decision

**Dashboard sends.** A person with the INIC administrator or institution manager profile
sends from the dashboard, through `POST /admin/notifications` (session cookie and
anti-CSRF, ADR 0006), **on behalf of one system** they can manage: an administrator any
system, a manager only the systems of their institution. The system id in the body is a
choice checked against the session's scope, never an identity taken on trust (rule 1).
Everything else is the API's: the same validation, the system's senders and templates
(rule 5), its limits, idempotency (the page sends one key per message it composes), the
queue and the workers (rule 2). The notification records `origin = dashboard` and who sent
it (the Autentica `sub` and name); the delivery log and Início show it like any other.
One recipient per send (a phone, an e-mail, an Autentica person; in-app also a group, as
ADR 0010); a published template with its variables, or free text.

**How dashboard sends behave (T9.1).**

1. **No webhook to the system.** A dashboard send is not the system's request: its
   integration would get events for notification ids it never created. Like a test send
   (T4.1), it gets no webhook. It still counts in the system's usage and limits, and the
   delivery log and Início show it.
2. **Idempotency keys apart from the system's.** The page's key for a message is stored as
   `dashboard:<key>` under the system, so it never meets a key the system's integration
   used: no false repeat, no 409 from someone else's request.
3. **The person lookup is `GET /admin/people?email=`, and the address never reaches a log.**
   The address is in the query, so the query string of that path is left out of Avisa's
   request log (whatever the answer, 401 and 403 included) and of the load balancer's
   access log (its own `log_format`, without the query or the Referer). The lookup's own
   log line says who looked and how many were found, never the address.
4. **A manager who chooses another institution's system gets 403.** The rest of the admin
   API answers 404 for what is out of a manager's scope; here the choice of system is the
   point of the request, and a clear refusal helps more than a "not found" that hides
   nothing (the manager knows the system they picked).
5. **Who may find whom.** An administrator finds any person of the realm. An institution
   manager finds only the people of their institution, by Autentica's rule (the
   institution attribute has exactly one value, the institution's id: the rule group
   recipients use); anyone else is "not found" (404), with no hint that the address has an
   account. Every lookup, found or not, counts against a per-person hourly limit
   (`PEOPLE_LOOKUP_HOURLY_LIMIT`), so the lookup cannot be used to test addresses in bulk.

**Confidential messages.** A send marked `confidential`:

- needs an **Autentica person** (`recipient.userId`), never a group. The page finds them
  by exact e-mail through the Keycloak Admin API client of ADR 0010 and shows only a
  masked name to confirm; a person without an Autentica account cannot receive one;
- puts the content **only in that person's inbox**. SMS and e-mail, if chosen, carry a
  fixed notice instead ("Tem uma nova mensagem de <sistema>. Entre no Avisa para a ler."),
  with a plain link to the inbox page and **no token in it** (no magic links: the person
  signs in with Autentica). The notice e-mail goes to the address Autentica holds, not to
  one typed in the dashboard;
- **encrypts the content at rest** (title, body, variables, the stored text) with
  AES-256-GCM under a key from the environment (`CONTENT_ENCRYPTION_KEY`, the vault in
  production), with a key id per row so the key can be rotated. Database dumps and backups
  do not hold it in clear;
- is **listed without its content**: `/me` lists a confidential item as "Mensagem
  confidencial de <sistema>"; the content comes only from `GET /me/inbox/{id}`, for its
  owner, which records the first opening (`opened_at`);
- is never shown in the dashboard (as no message text is today), and is **purged sooner**
  than other content: after `CONFIDENTIAL_RETENTION_DAYS` (default 30, never more than
  `CONTENT_RETENTION_DAYS`), counted from creation, read or not; the delivery record and
  the inbox item stay, empty;
- leaves **without a second approval**: the sender is accountable (the notification records
  who sent it), and the confirmation dialog shows what goes to whom before it leaves.

A person without an Autentica account cannot receive a confidential message: accepted,
since reading it needs a sign-in.

**How confidential messages behave (T9.2).**

1. **The request.** `confidential: true` on `POST /admin/notifications`. It needs
   `recipient.userId` and the `inapp` channel; a group, a typed `recipient.email` and text
   for SMS or e-mail are refused (400): the notice is Avisa's, and its address is
   Autentica's. A template needs only in-app content; only that is rendered. The flag is
   part of the request's fingerprint: the same key in clear is another request (409).
2. **The person is checked in Autentica when the send is accepted** (after the
   idempotency check, so a repeat still returns the original): found by id through the
   Keycloak Admin client, enabled, and for a manager of their institution (the people
   lookup's rule); anyone else is 404. With e-mail chosen and no address in Autentica, 400.
3. **What is sealed.** The whole content row (variables, in-app title, body and link, and
   the notice texts), as one AES-256-GCM ciphertext bound to the notification's id; the
   inbox item's title, body and link, bound to the notification and the person. Every clear
   column stays null (CHECK). The worker opens it under the delivery's lock and gives each
   channel only its own part: the SMS and e-mail handlers never see the message.
4. **Keys.** The key id is derived from the key (a SHA-256 prefix), so the API and the
   worker agree with nothing more to set. Rotation keeps earlier keys in
   `CONTENT_ENCRYPTION_PREVIOUS_KEYS` for the retention period and never re-encrypts: every
   row expires within it (docs/data-protection.md). Without a key that opens a row, a
   delivery is retried, then failed with `CONTENT_KEY_UNAVAILABLE` (replayable, ADR 0008);
   an opening answers 503. Without `CONTENT_ENCRYPTION_KEY` a confidential send is 503.
5. **Reading it.** The list keeps its path: `GET /me/notifications` shows the item without
   content ("Mensagem confidencial de <sistema>"; "Mensagem expirada" once purged), and the
   new `GET /me/notifications/{id}` gives the content. Opening records `opened_at` and
   marks it read.
6. **Only on Avisa-Frontend.** A State portal reads `/me` on the person's behalf, with its
   own API key: it gets a confidential item without content, always, and its request does
   not count as opening. The bell shows that a message came and sends the person to the
   Avisa inbox page (the notice's link).

**The «Enviar» page (T9.3).**

1. **Avisa renders every preview.** Free text goes to `POST /admin/notifications/preview`;
   with `confidential: true` it answers the SMS and e-mail as the fixed notice Avisa would
   send, with the real inbox link, so the page never keeps a copy of the notice text. A
   template is previewed with `POST /admin/templates/{id}/preview`, the published
   definition with the values typed so far in place of its samples.
2. **Free text has an in-app title.** `text.inappTitle` (optional, one line, up to 200
   characters, like a template's) is accepted with `text.inapp`. It is additive on the
   exposed API too (`POST /notifications` shares the schema), and sealed with the rest of
   a confidential message's content.

**Reading confidential messages (T9.4).**

1. **A confidential item's link is the inbox page.** In `/me` (the list, the stream, and
   `GET /me/notifications/{id}` through a portal) a confidential item carries as `link`
   the Avisa inbox page (`FRONTEND_URL` + `INBOX_PAGE_PATH`, the notice's link; none once
   expired). Every portal's bell sends the person there with nothing to configure, and the
   URL has one source. Opened by its owner on Avisa-Frontend, the link is the message's own.
2. **`/mensagens` on Avisa-Frontend is for anyone signed in**, with or without a dashboard
   profile, outside the dashboard's shell. Without a session the login returns there. The
   page is served `Cache-Control: no-store`, like `/me`, and keeps an opened message in
   memory only, forgotten when closed or when the page is left.
3. **The bell does not mark a confidential item read**: it has not been read. Opening it
   on `/mensagens` does (T9.2), and "Marcar todas como lidas" still does.

## Consequences

- Institutions can reach a person without building an integration; every dashboard send
  is attributable to a person, which the API path never was.
- A third way to create notifications: the admin routes now write notifications, so their
  tests must cover scope (a manager cannot send as another institution's system) as
  closely as `/notifications` covers the API key.
- Confidential messages reach only people with an Autentica account; the recipient needs
  a page to read them (Avisa-Frontend inbox, and the bell component in State portals).
- One more secret (`CONTENT_ENCRYPTION_KEY`) and its rotation procedure. Losing it loses
  the unread confidential messages: back it up in the vault.
- Search in the delivery log still works (it never used the content); the purge removes
  the ciphertext like the text.
- A confidential message not opened within its retention is gone: the person sees the
  empty item ("Mensagem expirada"), and the sender must send it again.
- Rejected: a second person's approval (four-eyes) before a confidential send (slows every
  send; the record of who sent it and the confirmation are enough for now).
- Rejected: confidential text by SMS or e-mail (not confidential channels; misdirected
  sends); a link with a one-time token in the notice (a forwarded e-mail opens the
  message, and it trains people to trust links); a separate "messages" service (the
  notification pipeline already has the queue, limits, scoping and audit).
