import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import * as amqp from 'amqplib';
import { MessagingService } from './messaging.service';
import type { ComandoMutacion } from './comando-mutacion.interface';
import { COLAS } from './colas';

jest.mock('amqplib', () => ({ connect: jest.fn() }));
const connect = amqp.connect as unknown as jest.Mock;

function crearCanal() {
  return {
    assertExchange: jest.fn().mockResolvedValue(undefined),
    assertQueue: jest.fn().mockResolvedValue(undefined),
    prefetch: jest.fn().mockResolvedValue(undefined),
    // Publicar a exchange (fanout) también confirma por callback; el publish topic no pasa callback.
    publish: jest.fn((_e: string, _r: string, _b: Buffer, _o: unknown, cb?: (e: unknown) => void) => {
      cb?.(null);
      return true;
    }),
    // Confirm channel: el callback es el ack del broker (nack = error).
    sendToQueue: jest.fn((_q: string, _b: Buffer, _o: unknown, cb: (e: unknown) => void) => {
      cb(null);
      return true;
    }),
    close: jest.fn().mockResolvedValue(undefined),
  };
}

function crearConexion(canal: ReturnType<typeof crearCanal>) {
  const handlers: Record<string, (arg?: unknown) => void> = {};
  return {
    handlers,
    createConfirmChannel: jest.fn().mockResolvedValue(canal),
    on: jest.fn((evento: string, fn: (arg?: unknown) => void) => {
      handlers[evento] = fn;
    }),
    close: jest.fn().mockResolvedValue(undefined),
  };
}

function servicio(config: Record<string, unknown>): MessagingService {
  return new MessagingService({ get: (k: string) => config[k] } as unknown as ConfigService);
}

async function conectado() {
  const canal = crearCanal();
  const conexion = crearConexion(canal);
  connect.mockResolvedValue(conexion);
  const s = servicio({ rabbitmqEnabled: true, rabbitmqUrls: 'amqp://rabbit', rabbitmqExchange: 'ex' });
  await s.onModuleInit();
  await new Promise((r) => setImmediate(r));
  return { s, canal, conexion };
}

