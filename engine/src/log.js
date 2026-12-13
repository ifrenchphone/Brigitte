import { cfg } from './config.js';

const LEVELS = { error: 0, warn: 1, info: 2, debug: 3 };
const current = LEVELS[cfg.logLevel] ?? 2;

const stamp = () => new Date().toISOString().replace('T', ' ').slice(0, 19);

function emit(level, tag, args) {
  if (LEVELS[level] > current) return;
  const line = `${stamp()} ${level.toUpperCase().padEnd(5)} [${tag}]`;
  (level === 'error' ? console.error : console.log)(line, ...args);
}

export function logger(tag) {
  return {
    error: (...a) => emit('error', tag, a),
    warn: (...a) => emit('warn', tag, a),
    info: (...a) => emit('info', tag, a),
    debug: (...a) => emit('debug', tag, a),
  };
}
