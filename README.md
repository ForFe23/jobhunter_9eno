# jobhunter_9eno

Prototipo web de bolsa de empleo geolocalizada con flujo completo para candidato y reclutador.

## Stack

- Frontend: HTML, CSS y JavaScript vanilla
- Backend: Node.js + Express 5
- Base de datos: PostgreSQL + PostGIS
- Esquema principal: `jobhunter`

## Estructura

```text
back/
  src/
  package.json
front/
  index.html
  app.js
  styles.css
docs/
  connection-info.html
```

## Variables de entorno actuales

```env
PORT=3000
NODE_ENV=development
DATABASE_URL=postgres://forfe:Gb24617bV2@186.71.192.250:55432/odss_jobhunter_db?sslmode=disable
```

## Ejecucion

```bash
cd back
npm install
npm run db:inspect
npm run db:init
npm start
```

Abrir:

```bash
http://localhost:3000
```

## Smoke test

```bash
cd back
npm run test:smoke
```

## Conexion a base de datos

La referencia de conexion, esquema y pasos basicos estan en:

- [docs/connection-info.html](docs/connection-info.html)
