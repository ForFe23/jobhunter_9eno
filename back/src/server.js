import { app, pool } from './app.js';

const port = Number(process.env.PORT || 3000);

const server = app.listen(port, () => {
  console.log(`ODSS JobHunter API listo en http://localhost:${port}`);
});

async function shutdown(signal) {
  console.log(`${signal} recibido. Cerrando servidor...`);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
