import { CanActivate, ExecutionContext, INestApplication, Injectable } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { RolesGuard } from '../authorization/roles.guard';
import { CognitoEmailService } from '../auth/cognito-email.service';
import { MessagingService } from '../messaging/messaging.service';
import type { UsuarioAutenticado } from '../common/interfaces/usuario-autenticado';
import { AsyncMutationService } from './async-mutation.service';
import { EspaciosProxyController } from './espacios-proxy.controller';
import { ProxyService } from './proxy.service';

// Usuario que el guard de prueba inyecta en request.user (reemplaza al JwtAuthGuard).
let usuarioDePrueba: UsuarioAutenticado | undefined;

@Injectable()
class GuardUsuarioDePrueba implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    context.switchToHttp().getRequest<{ user?: UsuarioAutenticado }>().user = usuarioDePrueba;
    return true;
  }
}

describe('Ruteo HTTP de estadisticas y kafka en /api/v1/espacios-comunes', () => {
  let app: INestApplication;
  let url: string;
  const forwardEspacios = jest.fn().mockResolvedValue([]);

  const residente: UsuarioAutenticado = { sub: 'res-1', roles: ['residente'], claims: {} };
  const admin: UsuarioAutenticado = { sub: 'adm-1', roles: ['admin'], claims: {} };

  const get = (ruta: string) => fetch(`${url}/api/v1/espacios-comunes${ruta}`);

  beforeAll(async () => {
    const modulo = await Test.createTestingModule({
      controllers: [EspaciosProxyController],
      providers: [
        AsyncMutationService,
        { provide: MessagingService, useValue: { isReady: () => true, encolarComando: jest.fn() } },
        { provide: CognitoEmailService, useValue: { obtenerEmail: jest.fn() } },
        { provide: ProxyService, useValue: { forwardEspacios } },
        { provide: APP_GUARD, useClass: GuardUsuarioDePrueba },
        { provide: APP_GUARD, useClass: RolesGuard },
      ],
    }).compile();

    app = modulo.createNestApplication();
    app.setGlobalPrefix('api');
    await app.listen(0);
    url = (await app.getUrl()).replace('[::1]', 'localhost');
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    forwardEspacios.mockClear();
    usuarioDePrueba = residente;
  });

  it.each(['/kafka/topicos', '/kafka/consumer-groups'])(
    'un residente recibe 403 en GET %s y no se reenvía',
    async (ruta) => {
      expect((await get(ruta)).status).toBe(403);
      expect(forwardEspacios).not.toHaveBeenCalled();
    },
  );

  it('un anónimo recibe 403 en GET /kafka/topicos', async () => {
    usuarioDePrueba = undefined;
    expect((await get('/kafka/topicos')).status).toBe(403);
    expect(forwardEspacios).not.toHaveBeenCalled();
  });

  it.each(['/kafka/topicos', '/kafka/consumer-groups'])('un admin reenvía GET %s', async (ruta) => {
    usuarioDePrueba = admin;
    expect((await get(ruta)).status).toBe(200);
    expect(forwardEspacios.mock.calls[0][1]).toBe(ruta);
  });

  it('un residente sí consulta GET /estadisticas/espacios (ms-espacios admite los tres roles)', async () => {
    expect((await get('/estadisticas/espacios?condominio_id=1')).status).toBe(200);
    expect(forwardEspacios.mock.calls[0][1]).toBe('/estadisticas/espacios');
  });
});
