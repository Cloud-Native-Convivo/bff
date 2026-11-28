import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { createHash, randomUUID } from 'node:crypto';
import type { Request } from 'express';
import { MessagingService } from '../messaging/messaging.service';
import { CognitoEmailService } from '../auth/cognito-email.service';
import type { ComandoMutacion } from '../messaging/comando-mutacion.interface';
import { COLAS } from '../messaging/colas';
import type { UsuarioAutenticado } from '../common/interfaces/usuario-autenticado';

const ACCIONES_SOBRE_ESPACIO = new Set(['ACTUALIZAR_ESPACIO', 'MODIFICAR_ESPACIO', 'ELIMINAR_ESPACIO']);
// Campo del payload donde ComandoGastosConsumer lee el id del gasto (null: la acción no lleva id).
const CAMPO_ID_GASTO: Record<string, 'id' | 'gasto_id' | null> = {
  REGISTRAR_GASTO: null,
  ACTUALIZAR_GASTO: 'id',
  ELIMINAR_GASTO: 'id',
  REGISTRAR_PAGO: 'gasto_id',
};

const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9_\-.:]{1,128}$/;
// Namespace fijo del UUIDv5: mismo (sub, key) debe dar el mismo ticket en cualquier instancia y reinicio del BFF.
const NAMESPACE_TICKET = '6f1c5d3e-8a42-4b7e-9c10-2d5a7e3b9f64';

