# Guía de desarrollo

Cómo levantar el proyecto, correr los tests y entender la estructura.
Para el contexto del producto mirá el [README](README.md); para el historial de
versiones, el [CHANGELOG](CHANGELOG.md).

## Requisitos

- Docker Desktop con WSL2 (Windows) o Docker Engine con Compose (Linux/macOS).
  Con esto alcanza para correr todo.
- Opcional, para correr el frontend fuera de Docker: Node.js 24, la versión que
  usa la CI (Angular 21 también acepta 20.19+ y 22.12+).

## Levantar todo

```bash
cp backend/.env.example backend/.env
docker compose up --build -d
docker compose exec backend python manage.py migrate
```

El `.env` no se crea solo: sin él, `docker compose` corta con un error. Las
migraciones tampoco se aplican solas en local, así que hay que repetir `migrate`
cuando se suma una.

| Servicio | URL |
| --- | --- |
| Frontend | http://localhost:4200 |
| Backend (API) | http://localhost:8000/api/ |
| Estado del backend | http://localhost:8000/api/health/ |
| PostgreSQL | `localhost:5432` |
| Redis | `localhost:6379` |

Para ver los logs: `docker compose logs -f backend` (o `frontend`). Para frenar
todo sin perder datos: `docker compose down`.

### Versiones de PostgreSQL

| Entorno | Versión |
| --- | --- |
| Producción (Railway) | 18 |
| CI | 18 |
| Local (`docker-compose.yml`) | 16 |

No alcanza con cambiar la versión en `docker-compose.yml`: los datos de la 16 no
son compatibles con la 18, y la imagen de la 18 usa otra ruta para el volumen.

### Cuando cambian las dependencias

Los paquetes del backend están en la imagen, y los del frontend en un volumen:

```bash
docker compose up -d --build backend
docker compose exec frontend npm ci
docker compose restart frontend
```

### Empezar con la base vacía

PostgreSQL toma el usuario y la clave solo al crear el volumen. Si los cambiaste
después, hay que recrearlo. **Esto borra todos los datos locales:**

```bash
docker compose down -v
docker compose up --build -d
docker compose exec backend python manage.py migrate
```

## Configuración

El backend lee `backend/.env`. El archivo de ejemplo funciona sin cambios y
explica cada variable. Las principales:

| Variable | Para qué |
| --- | --- |
| `SECRET_KEY` | obligatoria. Firma los JWT: cambiarla cierra todas las sesiones |
| `DATABASE_URL` | obligatoria. Conexión a PostgreSQL |
| `ALLOWED_HOSTS` | obligatoria. Hosts permitidos, separados por coma |
| `CORS_ALLOWED_ORIGINS` | obligatoria. Orígenes permitidos, separados por coma |
| `REDIS_URL` | caché y límites de uso. En local la define `docker-compose.yml` |
| `FRONTEND_URL` | arma los links de los emails |
| `GOOGLE_CLIENT_ID` | opcional. Login con Google; el mismo valor va en `frontend/src/environments/` |
| `BREVO_API_KEY` o `EMAIL_*` | opcional. Sin configurar, los emails se imprimen en el log del backend |
| `SHEETS_*` | opcional. Respaldo en Google Sheets |

En producción Railway define `RAILWAY_DEPLOYMENT_ID`, que forma parte de la firma
de los JWT: cada deploy cierra las sesiones abiertas.

## Migraciones

```bash
docker compose exec backend python manage.py makemigrations
docker compose exec backend python manage.py migrate
```

En producción se aplican solas: el `CMD` del `Dockerfile` corre `migrate` antes
de gunicorn. La CI falla si un cambio en los modelos no trae su migración.

## Tests

Con los contenedores levantados:

```bash
# Backend
docker compose exec backend python -m pytest -q

# Frontend
docker compose exec frontend npm test
```

Un solo archivo o un caso:

