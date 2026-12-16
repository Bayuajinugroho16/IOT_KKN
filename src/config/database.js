const { PrismaClient } = require('@prisma/client');
const logger = require('../utils/logger');

const basePrisma = new PrismaClient({
  log: process.env.NODE_ENV === 'development' ? ['warn', 'error'] : ['error']
});

// Error yang aman di-retry (koneksi putus / pool habis)
const RETRYABLE_CODES = ['P1001', 'P1002', 'P1008', 'P1017', 'P2024'];

function isRetryable(err) {
  if (RETRYABLE_CODES.includes(err.code)) return true;
  const msg = String(err.message || '');
  return (
    msg.includes('terminating connection') ||
    msg.includes('Connection terminated') ||
    msg.includes('Server has closed the connection') ||
    msg.includes('E57P01')
  );
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Retry otomatis untuk semua query
const prisma = basePrisma.$extends({
  query: {
    async $allOperations({ args, query, operation, model }) {
      const maxRetries = 3;
      for (let attempt = 1; ; attempt++) {
        try {
          return await query(args);
        } catch (err) {
          if (attempt >= maxRetries || !isRetryable(err)) throw err;
          logger.warn(
            `DB retry ${attempt}/${maxRetries} (${model || 'raw'}.${operation}): ${err.code || err.message}`
          );
          await sleep(500 * attempt);
        }
      }
    }
  }
});

async function connectDatabase() {
  const maxRetries = 5;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      await basePrisma.$connect();
      logger.info('Connected to PostgreSQL');
      return;
    } catch (error) {
      if (attempt >= maxRetries) throw error;
      const delay = 500 * (2 ** (attempt - 1));
      logger.warn(`DB connect retry ${attempt}/${maxRetries}`, {
        code: error.code,
        delayMs: delay
      });
      await sleep(delay);
    }
  }
}

async function disconnectDatabase() {
  await basePrisma.$disconnect();
  logger.info('Disconnected from PostgreSQL');
}

module.exports = { prisma, connectDatabase, disconnectDatabase };