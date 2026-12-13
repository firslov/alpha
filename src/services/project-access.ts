export type ProjectAccess = 'read-only';

/** Compatibility at the conversation boundary, not an instruction or a grant.
 * The older project plugin put the duty on the first line of instructions. */
export function resolveProjectAccess(declared: unknown, legacyInstructions: unknown): ProjectAccess | undefined {
  if (declared === 'read-only') return declared;
  if (typeof legacyInstructions === 'string' && legacyInstructions.split(/\r?\n/, 1)[0]?.trim() === '[project-access: read-only]')
    return 'read-only';
}
