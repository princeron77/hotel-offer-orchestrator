import pino, { Logger } from 'pino';

/** JSON logs on stdout, one line per event; Docker collects them. */
export function createLogger(level: string, service: 'api' | 'worker' | 'test'): Logger {
  return pino({ level, base: { service } });
}
