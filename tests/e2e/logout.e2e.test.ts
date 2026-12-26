import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../../src/main';
import { ADMIN_KEY, Browser, Company } from '../helpers/gateway';

const ana = { email: 'ana@acme.test' };
const luis = { email: 'luis@acme.test' };

describe('Cierre de sesión (SLO)', () => {
  let app: FastifyInstance;
  let acme: Company;

  beforeAll(async () => {
    process.env.ADMIN_API_KEY = ADMIN_KEY;
    app = await buildApp();
    acme = await Company.create(app, 'Acme');
  });
  afterAll(() => app.close());

  const authenticated = async (browser: Browser) =>
    (await browser.get('/saml/status')).json().authenticated;

  it('iniciado aquí: cierra la sesión y manda al IdP una solicitud firmada', async () => {
    const browser = new Browser(app);
    await acme.login(browser, ana);
    const res = await browser.send({ method: 'POST', url: '/saml/t/acme/slo' });
    expect(res.statusCode).toBe(200);
    expect(await authenticated(browser)).toBe(false);

    // El IdP verifica la firma y responde; el gateway cierra el ciclo.
    const url = new URL(res.json().idpLogoutUrl);
    const answer = await acme.idp.answerLogoutRequest(acme.spMetadata, url.search.slice(1));
    expect((await browser.get(answer)).statusCode).toBe(200);
  });

  it('iniciado en el IdP: cierra todas las sesiones de esa persona y ninguna otra', async () => {
    const [laptop, phone, other] = [new Browser(app), new Browser(app), new Browser(app)];
    await acme.login(laptop, ana);
    await acme.login(phone, ana);
    await acme.login(other, luis);

    const res = await laptop.get(acme.idp.logoutRequestUrl(acme.spMetadata, ana.email));
    expect(res.statusCode).toBe(302);
    expect(String(res.headers.location)).toMatch(/^https:\/\/acme\.idp\.test\/slo\?SAMLResponse=.+&Signature=/);
    expect(await authenticated(laptop)).toBe(false);
    expect(await authenticated(phone)).toBe(false);
    expect(await authenticated(other)).toBe(true);
  });

  it('rechaza una solicitud del IdP sin firma o con otra firma', async () => {
    const browser = new Browser(app);
    await acme.login(browser, ana);
    const signed = acme.idp.logoutRequestUrl(acme.spMetadata, ana.email);
    const unsigned = signed.replace(/&SigAlg=.*$/, '');
    const altered = acme.idp.logoutRequestUrl(acme.spMetadata, luis.email).replace(
      /Signature=.*$/, signed.match(/Signature=.*$/)![0]
    );
    for (const url of [unsigned, altered]) {
      expect((await browser.get(url)).statusCode).toBe(400);
    }
    expect(await authenticated(browser)).toBe(true);
  });

  it('rechaza una solicitud firmada por el IdP de otra empresa', async () => {
    const other = await Company.create(app, 'Vecina');
    const browser = new Browser(app);
    await acme.login(browser, ana);
    const url = other.idp.logoutRequestUrl(acme.spMetadata, ana.email);
    expect((await browser.get(url)).statusCode).toBe(400);
    expect(await authenticated(browser)).toBe(true);
  });
});