/** UUIDv5 (RFC 4122, SHA-1) con node:crypto: no hay dependencia `uuid` en el BFF. */
function uuidV5(nombre: string, namespace: string): string {
  const hash = createHash('sha1')
    .update(Buffer.from(namespace.replaceAll('-', ''), 'hex'))
    .update(nombre)
    .digest()
    .subarray(0, 16);
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export interface Respuesta202 {
  ticket_id: string;
  estado: string;
  status_url: string;
  creado_en: string;
}

@Injectable()
export class AsyncMutationService {
  private readonly logger = new Logger(AsyncMutationService.name);

  constructor(
    private readonly messaging: MessagingService,
    private readonly cognitoEmail: CognitoEmailService,
  ) {}

  async despachar(
    modulo: 'ESPACIOS' | 'GASTOS' | 'CONDOMINIOS',
    accion: string,
    req: Request,
    user?: UsuarioAutenticado,
  ): Promise<Respuesta202> {
    const idempotencyKey = this.leerIdempotencyKey(req);
    if (!this.messaging.isReady()) {
      this.logger.warn(`Broker no disponible para mutacion ${modulo}:${accion}`);
      throw new ServiceUnavailableException({
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        message: 'Servicio de colas temporalmente no disponible para mutaciones asincronas',
        retryAfter: 5,
      });
    }

    const idsEspacio = ACCIONES_SOBRE_ESPACIO.has(accion) ? this.idsDeEspacio(req) : undefined;
    const idReserva =
      accion === 'CANCELAR_RESERVA'
        ? { reserva_id: this.idDeRuta(req, 'El id de la reserva debe ser un entero positivo') }
        : undefined;
    const idsGasto = accion in CAMPO_ID_GASTO ? this.idsDeGasto(accion, req) : undefined;

    // shortcut: a reused key with a different body returns the original ticket instead of 422, upgrade when the BFF has a store
    const ticket_id = idempotencyKey
      ? uuidV5(`${user?.sub ?? 'anonimo'}:${idempotencyKey}`, NAMESPACE_TICKET)
      : randomUUID();
    const queue =
      modulo === 'ESPACIOS' ? COLAS.espaciosComandos.nombre : COLAS.gastosComandos.nombre;
    const usuario_email = await this.resolverEmailSiAplica(accion, req, user);
    const comando: ComandoMutacion = {
      ticket_id,
      modulo,
      accion,
      usuario_id: user?.sub ?? 'anonimo',
      ...(usuario_email ? { usuario_email } : {}),
      rol: user?.roles?.[0] ?? 'residente',
      ...idsEspacio,
      ...idReserva,
      path: req.originalUrl,
      metodo: req.method,
      payload: idsGasto ? { ...req.body, ...idsGasto } : req.body,
      timestamp: new Date().toISOString(),
    };

    try {
      await this.messaging.encolarComando(queue, comando);
    } catch (error) {
      this.logger.error(`No se pudo encolar [${ticket_id}] ${modulo}:${accion}: ${String(error)}`);
      throw new ServiceUnavailableException({
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        message: 'No se pudo encolar la solicitud. Intenta nuevamente en unos segundos.',
        retryAfter: 5,
      });
    }
    this.logger.log(`Mutacion encolada [${ticket_id}] -> ${queue} (${modulo}:${accion})`);

    const prefix = modulo === 'ESPACIOS' ? '/api/v1/espacios-comunes' : '/api/v1/gastos';
    return {
      ticket_id,
      estado: 'EN_COLA',
      status_url: `${prefix}/jobs/${ticket_id}`,
      creado_en: comando.timestamp,
    };
  }

  /** Header opcional `Idempotency-Key`: ausente => undefined; presente e inválido => 400. */
  private leerIdempotencyKey(req: Request): string | undefined {
    const valor = req.headers?.['idempotency-key'];
    if (valor === undefined) {
      return undefined;
    }
    if (typeof valor !== 'string' || !IDEMPOTENCY_KEY_REGEX.test(valor)) {
      throw new BadRequestException(
        'Idempotency-Key debe tener entre 1 y 128 caracteres: letras, numeros, _ - . :',
      );
    }
    return valor;
  }

  /** id del espacio (último segmento de la ruta) y condominio_id (query): el consumidor los exige. */
  private idsDeEspacio(req: Request): { espacio_id: number; condominio_id: number } {
    const espacio_id = Number(req.originalUrl.split('?')[0].split('/').filter(Boolean).pop());
    const condominio_id = Number(req.query?.['condominio_id']);
    for (const id of [espacio_id, condominio_id]) {
      if (!Number.isInteger(id) || id <= 0) {
        throw new BadRequestException('El id del espacio y condominio_id deben ser enteros positivos');
      }
    }
    return { espacio_id, condominio_id };
  }

  /**
   * id del gasto (ruta) y condominio (query, o body en el alta) dentro del payload,
   * que es donde los lee ms-gastos-comunes. Se agregan al final para que manden
   * sobre un id o condominio_id que venga en el body.
   */
  private idsDeGasto(accion: string, req: Request): Record<string, number | string> {
    const query = req.query?.['condominioId'];
    const body = (req.body as { condominioId?: unknown } | undefined)?.condominioId;
    const condominio_id = String(typeof query === 'string' ? query : (body ?? '')).trim();
    if (!condominio_id) {
      throw new BadRequestException('condominioId es obligatorio');
    }
    const campo = CAMPO_ID_GASTO[accion];
    if (!campo) {
      return { condominio_id };
    }
    const id = Number(req.params?.['id']);
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException('El id del gasto debe ser un entero positivo');
    }
    return { [campo]: id, condominio_id };
  }

  /** id de la reserva (último segmento de la ruta): el consumidor lo exige de primer nivel. */
  private idDeRuta(req: Request, mensaje: string): number {
    const id = Number(req.originalUrl.split('?')[0].split('/').filter(Boolean).pop());
    if (!Number.isInteger(id) || id <= 0) {
      throw new BadRequestException(mensaje);
    }
    return id;
  }

  /**
   * El email solo se necesita para notificar al residente que reserva — y
   * solo Cognito lo resuelve así, porque su access token nunca trae el
   * claim `email` (ver CognitoEmailService).
   */
  private async resolverEmailSiAplica(
    accion: string,
    req: Request,
    user?: UsuarioAutenticado,
  ): Promise<string | undefined> {
    if (accion !== 'CREAR_RESERVA' || !user?.sub) {
      return undefined;
    }
    const esCognito = user.claims?.['token_use'] === 'access' && typeof user.claims?.['client_id'] === 'string';
    if (!esCognito) {
      return undefined;
    }
    const authHeader = req.headers.authorization;
    const accessToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
    if (!accessToken) {
      return undefined;
    }
    return this.cognitoEmail.obtenerEmail(accessToken, user.sub);
  }
}
