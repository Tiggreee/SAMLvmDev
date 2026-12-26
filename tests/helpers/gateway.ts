import type { FastifyInstance, InjectOptions } from 'fastify';
import { fileURLToPath } from 'url';
import { MockIdP, MockUser, ResponseOverrides, selfSignedPair } from '../../examples/mock-idp';

export const ADMIN_KEY = 'test-admin-key-at-least-24-chars-long';
export const BASE_URL = 'https://localhost:3000';
export const TMP = fileURLToPath(
  // Una carpeta por proceso: las pruebas corren en paralelo y crean certificados.
  new URL(`../.tmp/${process.env.VITEST_POOL_ID}/`, import.meta.url)
);

export const mockIdP = (name: string) =>
  new MockIdP(`https://${name}.idp.test`, selfSignedPair(TMP, `mock-${name}`));

export async function admin(
  app: FastifyInstance,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  payload?: object
) {
  return app.inject({
    method,
    url: `/admin${path}`,
    headers: { 'x-admin-key': ADMIN_KEY },
    ...(payload ? { payload } : {}),
  });
}

/** Navegador mínimo: conserva las cookies entre peticiones. */
export class Browser {
  readonly cookies = new Map<string, string>();

  constructor(private readonly app: FastifyInstance) {}

  async send(options: InjectOptions) {
    const res = await this.app.inject({ ...options, cookies: Object.fromEntries(this.cookies) });
    for (const cookie of res.cookies) {
      const expired = cookie.expires !== undefined && cookie.expires.getTime() <= Date.now();
      if (expired || cookie.maxAge === 0) this.cookies.delete(cookie.name);
      else this.cookies.set(cookie.name, cookie.value);
    }
    return res;
  }

  get(url: string) {
    // Las URL absolutas del gateway se convierten en rutas locales.
    return this.send({ method: 'GET', url: url.replace(BASE_URL, '') });
  }

  postForm(url: string, fields: Record<string, string>) {
    return this.send({
      method: 'POST',
      url: url.replace(BASE_URL, ''),
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      payload: new URLSearchParams(fields).toString(),
    });
  }
}

/** Empresa con su IdP dado de alta por la API, como lo haría un administrador. */
export class Company {
  private constructor(
    readonly app: FastifyInstance,
    readonly id: string,
    readonly slug: string,
    readonly idp: MockIdP,
    readonly idpId: string,
    readonly spMetadata: string
  ) {}

  static async create(app: FastifyInstance, name: string): Promise<Company> {
    const tenant = (await admin(app, 'POST', '/tenants', { name })).json();
    const idp = mockIdP(tenant.slug);
    const idpId = `${tenant.slug}-idp`;
    const res = await admin(app, 'POST', `/tenants/${tenant.id}/idps`, {
      id: idpId,
      metadataXml: idp.metadata,
    });
    if (res.statusCode !== 201) throw new Error(res.body);
    const metadata = await app.inject(`/saml/t/${tenant.slug}/metadata`);
    return new Company(app, tenant.id, tenant.slug, idp, idpId, metadata.body);
  }

  get acs() {
    return `/saml/t/${this.slug}/acs`;
  }

  /** El IdP responde a la URL de login a la que redirigió el gateway. */
  async answer(location: string, user: MockUser, overrides?: ResponseOverrides) {
    const query = Object.fromEntries(new URL(location).searchParams);
    const requestId = await this.idp.readLoginRequest(this.spMetadata, query);
    return {
      SAMLResponse: await this.idp.loginResponse(this.spMetadata, user, requestId, overrides),
      RelayState: query.RelayState,
    };
  }

  /** Login completo iniciado en el gateway. */
  async login(browser: Browser, user: MockUser, overrides?: ResponseOverrides) {
    const start = await browser.get(`/saml/t/${this.slug}/login?idp=${this.idpId}`);
    const form = await this.answer(String(start.headers.location), user, overrides);
    return browser.postForm(this.acs, form);
  }
}
