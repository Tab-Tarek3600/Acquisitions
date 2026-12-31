import { mkdirSync } from 'node:fs';
import path from 'node:path';
import winston from 'winston';

// Winston's file transports do not create the directory: make sure it exists
// (in Docker the image pre-creates /app/logs, but host runs need it too).
mkdirSync(path.join(process.cwd(), 'logs'), { recursive: true });

const logger = winston.createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: winston.format.combine(
    winston.format.timestamp(),
    winston.format.errors({ stack: true }),
    winston.format.json()
  ),
  defaultMeta: { service: 'Aquisitions-api' },
  transports: [
    new winston.transports.File({ filename: 'logs/error.log', level: 'error' }),
    new winston.transports.File({ filename: 'logs/combined.log' }),
  ],
});

/**
 * Container logs go to stdout/stderr — `docker logs` and every log aggregator
 * read the stream, not files inside the filesystem. The file transports above
 * are kept for local runs. Set LOG_TO_STDOUT=false to opt out.
 */
const toStdout = ['1', 'true', 'yes', 'on'].includes(
  String(process.env.LOG_TO_STDOUT ?? 'true').toLowerCase()
);

if (toStdout) {
  logger.add(
    new winston.transports.Console({
      // Human-friendly colours while developing, structured JSON in production.
      format:
        process.env.NODE_ENV !== 'production'
          ? winston.format.combine(winston.format.colorize(), winston.format.simple())
          : winston.format.json(),
    })
  );
}

export default logger;
