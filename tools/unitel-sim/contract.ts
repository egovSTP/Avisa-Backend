/**
 * Contract of the Unitel A2P SMS simulator: the requests it accepts and the answers it gives.
 *
 * PROVISIONAL. We do not have Unitel's API documentation yet. The paths, field names,
 * status values and error shape below are the simulator's own, written down in this one
 * file so that T2.1 can align them with the real API by changing this file. Nothing here
 * is a statement about how Unitel's API works.
 *
 * The Avisa SMS provider and the smoke test import these schemas, so a change here shows
 * up as a type error wherever the contract is used.
 */
import { z } from 'zod';

/** POST: submit one SMS. Body: SendRequest. Answer: 200 SendResponse, or ErrorResponse. */
export const SEND_PATH = '/send';

/** GET: delivery status of one message. Answer: 200 StatusResponse, or 404 ErrorResponse. */
export const STATUS_PATH = '/status/:messageId';

export function statusPath(messageId: string): string {
  return `/status/${encodeURIComponent(messageId)}`;
}

export const sendRequestSchema = z.object({
  /** Sender ID shown on the phone, e.g. AVISA. */
  from: z.string().trim().min(1),
  /** Recipient phone number. The simulator accepts any non-empty string. */
  to: z.string().trim().min(1),
  text: z.string().min(1),
});
export type SendRequest = z.infer<typeof sendRequestSchema>;

export const sendResponseSchema = z.object({
  /** The provider's reference for the message, used to ask for its status. */
  messageId: z.string().min(1),
});
export type SendResponse = z.infer<typeof sendResponseSchema>;

/**
 * accepted: the provider took the message and has no delivery report yet.
 * delivered / failed: the delivery report arrived.
 */
export const deliveryStatusSchema = z.enum(['accepted', 'delivered', 'failed']);
export type DeliveryStatus = z.infer<typeof deliveryStatusSchema>;

export const statusResponseSchema = z.object({
  messageId: z.string().min(1),
  status: deliveryStatusSchema,
  /** When the message reached this status (ISO 8601, UTC). */
  updatedAt: z.iso.datetime(),
  /** Why delivery failed; present only when status is failed. */
  reason: z.string().optional(),
});
export type StatusResponse = z.infer<typeof statusResponseSchema>;

export const errorResponseSchema = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
  }),
});
export type ErrorResponse = z.infer<typeof errorResponseSchema>;
