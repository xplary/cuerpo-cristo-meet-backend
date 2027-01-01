/**
 * Herramientas de concurrencia y recuperación por sesión SFU.
 * Cada Durable Object mantiene una cola independiente por sessionId.
 */

export class SalaRecovery {
  constructor() {
    this.queues = new Map();
  }

  run(sessionKey, operation) {
    const previous = this.queues.get(sessionKey) || Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    this.queues.set(sessionKey, current);

    return current.finally(() => {
      if (this.queues.get(sessionKey) === current) {
        this.queues.delete(sessionKey);
      }
    });
  }

  static nextGeneration(current = 0) {
    return Math.max(0, Number(current) || 0) + 1;
  }

  static assertGeneration(expected, received) {
    const wanted = Number(expected);
    const supplied = Number(received);
    if (!Number.isSafeInteger(supplied) || supplied !== wanted) {
      const error = new Error("La operación pertenece a una generación de conexión antigua.");
      error.status = 409;
      error.code = "stale_generation";
      throw error;
    }
  }

  static isExpired(lastSeen, now, leaseMs) {
    return !Number.isFinite(Number(lastSeen)) || now - Number(lastSeen) > leaseMs;
  }
}
