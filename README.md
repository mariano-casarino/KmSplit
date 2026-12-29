# KmSplit

[![CI](https://github.com/mariano-casarino/KmSplit/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/mariano-casarino/KmSplit/actions/workflows/ci.yml?query=branch%3Amain)

**KmSplit reparte el gasto de combustible de un auto compartido según los km que
manejó cada persona.** Cada integrante registra sus viajes desde el celular y,
cuando alguien carga nafta, la app calcula cuánto le toca pagar a cada uno.

🔗 **[Ver la app en producción](https://kmsplit.vercel.app/login)** ·
[Changelog](CHANGELOG.md) · [Guía de desarrollo](DEVELOPMENT.md)

Es un proyecto full stack hecho de punta a punta: diseño, API en Django, frontend
en Angular, tests, integración continua y deploy.

https://github.com/user-attachments/assets/5271e5fb-b79d-434c-93d4-4cb5f362e247

<sub>Voz generada con [ElevenLabs](https://elevenlabs.io).</sub>

<!-- CAPTURAS: guardarlas en docs/capturas/ con estos nombres (celular en vertical,
     datos de prueba). Para mostrarlas, borrar estas dos líneas y "FIN CAPTURAS".

| Resumen | Registrar viaje | Liquidación |
| :---: | :---: | :---: |
| ![Resumen del vehículo](docs/capturas/resumen.png) | ![Formulario de viaje](docs/capturas/viaje.png) | ![Detalle de una liquidación](docs/capturas/liquidacion.png) |

FIN CAPTURAS -->

## Un ejemplo

Entre una carga y la siguiente el auto hizo 400 km. Lucía paga $60.000 de nafta.
Hay 60 km que nadie registró, y se dividen entre los tres:

| | Km registrados | Km sin registrar | Le corresponde | Paga |
| --- | ---: | ---: | ---: | ---: |
| Lucía | 200 | 20 | 55 % | $33.000 |
| Sofía | 100 | 20 | 30 % | $18.000 |
| Mariano | 40 | 20 | 15 % | $9.000 |

Si después Mariano se acuerda de que esos 60 km eran suyos y carga el viaje, la
liquidación se recalcula sola: $30.000, $15.000 y $15.000.

## Funcionalidades

- **Viajes y cargas**: el km inicial se completa solo con el último registrado y
  la app no deja superponer viajes.
- **Liquidación automática** en cada carga, con el detalle por integrante y el
  seguimiento de quién ya pagó su parte.
- **Km sin registrar**: el historial muestra los tramos que faltan y permite
  completarlos. Cada vehículo define si se reparten entre todos o solo entre
  quienes manejaron.
- **Resumen**: actividad de los últimos 7 días, uso por integrante y gasto
  estimado del período en curso.
- **Grupos**: código de invitación, roles (propietario, administrador e
  integrante) y varios vehículos por grupo.
- **Notificaciones** dentro de la app, con acceso directo al registro que las
  originó.
- **Cuentas**: registro con email o Google, recuperación de contraseña por email
  y perfil editable.
- **Mobile-first e instalable** (PWA). En tablet y escritorio se ve en una
  columna centrada.
- **Respaldo opcional** de viajes y cargas en Google Sheets.

<!-- CAPTURAS: segunda tanda, misma carpeta.

| Vehículos del grupo | Historial con km sin registrar | Notificaciones |
| :---: | :---: | :---: |
| ![Selección de vehículo](docs/capturas/vehiculos.png) | ![Historial](docs/capturas/historial.png) | ![Notificaciones](docs/capturas/notificaciones.png) |

FIN CAPTURAS -->

## Stack

| Capa | Tecnologías |
| --- | --- |
| Backend | Python 3.12, Django 5.2, Django REST Framework, Gunicorn |
| Frontend | Angular 21 (componentes standalone y signals), TypeScript, SCSS |
| Base de datos | PostgreSQL 18 en producción y en la CI; PostgreSQL 16 en el entorno local |
| Caché y límites de uso | Redis |
| Autenticación | JWT y Google Sign-In |
| Tests y calidad | pytest, Vitest, Ruff, Prettier |
| Infraestructura | Docker Compose (local), Vercel (frontend), Railway (backend, PostgreSQL y Redis), GitHub Actions |

```mermaid
flowchart LR
    N[Navegador / PWA] --> V[Vercel<br/>Angular]
    V -- /api --> D[Railway<br/>Django + DRF]
    D --> P[(PostgreSQL)]
    D --> R[(Redis)]
```

## Decisiones técnicas destacadas

**El reparto cierra al centavo.** Redondear cada parte por separado puede dejar
un total distinto del monto pagado. El cálculo se hace en centavos enteros y los
que sobran se asignan por el método del resto mayor, así la suma siempre da
exacta. → [`services.py`](backend/core/services.py)

**Un viaje cargado tarde no rompe lo ya liquidado.** Crear, editar o borrar un
viaje recalcula todos los períodos que toca. Si cruza una carga de combustible,
sus km se reparten entre los dos períodos.

**La base de datos garantiza que no haya km superpuestos.** Además de validar en
la API, PostgreSQL rechaza viajes o períodos que se pisan con una restricción de
exclusión sobre rangos. Si dos personas guardan a la vez, una recibe un mensaje
claro y los datos quedan bien. → [`models.py`](backend/core/models.py)

**La concurrencia se prueba de verdad.** Las escrituras toman bloqueos por
vehículo dentro de una transacción, y los tests lanzan pedidos simultáneos contra
un PostgreSQL real. → [`test_concurrency.py`](backend/core/tests/test_concurrency.py)

**El resumen carga con un solo pedido.** Un endpoint junta todos los datos de la
pantalla, los guarda en Redis y los invalida con cada cambio. Con `ETag`, si nada
cambió la respuesta es un `304` sin cuerpo.

**Las sesiones se renuevan solas.** El refresh token cambia en cada uso y el
anterior queda anulado. El frontend y la API comparten origen a través de Vercel,
sin cookies de terceros, y el login con Google se verifica en el servidor.

## Correrlo en local

Solo hace falta [Docker](https://docs.docker.com/get-started/get-docker/) y Git.

```bash
git clone https://github.com/mariano-casarino/KmSplit.git
cd KmSplit
cp backend/.env.example backend/.env
docker compose up --build -d
docker compose exec backend python manage.py migrate
```

Abrí <http://localhost:4200> y creá una cuenta. La primera vez el frontend puede
tardar un minuto en compilar. La API queda en <http://localhost:8000/api/>.

El `.env.example` funciona sin cambios. El login con Google, el envío de emails y
el respaldo en Sheets son opcionales: sin configurarlos, el botón de Google no
aparece y los emails se imprimen en el log del backend.

El entorno local usa PostgreSQL 16, mientras que producción y la CI usan la 18.
La configuración y los problemas comunes están en [DEVELOPMENT.md](DEVELOPMENT.md).

## Tests y CI/CD

Con los contenedores levantados:

```bash
docker compose exec backend python -m pytest -q
docker compose exec frontend npm test
```

[GitHub Actions](.github/workflows/ci.yml) corre en cada push y pull request a
`develop` y `main`:

- **Backend**: Ruff (lint y formato), migraciones al día y pytest sobre
  PostgreSQL 18.
- **Frontend**: formato con Prettier, Vitest y build de producción.

Cada cambio en `main` se publica en Vercel y Railway después de que pasa la CI, y
las migraciones se aplican al arrancar el backend. Aparte, una
[auditoría semanal](.github/workflows/audit.yml) revisa las dependencias con
pip-audit y npm audit.

## Diseño

<details>
<summary>Paleta, wireframes y modelo de datos de la primera etapa</summary>

Antes de escribir código diseñé los wireframes y el modelo relacional. Son el
punto de partida: la app cambió desde entonces.

- [Diseño en Figma](https://www.figma.com/design/laSA5OAyx2tbP8l0ezerSE/KmSplit?node-id=0-1&t=eRqsWqXdQEigd7KL-1)
- [Modelo relacional en dbdiagram.io](https://dbdiagram.io/d/KmSplit-6a5079094ac62e474c724e47)

**Paleta**

<img width="800" alt="Paleta de azules y grises con acentos ámbar y verde" src="https://github.com/user-attachments/assets/4cfcc940-c68d-421c-ae1f-398d73609b13" />

**Login, registro y recuperación de contraseña**

<img width="800" alt="Wireframes de login, registro y recuperación de contraseña" src="https://github.com/user-attachments/assets/78a56cb6-f0da-4b63-b659-c335a4968b07" />

**Selección de vehículo, menú y registro de viaje**

<img width="800" alt="Wireframes de selección de vehículo, menú del vehículo y registro de viaje" src="https://github.com/user-attachments/assets/d72e5287-f259-4289-8776-a562b8c54896" />

**Registro de carga, resumen e historial**

<img width="800" alt="Wireframes de registro de carga, resumen e historial semanal" src="https://github.com/user-attachments/assets/82c94691-b977-405a-b8fd-ab19e437fdc9" />

</details>

## Autor

**Mariano Casarino**, egresado de la Tecnicatura Superior en Desarrollo de
Software (ISPC, Córdoba, Argentina).
[LinkedIn](https://www.linkedin.com/in/mariano-casarino) ·
[Portfolio](https://porfolio-mariano-casarino.vercel.app/)

## Licencia

Proyecto de portfolio y aprendizaje. El código es de mi autoría y no se
distribuye bajo una licencia abierta: se puede leer y estudiar, pero no
reutilizar ni redistribuir.
