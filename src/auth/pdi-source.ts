/**
 * Defence in depth for the exposed API: besides a valid API key, the request must show
 * it came from the PDI. Both checks are optional and independent:
 *
 * - allowedIps: the TCP peer must be one of the PDI gateways. The socket address is
 *   used, never X-Forwarded-For, which any caller can write. If a load balancer sits
 *   between the PDI and Avisa, every request shows its address: use the secret instead.
 * - gatewaySecret: the PDI adds a header with a shared secret to every call
 *   ("Add Header" policy on the API in WSO2).
 *
 * Why it matters: an API key alone works from anywhere it leaks to. These checks make
 * sure calls still pass through the PDI, where they are throttled and audited (ADR 0004).
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import type { Request } from 'express';
import type { PdiSourceConfig } from './config.js';

export type SourceCheck = (req: Request) => string | undefined;

/** ::ffff:10.0.0.3 is the IPv4 peer 10.0.0.3 seen on a dual-stack socket. */
function normalise(address: string): string {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address);
  return mapped?.[1] ?? address;
}

export function buildAllowlist(entries: readonly string[]): BlockList {
  const list = new BlockList();
  for (const entry of entries) {
    const [address = '', prefix] = entry.split('/');
    const type = isIP(address) === 6 ? 'ipv6' : 'ipv4';
    if (prefix === undefined) list.addAddress(address, type);
    else list.addSubnet(address, Number(prefix), type);
  }
  return list;
}

function sameSecret(given: string, expected: string): boolean {
  // Hashing first gives equal lengths, so the comparison time says nothing about either.
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}

/**
 * Returns a check that answers undefined when the request may have come from the PDI,
 * or the reason (for the logs) when it did not.
 */
export function pdiSourceCheck(config: PdiSourceConfig): SourceCheck {
  const allowlist = config.allowedIps === undefined ? undefined : buildAllowlist(config.allowedIps);
  const secret = config.gatewaySecret;

  return (req) => {
    if (allowlist !== undefined) {
      const peer = req.socket.remoteAddress;
      if (peer === undefined) return 'peer address unknown';
      const address = normalise(peer);
      const type = isIP(address) === 6 ? 'ipv6' : 'ipv4';
      if (!allowlist.check(address, type)) return 'peer address not in PDI_ALLOWED_IPS';
    }
    if (secret !== undefined) {
      const given = req.get(secret.header);
      if (given === undefined || !sameSecret(given, secret.value)) {
        return 'missing or wrong PDI gateway secret';
      }
    }
    return undefined;
  };
}
