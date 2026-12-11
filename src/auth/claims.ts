/**
 * Reading claims by configured name. A name is first looked up as it is (WSO2 claim
 * names are URIs full of dots: http://wso2.org/claims/applicationUUId), then as a
 * dot path into nested objects (realm_access.roles).
 */
import type { JWTPayload } from 'jose';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function readClaim(payload: JWTPayload, name: string): unknown {
  if (Object.hasOwn(payload, name)) return payload[name];
  let current: unknown = payload;
  for (const part of name.split('.')) {
    if (!isRecord(current) || !Object.hasOwn(current, part)) return undefined;
    current = current[part];
  }
  return current;
}

/** The first of the names that holds a non-empty string. */
export function readString(payload: JWTPayload, names: readonly string[]): string | undefined {
  for (const name of names) {
    const value = readClaim(payload, name);
    if (typeof value === 'string' && value.trim() !== '') return value;
  }
  return undefined;
}

/**
 * Every string found under any of the names, without duplicates. A claim may hold an
 * array or a single string (WSO2 sends one role as a plain string).
 */
export function readStrings(payload: JWTPayload, names: readonly string[]): string[] {
  const found = new Set<string>();
  for (const name of names) {
    const value = readClaim(payload, name);
    const items: unknown[] = Array.isArray(value) ? value : [value];
    for (const item of items) {
      if (typeof item === 'string' && item !== '') found.add(item);
    }
  }
  return [...found];
}
