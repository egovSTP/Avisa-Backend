# Publishing Avisa on the PDI

For the PDI team (WSO2 API Manager): how to publish `avisa/1.0.0`. Avisa's side of the
decision is in [ADR 0003](adr/0003-access-only-through-the-pdi.md) and
[ADR 0004](adr/0004-how-identity-reaches-avisa.md).

## What is published

Only the resources State systems call:

| Method | Resource              | Security on the PDI |
| ------ | --------------------- | ------------------- |
| POST   | `/notifications`      | Application token   |
| GET    | `/notifications/{id}` | Application token   |

Nothing else of Avisa is published. `/admin`, `/auth` and `/me` belong to Avisa-Frontend,
which calls Avisa directly; `/health` and `/metrics` are for INIC's own monitoring.

Each State system then needs two credentials:

1. **A PDI application token**, from the application it subscribes to `avisa/1.0.0` in the
   Developer Portal, as for any PDI API.
2. **An Avisa API key**, sent as `X-API-Key`. INIC issues it per system in the Avisa admin
   panel; it tells Avisa which system is calling. The PDI passes it through unchanged.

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
- `X-API-Key` as a required header parameter, so the Developer Portal shows it and its
  "Try out" sends it.

## Publishing steps (Publisher portal)

1. **Create API → Import OpenAPI**, upload `avisa-1.0.0.openapi.json`. Check: name
   `Avisa`, context `/avisa`, version `1.0.0`, two resources.
2. **Endpoints**: production `https://avisa-api.inic.internal`, sandbox the staging one.
   Certificate: add the load balancer's CA under _Endpoint certificates_ if INIC's internal
   CA is not trusted by the gateway.
3. **Resources**: both operations secured, auth type _Application_ (application tokens).
4. **API security**: OAuth2 only. Do not enable WSO2's own "API Key" security: its header
   (`apikey`) is unrelated to Avisa's `X-API-Key`.
5. **Policies → Request flow**: attach **Add Header** to both operations:
   - Header name: `X-PDI-Gateway-Secret`
   - Header value: the value of `PDI_GATEWAY_SECRET` in Avisa's configuration for that
     environment, which INIC gives the PDI team by a secure channel. Production and staging
     have different values.
6. **Headers to keep**: make sure the gateway does not strip `X-API-Key` or
   `Idempotency-Key`, and forwards `X-Request-Id` when it sets one (Avisa echoes it in its
   logs and answers).
7. **CORS**: not needed: no browser calls this API.
8. **Subscriptions**: business plans as the PDI decides; one subscription per system.
9. **Deploy** to the gateways of the environment, then **Publish**.

The same steps with `apictl`: import the OpenAPI file with `apictl import api --file
avisa-1.0.0.openapi.json`, then add the policy as above (it is not part of the OpenAPI
file).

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

## Open points

- **OpenAPI 3.1.** Avisa's document is OpenAPI 3.1. Not checked against the PDI's WSO2
  version: if its Publisher refuses the import, tell INIC the version, and the export will
  produce 3.0 instead.
- The `x-wso2-*` and `x-auth-type` extensions follow WSO2 API Manager 4.x; not yet tried
  on the PDI itself. The first import is the test.
- The production endpoint address and the PDI's gateway addresses (for INIC's firewall
  between the gateways and Avisa's load balancer).
