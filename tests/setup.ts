// Las pruebas no dependen de lo que haya en la máquina: memoria en vez de
// Redis y PostgreSQL. Las de tests/live se conectan a los reales.
process.env.LOG_LEVEL ??= 'silent';
process.env.REDIS_URL = 'redis://127.0.0.1:1';
process.env.DATABASE_URL = '';
