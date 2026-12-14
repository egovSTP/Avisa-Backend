/**
 * Where a webhook may go (T1.6): the SSRF guard.
 *
 * A callback URL comes from a calling system, so Avisa must not be turned into a way of
 * reaching its own network. Before each call the host is resolved, and the call is refused
 * if any of its addresses is private, loopback, link-local or otherwise not public, unless
 * the host (or the address) is on WEBHOOK_ALLOWED_HOSTS, for the State's internal systems.
 * In production only https is accepted.
 *
 * The call then connects to the address checked here (see sender.ts), never resolving the
 * name again: a DNS answer that changes between the check and the call (DNS rebinding)
 * cannot slip a private address in.
 */
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

export interface UrlPolicy {
  /** Production: https only. */
  requireHttps: boolean;
  /** Host names (exact, case-insensitive), IP addresses or CIDR blocks allowed even if private. */
  allowedHosts: readonly string[];
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type Resolver = (hostname: string) => Promise<ResolvedAddress[]>;

export interface WebhookTarget {
  url: URL;
  /** The address to connect to: checked, and never resolved again. */
  address: string;
  family: 4 | 6;
}

/** URL_NOT_ALLOWED is final; DNS_ERROR may resolve on a later attempt. */
export class WebhookUrlError extends Error {
  override readonly name = 'WebhookUrlError';
  constructor(
    readonly code: 'URL_NOT_ALLOWED' | 'DNS_ERROR',
    message: string,
  ) {
    super(message);
  }

  get retryable(): boolean {
    return this.code === 'DNS_ERROR';
  }
}

/** Not public: RFC 6890 special-purpose ranges, private networks, loopback, link-local. */
const NOT_PUBLIC = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96], // NAT64: may embed any IPv4 address
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16], // 6to4: may embed any IPv4 address
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  NOT_PUBLIC.addSubnet(network, prefix, 'ipv6');
}

/** ::ffff:10.0.0.1 or ::ffff:a00:1 -> 10.0.0.1; anything else unchanged. */
function unmapIpv4(address: string): string {
  const lower = address.toLowerCase();
  const dotted = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(lower);
  if (dotted?.[1] !== undefined) return dotted[1];
  const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex?.[1] !== undefined && hex[2] !== undefined) {
    const high = parseInt(hex[1], 16);
    const low = parseInt(hex[2], 16);
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
  }
  return address;
}

export function isPublicAddress(address: string): boolean {
  const unmapped = unmapIpv4(address);
  const family = isIP(unmapped);
  if (family === 0) return false;
  return !NOT_PUBLIC.check(unmapped, family === 4 ? 'ipv4' : 'ipv6');
}

function allowList(entries: readonly string[]): {
  hosts: Set<string>;
  addresses: BlockList;
} {
  const hosts = new Set<string>();
  const addresses = new BlockList();
  for (const entry of entries) {
    const [address = '', prefix] = entry.split('/');
    const family = isIP(address);
    if (family === 0) {
      hosts.add(entry.toLowerCase());
    } else {
      const type = family === 4 ? 'ipv4' : 'ipv6';
      if (prefix === undefined) addresses.addAddress(address, type);
      else addresses.addSubnet(address, Number(prefix), type);
    }
  }
  return { hosts, addresses };
}

export const systemResolver: Resolver = async (hostname) => {
  const answers = await lookup(hostname, { all: true, order: 'verbatim' });
  return answers.map((answer) => ({
    address: answer.address,
    family: answer.family === 6 ? 6 : 4,
  }));
};

/**
 * Checks a webhook URL and picks the address to call. Throws WebhookUrlError. Never puts
 * the URL in the message: it may carry a token in its path or query.
 */
export async function resolveWebhookTarget(
  rawUrl: string,
  policy: UrlPolicy,
  resolve: Resolver = systemResolver,
): Promise<WebhookTarget> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new WebhookUrlError('URL_NOT_ALLOWED', 'the webhook URL is not a valid URL');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && !policy.requireHttps)) {
    throw new WebhookUrlError(
      'URL_NOT_ALLOWED',
      policy.requireHttps ? 'webhooks must use https' : 'webhooks must use http or https',
    );
  }

  const hostname = url.hostname.replace(/^\[(.*)\]$/, '$1').toLowerCase();
  const allowed = allowList(policy.allowedHosts);
  const hostAllowed = allowed.hosts.has(hostname);

  let addresses: ResolvedAddress[];
  const literal = isIP(hostname);
  if (literal !== 0) {
    addresses = [{ address: hostname, family: literal === 6 ? 6 : 4 }];
  } else {
    try {
      addresses = await resolve(hostname);
    } catch {
      throw new WebhookUrlError('DNS_ERROR', 'the webhook host could not be resolved');
    }
    if (addresses.length === 0) {
      throw new WebhookUrlError('DNS_ERROR', 'the webhook host has no address');
    }
  }

  const permitted = (candidate: ResolvedAddress): boolean =>
    hostAllowed ||
    isPublicAddress(candidate.address) ||
    allowed.addresses.check(
      unmapIpv4(candidate.address),
      isIP(unmapIpv4(candidate.address)) === 6 ? 'ipv6' : 'ipv4',
    );

  // Every address must pass: a name that resolves to one public and one private address
  // could otherwise be steered to the private one.
  if (!addresses.every(permitted)) {
    throw new WebhookUrlError(
      'URL_NOT_ALLOWED',
      'the webhook host resolves to an address that is not public and not on WEBHOOK_ALLOWED_HOSTS',
    );
  }
  const [first] = addresses;
  if (first === undefined)
    throw new WebhookUrlError('DNS_ERROR', 'the webhook host has no address');
  return { url, address: first.address, family: first.family };
}

/** For logs: scheme, host and port only. The path and query may hold a token. */
export function urlOrigin(rawUrl: string): string {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return '(invalid URL)';
  }
}
