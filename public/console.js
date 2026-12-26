// Consola de administración. Todo dato externo entra con textContent, nunca
// como HTML.

const $ = (id) => document.getElementById(id);
const EXPIRY_WARNING_DAYS = 30;
let tenants = [];
let shared; // entityID del SP y dirección base, iguales para todas las empresas

// --- Utilidades ----------------------------------------------------------------

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function notify(message, isError = false) {
  const notice = $('notice');
  notice.textContent = message;
  notice.classList.toggle('error', isError);
  notice.hidden = !message;
}

// La API responde en inglés; aquí se dice qué pasó y cómo arreglarlo.
const MESSAGES = [
  [/^Invalid admin key/, 'La clave no es correcta.'],
  [/^ADMIN_API_KEY is not configured.*/, 'El servidor no tiene ADMIN_API_KEY. Defínela y reinícialo.'],
  [/^Rate limit exceeded.*/, 'Demasiados intentos. Espera un minuto.'],
  [/^Invalid redirect URI: (.*)/, 'Esta dirección no sirve: $1. Usa https (http solo para localhost) y sin #.'],
  [/^IdP id is already in use: (.*)/, 'El identificador $1 ya lo usa otra empresa. Elige otro.'],
  [/^metadataUrl.*/, 'No se pudo leer esa URL. Debe ser https, pública y sin redirecciones. También puedes pegar el XML.'],
  [/^(fetch failed|getaddrinfo).*/, 'No se pudo abrir esa URL. Revísala o pega el XML.'],
  [/^(IdP|An IdP|Provide).*/, 'La metadata no trae todo lo necesario: identificador, URL de entrada y certificado.'],
];

function explain(status, message) {
  const known = MESSAGES.find(([pattern]) => pattern.test(message ?? ''));
  return known ? message.replace(known[0], known[1]) : message ?? `El servidor respondió ${status}.`;
}

async function api(method, path, body) {
  let response;
  try {
    response = await fetch(`/admin${path}`, {
      method,
      ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
  } catch {
    throw new Error('No hay conexión con el servidor. Revisa tu red e intenta de nuevo.');
  }
  if (response.status === 401 && path !== '/login') {
    showLogin();
    throw new Error('La sesión terminó. Escribe la clave otra vez.');
  }
  const data = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    throw new Error(explain(response.status, data?.message));
  }
  return data;
}

// Ejecuta una acción mostrando su resultado y evitando dobles envíos.
async function run(button, action, success) {
  if (button) button.disabled = true;
  notify('');
  try {
    await action();
    if (success) notify(success);
  } catch (error) {
    notify(error.message, true);
  } finally {
    if (button) button.disabled = false;
  }
}

function onSubmit(form, action, success) {
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const fields = Object.fromEntries(
      [...new FormData(form)].map(([name, value]) => [name, value.trim()]).filter(([, value]) => value)
    );
    run(form.querySelector('button'), () => action(fields), success);
  });
}

function confirmAction(title, text, label) {
  const dialog = $('confirm');
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-ok').textContent = label;
  dialog.returnValue = 'cancel';
  dialog.showModal();
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true });
  });
}

function copyRow(name, value) {
  const button = el('button', { className: 'quiet', type: 'button', textContent: 'Copiar' });
  button.setAttribute('aria-label', `Copiar ${name}`);
  button.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(value);
      button.textContent = 'Copiado';
    } catch {
      button.textContent = 'Cópialo a mano';
    }
    setTimeout(() => (button.textContent = 'Copiar'), 2000);
  });
  return el('div', {}, el('dt', { textContent: name }), el('dd', { textContent: value }), button);
}

// --- Entrada -------------------------------------------------------------------

function showLogin() {
  $('login').hidden = false;
  $('board').hidden = $('logout').hidden = true;
}

async function openBoard() {
  await loadTenants();
  $('login').hidden = true;
  $('board').hidden = $('logout').hidden = false;
  await showSelected();
}

onSubmit($('login-form'), async ({ key }) => {
  await api('POST', '/login', { key });
  $('login-form').reset();
  await openBoard();
});

$('logout').addEventListener('click', (event) =>
  run(event.target, async () => {
    await api('POST', '/logout');
    $('detail').replaceChildren();
    showLogin();
  })
);

