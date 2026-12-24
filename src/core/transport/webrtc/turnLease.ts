import type { IceServer } from './signaling';

type IceLease = { servers: IceServer[]; expiresAt: number; refreshAfter: number };
const TURN_REFRESH_TIMEOUT_MS = 2500;
const TURN_RETRY_MS = 60_000;

/** Dynamic relay URLs are confined to the already configured signaling host. */
function readIceLease(value: unknown, signalingUrl: string): IceLease | null {
  if (!value || typeof value !== 'object') return null;
  const lease = value as Partial<IceLease>;
  const now = Date.now();
  if (!Number.isSafeInteger(lease.expiresAt) || !Number.isSafeInteger(lease.refreshAfter)
    || lease.expiresAt! <= now + 30_000 || lease.expiresAt! > now + 86_400_000
    || lease.refreshAfter! >= lease.expiresAt! || lease.refreshAfter! < lease.expiresAt! - 300_000
    || !Array.isArray(lease.servers) || lease.servers.length < 1 || lease.servers.length > 4) return null;
  let host: string;
  try { host = new URL(signalingUrl).hostname.toLowerCase(); } catch { return null; }
  if (!host.includes('.') || /^[0-9.]+$/.test(host) || host.length > 253
    || !host.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part))
    || /(?:^|\.)(?:localhost|local|internal|test|invalid|example)$/.test(host)) return null;
  const servers: IceServer[] = [];
  for (const server of lease.servers) {
    if (!server || typeof server !== 'object' || typeof server.urls !== 'string' || server.urls.length > 300) return null;
    const match = /^(turn|turns):([a-z0-9.-]+):([0-9]{1,5})(?:\?transport=(udp|tcp))?$/.exec(server.urls);
    if (!match || match[2] !== host || Number(match[3]) < 1 || Number(match[3]) > 65535
      || (match[1] === 'turns' && match[4] && match[4] !== 'tcp')
      || typeof server.username !== 'string' || !/^[0-9]{10,12}:[a-f0-9]{32}$/.test(server.username)
      || Number(server.username.split(':')[0]) * 1000 !== lease.expiresAt
      || typeof server.credential !== 'string' || !/^[A-Za-z0-9+/]{27}=$/.test(server.credential)
      || servers.some((existing) => existing.urls === server.urls)) return null;
    servers.push({ urls: server.urls, username: server.username, credential: server.credential });
  }
  return { servers, expiresAt: lease.expiresAt!, refreshAfter: lease.refreshAfter! };
}

/** Optional relay state belongs to one authenticated registration only. */
export class TurnLeaseSession {
  private lease: IceLease | null;
  private retryAt = 0;
  private inFlight: Promise<IceServer[]> | null = null;
  private cancelRequest: (() => void) | null = null;
  private disposed = false;

  constructor(
    private readonly url: string,
    private readonly request: (finish: (reply?: {ok?: boolean; iceServers?: unknown}) => void) => void,
    private readonly isCurrent: () => boolean,
    initialLease: unknown,
  ) {
    this.lease = readIceLease(initialLease, url);
  }

  dispose(): void {
    this.disposed = true;
    this.cancelRequest?.();
    this.cancelRequest = null;
    this.lease = null;
    this.retryAt = 0;
    this.inFlight = null;
  }

  async getServers(): Promise<IceServer[]> {
    if (this.disposed || !this.isCurrent()) return [];
    const available = (): IceServer[] => this.lease && this.lease.expiresAt > Date.now() + 30_000
      ? this.lease.servers.map((server) => ({ ...server })) : [];
    if (this.lease && Date.now() < this.lease.refreshAfter) return available();
    if (this.inFlight) return this.inFlight;
    if (Date.now() < this.retryAt) return available();
    this.retryAt = Date.now() + TURN_RETRY_MS;
    const request = new Promise<IceServer[]>((resolve) => {
      let settled = false;
      const finish = (reply?: { ok?: boolean; iceServers?: unknown }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.cancelRequest = null;
        if (this.disposed || !this.isCurrent()) { resolve([]); return; }
        if (reply?.ok === true) {
          const lease = readIceLease(reply.iceServers, this.url);
          if (lease) this.lease = lease;
        }
        resolve(available());
      };
      const timer = setTimeout(finish, TURN_REFRESH_TIMEOUT_MS);
      this.cancelRequest = finish;
      try { this.request(finish); } catch { finish(); }
    });
    this.inFlight = request;
    void request.finally(() => {
      if (this.inFlight === request) this.inFlight = null;
    });
    return request;
  }
}
