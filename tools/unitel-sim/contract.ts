/**
 * Contract of the Unitel A2P SMS simulator: the request it accepts and the answers it gives.
 *
 * Follows Unitel's documentation (docs/providers/unitel/a2p-api.md, received 2026-12-14),
 * including its spelling of field names (Autorization). Where the documentation is silent
 * the simulator makes a choice, marked SIMULATOR CHOICE below; those are not statements
 * about Unitel.
 *
 * Unitel has a single endpoint and no status query or delivery report, so neither does
 * the simulator. The Avisa client (src/channels/sms/unitel-client.ts) cannot import this
 * file (the simulator is built on its own, outside src/), so the integration tests run
 * the client against this simulator to keep the two in step.
 */
import { z } from 'zod';

/** The path part of Unitel's base URL: http://esb.uniteltmais.cv:80/smsa2pEmpresarial */
export const BASE_PATH = '/smsa2pEmpresarial';

/** POST: submit one SMS. Body: SendRequest. Answer: SendResponse (HTTP 200), or an HTTP error. */
export const SEND_PATH = `${BASE_PATH}/send_sms`;

/** Documented ResponseCode values, and 70001, seen from the real service. */
export const RESPONSE_CODES = {
  accepted: 1,
  tokenMismatch: -2,
  ipRejected: -100,
  /** Not documented: answered for a phone that could not take the SMS at the time. */
  queuedForLater: 70001,
} as const;

export const RESPONSE_DESCRIPTIONS: Readonly<Record<number, string>> = {
  [RESPONSE_CODES.accepted]: 'Operation successfull',
  [RESPONSE_CODES.tokenMismatch]: 'Provided token does not match existing clientID.',
  [RESPONSE_CODES.ipRejected]: 'Issuying IP rejected.',
  [RESPONSE_CODES.queuedForLater]: 'Queued for later delivery',
};

/**
 * The documentation's example leaves the quoting of most values open ({{serial_no}}), so
 * strings and numbers are both accepted. SIMULATOR CHOICE.
 */
const value = z.union([z.string().trim().min(1), z.number()]).transform(String);

export const sendRequestSchema = z.object({
  OperationRequest: z.object({
    RequestHeader: z.object({
      User: z.object({ UserID: value }),
      RemoteHost: z.object({ RemoteIP: value }),
      Autorization: z.object({
        UserName: value,
        CanalCode: value,
        RolesName: value,
        Password: value,
      }),
      Token: z.object({ TokenID: value }),
    }),
    RequestBody: z.object({
      SMSA2P: z.object({
        /** Chosen by the client; echoed back. */
        SerialNo: value,
        /** Country code and number, no +. */
        Msisdn: value,
        Txt: z.string().min(1),
        ClientID: value,
      }),
    }),
  }),
});
export type SendRequest = z.infer<typeof sendRequestSchema>;

/**
 * The answer: an array of one object. Msisdn and SerialNo come back as JSON numbers, as in
 * the documentation's example. On a refusal (ResponseCode other than 1) the body has the
 * same shape. SIMULATOR CHOICE: the documentation shows only the success.
 */
export const sendResponseSchema = z
  .array(
    z.object({
      ResponseHeader: z.object({
        ResponseCode: z.number().int(),
        ResponseDesc: z.string(),
      }),
      ResponseBody: z.object({
        Msisdn: z.number(),
        SerialNo: z.number(),
      }),
    }),
  )
  .length(1);
export type SendResponse = z.infer<typeof sendResponseSchema>;

/**
 * Body of HTTP 400, 401, 404 and 500 answers. SIMULATOR CHOICE: Unitel documents those
 * statuses but not their body, so the Avisa client must not rely on this shape.
 */
export const errorResponseSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});
export type ErrorResponse = z.infer<typeof errorResponseSchema>;
