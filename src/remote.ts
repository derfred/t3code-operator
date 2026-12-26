// t3 environments outside the cluster (a laptop, another cluster), as far as
// linking to one needs them: its environment ID, and a pairing code. Their
// pods can't be exec'd into, so this goes over t3's HTTP API, with a session
// token of that environment, which needs access:write to make pairing codes.
//
// The tokens are files, one per environment, in the operator's own pod: from
// a Secret (deploy/jsonnet, linkTokens), read for each use, so a replaced one
// works without a restart. None ever reaches the linking pods.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { LinkAccess } from './links.ts';

export interface PairingCode {
  readonly id: string | undefined;
  readonly credential: string;
}

export interface Remote {
  // The ID of the environment that answers at an origin.
  environmentId(origin: string): Promise<string>;
  createPairing(origin: string, tokenFile: string, access: LinkAccess, label: string): Promise<PairingCode>;
  revokePairing(origin: string, tokenFile: string, id: string): Promise<void>;
}

// Nothing answered: a laptop that is asleep, say. Not a fault to report.
export class Unreachable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'Unreachable';
  }
}

// Links are looked at one after the other in a pass: don't hold it up long.
const TIMEOUT_MS = 5_000;
// The CRD's pattern for tokenFile: a name in the directory, not a path.
const TOKEN_FILE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function makeRemote(tokenDir: string, request: typeof fetch = fetch): Remote {
  const token = (tokenFile: string) => {
    if (!TOKEN_FILE.test(tokenFile)) throw new Error(`tokenFile ${JSON.stringify(tokenFile)} is not a file name`);
    let value: string;
    try {
      value = readFileSync(join(tokenDir, tokenFile), 'utf8').trim();
    } catch (error) {
      throw new Error(`no link token ${tokenFile} in ${tokenDir}: ${(error as NodeJS.ErrnoException).code ?? 'unreadable'}`);
    }
    if (value === '') throw new Error(`link token ${tokenFile} in ${tokenDir} is empty`);
    return value;
  };

  const call = async (origin: string, path: string, auth?: { readonly tokenFile: string; readonly body: unknown }): Promise<any> => {
    const init: RequestInit = auth
      ? {
          method: 'POST',
          headers: { authorization: `Bearer ${token(auth.tokenFile)}`, 'content-type': 'application/json' },
          body: JSON.stringify(auth.body),
        }
      : {};
    let status: number;
    let text: string;
    try {
      // No redirects: the token is for this origin only.
      const response = await request(origin + path, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT_MS) });
      status = response.status;
      text = await response.text();
    } catch (error) {
      const { cause, name } = error as { cause?: { code?: string }; name?: string };
      const code = cause?.code ?? (name === 'TimeoutError' ? 'timeout' : undefined);
      const message = `${origin} did not answer${code ? ` (${code})` : ''}`;
      // A certificate that doesn't check out won't on the next pass either.
      if (code && /CERT|SELF_SIGNED|UNABLE_TO_|ALTNAME/.test(code)) throw new Error(message);
      throw new Unreachable(message);
    }
    // A proxy in front of it (tailscale serve) that finds no t3 behind it.
    if (status === 502 || status === 503 || status === 504) throw new Unreachable(`${origin} answered HTTP ${status}: t3 is not running there`);
    if (status === 401 && auth) throw new Error(`${origin} refused link token ${auth.tokenFile} (HTTP 401): expired or revoked`);
    if (status < 200 || status > 299) throw new Error(`${origin}${path}: HTTP ${status} ${text.slice(0, 300)}`.trim());
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${origin} did not answer as t3 does`);
    }
  };

  return {
    async environmentId(origin) {
      const id = (await call(origin, '/.well-known/t3/environment'))?.environmentId;
      if (typeof id !== 'string') throw new Error(`${origin} did not say its environment ID`);
      return id;
    },
    async createPairing(origin, tokenFile, access, label) {
      const issued = await call(origin, '/api/auth/pairing-token', { tokenFile, body: { purpose: 'peer-link', access, label } });
      if (typeof issued?.credential !== 'string') throw new Error(`${origin}: unexpected answer to a pairing code request`);
      return { id: typeof issued.id === 'string' ? issued.id : undefined, credential: issued.credential };
    },
    async revokePairing(origin, tokenFile, id) {
      await call(origin, '/api/auth/pairing-links/revoke', { tokenFile, body: { id } });
    },
  };
}
