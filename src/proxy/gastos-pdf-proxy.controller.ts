import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpStatus,
  Logger,
  Param,
  Post,
  Req,
  Res,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { MessagingService } from '../messaging/messaging.service';
import { ProxyService } from './proxy.service';
import { UsuarioActual } from '../auth/usuario-actual.decorator';
import { CognitoEmailService } from '../auth/cognito-email.service';
import type { UsuarioAutenticado } from '../common/interfaces/usuario-autenticado';

@Controller('v1/gastos')
export class GastosPdfProxyController {
  private readonly logger = new Logger(GastosPdfProxyController.name);

  constructor(
    private readonly messagingService: MessagingService,
    private readonly proxy: ProxyService,
    private readonly cognitoEmail: CognitoEmailService,
  ) {}

  @Post('solicitar-pdf')
  async solicitarPdf(
    @Body() body: { unidadId?: string; mes?: string },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
    @UsuarioActual() user?: UsuarioAutenticado,
  ) {
    const ticketId = randomUUID();
    const unidadId = (
      (user?.claims?.['custom:unidad'] as string | undefined) ??
      (user?.claims?.unidad as string | undefined) ??
      body?.unidadId
    )?.trim();
    // Sin unidad real no se emite un comprobante de una unidad inventada.
    if (!unidadId) {
      throw new BadRequestException('No se pudo determinar la unidad para el comprobante');
    }
    const email = await this.resolverEmail(req, user);
    // Sin mes, ms-gastos-comunes usa el mes actual; el BFF no elige uno fijo.
    const mes = body?.mes?.trim() || undefined;

    // Los campos sin dato quedan fuera del mensaje (JSON omite `undefined`) en vez de llevar un valor inventado.
    // El ticket solo se devuelve tras el ack del broker: sin él, el cliente haría polling de un job que nunca existe.
    try {
      await this.messagingService.publishFanout('gastos.pdf.fanout', {
        ticket_id: ticketId,
        unidad_id: unidadId,
        email,
        mes,
        usuario_id: user?.sub,
        creado_en: new Date().toISOString(),
      });
    } catch (error) {
      this.logger.error(`No se pudo publicar el PDF [${ticketId}]: ${String(error)}`);
      throw new ServiceUnavailableException({
        statusCode: HttpStatus.SERVICE_UNAVAILABLE,
        message: 'No se pudo encolar la solicitud. Intenta nuevamente en unos segundos.',
        retryAfter: 5,
      });
    }

    res.status(HttpStatus.ACCEPTED);
    res.setHeader('Location', `/api/v1/gastos/jobs/${ticketId}`);
    res.setHeader('Retry-After', '2');

    return {
      ticket_id: ticketId,
      ticketId: ticketId,
      estado: 'PENDIENTE',
      status: 'PENDIENTE',
      mensaje: 'Generación de comprobante PDF encolada exitosamente',
      download_url: `/api/v1/gastos/pdf/${ticketId}/descargar`,
    };
  }

  @Get('pdf/:ticketId/descargar')
  async descargarPdf(
    @Param('ticketId') ticketId: string,
    @Req() req: Request,
    @Res() res: Response,
    @UsuarioActual() user?: UsuarioAutenticado,
  ) {
    const { data, headers } = await this.proxy.forwardGastosBinary(
      `/api/v1/gastos/pdf/${ticketId}/descargar`,
      req.headers,
      user,
    );

    res.setHeader('Content-Type', headers['content-type'] ?? 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      headers['content-disposition'] ?? `attachment; filename="gastos-comunes-${ticketId}.pdf"`,
    );
    res.setHeader('Content-Length', data.length);
    res.end(data);
  }

  /**
   * El access token de Cognito nunca trae el claim `email` (solo el ID
   * token lo trae) — mismo problema que resuelve AsyncMutationService para
   * reservas. Entra ID (panel admin) sí lo trae directo en el JWT.
   */
  private async resolverEmail(req: Request, user?: UsuarioAutenticado): Promise<string | undefined> {
    const esCognito = user?.claims?.['token_use'] === 'access' && typeof user?.claims?.['client_id'] === 'string';
    if (esCognito && user?.sub) {
      const authHeader = req.headers.authorization;
      const accessToken = authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : undefined;
      if (accessToken) {
        const real = await this.cognitoEmail.obtenerEmail(accessToken, user.sub);
        if (real) return real;
      }
    }
    // Sin correo conocido no se inventa uno: ms-gastos-comunes omite el aviso por correo.
    return user?.correo ?? (user?.claims?.email as string | undefined);
  }
}