// --- Empresas ------------------------------------------------------------------

async function loadTenants() {
  tenants = (await api('GET', '/tenants')).tenants;
  tenants.sort((a, b) => a.name.localeCompare(b.name, 'es'));
  drawTenants();
}

function drawTenants() {
  const selected = location.hash.slice(1);
  $('tenants-empty').hidden = tenants.length > 0;
  $('tenants').replaceChildren(
    ...tenants.map((tenant) => {
      const link = el('a', { href: `#${tenant.id}` },
        el('strong', { textContent: tenant.name }),
        tenant.enabled ? 'Acceso abierto' : 'Acceso cerrado');
      if (tenant.id === selected) link.setAttribute('aria-current', 'page');
      return el('li', { className: tenant.enabled ? '' : 'off' }, link);
    })
  );
}

onSubmit($('tenant-form'), async ({ name }) => {
  const created = await api('POST', '/tenants', { name });
  $('tenant-form').reset();
  await loadTenants();
  location.hash = created.id;
}, 'Empresa agregada. Sigue con su proveedor de identidad.');

window.addEventListener('hashchange', () => run(null, showSelected));

async function loadShared() {
  if (shared) return;
  const [metadata, discovery] = await Promise.all([
    fetch('/saml/metadata').then((r) => r.text()),
    fetch('/oidc/.well-known/openid-configuration').then((r) => r.json()),
  ]);
  shared = {
    entityID: new DOMParser().parseFromString(metadata, 'text/xml').documentElement.getAttribute('entityID'),
    issuer: discovery.issuer,
    base: discovery.issuer.replace(/\/oidc$/, ''),
  };
}

async function showSelected() {
  drawTenants();
  const id = location.hash.slice(1);
  const tenant = tenants.find((candidate) => candidate.id === id);
  if (!tenant) {
    $('detail').replaceChildren(el('p', { className: 'empty', textContent: 'Elige una empresa para ver sus accesos.' }));
    return;
  }
  $('detail').replaceChildren(el('p', { className: 'empty', textContent: `Abriendo ${tenant.name}…` }));
  let results;
  try {
    results = await Promise.all([
      api('GET', `/tenants/${id}/idps`),
      api('GET', `/tenants/${id}/clients`),
      api('GET', `/tenants/${id}/usage?days=30`),
      loadShared(),
    ]);
  } catch (error) {
    const retry = el('button', { textContent: 'Intentar de nuevo' });
    retry.addEventListener('click', () => run(retry, showSelected));
    $('detail').replaceChildren(el('p', { textContent: `No se pudo abrir ${tenant.name}.` }), retry);
    throw error;
  }
  // La persona pudo elegir otra empresa mientras cargaba esta.
  if (location.hash.slice(1) === id) drawDetail(tenant, ...results);
}

// --- Detalle de una empresa ----------------------------------------------------

