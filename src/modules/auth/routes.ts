/**
 * /auth: the Avisa-Frontend login (T5.1, ADR 0006). The browser reaches these routes
 * on Avisa-Frontend's own origin (/api/auth/*, proxied here), so the cookies are
 * first-party. They create, read or end the session themselves, so they sit outside
 * the feature authenticators. Every answer is Cache-Control: no-store.
 *
 *   GET  /auth/login               redirect to Autentica (code + PKCE)
 *   GET  /auth/callback            back from Autentica: create the session, redirect
 *   GET  /auth/me                  who has the session (401 without one)
 *   POST /auth/logout              end the session; returns Autentica's logout URL
 *   POST /auth/backchannel-logout  Autentica, server to server: end matching sessions
 *
 * A callback that only lost track of its login (reloaded, old, login cookie gone) starts
 * a new login by itself, once. Any other failure sends the browser to the frontend's
 * /sessao-terminada?motivo=..., never to a JSON error page.
 */
import express, { Router, type Response } from 'express';
import type { SessionLoginConfig } from '../../auth/config.js';
import { crossSiteError, crossSiteReason } from '../../auth/csrf.js';
import { NO_SESSION_DETAIL } from '../../auth/session-auth.js';
import {
  COOKIE_ATTRIBUTES,
  LOGIN_COOKIE,
  LOGIN_COOKIE_TTL_SECONDS,
  readCookie,
  SESSION_COOKIE,
} from '../../auth/session-cookies.js';
import { ServiceUnavailableError, UnauthorizedError } from '../../http/errors.js';
import { problemResponse, type OpenAPIRegistry } from '../../http/openapi.js';
import type { Logger } from '../../logging/logger.js';
import {
  backchannelLogoutFormSchema,
  callbackQuerySchema,
  currentUserSchema,
  loginQuerySchema,
  logoutResponseSchema,
} from './schemas.js';
import { LoginFailedError, type AuthService } from './service.js';

export interface AuthRouterDeps {
  /** Absent when the login is not configured: every route answers 503. */
  service?: AuthService;
  login?: SessionLoginConfig;
  logger: Logger;
}

/** Logout tokens are a few kB; anything bigger is not one. */
const BACKCHANNEL_BODY_LIMIT = '16kb';
/** The frontend page that explains why a login did not finish. */
const LOGIN_PROBLEM_PATH = '/sessao-terminada';

/** The query string exactly as received (openid-client validates it), without "?". */
const rawQuery = (originalUrl: string): string => {
  const start = originalUrl.indexOf('?');
  return start === -1 ? '' : originalUrl.slice(start + 1);
};