```bash
docker compose exec backend python -m pytest -q core/tests/test_dashboard_cache.py
docker compose exec backend python -m pytest -q core/tests/test_api_permissions.py -k fuel_load
```

Los tests del backend crean y borran su propia base (`test_kmsplit`), no tocan la
de desarrollo. Al terminar, pytest y Vitest muestran cuántos corrieron.

## Lint y formato

El backend usa Ruff y el frontend Prettier. La CI falla si algo no cumple.

```bash
# Backend
docker compose exec backend ruff check .
docker compose exec backend ruff format .

# Frontend
docker compose exec frontend npm run format
```

Para solo revisar, sin modificar archivos: `ruff format --check .` y
`npm run format:check`.

Los commits de reformateo masivo están en `.git-blame-ignore-revs`. GitHub los
saltea solo; para que `git blame` también lo haga en tu copia:

```bash
git config blame.ignoreRevsFile .git-blame-ignore-revs
```

## Frontend sin Docker

```bash
docker compose stop frontend   # libera el puerto 4200
cd frontend
npm ci
npm start           # http://localhost:4200
npm test
npm run build       # build de producción
```

## Dependencias

- `backend/requirements.txt`: lo que corre en producción.
- `backend/requirements-dev.txt`: suma pytest y Ruff. `docker-compose.yml` lo pasa
  como argumento de build; la imagen de producción se construye sin él.
- `frontend/package.json` y `package-lock.json`.

## Estructura

```text
KmSplit/
├── .github/workflows/     # CI y auditoría semanal de dependencias
├── backend/
│   ├── accounts/          # usuarios, login, recuperación de contraseña
│   ├── core/              # grupos, vehículos, viajes, cargas, liquidaciones, avisos
│   │   ├── models.py      # dominio y restricciones de la base
│   │   ├── serializers.py # validaciones
│   │   ├── services.py    # reparto y recálculo de liquidaciones, caché, avisos
│   │   ├── views.py       # API y permisos por rol
│   │   ├── tests/
│   │   └── migrations/
│   ├── config/            # settings, urls, wsgi
│   └── Dockerfile
├── frontend/src/
│   ├── app/
│   │   ├── core/          # modelos, servicios, guards, interceptores, utils
│   │   ├── features/      # una carpeta por funcionalidad
│   │   └── shared/        # componentes reutilizables
│   ├── environments/      # URL de la API y client ID de Google
│   └── styles.scss        # paleta en variables CSS y estilos globales
├── docs/schema.dbml       # esquema relacional
├── docker-compose.yml     # entorno local
├── CHANGELOG.md
└── README.md
```

## CI

`.github/workflows/ci.yml` corre en cada push y pull request a `develop` y `main`,
con dos jobs en paralelo:

- **Backend (pytest)**: Ruff, `makemigrations --check` y pytest sobre
  PostgreSQL 18.
- **Frontend (vitest + build)**: Prettier, Vitest y `ng build`, con Node 24.

`.github/workflows/audit.yml` revisa las dependencias todos los lunes con
pip-audit y npm audit. También se puede lanzar a mano desde la pestaña Actions. No
corre en los pull requests, así una vulnerabilidad recién publicada no frena un
cambio que no tocó dependencias.

## Deploy

- `develop` es la rama de trabajo y `main` la de producción.
- Para publicar se abre un pull request de `develop` a `main`. Al mergearlo se
  despliegan el frontend en Vercel y el backend en Railway, después de que pasa la
  CI.
- Las migraciones se aplican al arrancar el backend.

## Convenciones

- Todo el texto de la interfaz en español rioplatense.
- Mobile-first: la app se diseña para el celular y en pantallas grandes se muestra
  centrada, en una columna. El punto de corte es `768px`.
- Los estilos son SCSS con variables CSS globales; no hay framework de CSS.
- Los permisos se resuelven por rol del grupo: `owner` > `admin` > `member`.
- Cada cambio de negocio suma su test: la lógica de reparto es la que sostiene la
  app.
