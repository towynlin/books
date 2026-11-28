import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import multer from 'multer';
import jwt from 'jsonwebtoken';
import type { AddressInfo } from 'net';
import type { Server } from 'http';
import { toErrorResponse, multerErrorResponse, errorHandler, apiNotFound } from '../middleware/errorHandler';
import importRoutes, { MAX_UPLOAD_BYTES } from '../routes/import';

describe('multerErrorResponse', () => {
  it('maps LIMIT_FILE_SIZE to 413 naming the limit', () => {
    const r = multerErrorResponse(new multer.MulterError('LIMIT_FILE_SIZE', 'file'), 5 * 1024 * 1024);
    expect(r).toEqual({ status: 413, error: 'File too large (max 5 MB)' });
  });

  it('maps LIMIT_UNEXPECTED_FILE to 400 naming the field', () => {
    const r = multerErrorResponse(new multer.MulterError('LIMIT_UNEXPECTED_FILE', 'upload'));
    expect(r.status).toBe(400);
    expect(r.error).toContain('"upload"');
  });

  it('maps other multer codes to 400', () => {
    expect(multerErrorResponse(new multer.MulterError('LIMIT_PART_COUNT')).status).toBe(400);
  });
});

describe('toErrorResponse', () => {
  it('keeps the status of body-parser errors with a fixed message', () => {
    const err = Object.assign(new SyntaxError('Unexpected token } in JSON'), {
      status: 400, type: 'entity.parse.failed', expose: true,
    });
    expect(toErrorResponse(err)).toEqual({ status: 400, error: 'Malformed JSON in request body' });
  });

  it('honours statusCode as well as status', () => {
    expect(toErrorResponse({ statusCode: 404, expose: true, message: 'Nope' })).toEqual({ status: 404, error: 'Nope' });
  });

  it('does not expose messages unless marked safe', () => {
    expect(toErrorResponse({ status: 403, message: 'secret detail' })).toEqual({ status: 403, error: 'Request failed' });
  });

  it('defaults to a generic 500 and never leaks the message', () => {
    expect(toErrorResponse(new Error('/srv/app/db.ts exploded'))).toEqual({ status: 500, error: 'Internal server error' });
    expect(toErrorResponse('a string')).toEqual({ status: 500, error: 'Internal server error' });
    expect(toErrorResponse(null)).toEqual({ status: 500, error: 'Internal server error' });
  });

  it('ignores out-of-range statuses', () => {
    expect(toErrorResponse({ status: 200 }).status).toBe(500);
  });
});

// End-to-end through real Express + multer + body-parser on an ephemeral port.
describe('HTTP error responses', () => {
  let server: Server;
  let base: string;
  const token = jwt.sign({ userId: 'u1', username: 'tester' }, process.env.JWT_SECRET!);
  const auth = { Authorization: `Bearer ${token}` };

  beforeAll(async () => {
    const app = express();
    app.use(express.json({ limit: '100kb' }));
    app.post('/api/echo', (req, res) => { res.json(req.body); });
    app.get('/api/boom', () => { throw new Error('/secret/path kaboom'); });
    app.use('/api/import', importRoutes);
    app.use('/api', apiNotFound);
    app.use(errorHandler);
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  async function expectJson(res: Response, status: number) {
    expect(res.status).toBe(status);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    const body = (await res.json()) as { error: string };
    expect(JSON.stringify(body)).not.toMatch(/\bat \S+:\d+|node_modules|\/src\//);
    return body;
  }

  it('returns 413 JSON for an oversized upload', async () => {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(MAX_UPLOAD_BYTES + 1024)]), 'big.csv');
    const res = await fetch(`${base}/api/import/goodreads`, { method: 'POST', headers: auth, body: form });
    expect(await expectJson(res, 413)).toEqual({ error: 'File too large (max 5 MB)' });
  });

  it('returns 400 JSON for the wrong field name', async () => {
    const form = new FormData();
    form.append('upload', new Blob(['Title\n']), 'books.csv');
    const res = await fetch(`${base}/api/import/goodreads`, { method: 'POST', headers: auth, body: form });
    const body = await expectJson(res, 400);
    expect(body.error).toContain('"upload"');
  });

  it('returns 400 JSON for malformed JSON bodies', async () => {
    const res = await fetch(`${base}/api/echo`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"a":',
    });
    expect(await expectJson(res, 400)).toEqual({ error: 'Malformed JSON in request body' });
  });

  it('returns 413 JSON for oversized JSON bodies', async () => {
    const res = await fetch(`${base}/api/echo`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x: 'a'.repeat(200 * 1024) }),
    });
    expect(await expectJson(res, 413)).toEqual({ error: 'Request body too large' });
  });

  it('returns generic 500 JSON for thrown errors', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await fetch(`${base}/api/boom`);
    expect(await expectJson(res, 500)).toEqual({ error: 'Internal server error' });
    spy.mockRestore();
  });

  it('returns 404 JSON for unknown API routes', async () => {
    const res = await fetch(`${base}/api/nope`);
    expect(await expectJson(res, 404)).toEqual({ error: 'Not found' });
  });
});
