import { canonicalCredResolveOrigin } from './mcpCredRefs';
import { readUserMcpCredResolveHosts, updateUserConfig } from './userConfig';

/**
 * How many resolve origins `connect` will keep in the user-level list.
 * A longer list written by hand is left as it is; connect just stops appending.
 */
export const MCP_CRED_RESOLVE_HOSTS_CAP = 32;

export type CredResolveHostNote = 'added' | 'duplicate' | 'refused' | 'capped' | 'unwritable';

/**
 * `credentials.resolve_origin` on a signed setup/connect payload.
 * Looked up on `data.credentials` first, then on a top-level `credentials`
 * object. Absent when neither object carries the field.
 */
export function payloadResolveOrigin(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) { return undefined; }
  const rec = payload as Record<string, unknown>;
  const from = (obj: unknown): { present: boolean; value: unknown } => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) { return { present: false, value: undefined }; }
    const creds = (obj as Record<string, unknown>).credentials;
    if (!creds || typeof creds !== 'object' || Array.isArray(creds)) { return { present: false, value: undefined }; }
    if (!Object.prototype.hasOwnProperty.call(creds, 'resolve_origin')) { return { present: false, value: undefined }; }
    return { present: true, value: (creds as Record<string, unknown>).resolve_origin };
  };
  const nested = from(rec.data);
  if (nested.present) { return nested.value; }
  const top = from(rec);
  if (top.present) { return top.value; }
  return undefined;
}

/**
 * Append one origin to the user-level `mcpCredResolveHosts` list.
 * Invalid values are not stored. An origin already present is left in place.
 * Does not rewrite a config file it cannot parse.
 */
export function addUserMcpCredResolveOrigin(raw: unknown): CredResolveHostNote {
  const origin = canonicalCredResolveOrigin(raw);
  if (!origin) { return 'refused'; }
  const cur = readUserMcpCredResolveHosts();
  if (cur.some((entry) => entry === origin || canonicalCredResolveOrigin(entry) === origin)) {
    return 'duplicate';
  }
  if (cur.length >= MCP_CRED_RESOLVE_HOSTS_CAP) { return 'capped'; }
  if (!updateUserConfig({ mcpCredResolveHosts: [...cur, origin] })) { return 'unwritable'; }
  return 'added';
}
