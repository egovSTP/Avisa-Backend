/**
 * The feature modules the API mounts, in order. The server and the OpenAPI export
 * (scripts/export-openapi.ts) both read this list, so the published document always
 * describes the routes the server actually has.
 */
import type { Feature } from './app.js';

export const features: readonly Feature[] = [];
