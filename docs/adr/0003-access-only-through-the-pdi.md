# 0003. Access only through the PDI

- Status: accepted; amended by [0004](0004-how-identity-reaches-avisa.md): systems are
  identified by an Avisa API key instead of the backend JWT, and Avisa-Frontend calls
  Avisa directly with the user's Autentica token
- Date: 2026-12-10

## Context

The PDI (WSO2 API Manager) is the State's integration platform: it registers the
applications of each institution, issues their tokens, applies subscriptions and
throttling, and keeps the traffic log. Avisa sends messages in the State's name, so
it must know with certainty which system is calling and must not be reachable by a
path that skips those controls.

## Decision

Avisa is published on the PDI as `avisa/1.0.0` and accepts requests only from it.
Every route except `/health` verifies the backend JWT that WSO2 forwards
(`X-JWT-Assertion`, signature checked against the PDI's keys) and maps it to a
system registered in Avisa. Requests without a valid token are rejected. A system
or user id taken from the body or query is never trusted: identity comes from the
token. At the network level, the API is reachable only from the PDI gateways.

## Consequences

- Registering, revoking and throttling callers happens in one place the State
  already operates; Avisa keeps its own mapping from PDI application to system,
  senders and templates.
- Local development and tests need signed test tokens and a fake JWKS (T1.2).
- Users reach their inbox through the same PDI path with their own tokens; the
  user's identity also comes from the token.
- Rejected: Avisa-issued API keys (a second credential system outside the PDI's
  control and audit).
