# Publishing Avisa on the PDI

For the PDI team (WSO2 API Manager): how to publish `avisa/1.0.0`. Avisa's side of the
decision is in [ADR 0003](adr/0003-access-only-through-the-pdi.md) and
[ADR 0004](adr/0004-how-identity-reaches-avisa.md).

## What is published

Two groups of resources, all secured with a PDI application token:

| Method | Resource                         | Who calls it                                                          | Avisa headers                 |
| ------ | -------------------------------- | --------------------------------------------------------------------- | ----------------------------- |
| POST   | `/notifications`                 | State systems                                                         | `X-API-Key`                   |
| GET    | `/notifications/{id}`            | State systems                                                         | `X-API-Key`                   |
| GET    | `/me/notifications`              | Portal backends (proxies)                                             | `X-API-Key`, `X-User-Token`   |
| GET    | `/me/notifications/unread-count` | Portal backends                                                       | `X-API-Key`, `X-User-Token`   |
| GET    | `/me/notifications/stream`       | Portal backends (SSE stream)                                          | the same, and `Last-Event-ID` |
| POST   | `/me/notifications/read-all`     | Portal backends                                                       | `X-API-Key`, `X-User-Token`   |
| GET    | `/me/notifications/{id}`         | Portal backends (one item; a confidential one always without content) | `X-API-Key`, `X-User-Token`   |
| POST   | `/me/notifications/{id}/read`    | Portal backends                                                       | `X-API-Key`, `X-User-Token`   |
| DELETE | `/me/notifications/{id}`         | Portal backends                                                       | `X-API-Key`, `X-User-Token`   |

Nothing else of Avisa is published. `/admin` and `/auth` belong to Avisa-Frontend, which
calls Avisa directly (it also uses `/me` directly, with its session cookie); `/health` and
`/metrics` are for INIC's own monitoring.

Each State system then needs two credentials:

1. **A PDI application token**, from the application it subscribes to `avisa/1.0.0` in the
   Developer Portal, as for any PDI API.
2. **An Avisa API key**, sent as `X-API-Key`. INIC issues it per system in the Avisa admin
   panel; it tells Avisa which system is calling. The PDI passes it through unchanged.

A portal that shows its users their Avisa inbox (the `<avisa-bell>` component) calls
`/me` **from its own backend**, never from the browser: the bell talks to the portal's own
proxy (Avisa-Web `docs/bff-proxy.md`), and the proxy calls the PDI. Besides the two
credentials above, the proxy sends the person's Autentica access token as `X-User-Token`.
Avisa checks it (ADR 0004): the token's `azp` must be the portal system's Autentica client,
which INIC records on the system; the person is the token's `sub`, and the portal sees only
the items its own system sent.

## The API definition

The OpenAPI document of `avisa/1.0.0` is generated from Avisa's own document, so it always
matches what the backend serves:

```sh
npm run openapi:export
npm run pdi:export -- --endpoint https://avisa-api.inic.internal \
  --sandbox https://avisa-api-staging.inic.internal
# -> dist/pdi/avisa-1.0.0.openapi.json
```

CI keeps the last one as the `pdi-definition` artifact, built with the addresses above;
if the real ones differ, run the command with them. The file carries:

- `x-wso2-basePath: /avisa/1.0.0`, and the production (and sandbox) endpoints: Avisa's
  internal load balancer.
- On each operation, `x-auth-type: Application` and `x-throttling-tier: Unlimited` (the
  subscription tier does the limiting; Avisa also has its own limits per system).
- `X-API-Key` as a required header parameter on every operation, and `X-User-Token` on
  every `/me` operation, so the Developer Portal shows them and its "Try out" sends them.

## Publishing steps (Publisher portal)

1. **Create API → Import OpenAPI**, upload `avisa-1.0.0.openapi.json`. Check: name
   `Avisa`, context `/avisa`, version `1.0.0`, eight operations on eight resource paths
   (table above). Already published? See "Updating the published API" below.
2. **Endpoints**: production `https://avisa-api.inic.internal`, sandbox the staging one.
   Certificate: add the load balancer's CA under _Endpoint certificates_ if INIC's internal
   CA is not trusted by the gateway.
3. **Resources**: every operation secured, auth type _Application_ (application tokens).
4. **API security**: OAuth2 only. Do not enable WSO2's own "API Key" security: its header
   (`apikey`) is unrelated to Avisa's `X-API-Key`.
5. **Policies → Request flow**: attach **Add Header** to every operation, `/me` included:
   - Header name: `X-PDI-Gateway-Secret`
   - Header value: the value of `PDI_GATEWAY_SECRET` in Avisa's configuration for that
     environment, which INIC gives the PDI team by a secure channel. Production and staging
     have different values.
     No policy in the **response flow** of any operation (see "The stream resource").
6. **Headers to keep**: make sure the gateway does not strip `X-API-Key`, `X-User-Token`,
   `Last-Event-ID`, `Idempotency-Key` or `Accept`, and forwards `X-Request-Id` when it sets
   one (Avisa echoes it in its logs and answers). `X-User-Token` carries a JWT of 1 to 2 KB:
   keep the gateway's request header size limit at its default or above.
