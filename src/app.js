import express from 'express';
import logger from '#config/logger.js';
import helmet from "helmet";
import morgan from "morgan";
import cors from "cors";
import cookieParser from "cookie-parser";
import authRoutes from '#routers/auth.routes.js';
import securityMiddleware from "#middleware/security.middleware.js"

const app = express();

app.use(helmet());
app.use(cors());
app.use(cookieParser());
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(morgan('combined', { stream: { write: message => logger.info(message.trim()) } }));
app.use(securityMiddleware);

app.get('/', (req, res) => {
  logger.info('Hello from Acquisition API');
  res.status(200).send('Hello from Acquisition!');
});

app.get('/health', (req, res) => {
  logger.info('Health check endpoint called');
  res.status(200).json({ status: 'OK', timestamp: new Date().toISOString(), uptime: process.uptime() });
});

app.get('/api', (req, res) => {
  logger.info('API endpoint called');
  res.status(200).json({ message: 'Acquisition API is running!' });
});

app.use('/api/auth', authRoutes);

app.use((err, req, res, next) => {
  logger.error(err.cause || err);
  res.status(500).json({
    error: err.message,
    cause: err.cause?.message
  });
});

export default app;