function drawDetail(tenant, { idps }, { clients }, usage) {
  const view = $('detail-template').content.cloneNode(true);
  const find = (selector) => view.querySelector(selector);
  const path = `/tenants/${tenant.id}`;

  find('[data-name]').textContent = tenant.name;
  const state = find('[data-state]');
  state.textContent = tenant.enabled ? 'Acceso abierto.' : 'Acceso cerrado.';
  state.classList.toggle('off', !tenant.enabled);
  find('[data-usage]').textContent = `${usage.authentications.toLocaleString('es')} ${usage.authentications === 1 ? 'entrada' : 'entradas'} en los últimos ${usage.periodDays} días.`;

  const toggle = find('[data-toggle]');
  toggle.textContent = tenant.enabled ? 'Cerrar acceso' : 'Abrir acceso';
  toggle.addEventListener('click', async () => {
    if (tenant.enabled && !(await confirmAction(`¿Cerrar el acceso de ${tenant.name}?`,
      'Nadie de la empresa podrá entrar hasta que lo abras otra vez. No se borra nada.', 'Cerrar acceso'))) return;
    run(toggle, async () => {
      await api('PATCH', path, { enabled: !tenant.enabled });
      await loadTenants();
      await showSelected();
    });
  });

  const saml = `${shared.base}/saml/t/${tenant.slug}`;
  find('[data-sheet]').append(
    copyRow('Entity ID (audiencia)', shared.entityID),
    copyRow('ACS (URL de respuesta)', `${saml}/acs`),
    copyRow('Cierre de sesión', `${saml}/slo`),
    copyRow('Metadata completa', `${saml}/metadata`)
  );

  find('[data-idps-empty]').hidden = idps.length > 0;
  // Sin proveedor, ese es el siguiente paso: el formulario se muestra abierto.
  find('[data-idp-form]').parentElement.open = idps.length === 0;
  find('[data-idps]').append(...idps.map((idp) => el('tr', {},
    el('td', { textContent: idp.name }),
    el('td', {}, el('span', { className: 'data', textContent: idp.id }), el('small', { textContent: idp.entityID })),
    certificateCell(idp.certificateExpiresAt),
    removeCell(idp.name, `${path}/idps/${encodeURIComponent(idp.id)}`,
      'Las personas que entran con este proveedor ya no podrán hacerlo.'))));

  onSubmit(find('[data-idp-form]'), async (fields) => {
    if (!fields.metadataUrl && !fields.metadataXml) {
      throw new Error('Escribe la URL de la metadata o pega su XML.');
    }
    await api('POST', `${path}/idps`, fields);
    await showSelected();
  }, 'Proveedor guardado.');

  find('[data-clients-empty]').hidden = clients.length > 0;
  find('[data-clients]').append(...clients.map((client) => el('tr', {},
    el('td', { textContent: client.name }),
    el('td', { className: 'data', textContent: client.id }),
    el('td', { className: 'data lines', textContent: client.redirectUris.join('\n') }),
    removeCell(client.name, `${path}/clients/${client.id}`,
      'La aplicación dejará de poder iniciar sesión.'))));

  onSubmit(find('[data-client-form]'), async (fields) => {
    const lines = (text = '') => text.split(/\s+/).filter(Boolean);
    const client = await api('POST', `${path}/clients`, {
      name: fields.name,
      redirectUris: lines(fields.redirectUris),
      postLogoutRedirectUris: lines(fields.postLogoutRedirectUris),
    });
    $('secret-values').replaceChildren(
      copyRow('issuer', shared.issuer),
      copyRow('client_id', client.id),
      copyRow('client_secret', client.clientSecret)
    );
    $('secret').showModal();
    $('secret').addEventListener('close', () => $('secret-values').replaceChildren(), { once: true });
    await showSelected();
  });

  const remove = find('[data-delete]');
  remove.addEventListener('click', async () => {
    if (!(await confirmAction(`¿Borrar ${tenant.name}?`,
      'Se borran la empresa, sus proveedores y sus aplicaciones. No se puede deshacer.', 'Borrar empresa'))) return;
    run(remove, async () => {
      await api('DELETE', path);
      history.replaceState(null, '', location.pathname);
      await loadTenants();
      await showSelected();
    }, 'Empresa borrada.');
  });

  $('detail').replaceChildren(view);
}

function certificateCell(expiresAt) {
  if (!expiresAt) return el('td', { className: 'expiring', textContent: 'No se puede leer' });
  const days = Math.floor((new Date(expiresAt) - Date.now()) / 86_400_000);
  const date = new Date(expiresAt).toLocaleDateString('es', { dateStyle: 'medium' });
  const text = days < 0 ? `Venció el ${date}` : `Vence el ${date} (${days.toLocaleString('es')} días)`;
  return el('td', { className: days < EXPIRY_WARNING_DAYS ? 'expiring' : '', textContent: text });
}

function removeCell(name, path, consequence) {
  const button = el('button', { className: 'quiet', type: 'button', textContent: 'Quitar' });
  button.setAttribute('aria-label', `Quitar ${name}`);
  button.addEventListener('click', async () => {
    if (!(await confirmAction(`¿Quitar ${name}?`, consequence, 'Quitar'))) return;
    run(button, async () => {
      await api('DELETE', path);
      await showSelected();
    }, `${name} se quitó.`);
  });
  return el('td', {}, button);
}

// La primera llamada dice si ya hay sesión; no tenerla no es un error.
openBoard().catch((error) => {
  showLogin();
  if (!error.message.startsWith('La sesión terminó')) notify(error.message, true);
});
