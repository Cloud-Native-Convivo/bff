import type { HttpService } from '@nestjs/axios';
import type { ConfigService } from '@nestjs/config';
import { ServiceUnavailableException } from '@nestjs/common';
import { NEVER, of, throwError } from 'rxjs';
import type { EurekaDiscoveryService } from './eureka-discovery.service';
import { normalizarRutaEspacios, ProxyService, resolverRutaEspacios } from './proxy.service';

describe('normalizarRutaEspacios', () => {
  it.each([
    ['', '/espacios/'],
    ['/', '/espacios/'],
    ['/espacios', '/espacios/'],
    ['/reservas', '/reservas/'],
    ['/espacios/3', '/espacios/3'],
    ['/reservas/9', '/reservas/9'],
    ['/health', '/health'],
    ['/jobs/abc-123', '/jobs/abc-123'],
    ['/estadisticas/espacios', '/estadisticas/espacios'],
    ['/estadisticas/espacios/preferidos', '/estadisticas/espacios/preferidos'],
    ['/kafka/topicos', '/kafka/topicos'],
    ['/kafka/consumer-groups', '/kafka/consumer-groups'],
    ['/desconocido/algo', '/espacios/desconocido/algo'],
    ['/5', '/espacios/5'],
    ['5', '/espacios/5'],
  ])('%p -> %p', (entrada, esperado) => {
    expect(normalizarRutaEspacios(entrada)).toBe(esperado);
  });
});

describe('resolverRutaEspacios', () => {
  it('sin body igual reescribe /:id/reservas', () => {
    expect(resolverRutaEspacios('/api/v1/espacios-comunes/espacios/4/reservas/')).toBe('/reservas/');
  });
});

describe('ProxyService.forwardEspacios', () => {
  const request = jest.fn();
  const http = { request } as unknown as HttpService;
  const config = { get: () => undefined } as unknown as ConfigService;
  const eureka = {
    resolveServiceUrl: jest.fn().mockResolvedValue('http://ms-espacios:8082//'),
  } as unknown as EurekaDiscoveryService;
  const proxy = new ProxyService(http, config, eureka);

  beforeEach(() => request.mockReset().mockReturnValue(of({ data: { ok: true } })));

  it('normaliza la base y reescribe /:id/reservas inyectando espacio_id', async () => {
    const body: Record<string, unknown> = { fecha: '2026-10-10' };
    await expect(
      proxy.forwardEspacios('POST', '/api/v1/espacios-comunes/7/reservas', '', body),
    ).resolves.toEqual({ ok: true });

    const llamada = request.mock.calls[0][0];
    expect(llamada.url).toBe('http://ms-espacios:8082/api/v1/reservas/');
    expect(body.espacio_id).toBe(7);
  });

  it('mapea la raíz del catálogo a /espacios/ y conserva la query', async () => {
    await proxy.forwardEspacios('GET', '/api/v1/espacios-comunes', 'page=2');
    expect(request.mock.calls[0][0].url).toBe('http://ms-espacios:8082/api/v1/espacios/?page=2');
  });

  it('no duplica /api/v1 si la base ya lo trae', async () => {
    (eureka.resolveServiceUrl as jest.Mock).mockResolvedValueOnce('http://ms:8082/api/v1/');
    await proxy.forwardEspacios('GET', '/espacios', '');
    expect(request.mock.calls[0][0].url).toBe('http://ms:8082/api/v1/espacios/');
  });
});