7. **CORS**: leave the API's own CORS configuration **disabled**. No browser calls this
   API: State systems call it from their servers, and portals from their backends. See
   "CORS" below for the gateway-wide setting.
8. **Response caching**: **disabled** (API Configurations → Runtime). Every answer is
   per person and per system; `/me/notifications/stream` must never be cached.
9. **Schema validation**: **disabled** (API Configurations → Runtime). With it on, the
   gateway reads each answer whole, and the stream never ends.
10. **Endpoint timeouts**: see "The stream resource".
11. **Subscriptions**: business plans as the PDI decides; one subscription per system, and
    one per portal backend (see "Throttling").
12. **Deploy** to the gateways of the environment, then **Publish**.

The same steps with `apictl`: import the OpenAPI file with `apictl import api --file
avisa-1.0.0.openapi.json`, then add the policy as above (it is not part of the OpenAPI
file).

## The stream resource

`GET /me/notifications/stream` answers `text/event-stream` (Server-Sent Events) and stays
open: Avisa sends an event when an item arrives and a comment line (`: heartbeat`) every
20 s (`INBOX_STREAM_HEARTBEAT_SECONDS`) when nothing happens. It closes the stream itself
when the person's token expires; the proxy then reconnects with a fresh token and
`Last-Event-ID`. Through WSO2 it is an ordinary REST resource; the settings below keep it
streaming. All of them are on the PDI's side except the last row.

