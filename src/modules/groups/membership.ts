/**
 * Who belongs to an institution, by Autentica's rule (ported from Autentica_Iam_Backend,
 * src/modules/identity/institution-membership.ts; keep the two in step).
 *
 * The institution attribute of the Keycloak user (Autentica's INSTITUTION_CLAIM, here
 * AUTENTICA_INSTITUTION_ATTRIBUTE, mapped from AD `company`) has exactly one value, equal
 * to the institution's official id. A user with several values belongs to none.
 */

/** The part of a Keycloak user representation the rule reads. */
export interface UserWithAttributes {
  attributes?: Readonly<Record<string, readonly string[] | undefined>> | null;
}

export function userBelongsToInstitution(
  user: UserWithAttributes,
  institutionId: string | null | undefined,
  attribute: string,
): boolean {
  const values = user.attributes?.[attribute] ?? [];
  return Boolean(institutionId) && values.length === 1 && values[0] === institutionId;
}
