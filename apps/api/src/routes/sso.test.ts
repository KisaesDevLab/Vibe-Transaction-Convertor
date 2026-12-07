// Vibe Auth single sign-on (ADR-027) — end to end against the in-process
// fake IdP and a real Postgres: the real engine, the real adapters, the
// real Express app built by createApp().
//
// Covers the integration plan's exit gate: local mode unchanged; `both`
// JIT-provisions with the mapped role and an ordinary cookie session;
// back-channel logout is accepted without a CSRF token and ends the
// session; oidc_only refuses local login and registration except for
// break-glass; the Appliance path prefix is handled; the per-sign-in
// login-CSRF cookie (vibe-auth 1.0.28) is set by start, required by the
// callback and cleared after it.

import {
  LOGIN_COOKIE_PREFIX,
  breakglassEnsure,
  makeAudit,
  type VibeAuth,
} from '@kisaesdevlab/vibe-auth';
import { and, eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import type { Express } from 'express';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { closeDb, getDb, getPool } from '../db/client.js';
import { auditLog, sessions, userFeatureAccess, users } from '../db/schema.js';
import { createTxVibeAuth } from '../lib/vibe-auth.js';
import {
  BREAKGLASS_EMAIL,
  VIBETC_ROLES,
  createVibeAuditSink,
  createVibeUsers,
} from '../lib/vibe-auth-users.js';
import { SESSION_COOKIE } from '../middleware/auth.js';
import { hashPassword } from '../services/auth.js';
import { createApp } from '../server.js';
import { FakeIdp, type FakeIdpUser } from '../test/fake-idp.js';

const databaseUrl = process.env.DATABASE_URL;
const live = describe.skipIf(!databaseUrl);

const __filename = fileURLToPath(import.meta.url);
const migrationsFolder = join(dirname(__filename), '..', 'db', 'migrations');

const CLIENT_ID = 'vibe-tx-converter';
const CLIENT_SECRET = 's3cret';
const PUBLIC_URL = 'http://tx.test';

const ALICE: FakeIdpUser = {
  sub: 'sub-alice',
  email: 'alice@firm.test',
  email_verified: true,
  name: 'Alice Manager',
  groups: ['vibe-manager'],
};

type Mode = 'local' | 'both' | 'oidc_only';

live('Vibe Auth SSO (live Postgres, fake IdP)', () => {
  let idp: FakeIdp;
  const started: VibeAuth[] = [];

  if (!process.env.SESSION_SECRET) {
    process.env.SESSION_SECRET = 'test-secret-must-be-at-least-32-bytes-long-XXXX';
  }

  const buildApp = async (
    mode: Mode,
    // publicUrl: null leaves VIBE_OIDC_PUBLIC_URL unset (URIs from the request).
    opts: { publicUrl?: string | null; basePath?: string } = {},
  ): Promise<{ app: Express; auth: VibeAuth }> => {
    const sso = createTxVibeAuth({
      logger: { info() {}, warn() {}, error() {} },
      env: {
        VIBE_AUTH_MODE: mode,
        VIBE_OIDC_ISSUER: idp.issuer,
        VIBE_OIDC_CLIENT_ID: CLIENT_ID,
        VIBE_OIDC_CLIENT_SECRET: CLIENT_SECRET,
        ...(opts.publicUrl === null ? {} : { VIBE_OIDC_PUBLIC_URL: opts.publicUrl ?? PUBLIC_URL }),
        ...(opts.basePath ? { VITE_BASE_PATH: opts.basePath } : {}),
      },
    });
    await sso.auth.start();
    await sso.auth.ready();
    started.push(sso.auth);
    // stripBasePath reads VITE_BASE_PATH from the process env at build time.
    const prevBase = process.env.VITE_BASE_PATH;
    if (opts.basePath) process.env.VITE_BASE_PATH = opts.basePath;
    else delete process.env.VITE_BASE_PATH;
    const app = createApp({ vibeAuth: sso });
    if (prevBase === undefined) delete process.env.VITE_BASE_PATH;
    else process.env.VITE_BASE_PATH = prevBase;
    return { app, auth: sso.auth };
  };

  // Browser walk: start → IdP authorize → callback. `prefix` is the
  // Appliance path the browser sees; the app strips it itself.
  // A fixed Host: each request(app) listens on a fresh port, and without
  // VIBE_OIDC_PUBLIC_URL the engine derives redirect URIs from the request
  // origin, which must match between start and callback (as in a browser).
  // Like a browser, it carries the per-sign-in cookie start sets
  // (vibe-auth 1.0.28 login CSRF binding) to the callback, honouring its Path.
  // `cookie`: a product session the browser already holds (Test connection).
  const ssoWalk = async (app: Express, prefix = '', startQuery = '', cookie?: string) => {
    const startReq = request(app)
      .get(`${prefix}/auth/oidc/start${startQuery}`)
      .set('Host', 'tx.test');
    const start = await (cookie ? startReq.set('Cookie', cookie) : startReq);
    expect(start.status).toBe(302);
    const loginCookies = setCookies(start).filter((c) => c.startsWith(LOGIN_COOKIE_PREFIX));
    const authorize = await fetch(start.headers.location as string, { redirect: 'manual' });
    expect(authorize.status).toBe(302);
    const back = new URL(authorize.headers.get('location') as string);
    expect(back.pathname).toBe(`${prefix}/auth/oidc/callback`);
    const jar = loginCookies
      .filter((c) => {
        const path = /;\s*Path=([^;]+)/i.exec(c)?.[1] ?? '/';
        return back.pathname === path || back.pathname.startsWith(path.replace(/\/?$/, '/'));
      })
      .map((c) => c.split(';')[0]!);
    const callback = (withCookie = true) => {
      const r = request(app)
        .get(back.pathname + back.search)
        .set('Host', 'tx.test');
      const sent = [...(withCookie ? jar : []), ...(cookie ? [cookie] : [])];
      return sent.length > 0 ? r.set('Cookie', sent.join('; ')) : r;
    };
    return { start, loginCookies, jar, callback };
  };

  const ssoSignIn = async (app: Express, prefix = '', startQuery = '') =>
    (await ssoWalk(app, prefix, startQuery)).callback();

  const setCookies = (res: request.Response): string[] =>
    ([] as string[]).concat(res.headers['set-cookie'] ?? []);

  const sessionCookie = (res: request.Response): string => {
    const hit = setCookies(res)
      .map((c) => c.split(';')[0] ?? '')
      .find((c) => c.startsWith(SESSION_COOKIE));
    if (!hit) throw new Error('no session cookie set');
    return hit;
  };

  const seedUser = async (email: string, role: 'admin' | 'staff', password: string) => {
    const [row] = await getDb()
      .insert(users)
      .values({ email, displayName: email, role, passwordHash: await hashPassword(password) })
      .returning();
    return row!;
  };

  const ensureBreakglass = async (): Promise<string> => {
    const result = await breakglassEnsure({
      users: createVibeUsers(getDb()),
      audit: makeAudit(createVibeAuditSink(getDb())),
      username: 'vibe-breakglass',
      adminRole: VIBETC_ROLES.adminRole,
      email: BREAKGLASS_EMAIL,
    });
    return result.password as string;
  };

  const csrfAgent = async (app: Express) => {
    const agent = request.agent(app);
    const res = await agent.get('/api/auth/csrf').expect(200);
    return { agent, token: res.body.token as string };
  };

  beforeAll(async () => {
    const pool = getPool();
    await pool.query('DROP SCHEMA IF EXISTS vibetc CASCADE');
    await pool.query('DROP SCHEMA IF EXISTS drizzle CASCADE');
    await migrate(getDb(), { migrationsFolder });
    idp = await new FakeIdp({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      user: ALICE,
    }).start();
  }, 60_000);

  afterAll(async () => {
    for (const a of started) a.stop();
    await idp.stop();
    await closeDb();
  });

  beforeEach(async () => {
    await getPool().query(
      'TRUNCATE vibetc.users, vibetc.auth_identities, vibetc.auth_settings, vibetc.auth_revocations CASCADE',
    );
    idp.user = { ...ALICE };
  });

  it('local mode: SSO is off and password login is unchanged', async () => {
    const { app } = await buildApp('local');
    await seedUser('pat@firm.test', 'staff', 'correcthorsebatterystaple');

    const status = await request(app).get('/auth/status');
    expect(status.status).toBe(200);
    expect(status.body.mode).toBe('local');
    expect(status.body.oidc.enabled).toBe(false);
    expect((await request(app).get('/auth/oidc/start')).status).toBe(409);

    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'pat@firm.test', password: 'correcthorsebatterystaple' });
    expect(login.status).toBe(200);
    const me = await request(app).get('/api/auth/me').set('Cookie', sessionCookie(login));
    expect(me.status).toBe(200);
    expect(me.body.sso).toBe(false);
  });

  it('both: sign-in JIT-provisions with the mapped role and an ordinary cookie session', async () => {
    const { app } = await buildApp('both');

    const status = await request(app).get('/auth/status');
    expect(status.body.oidc.enabled).toBe(true);
    expect(status.body.oidc.reachable).toBe(true);

    const cb = await ssoSignIn(app);
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe('/');

    const me = await request(app).get('/api/auth/me').set('Cookie', sessionCookie(cb));
    expect(me.status).toBe(200);
    expect(me.body.user.email).toBe('alice@firm.test');
    expect(me.body.user.role).toBe('staff'); // vibe-manager → staff
    expect(me.body.sso).toBe(true);

    const db = getDb();
    const [alice] = await db.select().from(users).where(eq(users.email, 'alice@firm.test'));
    // Per-user feature denials are never written by SSO (default-on access).
    const grants = await db
      .select()
      .from(userFeatureAccess)
      .where(eq(userFeatureAccess.userId, alice!.id));
    expect(grants).toHaveLength(0);

    const [sess] = await db.select().from(sessions).where(eq(sessions.userId, alice!.id));
    expect(sess!.oidcSubject).toBe('sub-alice');
    expect(sess!.oidcSid).toBe('sid-sub-alice');
    // The ID token is stored wrapped, never as a bare JWT.
    expect(sess!.oidcIdToken).toBeTruthy();
    expect(sess!.oidcIdToken!.startsWith('eyJ')).toBe(false);

    const events = await db
      .select({ action: auditLog.action })
      .from(auditLog)
      .where(and(eq(auditLog.entityType, 'auth'), eq(auditLog.entityId, alice!.id)));
    expect(events.map((e) => e.action)).toEqual(
      expect.arrayContaining(['vibe.auth.user.provisioned', 'vibe.auth.login.success']),
    );
  });

  it('both: vibe-partner maps to admin and may read the auth settings; staff may not', async () => {
    const { app } = await buildApp('both');

    const staffCb = await ssoSignIn(app);
    const staffSettings = await request(app)
      .get('/auth/settings')
      .set('Cookie', sessionCookie(staffCb));
    expect(staffSettings.status).toBe(403);

    idp.user = {
      sub: 'sub-pam',
      email: 'pam@firm.test',
      email_verified: true,
      name: 'Pam Partner',
      groups: ['vibe-partner'],
    };
    const adminCb = await ssoSignIn(app);
    const me = await request(app).get('/api/auth/me').set('Cookie', sessionCookie(adminCb));
    expect(me.body.user.role).toBe('admin');
    const settings = await request(app).get('/auth/settings').set('Cookie', sessionCookie(adminCb));
    expect(settings.status).toBe(200);

    // Settings mutations keep CSRF protection; only the back-channel is exempt.
    const noCsrf = await request(app)
      .put('/auth/settings')
      .set('Cookie', sessionCookie(adminCb))
      .send({ idpName: 'Firm SSO' });
    expect(noCsrf.status).toBe(403);
  });

  // Runs `fn` with SESSION_SECURE set (cookie-flags reads it per request).
  const withSessionSecure = async (value: string, fn: () => Promise<void>) => {
    const prev = process.env.SESSION_SECURE;
    process.env.SESSION_SECURE = value;
    try {
      await fn();
    } finally {
      if (prev === undefined) delete process.env.SESSION_SECURE;
      else process.env.SESSION_SECURE = prev;
    }
  };

  it('the sign-in cookie flows from start to callback and is spent there', async () => {
    const { app } = await buildApp('both');
    let walk!: Awaited<ReturnType<typeof ssoWalk>>;
    await withSessionSecure('false', async () => {
      walk = await ssoWalk(app);
    });

    // start: one HttpOnly, SameSite=Lax cookie scoped to the callback path,
    // not Secure while SESSION_SECURE is off (as the session cookie).
    expect(walk.loginCookies).toHaveLength(1);
    const set = walk.loginCookies[0]!;
    expect(set).toMatch(/Path=\/auth\/oidc\/callback(;|$)/);
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/SameSite=Lax/);
    expect(set).not.toMatch(/;\s*Secure/);
    expect(walk.jar).toHaveLength(1);

    // callback with it: signed in, and the sign-in cookie is cleared next to
    // the session cookie the session adapter set.
    const cb = await walk.callback();
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe('/');
    const name = walk.jar[0]!.split('=')[0]!;
    const cleared = setCookies(cb).find((c) => c.startsWith(`${name}=`));
    expect(cleared).toMatch(/Max-Age=0/);
    expect((await request(app).get('/api/auth/me').set('Cookie', sessionCookie(cb))).status).toBe(
      200,
    );

    // The state is spent: replaying the same callback signs nobody in.
    const replay = await walk.callback();
    expect(replay.status).toBe(400);
    expect(setCookies(replay).some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
  });

  it('a callback opened in a browser that did not start the sign-in is refused (login CSRF)', async () => {
    const { app } = await buildApp('both');
    const walk = await ssoWalk(app);

    const cb = await walk.callback(false);
    expect(cb.status).toBe(401);
    expect(cb.text).toMatch(/Start sign-in again/);
    expect(setCookies(cb).some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(false);
    const [alice] = await getDb().select().from(users).where(eq(users.email, 'alice@firm.test'));
    expect(alice).toBeUndefined();

    const failures = await getDb()
      .select({ payload: auditLog.payload })
      .from(auditLog)
      .where(eq(auditLog.action, 'vibe.auth.login.failure'));
    expect(JSON.stringify(failures)).toMatch(/browser_mismatch/);
  });

  it('the sign-in cookie is Secure exactly when SESSION_SECURE makes the session cookie Secure', async () => {
    const { app } = await buildApp('both');
    await withSessionSecure('true', async () => {
      const walk = await ssoWalk(app);
      expect(walk.loginCookies[0]).toMatch(/;\s*Secure/);
    });
  });

  it('an unsafe return_to is dropped: sign-in ends on the default path, not off-site', async () => {
    const { app } = await buildApp('both');
    // `/\t/evil.example/x`: browsers strip the tab from Location and would
    // land on https://evil.example/x. Refused by our guard and, since
    // vibe-auth 1.0.27, by the engine too.
    const cb = await ssoSignIn(app, '', '?return_to=/%09/evil.example/x');
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe('/');
    // The sign-in itself still succeeds.
    expect((await request(app).get('/api/auth/me').set('Cookie', sessionCookie(cb))).status).toBe(
      200,
    );
  });

  it('a same-origin return_to is still honoured after sign-in', async () => {
    const { app } = await buildApp('both');
    const cb = await ssoSignIn(app, '', '?return_to=%2Fstatements%2Fabc%3Ftab%3Dreview');
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe('/statements/abc?tab=review');
  });

  it('back-channel logout needs no CSRF token and ends the SSO session', async () => {
    const { app } = await buildApp('both');
    const cb = await ssoSignIn(app);
    const cookie = sessionCookie(cb);
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(200);

    const token = await idp.logoutToken({ sub: 'sub-alice', sid: 'sid-sub-alice' });
    const bc = await request(app)
      .post('/auth/oidc/backchannel')
      .type('form')
      .send({ logout_token: token });
    expect(bc.status).toBe(200);

    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(401);
  });

  it('Test connection keeps an SSO admin signed in when the IdP replaces its session', async () => {
    const { app } = await buildApp('both');
    idp.user = {
      sub: 'sub-pam',
      email: 'pam@firm.test',
      email_verified: true,
      name: 'Pam Partner',
      groups: ['vibe-partner'],
      sid: 'sid-pam-1',
    };
    const cookie = sessionCookie(await ssoSignIn(app));
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).body.user.role).toBe(
      'admin',
    );

    // authentik answers prompt=login with a new session and logs the old one
    // out over the back channel before the callback arrives.
    const walk = await ssoWalk(app, '', '?test=1', cookie);
    idp.user = { ...idp.user, sid: 'sid-pam-2' };
    const held = await request(app)
      .post('/auth/oidc/backchannel')
      .type('form')
      .send({ logout_token: await idp.logoutToken({ sub: 'sub-pam', sid: 'sid-pam-1' }) });
    expect(held.status).toBe(200);
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(200);

    const result = await walk.callback();
    expect(result.status).toBe(200);
    expect(result.text).toMatch(/Signed in as pam@firm\.test/);

    // Still signed in, now on the IdP's new session…
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(200);
    const [pam] = await getDb().select().from(users).where(eq(users.email, 'pam@firm.test'));
    const rows = await getDb().select().from(sessions).where(eq(sessions.userId, pam!.id));
    expect(rows.map((r) => r.oidcSid)).toEqual(['sid-pam-2']);

    // …which still ends the product session when the IdP ends it.
    const bc = await request(app)
      .post('/auth/oidc/backchannel')
      .type('form')
      .send({ logout_token: await idp.logoutToken({ sub: 'sub-pam', sid: 'sid-pam-2' }) });
    expect(bc.status).toBe(200);
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(401);
  });

  it('RP-initiated logout ends the session and sends id_token_hint to the IdP', async () => {
    const { app } = await buildApp('both');
    const cb = await ssoSignIn(app);
    const cookie = sessionCookie(cb);

    const out = await request(app).get('/auth/oidc/logout').set('Cookie', cookie);
    expect(out.status).toBe(302);
    const target = new URL(out.headers.location as string);
    expect(target.pathname).toMatch(/end-session\/$/);
    expect(target.searchParams.get('id_token_hint')).toMatch(/^eyJ/);
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(401);
  });

  it('oidc_only refuses to start without a break-glass account', async () => {
    const sso = createTxVibeAuth({
      logger: { info() {}, warn() {}, error() {} },
      env: {
        VIBE_AUTH_MODE: 'oidc_only',
        VIBE_OIDC_ISSUER: idp.issuer,
        VIBE_OIDC_CLIENT_ID: CLIENT_ID,
        VIBE_OIDC_CLIENT_SECRET: CLIENT_SECRET,
        VIBE_OIDC_PUBLIC_URL: PUBLIC_URL,
      },
    });
    await expect(sso.auth.start()).rejects.toThrow();
    sso.auth.stop();
  });

  it('oidc_only: only break-glass signs in locally; registration is closed', async () => {
    const password = await ensureBreakglass();
    await seedUser('pat@firm.test', 'staff', 'correcthorsebatterystaple');
    const { app } = await buildApp('oidc_only');

    const refused = await request(app)
      .post('/api/auth/login')
      .send({ email: 'pat@firm.test', password: 'correcthorsebatterystaple' });
    expect(refused.status).toBe(403);

    const { agent, token } = await csrfAgent(app);
    const register = await agent
      .post('/api/auth/register')
      .set('x-csrf-token', token)
      .send({ email: 'new@firm.test', password: 'correcthorsebatterystaple', displayName: 'N' });
    expect(register.status).toBe(403);

    const bg = await request(app)
      .post('/api/auth/login')
      .send({ email: BREAKGLASS_EMAIL, password });
    expect(bg.status).toBe(200);
    expect(bg.body.user.role).toBe('admin');

    const [row] = await getDb().select().from(users).where(eq(users.email, BREAKGLASS_EMAIL));
    const used = await getDb()
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.action, 'vibe.auth.breakglass.used'), eq(auditLog.entityId, row!.id)));
    expect(used.length).toBeGreaterThan(0);
  });

  it('an IdP identity claiming the break-glass address is never linked to it', async () => {
    await ensureBreakglass();
    const { app } = await buildApp('both');
    idp.user = {
      sub: 'sub-mallory',
      email: BREAKGLASS_EMAIL,
      email_verified: true,
      name: 'Mallory',
      groups: ['vibe-staff'],
    };

    const cb = await ssoSignIn(app);
    const setCookies = ([] as string[]).concat(cb.headers['set-cookie'] ?? []);
    expect(setCookies.some((c) => c.startsWith(`${SESSION_COOKIE}=`))).toBe(false);

    const [bg] = await getDb().select().from(users).where(eq(users.email, BREAKGLASS_EMAIL));
    const linked = await getPool().query(
      'SELECT 1 FROM vibetc.auth_identities WHERE user_id = $1',
      [bg!.id],
    );
    expect(linked.rowCount).toBe(0);
    const bgSessions = await getDb().select().from(sessions).where(eq(sessions.userId, bg!.id));
    expect(bgSessions).toHaveLength(0);
  });

  it('a disabled account can neither keep its session nor sign in with a password', async () => {
    const { app } = await buildApp('both');
    const pat = await seedUser('pat@firm.test', 'staff', 'correcthorsebatterystaple');
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: 'pat@firm.test', password: 'correcthorsebatterystaple' });
    const cookie = sessionCookie(login);

    await createVibeUsers(getDb()).setActive!(pat.id, false);

    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).status).toBe(401);
    const again = await request(app)
      .post('/api/auth/login')
      .send({ email: 'pat@firm.test', password: 'correcthorsebatterystaple' });
    expect(again.status).toBe(401);
  });

  it('serves /auth/* under the Appliance path prefix and redirects back into it', async () => {
    const prefix = '/vibe-tx-converter';
    const { app } = await buildApp('both', {
      publicUrl: `${PUBLIC_URL}${prefix}`,
      basePath: `${prefix}/`,
    });

    const status = await request(app).get(`${prefix}/auth/status`);
    expect(status.status).toBe(200);
    expect(status.body.oidc.startPath).toBe(`${prefix}/auth/oidc/start`);

    const walk = await ssoWalk(app, prefix);
    // The sign-in cookie's Path is the callback as the browser sees it.
    expect(walk.loginCookies[0]).toMatch(new RegExp(`Path=${prefix}/auth/oidc/callback(;|$)`));
    const cb = await walk.callback();
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe(`${prefix}/`);
    const me = await request(app).get(`${prefix}/api/auth/me`).set('Cookie', sessionCookie(cb));
    expect(me.status).toBe(200);
    expect(me.body.sso).toBe(true);
  });

  it('keeps the path prefix in redirect URIs when VIBE_OIDC_PUBLIC_URL is unset', async () => {
    // e.g. issuer + client configured from Admin → Authentication only.
    const prefix = '/vibe-tx-converter';
    const { app } = await buildApp('both', { publicUrl: null, basePath: `${prefix}/` });

    // ssoSignIn asserts the IdP sends the browser back to <prefix>/auth/oidc/callback.
    const cb = await ssoSignIn(app, prefix);
    expect(cb.status).toBe(302);
    expect(cb.headers.location).toBe(`${prefix}/`);
  });
});
