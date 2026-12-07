// The access log (pino-http) must not carry credentials. Every request and
// response header is logged, so Cookie / Set-Cookie go through logRedact, the
// request URL through redactUrlSecrets, and a redirect's Location through
// scrubLocation: sign-out sends the browser to the IdP's end-session endpoint
// with id_token_hint (the ID token itself).

import { Writable } from 'node:stream';

import express from 'express';
import { pino } from 'pino';
import { pinoHttp } from 'pino-http';
import request from 'supertest';
import { describe, expect, it } from 'vitest';

import { logRedact } from './lib/logger.js';
import { httpLogOptions, scrubLocation } from './server.js';

const SECRETS = {
  cookie: 'session-cookie-secret',
  setCookie: 'set-cookie-session-secret',
  bearer: 'bearer-secret-token',
  code: 'oidc-authorization-code-secret',
  state: 'oidc-state-secret',
  idToken: 'eyJhbGciOiJSUzI1NiJ9.id-token-secret.sig',
  nonce: 'oidc-nonce-secret',
};

const capture = () => {
  let out = '';
  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      out += chunk.toString();
      cb();
    },
  });
  return { lines: () => out, log: pino({ redact: logRedact }, sink) };
};

describe('access log', () => {
  it('keeps cookies, auth codes and tokens in a Location out of the log', async () => {
    const { lines, log } = capture();
    const app = express();
    app.use(pinoHttp(httpLogOptions(log)));
    // The OIDC routes' shapes: the callback sets the session cookie; sign-out
    // and start redirect to the IdP with a token / state in the query.
    app.get('/auth/oidc/callback', (_req, res) => {
      res.cookie('tx_session', SECRETS.setCookie, { httpOnly: true });
      res.redirect(302, '/');
    });
    app.get('/auth/oidc/logout', (_req, res) => {
      res.redirect(
        302,
        `https://idp.example/application/o/tx/end-session/?id_token_hint=${SECRETS.idToken}&post_logout_redirect_uri=x`,
      );
    });
    app.get('/auth/oidc/start', (_req, res) => {
      res.redirect(
        302,
        `https://idp.example/authorize/?state=${SECRETS.state}&nonce=${SECRETS.nonce}`,
      );
    });

    const headers = {
      cookie: `tx_session=${SECRETS.cookie}`,
      authorization: `Bearer ${SECRETS.bearer}`,
    };
    const cb = await request(app)
      .get(`/auth/oidc/callback?code=${SECRETS.code}&state=${SECRETS.state}`)
      .set(headers);
    // The sanity of the test: the secrets really were on the wire.
    expect(String(cb.headers['set-cookie'])).toContain(SECRETS.setCookie);
    const out1 = await request(app).get('/auth/oidc/logout').set(headers);
    expect(out1.headers.location).toContain(SECRETS.idToken);
    await request(app).get('/auth/oidc/start').set(headers);

    const out = lines();
    expect(out).toContain('request completed');
    for (const [name, secret] of Object.entries(SECRETS)) {
      expect.soft(out, `${name} leaked into the log`).not.toContain(secret);
    }
    expect(out).toContain('https://idp.example/application/o/tx/end-session/?[redacted]');
  });

  it.each([
    ['/', '/'],
    ['/login?vibe_auth_error=idp_unreachable', '/login?[redacted]'],
    ['https://idp/end-session/?id_token_hint=x#y', 'https://idp/end-session/?[redacted]'],
    ['/app#token=x', '/app#[redacted]'],
  ])('scrubLocation(%s) is %s', (input, expected) => {
    expect(scrubLocation(input)).toBe(expected);
  });
});