describe('MessagingService', () => {
  beforeEach(() => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    connect.mockReset();
  });

  afterEach(() => jest.useRealTimers());

  it('deshabilitado no conecta: publish no falla y sendToQueue lanza (sin broker no hay 202 falso)', async () => {
    const s = servicio({ rabbitmqEnabled: false });
    await s.onModuleInit();
    expect(connect).not.toHaveBeenCalled();
    expect(s.isReady()).toBe(false);
    await expect(s.publish('ex', 'rk', { a: 1 })).resolves.toBeUndefined();
    await expect(s.sendToQueue(COLAS.gastosComandos.nombre, 'texto')).rejects.toThrow(/no conectado/i);
  });

  it('conecta, declara exchange y publica JSON persistente', async () => {
    const { s, canal } = await conectado();
    expect(connect).toHaveBeenCalledWith('amqp://rabbit');
    expect(canal.prefetch).toHaveBeenCalledWith(10);
    expect(s.isReady()).toBe(true);

    await s.publish('', 'reserva.creada', { id: 1 });
    expect(canal.publish).toHaveBeenCalledWith(
      'ex',
      'reserva.creada',
      Buffer.from('{"id":1}'),
      expect.objectContaining({ persistent: true }),
    );

    await s.sendToQueue(COLAS.gastosComandos.nombre, 'hola', { priority: 5 });
    expect(canal.assertQueue).toHaveBeenCalledWith('gastos_comandos_queue', {
      durable: true,
      arguments: {
        'x-dead-letter-exchange': 'gastos.dlx',
        'x-dead-letter-routing-key': 'gastos_comandos_dlq',
      },
    });
    expect(canal.sendToQueue).toHaveBeenCalledWith(
      'gastos_comandos_queue',
      Buffer.from('hola'),
      expect.objectContaining({ priority: 5 }),
      expect.any(Function),
    );
  });

  it('debe encolar un comando de mutacion en la cola duradera correspondiente', async () => {
    const { s, canal } = await conectado();
    const comando: ComandoMutacion = {
      ticket_id: 'test-ticket-123',
      modulo: 'ESPACIOS',
      accion: 'CREAR_RESERVA',
      usuario_id: 'user-1',
      rol: 'residente',
      path: '/reservas/',
      metodo: 'POST',
      payload: { espacio_id: 1 },
      timestamp: '2026-10-09T22:00:00.000Z',
    };
    await s.encolarComando('espacios_comandos_queue', comando);
    expect(canal.assertQueue).toHaveBeenCalledWith('espacios_comandos_queue', {
      durable: true,
      arguments: {
        'x-dead-letter-exchange': 'espacios_dlx',
        'x-dead-letter-routing-key': 'espacios_comandos_dlq',
      },
    });
    expect(canal.sendToQueue).toHaveBeenCalledWith(
      'espacios_comandos_queue',
      Buffer.from(JSON.stringify(comando)),
      expect.objectContaining({ persistent: true, contentType: 'application/json' }),
      expect.any(Function),
    );
  });

  it('errores del canal: publish se registra sin lanzar y sendToQueue propaga el error', async () => {
    const { s, canal } = await conectado();
    canal.assertExchange.mockRejectedValueOnce(new Error('canal cerrado'));
    canal.assertQueue.mockRejectedValueOnce(new Error('canal cerrado'));
    await expect(s.publish('ex', 'rk', 'x')).resolves.toBeUndefined();
    await expect(s.sendToQueue(COLAS.gastosComandos.nombre, 'x')).rejects.toThrow('canal cerrado');
    expect(canal.sendToQueue).not.toHaveBeenCalled();
  });

  it('reproduce el 406: si RabbitMQ rechaza la declaración, encolarComando lanza y no publica', async () => {
    const { s, canal } = await conectado();
    canal.assertQueue.mockRejectedValueOnce(
      new Error("PRECONDITION_FAILED - inequivalent arg 'x-dead-letter-exchange'"),
    );
    await expect(s.encolarComando('espacios_comandos_queue', {} as ComandoMutacion)).rejects.toThrow(
      /PRECONDITION_FAILED/,
    );
    expect(canal.sendToQueue).not.toHaveBeenCalled();
  });

  it('una cola no registrada en colas.ts lanza error en vez de declararse sin argumentos', async () => {
    const { s, canal } = await conectado();
    await expect(s.sendToQueue('cola_desconocida', 'x')).rejects.toThrow(/no registrada/i);
    expect(canal.assertQueue).not.toHaveBeenCalled();
    expect(canal.sendToQueue).not.toHaveBeenCalled();
  });

  it('contrato con ms-espacios-comunes: espacios_comandos_queue usa el mismo dead-letter que el consumidor', () => {
    // Espejo de app/events/comandos_consumer.py (COLA_COMANDOS, EXCHANGE_DLX, COLA_COMANDOS_DLQ).
    expect(COLAS.espaciosComandos).toEqual({
      nombre: 'espacios_comandos_queue',
      opciones: {
        durable: true,
        arguments: {
          'x-dead-letter-exchange': 'espacios_dlx',
          'x-dead-letter-routing-key': 'espacios_comandos_dlq',
        },
      },
    });
  });

  it('contrato con ms-gastos-comunes: gastos_comandos_queue usa el mismo dead-letter que el consumidor', () => {
    // Espejo de RabbitMqConfig.java (gastosComandosQueue, props.dlx() por defecto y DLQ_COMANDOS).
    expect(COLAS.gastosComandos).toEqual({
      nombre: 'gastos_comandos_queue',
      opciones: {
        durable: true,
        arguments: {
          'x-dead-letter-exchange': 'gastos.dlx',
          'x-dead-letter-routing-key': 'gastos_comandos_dlq',
        },
      },
    });
  });

  it('si el broker no responde, reintenta a los 10s', async () => {
    connect.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const s = servicio({ rabbitmqEnabled: true });
    await s.onModuleInit();
    await new Promise((r) => setImmediate(r));
    expect(s.isReady()).toBe(false);

    const canal = crearCanal();
    connect.mockResolvedValueOnce(crearConexion(canal));
    jest.advanceTimersByTime(10000);
    await new Promise((r) => setImmediate(r));
    expect(connect).toHaveBeenCalledTimes(2);
    expect(s.isReady()).toBe(true);
    await s.onModuleDestroy();
  });

  it('al cerrarse la conexión queda no lista y programa reconexión', async () => {
    const { s, conexion } = await conectado();
    conexion.handlers.error(new Error('heartbeat'));
    conexion.handlers.close();
    expect(s.isReady()).toBe(false);
    await s.onModuleDestroy();
  });

  it('onModuleDestroy cierra canal y conexión, y tolera errores al cerrar', async () => {
    const { s, canal, conexion } = await conectado();
    await s.onModuleDestroy();
    expect(canal.close).toHaveBeenCalled();
    expect(conexion.close).toHaveBeenCalled();

    const otro = await conectado();
    otro.canal.close.mockRejectedValueOnce(new Error('ya cerrado'));
    await expect(otro.s.onModuleDestroy()).resolves.toBeUndefined();
  });

  it('publishFanout declara exchange fanout y publica mensaje persistente', async () => {
    const { s, canal } = await conectado();
    await s.publishFanout('fanout_ex', { evento: 'notificacion' });
    expect(canal.assertExchange).toHaveBeenCalledWith('fanout_ex', 'fanout', { durable: true });
    expect(canal.publish).toHaveBeenCalledWith(
      'fanout_ex',
      '',
      Buffer.from('{"evento":"notificacion"}'),
      expect.objectContaining({ persistent: true, contentType: 'application/json' }),
      expect.any(Function),
    );
  });

  it('publishFanout rechaza si RabbitMQ esta deshabilitado o no listo (sin 202 falso)', async () => {
    const s = servicio({ rabbitmqEnabled: false });
    await s.onModuleInit();
    await expect(s.publishFanout('ex_fan', { a: 1 })).rejects.toThrow(/no conectado/i);
  });

  it('publishFanout rechaza ante nack del broker', async () => {
    const { s, canal } = await conectado();
    canal.publish.mockImplementationOnce((_e, _r, _b, _o, cb) => {
      cb?.(new Error('message nacked'));
      return false;
    });
    await expect(s.publishFanout('ex_fan', { a: 1 })).rejects.toThrow('message nacked');
  });

  it('publishFanout rechaza si el broker no confirma en 5s', async () => {
    const { s, canal } = await conectado();
    canal.publish.mockImplementationOnce(() => true);
    const resultado = expect(s.publishFanout('ex_fan', { a: 1 })).rejects.toThrow(/Sin confirmación del broker/);
    await new Promise((r) => setImmediate(r));
    jest.advanceTimersByTime(5000);
    await resultado;
  });

  it('publish tolera payloads circulares y publishFanout los rechaza si el broker no esta listo', async () => {
    const s = servicio({ rabbitmqEnabled: false });
    await s.onModuleInit();
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(s.publish('ex', 'rk', circular)).resolves.toBeUndefined();
    await expect(s.publishFanout('ex_fan', circular)).rejects.toThrow(/no conectado/i);
  });

  it('sendToQueue con payload circular no revienta y envía un marcador', async () => {
    const { s, canal } = await conectado();
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    await expect(s.sendToQueue(COLAS.gastosComandos.nombre, circular)).resolves.toBeUndefined();
    expect(canal.sendToQueue).toHaveBeenCalledWith(
      'gastos_comandos_queue',
      Buffer.from('[Unserializable Payload]'),
      expect.anything(),
      expect.any(Function),
    );
  });

  it('sendToQueue publica por confirm channel y resuelve solo tras el ack del broker', async () => {
    const { s, canal, conexion } = await conectado();
    expect(conexion.createConfirmChannel).toHaveBeenCalled();
    let ack!: (e: unknown) => void;
    canal.sendToQueue.mockImplementationOnce((_q, _b, _o, cb) => {
      ack = cb;
      return true;
    });
    let resuelto = false;
    const p = s.sendToQueue(COLAS.gastosComandos.nombre, 'x').then(() => {
      resuelto = true;
    });
    await new Promise((r) => setImmediate(r));
    expect(resuelto).toBe(false);
    ack(null);
    await p;
    expect(resuelto).toBe(true);
  });

  it('nack del broker: sendToQueue rechaza y encolarComando no resuelve', async () => {
    const { s, canal } = await conectado();
    canal.sendToQueue.mockImplementationOnce((_q, _b, _o, cb) => {
      cb(new Error('nack'));
      return true;
    });
    await expect(s.encolarComando(COLAS.gastosComandos.nombre, {} as ComandoMutacion)).rejects.toThrow('nack');
  });

  it('sin ack en 5000 ms sendToQueue rechaza por timeout', async () => {
    const { s, canal } = await conectado();
    canal.sendToQueue.mockImplementationOnce(() => true);
    const p = s.sendToQueue(COLAS.gastosComandos.nombre, 'x');
    const rechazo = expect(p).rejects.toThrow(/Sin confirmación/);
    await new Promise((r) => setImmediate(r));
    jest.advanceTimersByTime(5000);
    await rechazo;
  });

  it('no registra usuario ni contraseña de la URL de RabbitMQ', async () => {
    const logs: string[] = [];
    const captura = (m: unknown) => void logs.push(String(m));
    jest.spyOn(Logger.prototype, 'log').mockImplementation(captura);
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(captura);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(captura);
    connect.mockRejectedValueOnce(new Error('ECONNREFUSED'));
    const s = servicio({
      rabbitmqEnabled: true,
      rabbitmqUrls: 'amqp://bff:s3cr3t-P%40ss@rabbit:5672/vh',
      rabbitmqExchange: 'ex',
    });
    await s.onModuleInit();
    await new Promise((r) => setImmediate(r));
    await s.onModuleDestroy();

    expect(connect).toHaveBeenCalledWith('amqp://bff:s3cr3t-P%40ss@rabbit:5672/vh');
    expect(logs.some((l) => l.includes('Conectando a RabbitMQ en amqp://rabbit:5672/vh'))).toBe(true);
    expect(logs.join('\n')).not.toMatch(/s3cr3t|P%40ss|bff:/);
    jest.restoreAllMocks();
  });
});
