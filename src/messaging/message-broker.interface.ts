/**
 * Contrato de mensajería asíncrona y nivelación de carga (Queue-based Load Leveling) del BFF.
 *
 * Centraliza la publicación, amortiguación y balanceo de carga en RabbitMQ
 * para evitar la sobrecarga de microservicios de dominio (ms-espacios-comunes y ms-gastos-comunes).
 */
import type { ComandoMutacion } from './comando-mutacion.interface';

export interface MessageBroker {
  publish(exchange: string, routingKey: string, payload: unknown): Promise<void>;
  /** Lanza si el broker no está listo, rechaza (nack) o no confirma a tiempo. */
  publishFanout(exchange: string, payload: unknown): Promise<void>;
  /** Lanza si el broker no está conectado, la cola no está registrada en colas.ts o RabbitMQ rechaza la publicación. */
  sendToQueue(queue: string, payload: unknown, options?: { priority?: number }): Promise<void>;
  /** Igual que sendToQueue: nunca resuelve si el comando no quedó publicado. */
  encolarComando(queue: string, comando: ComandoMutacion): Promise<void>;
  isReady(): boolean;
}