describe('ProxyService: gastos, panel y headers', () => {
  const request = jest.fn();
  const http = { request } as unknown as HttpService;
  const config = { get: (k: string) => (k === 'proxyTimeoutMs' ? 50 : undefined) } as unknown as ConfigService;
  const eureka = { resolveServiceUrl: jest.fn().mockResolvedValue('http://ms-gastos:8083') } as unknown as EurekaDiscoveryService;
  const proxy = new ProxyService(http, config, eureka);
  const usuario = { sub: 'u-1', oid: 'u-1', roles: ['administrador' as const, 'comite' as const], claims: {} };

  beforeEach(() => request.mockReset().mockReturnValue(of({ data: [1] })));

  it('forwardGastos arma la URL y propaga authorization, content-type y correlación', async () => {
    await expect(
      proxy.forwardGastos(
        'GET',
        '/api/v1/gastos-comunes',
        'page=1',
        undefined,
        { authorization: 'Bearer t', 'content-type': ['application/json'], 'x-correlation-id': 'corr-1' },
        usuario,
      ),
    ).resolves.toEqual([1]);
    const llamada = request.mock.calls[0][0];
    expect(llamada.url).toBe('http://ms-gastos:8083/api/v1/gastos-comunes?page=1');
    expect(llamada.headers).toEqual({
      authorization: 'Bearer t',
      'content-type': 'application/json',
      'x-correlation-id': 'corr-1',
      'x-usuario-sub': 'u-1',
      'x-usuario-roles': 'administrador,comite',
    });
  });

  it('propaga x-usuario-unidad solo si esta presente en claims del usuario', async () => {
    const usuarioConUnidad = {
      ...usuario,
      claims: { unidad_id: '502-C' },
    };
    await proxy.forwardGastos(
      'GET',
      '/api/v1/gastos-comunes',
      '',
      undefined,
      {},
      usuarioConUnidad,
    );
    const llamada = request.mock.calls[0][0];
    expect(llamada.headers['x-usuario-unidad']).toBe('502-C');
    expect(llamada.headers['x-usuario-unidad-id']).toBe('502-C');
  });

  it('descarta x-usuario-* enviados por el cliente (anti-spoofing)', async () => {
    const spoof = { 'x-usuario-sub': 'otro', 'x-usuario-roles': 'administrador' };
    await proxy.forwardGastos('GET', '/x', '', undefined, spoof);
    await proxy.forwardGastos('GET', '/x', '', undefined, spoof, { ...usuario, roles: [] });
    const [anon, sinRol] = request.mock.calls.map((c) => c[0].headers);
    expect(anon['x-usuario-sub']).toBe('anonimo');
    expect(anon['x-usuario-roles']).toBe('');
    expect(sinRol['x-usuario-sub']).toBe('u-1');
    expect(sinRol['x-usuario-roles']).toBe('');
  });

  it('genera correlación si falta y marca anónimo sin usuario', async () => {
    await proxy.forwardGastos('GET', '/x', '');
    const headers = request.mock.calls[0][0].headers;
    expect(headers['x-correlation-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(headers['x-usuario-sub']).toBe('anonimo');
  });

  it('un error real del downstream se propaga tal cual', async () => {
    const error = new Error('404 del microservicio');
    request.mockReturnValue(throwError(() => error));
    await expect(proxy.forwardGastos('GET', '/x', '')).rejects.toBe(error);
  });

  it('timeout del circuit breaker se traduce a 503', async () => {
    request.mockReturnValue(NEVER);
    await expect(proxy.forwardGastos('GET', '/lento', '')).rejects.toThrow(ServiceUnavailableException);
  });

  it('obtenerPanel agrega reservas y gastos, aislando fallos', async () => {
    request.mockReturnValueOnce(of({ data: ['r'] })).mockReturnValueOnce(throwError(() => new Error('caído')));
    const panel = await proxy.obtenerPanel({}, usuario);
    expect(panel.reservas).toEqual(['r']);
    expect(panel.gastos).toBeNull();
    expect(panel.errores).toEqual(['gastos-comunes: caído']);
  });

  it('obtenerPanel informa error desconocido si no es Error', async () => {
    // Instancia propia: los fallos de tests previos abren el breaker de gastos (umbral 50%).
    const aislado = new ProxyService(http, config, eureka);
    request.mockReturnValue(throwError(() => 'texto'));
    const panel = await aislado.obtenerPanel({});
    expect(panel.errores).toEqual(['espacios-comunes: error desconocido', 'gastos-comunes: error desconocido']);
  });

  it('propaga x-condominio-id verificado desde claims del token (custom:condominio o condominio_id)', async () => {
    const usuarioConCondominio = {
      ...usuario,
      claims: { 'custom:condominio': '15' },
    };
    await proxy.forwardGastos('GET', '/api/v1/gastos-comunes', '', undefined, {}, usuarioConCondominio);
    const llamada = request.mock.calls[0][0];
    expect(llamada.headers['x-condominio-id']).toBe('15');
  });

  it('descarta x-condominio-id y x-usuario-condominio inyectados por el cliente si el token no los contiene', async () => {
    const spoof = {
      'x-condominio-id': '999',
      'x-usuario-condominio': 'hack',
      'x-usuario-roles': 'admin',
    };
    await proxy.forwardGastos('GET', '/api/v1/gastos-comunes', '', undefined, spoof, usuario);
    const llamada = request.mock.calls[0][0];
    expect(llamada.headers['x-condominio-id']).toBeUndefined();
    expect(llamada.headers['x-usuario-condominio']).toBeUndefined();
    expect(llamada.headers['x-usuario-roles']).toBe('administrador,comite');
  });

  it('forwardCondominios reenvia con URL base resuelta y headers seguros', async () => {
    (eureka.resolveServiceUrl as jest.Mock).mockResolvedValueOnce('http://ms-condominios:8084');
    await proxy.forwardCondominios('GET', '/1', '', undefined, { authorization: 'Bearer tok' }, usuario);
    const llamada = request.mock.calls[0][0];
    expect(llamada.url).toBe('http://ms-condominios:8084/condominios/1');
    expect(llamada.headers.authorization).toBe('Bearer tok');
    expect(llamada.headers['x-usuario-sub']).toBe('u-1');
  });

  it.each(['GET', 'POST'])('forwardCondominios %s a la raiz va a /condominios/ sin redireccion', async (metodo) => {
    (eureka.resolveServiceUrl as jest.Mock).mockResolvedValueOnce('http://ms-condominios:8084');
    await proxy.forwardCondominios(metodo, '', '', undefined, {}, usuario);
    expect(request.mock.calls[0][0].url).toBe('http://ms-condominios:8084/condominios/');
  });

  it('forwardCondominios conserva la query en la raiz y no altera sub-rutas', async () => {
    (eureka.resolveServiceUrl as jest.Mock).mockResolvedValue('http://ms-condominios:8084');
    await proxy.forwardCondominios('GET', '', 'activo=true', undefined, {}, usuario);
    await proxy.forwardCondominios('GET', '/5', 'x=1', undefined, {}, usuario);
    expect(request.mock.calls[0][0].url).toBe('http://ms-condominios:8084/condominios/?activo=true');
    expect(request.mock.calls[1][0].url).toBe('http://ms-condominios:8084/condominios/5?x=1');
  });
});
