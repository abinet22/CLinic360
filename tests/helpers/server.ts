/**
 * Boots the real Clinic360 API (server/routes.ts) on a random port against a
 * fresh, throwaway SQLite database seeded with the standard demo data.
 *
 * Env vars must be set before server/db.ts is imported, so everything that
 * touches the app is loaded with a dynamic import inside startTestServer().
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import type { NextFunction, Request, Response } from 'express';

export const DEMO_PASSWORD = 'Clinic360!';

export interface TestServer {
  baseUrl: string;
  db: typeof import('../../server/db.ts');
  close: () => Promise<void>;
}

export async function startTestServer(): Promise<TestServer> {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'clinic360-test-'));
  process.env.NODE_ENV = 'test';
  process.env.DB_CLIENT = 'sqlite';
  process.env.SQLITE_PATH = path.join(tmpDir, 'clinic360.test.db');
  // Leave JWT_SECRET unset so the server generates and stores one, as server.ts does.
  delete process.env.JWT_SECRET;
  delete process.env.MYSQL_URL;
  delete process.env.MYSQL_HOST;

  const express = (await import('express')).default;
  const db = await import('../../server/db.ts');
  const auth = await import('../../server/auth.ts');
  const routes = (await import('../../server/routes.ts')).default;

  await db.initDatabase();
  await auth.initJwtSecret();

  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '5mb' }));
  app.use('/api', routes);
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });
  app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    const status = err.status || 500;
    if (res.headersSent) return;
    res.status(status).json({ error: status >= 500 ? 'Internal server error processing request.' : err.message });
  });

  const server: Server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${port}/api`,
    db,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await db.closeDatabase().catch(() => {});
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

export interface ApiResponse<T = any> {
  status: number;
  body: T;
}

/** Minimal JSON client that authenticates with a Bearer token. */
export class ApiClient {
  token: string | null = null;
  constructor(private baseUrl: string) {}

  async request<T = any>(method: string, url: string, body?: unknown): Promise<ApiResponse<T>> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    const res = await fetch(`${this.baseUrl}${url}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* keep raw text */
    }
    return { status: res.status, body: parsed as T };
  }

  get<T = any>(url: string) {
    return this.request<T>('GET', url);
  }
  post<T = any>(url: string, body?: unknown) {
    return this.request<T>('POST', url, body ?? {});
  }
  patch<T = any>(url: string, body?: unknown) {
    return this.request<T>('PATCH', url, body ?? {});
  }
}

/** Logs in a seeded demo user and returns an authenticated client. */
export async function loginAs(baseUrl: string, email: string, password = DEMO_PASSWORD): Promise<ApiClient> {
  const client = new ApiClient(baseUrl);
  let res = await client.post('/auth/login', { email, password });
  // Finance/admin demo accounts have 2FA on; outside production the code is echoed back.
  if (res.status === 200 && res.body?.requires2fa) {
    res = await client.post('/auth/verify-2fa', { challengeId: res.body.challengeId, code: res.body.devVerificationCode });
  }
  if (res.status !== 200 || !res.body?.token) {
    throw new Error(`Login failed for ${email}: ${res.status} ${JSON.stringify(res.body)}`);
  }
  client.token = res.body.token;
  return client;
}
