import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Logger } from '../utils/logger.js';
import { writePrivateFileAtomic } from '../utils/secure-file.js';
import type { EmergencyStopService } from './emergency-stop.js';

export interface ControlRuntimeDescriptor {
  readonly pid: number;
  readonly port: number;
  readonly token: string;
  readonly dbPath: string;
  readonly startedAt: string;
}

export interface LocalControlServerOptions {
  readonly runtimeFilePath?: string;
  readonly dbPath: string;
  readonly startedAt: number;
  readonly logger?: Logger;
  readonly port?: number;
}

const MAX_BODY_BYTES = 8_192;

/**
 * Loopback-only (`127.0.0.1`) authenticated HTTP IPC server so local host emergency
 * commands immediately halt in-flight bot work and queues without restarting.
 */
export class LocalControlServer {
  private server: Server | null = null;
  private readonly token: string;
  private boundPort: number | null = null;

  public constructor(
    private readonly emergencyStop: EmergencyStopService,
    private readonly options: LocalControlServerOptions,
  ) {
    this.token = randomBytes(32).toString('hex');
  }

  public get port(): number | null {
    return this.boundPort;
  }

  public get authToken(): string {
    return this.token;
  }

  public async start(): Promise<number> {
    if (this.server) {
      return this.boundPort ?? 0;
    }

    // Single-instance ownership is enforced by InstanceLock (acquired in index.ts before the
    // database is opened). This server only writes the runtime descriptor for the local CLI.
    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.options.port ?? 0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve();
      });
    });

    const address = server.address() as AddressInfo | null;
    this.boundPort = address?.port ?? null;
    this.server = server;

    if (this.options.runtimeFilePath && this.boundPort !== null) {
      const descriptor: ControlRuntimeDescriptor = {
        pid: process.pid,
        port: this.boundPort,
        token: this.token,
        dbPath: this.options.dbPath,
        startedAt: new Date(this.options.startedAt).toISOString(),
      };
      try {
        writePrivateFileAtomic(this.options.runtimeFilePath, JSON.stringify(descriptor, null, 2), {
          ...(this.options.logger ? { logger: this.options.logger } : {}),
        });
      } catch (error) {
        this.server = null;
        this.boundPort = null;
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
        throw error;
      }
    }

    this.options.logger?.info({ port: this.boundPort }, 'local loopback control server listening');
    return this.boundPort ?? 0;
  }

  public async stop(): Promise<void> {
    if (this.options.runtimeFilePath && existsSync(this.options.runtimeFilePath)) {
      try {
        unlinkSync(this.options.runtimeFilePath);
      } catch (error) {
        this.options.logger?.warn({ err: error }, 'failed to remove control runtime descriptor');
      }
    }

    const server = this.server;
    this.server = null;
    this.boundPort = null;
    if (!server) return;

    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.isAllowedHost(req.headers.host)) {
      this.sendJson(res, 403, { error: 'forbidden_host' });
      return;
    }

    if (!this.isAuthorized(req.headers.authorization)) {
      this.sendJson(res, 401, { error: 'unauthorized' });
      return;
    }

    const url = req.url ?? '/';
    const method = req.method ?? 'GET';

    if (method === 'GET' && url === '/control/status') {
      this.sendJson(res, 200, {
        pid: process.pid,
        uptimeSeconds: Math.max(0, Math.floor((Date.now() - this.options.startedAt) / 1000)),
        emergency: this.emergencyStop.status(),
      });
      return;
    }

    if (method !== 'POST') {
      this.sendJson(res, 405, { error: 'method_not_allowed' });
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      const status = error instanceof BodyTooLargeError ? 413 : 400;
      this.sendJson(res, status, { error: error instanceof Error ? error.message : 'invalid body' });
      return;
    }

    if (url === '/control/emergency/stop') {
      const reason = typeof body.reason === 'string' ? body.reason : undefined;
      const actorId = typeof body.actorId === 'string' && body.actorId.trim() !== '' ? body.actorId.trim() : 'local-operator';
      const result = this.emergencyStop.activate(actorId, reason, null, 'cli', 'local_operator');
      this.sendJson(res, 200, result);
      return;
    }

    if (url === '/control/emergency/resume/request') {
      const actorId = typeof body.actorId === 'string' && body.actorId.trim() !== '' ? body.actorId.trim() : 'local-operator';
      const result = this.emergencyStop.requestResume(actorId, 'cli');
      this.sendJson(res, result.ok ? 200 : 409, result);
      return;
    }

    if (url === '/control/emergency/resume/confirm') {
      const code = typeof body.code === 'string' ? body.code : '';
      const actorId = typeof body.actorId === 'string' && body.actorId.trim() !== '' ? body.actorId.trim() : 'local-operator';
      if (!code.trim()) {
        this.sendJson(res, 400, { ok: false, error: 'confirmation code is required' });
        return;
      }
      const result = this.emergencyStop.confirmResume(actorId, code, 'cli', null, 'local_operator');
      this.sendJson(res, result.ok ? 200 : 409, result);
      return;
    }

    this.sendJson(res, 404, { error: 'not_found' });
  }

  private isAllowedHost(hostHeader: string | undefined): boolean {
    if (!hostHeader || this.boundPort === null) return false;
    const normalized = hostHeader.trim().toLowerCase();
    return normalized === `127.0.0.1:${this.boundPort}` || normalized === `localhost:${this.boundPort}`;
  }

  private isAuthorized(header: string | undefined): boolean {
    if (!header || !header.startsWith('Bearer ')) return false;
    const supplied = Buffer.from(header.slice('Bearer '.length).trim(), 'utf8');
    const expected = Buffer.from(this.token, 'utf8');
    if (supplied.length !== expected.length) return false;
    return timingSafeEqual(supplied, expected);
  }

  private sendJson(res: ServerResponse, status: number, payload: unknown): void {
    const json = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(json),
    });
    res.end(json);
  }
}

class BodyTooLargeError extends Error {}

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;

    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        reject(new BodyTooLargeError('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new Error('JSON body must be an object'));
          return;
        }
        resolve(parsed as Record<string, unknown>);
      } catch {
        reject(new Error('invalid JSON body'));
      }
    });

    req.on('error', reject);
  });
}