| Setting                                                      | Value                                                       | Why                                                                                                                    |
| ------------------------------------------------------------ | ----------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Response caching (API)                                       | Disabled                                                    | A cached stream is no stream; every answer is per person.                                                              |
| Schema validation (API)                                      | Disabled                                                    | Validating the answer reads it whole.                                                                                  |
| Response-flow policies and mediation on the stream           | None                                                        | A policy that reads or changes the body buffers the whole answer, so nothing arrives.                                  |
| Compression of answers by the gateway                        | None for `text/event-stream`                                | Compressed SSE is held back until a block fills. Avisa sends `Cache-Control: no-transform`.                            |
| Endpoint (production and sandbox) → Advanced → timeout       | 300000 ms, action _Fault_                                   | Above the 20 s heartbeat, with margin. Avisa answers the headers at once; the events follow.                           |
| Gateway socket timeout (`http.socket.timeout`)               | 180 s (the PDI's current value): keep ≥ 60 s                | Inactivity on the connection, not total length: the heartbeat resets it every 20 s. At least 3 heartbeats per timeout. |
| Avisa's load balancer, `location = /me/notifications/stream` | `proxy_buffering off`, `gzip off`, `proxy_read_timeout 60s` | INIC's side, already in `deploy/nginx/avisa-lb.conf`.                                                                  |

If the endpoint timeout turns out to bound the whole answer rather than the wait for its
headers, streams end every 5 minutes and the proxy reconnects with `Last-Event-ID`: nothing
is lost, but tell INIC, so the value can be raised. The e2e suite's long-idle check
(`E2E_LONG_IDLE=1`) holds a stream for 200 s.

### CORS

The API's own CORS configuration stays disabled. WSO2 API Manager also has a gateway-wide
setting (`[apim.cors]` in `deployment.toml`, on by default) that disabling it per API does
not turn off. That is fine as long as two of its values stay as they are by default:

- `allow_headers` does not list `X-API-Key` or `X-User-Token`, so a browser's preflight
  for a request carrying them is refused.
- `allow_credentials` stays `false`.

The e2e suite checks both on `/me`.

### Throttling

WSO2 throttles REST APIs per request, so a stream counts as one request when it opens,
whatever it carries afterwards. A portal backend makes, per connected person: one stream
request per token lifetime (or per reconnect), `unread-count` every 30 s only when its
stream fails, and one request per read or removal. Size the portal's subscription tier for
its users at that rate; Avisa has its own limits per system as well. The PDI has no limit on
concurrent connections per consumer; Avisa limits streams per person
(`INBOX_STREAM_MAX_PER_USER`, default 5).

## Updating the published API

`avisa/1.0.0` already published with the two `/notifications` resources gets the `/me`
resources without a new version: nothing that existed changes.

1. Build the definition (`npm run pdi:export`, above) or take the `pdi-definition` CI
   artifact of the release.
2. Publisher → `Avisa 1.0.0` → **API Definition → Import Definition**, upload the file.
   Check the eight operations, then that every one has auth type _Application_ and the Add
   Header policy (step 5); attach the policy to the six new ones.
3. Check steps 6 to 10 (headers, CORS, caching, schema validation, endpoint timeout).
4. **Deployments → Deploy New Revision** to the environment's gateways. The Developer Portal
   then shows the new resources and their documentation.

## Checking it

From a test application subscribed to `avisa/1.0.0`, with a test system's API key:

```sh
curl -sS -X POST "https://api-pdi.gov.st/avisa/1.0.0/notifications" \
  -H "Authorization: Bearer $PDI_TOKEN" \
  -H "X-API-Key: $AVISA_KEY" \
  -H "Idempotency-Key: $(uuidgen)" \
  -H "Content-Type: application/json" \
  -d '{"channels":["sms"],"recipient":{"phone":"+2399900000"},"text":{"sms":"Teste do PDI"}}'
```

Expected: `202` with the notification's `id`. Then:

| Check                         | Expected                                                                                                   |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Without `Authorization`       | `401` from the gateway                                                                                     |
| Without `X-API-Key`           | `401` problem+json from Avisa (in Portuguese)                                                              |
| Without the Add Header policy | `403` from Avisa ("O pedido não chegou através da PDI."); Avisa logs "missing or wrong PDI gateway secret" |
| `GET /avisa/1.0.0/admin/me`   | `404` from the gateway: not published                                                                      |

For `/me`, with a portal system's API key and a test person's token from that portal's
Autentica client:

```sh
curl -sSN "https://api-pdi.gov.st/avisa/1.0.0/me/notifications/stream" \
  -H "Authorization: Bearer $PDI_TOKEN" \
  -H "X-API-Key: $PORTAL_KEY" \
  -H "X-User-Token: $USER_TOKEN" \
  -H "Accept: text/event-stream"
```

Expected: `200`, `Content-Type: text/event-stream`, an `unread-count` event at once, then a
`: heartbeat` line every 20 s, each as it is sent (not all at once when the connection
closes).

| Check                                 | Expected                                 |
| ------------------------------------- | ---------------------------------------- |
| Without `X-User-Token`                | `401` problem+json from Avisa            |
| A token from another Autentica client | `401` problem+json from Avisa            |
| The stream's events arrive one by one | The heartbeat every 20 s, not in a burst |
| An idle stream after 3 minutes        | Still open                               |

## End-to-end suite

`tests/e2e` proves the whole path against staging: a test system sends an in-app
notification to a test person; a client connected to the stream through the PDI, as a
portal's proxy, receives it within 2 s, marks it read and sees the unread count drop; the
same portal never sees another system's notification to the same person. It also checks
the stream's headers, the heartbeat, `401` without the person's token, and the CORS
preflight. It is run on demand, never on a pull request:

- GitHub: Actions → **E2E (staging)** → Run workflow (`.github/workflows/e2e-staging.yml`).
  Its values are variables and secrets of the `staging` environment.
- Locally: set the variables below, then `npm run test:e2e`.

| Variable                                           | What                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `E2E_PDI_BASE_URL`                                 | `avisa/1.0.0` on the staging gateway, e.g. `https://api-pdi.gov.st/avisa/1.0.0`                  |
| `E2E_PDI_TOKEN_URL`                                | The PDI token endpoint                                                                           |
| `E2E_PDI_CONSUMER_KEY`, `E2E_PDI_CONSUMER_SECRET`  | A test application subscribed to `avisa/1.0.0` (secret)                                          |
| `E2E_SYSTEM_A_API_KEY`                             | Staging system A, the portal's system, whose Autentica client is `E2E_PORTAL_CLIENT_ID` (secret) |
| `E2E_SYSTEM_B_API_KEY`                             | Staging system B, another system (secret)                                                        |
| `E2E_AUTENTICA_TOKEN_URL`                          | Staging Autentica's `…/protocol/openid-connect/token`                                            |
| `E2E_PORTAL_CLIENT_ID`, `E2E_PORTAL_CLIENT_SECRET` | System A's Autentica client (secret)                                                             |
| `E2E_USER_USERNAME`, `E2E_USER_PASSWORD`           | The test person in staging Autentica (secret)                                                    |
| `E2E_DELIVERY_BUDGET_MS`                           | Optional: the time allowed from the request to the stream, default `2000`                        |
| `E2E_LONG_IDLE`                                    | Optional: `1` holds an idle stream for 200 s, past the PDI's 180 s timeout                       |

What staging needs once:

- Systems A and B in Avisa, each with an API key and in-app allowed; system A's Autentica
  client recorded on it.
- A test person in staging Autentica, and on system A's client **Direct access grants**
  enabled (staging only), so the suite gets the person's token without a browser. A real
  portal gets it at login.
- A PDI test application subscribed to `avisa/1.0.0` in the staging gateway.

The 2 s budget covers the API, the worker and the stream: in-app workers look for jobs
every 500 ms (`DELIVERY_INAPP_POLLING_INTERVAL_MS`).

## Open points

- **OpenAPI 3.1.** Avisa's document is OpenAPI 3.1. Not checked against the PDI's WSO2
  version: if its Publisher refuses the import, tell INIC the version, and the export will
  produce 3.0 instead.
- The `x-wso2-*` and `x-auth-type` extensions follow WSO2 API Manager 4.x; not yet tried
  on the PDI itself. The first import is the test.
- The production endpoint address and the PDI's gateway addresses (for INIC's firewall
  between the gateways and Avisa's load balancer).
- **SSE through a REST resource.** WSO2's documentation does not say whether a REST API
  passes `text/event-stream` through unbuffered; the PDI team says it does. The e2e suite's
  heartbeat check is the proof on the PDI itself.
- **Endpoint timeout and long responses.** Whether the endpoint timeout bounds the whole
  answer or only the wait for its headers (see "The stream resource").
