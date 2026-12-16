# 0012. Inbox real time: Server-Sent Events, fanned out with PostgreSQL LISTEN/NOTIFY

- Status: proposed
- Date: 2026-12-16

## Context

T6.4 pushes new inbox items to the people who have Avisa-Frontend (or, in Phase 2, a
State portal) open, instead of having them poll `/me/notifications/unread-count`. The
inapp handler stores items in the worker; people are connected to one of two API
instances behind Nginx. Whatever carries "a new item for this person" from the worker to
the right instance must stay inside INIC (rule 8: no hosted queues, no Firebase) and add
no new service to run.

Between the browser and Avisa there are proxies with idle timeouts: Avisa-Frontend's
server, Avisa's own load balancer (`proxy_read_timeout 30s` for the rest of the API), and,
for State portals, the PDI (WSO2 APIM 4.5: `http.socket.timeout` 180 s of inactivity, per
its documentation). A long-lived response must keep bytes flowing below the smallest of
them.

A session in Avisa ends at an idle or absolute deadline, or at logout; a portal's user
token at its `exp`. A response that stays open for hours must not outlive either.

## Decision

- **Server-Sent Events** at `GET /me/notifications/stream`, on the `me` access (session or
  portal key plus user token), so identity and scope are exactly those of T6.3. Events:
  `notification` (the item as in the list; event id = item id), `unread-count`, and a
  comment heartbeat every `INBOX_STREAM_HEARTBEAT_SECONDS` (default 20 s). Responses ask
  every proxy not to buffer, transform or cache them (`X-Accel-Buffering: no`,
  `Cache-Control: no-store, no-transform`); the load balancer has a location of its own for
  the route with buffering off.
- **Fan-out with PostgreSQL LISTEN/NOTIFY.** The inapp handler calls
  `pg_notify('avisa_inbox', {userId, itemId})` in the transaction that stores the item, so
  the notice goes out on commit and never for a rolled-back item. Each API instance keeps
  one dedicated LISTEN connection (outside the pool) and pushes to its local streams. The
  notice is only a hint: each stream reads the item again within its own principal's scope,
  so a notice cannot show anyone something that is not theirs.
- **Resume.** On reconnect with `Last-Event-ID`, the stream sends the items after it in
  inbox order (the newest `INBOX_STREAM_RESUME_LIMIT`, default 100, oldest first), then the
  live ones. When the LISTEN connection comes back after a break, every stream catches up
  the same way from the last item it sent.
- **Lifetime.** The user principal carries `expiresAt`: the portal token's `exp`, or the
  session's idle or absolute deadline as of the request. The stream ends then; the client
  reconnects with a fresh credential or gets 401. An open stream does not count as
  activity on the session. Session streams also check every 60 s that the session row
  still exists, so logout and back-channel logout end them.
- **Limits.** At most `INBOX_STREAM_MAX_PER_USER` (default 5) streams per person per
  instance; a new one closes the oldest. A client that leaves more than 256 KB unread is
  dropped. On shutdown every stream ends first, so clients move to the other instance.
- **Operations.** `avisa_inbox_streams_open`, `avisa_inbox_stream_events_total{event}` and
  `avisa_inbox_listener_up` per API instance; alert `AvisaInboxListenerDown` after 5
  minutes without the LISTEN connection.

## Consequences

- No new infrastructure: PostgreSQL already carries the queue (ADR 0002). Each API instance
  holds one more database connection.
- NOTIFY is not durable: a notice sent while an instance is not listening is lost, and the
  catch-up on reconnect relies on inbox order (created_at, id). Items of two group chunks
  that commit out of order during such a break can be skipped on the stream; they are
  still in the list. Accepted: the stream is a convenience, the list is the record.
- The per-person limit is per instance, so a person may hold up to twice the limit across
  two instances. A global limit would need shared state for little gain.
- A session stream ends at the idle deadline even when the person is active in other tabs;
  the client then simply reconnects. This keeps the stream from extending a session.
- Avisa-Frontend's server must proxy the route without buffering and with an idle timeout
  above the heartbeat.
- `/me` is not on the PDI yet. When State portals reach it there (Phase 2), the stream must
  be published so that WSO2 passes `text/event-stream` through unbuffered (its docs do not
  say how a REST API treats it; an SSE-type API is throttled per event), and the heartbeat
  stays well below the 180 s socket timeout.
- Rejected:
  - **WebSockets.** Two-way is not needed; SSE is plain HTTP through every proxy and
    reconnects with Last-Event-ID by itself.
  - **Redis pub/sub or a hosted broker.** A new service to run, or a foreign one (rule 8).
  - **Polling the inbox table per stream.** A query per person per interval for nothing new
    most of the time.
  - **Sticky sessions to the instance that runs the worker.** Workers are separate
    processes; any instance must be able to serve any person.