export function authRouter(deps: AuthRouterDeps, openapi: OpenAPIRegistry): Router {
  const router = Router();
  router.use((_req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  registerDocumentation(openapi);

  const { service, login, logger } = deps;
  if (service === undefined || login === undefined) {
    router.use(() => {
      throw new ServiceUnavailableError('O início de sessão no Avisa não está configurado.');
    });
    return router;
  }

  const sessionCookieOptions = { ...COOKIE_ATTRIBUTES, maxAge: login.absoluteMinutes * 60_000 };

  /** A failed browser step: back to the frontend, which explains it. */
  const sendToProblemPage = (res: Response, error: unknown, requestId: string): void => {
    const unavailable = error instanceof ServiceUnavailableError;
    if (error instanceof LoginFailedError) {
      logger.info('login failed', { requestId, reason: error.reason });
    } else if (!unavailable) {
      throw error;
    }
    const target = new URL(LOGIN_PROBLEM_PATH, login.frontendOrigin);
    target.searchParams.set('motivo', unavailable ? 'indisponivel' : 'falha');
    res.redirect(303, target.href);
  };

  /** Sets the login cookie and sends the browser to Autentica. */
  const startLogin = async (
    res: Response,
    returnTo: unknown,
    options: { restarted?: boolean } = {},
  ): Promise<void> => {
    const start = await service.beginLogin(returnTo, options);
    res.cookie(LOGIN_COOKIE, start.loginCookie, {
      ...COOKIE_ATTRIBUTES,
      maxAge: LOGIN_COOKIE_TTL_SECONDS * 1000,
    });
    res.redirect(302, start.redirectTo);
  };

  router.get('/login', async (req, res) => {
    try {
      await startLogin(res, req.query.returnTo);
    } catch (error) {
      sendToProblemPage(res, error, res.locals.requestId);
    }
  });

  router.get('/callback', async (req, res) => {
    // Single use, whatever happens next: cleared, or replaced by a restarted login's.
    const clearLoginCookie = () => res.clearCookie(LOGIN_COOKIE, COOKIE_ATTRIBUTES);
    try {
      const outcome = await service.completeLogin({
        query: rawQuery(req.originalUrl),
        loginCookie: readCookie(req, LOGIN_COOKIE),
        previousSessionCookie: readCookie(req, SESSION_COOKIE),
        requestId: res.locals.requestId,
      });
      clearLoginCookie();
      res.cookie(SESSION_COOKIE, outcome.sessionCookie, sessionCookieOptions);
      res.redirect(303, outcome.redirectTo);
    } catch (error) {
      if (!(error instanceof LoginFailedError) || !error.restartable) {
        clearLoginCookie();
        sendToProblemPage(res, error, res.locals.requestId);
        return;
      }
      // The original returnTo was in the lost login cookie: back to the start page.
      logger.info('login restarted', { requestId: res.locals.requestId, reason: error.reason });
      try {
        await startLogin(res, undefined, { restarted: true });
      } catch (restartError) {
        clearLoginCookie();
        sendToProblemPage(res, restartError, res.locals.requestId);
      }
    }
  });

  router.get('/me', async (req, res) => {
    const cookie = readCookie(req, SESSION_COOKIE);
    const session = await service.currentSession(cookie);
    if (session === undefined) {
      if (cookie !== undefined) res.clearCookie(SESSION_COOKIE, COOKIE_ATTRIBUTES);
      throw new UnauthorizedError(NO_SESSION_DETAIL);
    }
    res.json(await service.currentUser(session));
  });

  router.post('/logout', async (req, res) => {
    const crossSite = crossSiteReason(req, login.frontendOrigin);
    if (crossSite !== undefined) {
      logger.info('request refused', { via: 'logout', reason: crossSite });
      throw crossSiteError();
    }
    const outcome = await service.logout(readCookie(req, SESSION_COOKIE), res.locals.requestId);
    res.clearCookie(SESSION_COOKIE, COOKIE_ATTRIBUTES);
    res.json(outcome);
  });

  router.post(
    '/backchannel-logout',
    express.urlencoded({ extended: false, limit: BACKCHANNEL_BODY_LIMIT }),
    async (req, res) => {
      const body: unknown = req.body;
      // The spec allows form encoding only.
      const token =
        req.is('application/x-www-form-urlencoded') !== false &&
        typeof body === 'object' &&
        body !== null
          ? (body as Record<string, unknown>).logout_token
          : undefined;
      await service.backchannelLogout(token, res.locals.requestId);
      res.status(200).end();
    },
  );

  return router;
}

function registerDocumentation(openapi: OpenAPIRegistry): void {
  openapi.registerComponent('securitySchemes', 'Session', {
    type: 'apiKey',
    in: 'cookie',
    name: SESSION_COOKIE,
    description:
      'A sessão do Avisa-Frontend, criada por /auth/callback. Pedidos que alteram dados ' +
      'precisam também de Origin do Avisa-Frontend e X-Requested-With: XMLHttpRequest.',
  });
  const tags = ['Sessão'];
  const redirect = (description: string) => ({
    description,
    headers: {
      Location: { description: 'Para onde vai o navegador.', schema: { type: 'string' as const } },
    },
  });

  openapi.registerPath({
    method: 'get',
    path: '/auth/login',
    tags,
    summary: 'Iniciar sessão no Autentica',
    description:
      'Redirecciona o navegador para o Autentica (Authorization Code com PKCE). Depois do ' +
      'login, o Autentica volta a /auth/callback.',
    request: { query: loginQuerySchema },
    responses: {
      302: redirect('Para o Autentica. Define um cookie de login de 10 minutos.'),
      303: redirect('O Autentica não está disponível: para /sessao-terminada?motivo=indisponivel.'),
    },
  });
  openapi.registerPath({
    method: 'get',
    path: '/auth/callback',
    tags,
    summary: 'Regresso do Autentica depois do login',
    description:
      'Valida o pedido e os tokens, cria a sessão (cookie HttpOnly) e redirecciona para ' +
      'returnTo no Avisa-Frontend. Se o pedido perdeu o seu login (URL antigo ou ' +
      'recarregado, cookie de login expirado), começa um novo login no Autentica, uma ' +
      'única vez. Outras falhas: para /sessao-terminada?motivo=falha.',
    request: { query: callbackQuerySchema },
    responses: {
      302: redirect('Para o Autentica: novo login. Define um novo cookie de login.'),
      303: redirect('Para o Avisa-Frontend.'),
    },
  });
  openapi.registerPath({
    method: 'get',
    path: '/auth/me',
    tags,
    summary: 'Quem tem a sessão iniciada',
    description: 'Renova o prazo de inactividade da sessão.',
    security: [{ Session: [] }],
    responses: {
      200: {
        description: 'A pessoa com sessão iniciada.',
        content: { 'application/json': { schema: currentUserSchema } },
      },
      401: problemResponse('Sem sessão, ou sessão expirada.'),
    },
  });
  openapi.registerPath({
    method: 'post',
    path: '/auth/logout',
    tags,
    summary: 'Terminar a sessão',
    description:
      'Termina a sessão no Avisa e devolve o URL do Autentica para onde levar o navegador, ' +
      'para terminar também a sessão lá. Responde 200 mesmo sem sessão.',
    security: [{ Session: [] }],
    responses: {
      200: {
        description: 'Sessão terminada no Avisa.',
        content: { 'application/json': { schema: logoutResponseSchema } },
      },
      403: problemResponse('O pedido não veio do Avisa-Frontend.'),
    },
  });
  openapi.registerPath({
    method: 'post',
    path: '/auth/backchannel-logout',
    tags,
    summary: 'Back-channel logout (chamado pelo Autentica)',
    description:
      'Servidor a servidor (OpenID Connect Back-Channel Logout 1.0). Termina as sessões ' +
      'do Avisa com o mesmo sid, ou todas as da pessoa quando o token não traz sid.',
    request: {
      body: {
        required: true,
        content: { 'application/x-www-form-urlencoded': { schema: backchannelLogoutFormSchema } },
      },
    },
    responses: {
      200: { description: 'Token aceite; as sessões correspondentes terminaram.' },
      400: problemResponse('Logout token inválido ou repetido.'),
      503: problemResponse('Não foi possível obter as chaves do Autentica.'),
    },
  });
}
