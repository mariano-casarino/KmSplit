# Changelog

Todas las novedades relevantes del proyecto, siguiendo el formato de
[Keep a Changelog](https://keepachangelog.com/es-ES/1.1.0/) y el versionado
semántico.

Las fechas son las del tag de cada versión. El detalle fino de cada cambio está
en el historial de Git.

## [No publicado]

## [Publicado]

## [1.1.4] — 2026-12-30

La app abre más rápido y avisa mejor cuando algo falla.

### Cambiado

- **Abrir la app es más rápido**: va directo al último vehículo, con menos
  pedidos y menos datos descargados.

### Corregido

- **"Mantener sesión iniciada" destildado en la app instalada en iPhone**: al
  cerrar la app y volver a abrirla, pide iniciar sesión.
- **Marcar un pago después de un recálculo**: la liquidación se actualiza y avisa
  que hay que revisar los montos, en lugar de mostrar un error.
- **Los errores al marcar un pago o eliminar una carga** ya no reemplazan la
  pantalla, y el mensaje explica qué pasó.
- El dueño de un grupo no puede cambiar su propio rol ni darse de baja sin
  dejar a otro integrante como dueño.

## [1.1.3] — 2026-12-29

Sesiones más confiables y fechas en hora local.

### Agregado

- Dependabot propone cada semana las actualizaciones de dependencias.

### Cambiado

- **Abrir la app con la sesión iniciada** va directo al último vehículo.
- **Cambiar la contraseña** cierra la sesión en los demás dispositivos.
- **Cerrar sesión** en una pestaña la cierra en todas.

### Corregido

- **Fechas en hora local**: después de las 21, los formularios proponían la fecha
  del día siguiente, y algunas cargas se mostraban con un día menos.
- **La sesión ya no se cierra por mala señal** ni por un error del servidor.
- **"Mantener sesión iniciada" destildado** se respeta al cerrar el navegador.
- El aviso de una carga nueva muestra el monto en formato argentino.
- La lista de vehículos ya no olvida el grupo ante un error de conexión.

## [1.1.2] — 2026-12-22

Calidad de código e integración continua. No cambia el funcionamiento de la app.

### Agregado

- **Lint y formato automáticos**: Ruff en el backend y Prettier en el frontend.
  La CI falla si algo no cumple. Los commits de reformateo están en
  `.git-blame-ignore-revs`, para que `git blame` los saltee.
- **Auditoría semanal de dependencias** con pip-audit y npm audit, que también se
  puede lanzar a mano.
- Tests de las fotos: orientación de los JPEG sacados con el celular y PNG con
  transparencia.

### Cambiado

- **La CI corre sobre PostgreSQL 18**, la misma versión que producción.
- Acciones de GitHub actualizadas a la v7.
- Pillow 13.0.0 y pytest 9.0.3.
- Las herramientas de desarrollo del backend pasan a `requirements-dev.txt` y ya
  no se instalan en la imagen de producción.
- Dependencias de desarrollo del frontend actualizadas.
- README y guía de desarrollo al día, con los pasos para correr el proyecto
  probados desde una copia limpia.

### Corregido

- `backend/.env.example` trae `DATABASE_URL`, que es obligatoria y faltaba.

## [1.1.1] — 2026-12-18

### Cambiado

- **Teclado numérico en los campos de km** (viaje, carga, alta y administración
  del vehículo).

### Corregido

- **Km inicial al día en el formulario de viaje**: se vuelve a pedir al
  servidor al entrar, al volver la app a primer plano y cuando el guardado
  choca por km. Antes podía mostrar el km viejo si otro dispositivo había
  registrado un viaje.
- **Último vehículo validado al reanudar**: si ya no es de ninguno de los
  grupos del usuario, se descarta en vez de abrirlo. Si el servidor ya no
  devuelve el vehículo abierto, la app vuelve a la lista de vehículos.
- **Salir de un grupo descarta el último vehículo** si era de ese grupo.

### Seguridad

- **Login y logout vacían las cachés**, evitando ver datos de otra cuenta en el
  mismo dispositivo.

## [1.1.0] — 2026-12-18

Liquidaciones exactas y concurrencia segura.

### Agregado

- **Pagos**: vista "Pagos" y card "Liquidaciones" con saldo a pagar; pagos
  marcados por integrante (solo quien cargó), con tilde automático cuando todos
  pagaron; monto pagado por parte (tolerancia de $0,05) y "destildar" que
  restaura el estado anterior; edición y borrado de la última liquidación desde
  Cargas.
- Los participantes de cada liquidación quedan fijos (un ex-miembro paga solo
  sus propios km) y, si nadie manejó en el período, el gasto se divide en
  partes iguales.
- **Resumen**: últimos 7 días con scroll, km sin registrar que se pueden
  completar desde ahí y gasto estimado del período abierto por integrante.
- Historial paginado de a 15 con "Ver más", "Ver todo" y "Ver menos".
- Eliminar un viaje desde el formulario de edición, con confirmación.
- La app se puede instalar (PWA con service worker y botón de instalación).
- **Grupos**: se archivan cuando se va el último miembro con historial (y se
  borran si no tienen); "Generar nuevo código" de invitación con confirmación;
  el código rota al quitar a un miembro; límite de 10 intentos por hora para
  unirse.
- **Mail de bienvenida** para cada usuario nuevo (registro por email o alta con
  Google): agradece, explica los tres pasos para arrancar (crear el grupo,
  cargar viajes y cargas, ver la liquidación) y recuerda los dos extras: la
  campana y poder agregar la app a la pantalla de inicio.
- `FRONTEND_URL` en el backend: los emails arman sus links con la URL pública
  del frontend (en producción, la de Vercel).
- Animación de entrada en el login.
- **Comando `recompress_images`** para las fotos que ya están guardadas: las
  vuelve a pasar por los presets (`--dry-run` para ver el ahorro antes de
  tocar nada). También avisa qué foto no se pudo procesar y sigue con las demás.
- El backend **rechaza imágenes en data URI de más de 256 KiB**, así una foto
  sin comprimir no vuelve a inflar las respuestas de la API.
- Endpoint de salud `/api/health/` (base de datos y Redis), usado como
  healthcheck del deploy.

### Cambiado

- El reparto es exacto al centavo (método del resto mayor).
- Editar un viaje recalcula las liquidaciones de su rango anterior y del nuevo;
  si la parte ya estaba paga y la diferencia supera $0,05, pasa a impaga y
  muestra lo pagado y lo que falta.
- Los rangos de km se validan también con restricciones en la base de datos
  (PostgreSQL, `btree_gist`) y las escrituras concurrentes se serializan con
  bloqueos; los rechazos muestran el motivo en la app.
- Las escrituras son transaccionales; caché, notificaciones y respaldo se
  ejecutan después del commit.
- Litros y montos de las cargas deben ser mayores a cero; el km del vehículo ya
  no se edita a mano si hay liquidaciones.
- **Las fotos se guardan comprimidas y con tamaño fijo** según para qué se usan:
  avatar 320 px/40 KiB, foto de grupo 480 px/80 KiB, foto de vehículo
  900 px/180 KiB. Antes se guardaba la foto tal cual la sacaba del teléfono y
  viajaba completa dentro de cada respuesta de la API, así que el avatar
  (que viene en `/auth/me`, en el grupo y en cada miembro del dashboard) se
  descargaba una y otra vez en todas las pantallas. Con el recorte, el
  dashboard de un vehículo pesa una fracción de lo que pesaba.
- **`ChangeDetectionStrategy.OnPush` en todas las vistas**, con los cálculos
  caros del historial, el resumen y el selector de grupos pasados a `computed`
  (el índice de km sin registrar, los nombres de los miembros, los contadores
  por período y la cantidad de integrantes se calculaban en cada pasada de
  change detection, y el template los pedía varias veces cada una).
- El historial y el resumen dejan de armar dos requests en serie: el grupo se
  encadena al vehículo en un solo `switchMap` en vez de pedirlo recién después
  de que llegara el vehículo.
- El selector de grupos **lee el "último acceso" del `localStorage` una sola
  vez** (hacía un `getItem` + `JSON.parse` por grupo en cada render) y precalcula
  la cantidad de integrantes activos.
- El dashboard **responde 304 sin cuerpo** si no cambió (ETag + `private,
  no-cache`): al ir del resumen al historial y volver, ya no se descarga el
  payload entero. `private` porque la respuesta es por usuario.
- **Legibilidad y accesibilidad**: escala tipográfica, mayor contraste, SEO del
  shell, formato ARS en cargas.
- **Notificaciones**: solo las del vehículo seleccionado, del último período
  liquidado y del actual.
- **Los emails ahora salen en HTML maquetado** (tabla + estilos inline, la
  paleta de la app), no solo en texto plano: el código de recuperación va en
  una caja destacada con el link a la pantalla, y el botón tiene fallback VML
  para Outlook. El texto plano se sigue mandando como respaldo.
- El asunto del mail de recuperación ahora incluye el código, así se ve sin
  abrir el mail.
- Un único punto de envío (`core.mail.send_app_email`) elige Brevo o SMTP y
  **nunca rompe el endpoint**: si el proveedor falla, el alta de usuario o el
  pedido de código se completan igual.
- **CI**: tests y build en cada push y PR.

### Corregido

- El km inicial del viaje toma el mayor km final registrado; el km final por
  defecto al completar un período sin registrar.
- La pantalla de administración pedía el grupo en un segundo round-trip después
  de recibir el vehículo, dejando el spinner más tiempo del necesario.
- La tab activa de la barra inferior se actualizaba por casualidad (leía
  `router.url`, que no es reactivo); ahora sigue a la navegación.
- El `avatar` compartido **se quedaba con las iniciales y el color del primer
  render** aunque cambiaran los datos; ahora usa inputs de señal.

### Seguridad

- Permisos de escritura, edición y borrado de grupos y vehículos reforzados.
- Los datos de un usuario solo se muestran a quienes comparten grupo.
- Límite de intentos del código de recuperación por email.
- Los errores 500 se registran sin exponer códigos.
- Dependencias actualizadas: Django 5.2.20, SimpleJWT 5.5.1, Django REST
  framework 3.18.3 y Angular 21.2.27.

### Verificación

- 367 tests de backend (pytest, 1 omitido a propósito) y 165 de frontend
  (Vitest) en verde; tests de concurrencia repetidos 20 veces.
- El deploy espera a la CI: Railway ("Wait for CI") y Vercel (Deployment
  Checks).

### Notas de actualización

- Migraciones `core.0009` a `core.0014` (incluyen la extensión `btree_gist`);
  se aplican solas en el deploy. Para volver atrás alcanza con redeployar la
  versión anterior, sin revertir migraciones.

### Limitaciones conocidas

- Tildar "devuelto" en una parte de $0 y luego recalcular hace desaparecer la
  fila, y no se puede destildar.

## [1.0.1] — 2026-09-29

### Agregado

- **Documentación**: guía de desarrollo (`DEVELOPMENT.md`), este changelog, el
  esquema relacional como código (`docs/schema.dbml`) y el README al día con el
  stack real, el deploy y las funcionalidades.

### Cambiado

- **La app deja de ser solo mobile**: en pantallas de ≥768px la columna queda
  centrada con marco y sombra, la barra de navegación gana esquinas superiores y
  sombra, y se agrega foco visible para navegar por teclado.

## [1.0.0] — 2026-09-29

Primera versión estable: el circuito completo de la app (registro, viajes,
cargas, liquidaciones, historial y avisos) con la lógica de reparto cerrada y
cubierta por tests.

### Agregado

- **Notificaciones dentro de la app.** Avisos para el resto del grupo cuando
  alguien registra un viaje o una carga.
- **Campana con badge** y polling cada 60 segundos, panel con las 3 últimas,
  "ver todas", marcar leída y marcar todas como leídas.
- **Vista `/notificaciones`** paginada por tandas de 25, con volver y refrescar.
- Cada aviso **abre y resalta el registro exacto** que lo originó (viaje o
  carga). Para los avisos anteriores a la migración `0007`, que no guardaban el
  id, se resuelve por tipo y fecha (`trip@2026-09-01`).
- `Notification.record_id` y `vehicle_id` en la API; la lista acepta
  `limit` (tope 100) y `offset`.
- **Login con Google**: verificación del `id_token` en el backend, vinculación
  por email y sincronización de la foto de Google. En mobile usa el flujo OAuth
  con nonce en vez de Google Identity Services.
- **Recuperación de contraseña** con código de 6 dígitos por email (Brevo).
- **Perfil editable**: nombre, apellido, cambio de contraseña y cierre de
  sesión con confirmación.
- **Fotos**: avatar de perfil, foto del grupo con editor propio y foto del
  vehículo. Los integrantes exponen su foto en el admin y en la liquidación.
- **Apodo opcional** en el registro, visible en toda la app.
- **Respaldo automático a Google Sheets** vía Apps Script (viajes a "Registro",
  cargas a "Resumen semanal"), limitado a un grupo.
- **PWA**: manifest, metadatos e ícono para agregar a la pantalla de inicio en
  iOS.
- Backup a Sheets, recordarme con sesión de 7 días deslizantes y
  auto-redirect al último vehículo al cerrar sesión.
- Historial por km, detección de huecos por solapamiento de rangos, y botón
  "Cargar viaje" con el km inicial precargado en "Km sin registrar".
- Endpoint `/api/health/` con estado de base de datos y Redis (keep-alive).

### Cambiado

- El botón de **guardar una edición** se pone verde durante 1s con el texto
  "Cambio guardado" y recién ahí vuelve a la pantalla desde la que se editaba
  (antes en viajes volvía de inmediato).
- El **perfil vuelve a la pantalla exacta** desde la que se abrió, en lugar de
  caer al selector de grupos.
- El header pasó a un grid `1fr auto 1fr`: el título queda centrado aunque la
  campana y el perfil sean más anchos que el botón de volver, y se recorta con
  "..." en vez de empujar los íconos.
- El selector de grupos ya no muestra la campana (las notificaciones son del
  grupo, no del selector).
- El engranaje de configuración bajó a la fila de datos del vehículo, para dejar
  el header solo con campana y perfil.
- El dashboard consolidado (`/vehicles/{id}/dashboard/`) reemplaza 5 requests
  por uno, con cache en Redis e invalidación automática.
- Sesión persistente en mobile: `SameSite=Lax`, refresh compartido y
  double-write del refresh token para la PWA en iOS.
- Se quitó el throttle global de DRF (2 operaciones de Redis menos por request).
- Los JWT se invalidan en cada deploy (firma atada a `RAILWAY_DEPLOYMENT_ID`).
- Los colores de los gráficos del resumen son los mismos del avatar de cada
  integrante, estables por id de usuario.

### Corregido

- Un formulario inválido ya no hacía nada en silencio: avisa qué campo falta
  (incluida la fecha de la carga, que no tenía mensaje de error).
- Editar un viaje recalcula las liquidaciones que solapan su rango de km.
- El botón de Google siempre termina el flujo (notificaciones de GIS y timeout
  de seguridad).
- El login no falla si la cookie de refresh no se puede setear, y la API se
  sirve desde el mismo origen (proxy `/api` en Vercel) para que funcione en
  móvil.
- El detalle de liquidación abierto desde el resumen vuelve al resumen; el
  historial y el resumen comparten la navegación de registros.
- Se detecta mejor la detección de huecos y el rango de km recorrida.
- Estilos en Safari, ícono de foto del grupo y botones de integrante en
  pantallas angostas.

### Verificación

- 148 tests de backend (pytest) y 85 de frontend (Vitest) en verde.
- Migración `0007_notification_record_id` aplicada en el deploy (el `CMD` del
  `Dockerfile` corre `migrate` antes de gunicorn).

## [0.2.1-beta] — 2026-08-31

### Agregado

- Recuperación de contraseña con código de 6 dígitos y envío por email.
- Recordarme con sesión de 7 días deslizantes y persistencia de sesión en iOS.
- Selector por grupo con abandono robusto, recordar el último vehículo y
  "último acceso" en la lista de grupos.
- Foto del vehículo desde la galería, avatar con la foto del auto y foto en los
  integrantes.
- Permisos de edición en configuración y edición de los km actuales.
- Sección "Liquidación" en la carga con las últimas liquidaciones, editar y
  eliminar la última carga, y confirmación verde al guardar.
- PWA instalable y formato argentino para km y montos.

### Corregido

- Envío de email por API de Brevo (HTTPS) para eludir el bloqueo SMTP de
  Railway, forzado a IPv4 y sin tumbar el endpoint si falla.
- Login con el mismo origen que la API, sesión y estilo de sesión.
- Detección de huecos y rango de km recorrida.

## [0.2.0-beta] — 2026-08-27

### Agregado

- Deploy funcional: variables de entorno, configuración de producción, rutas
  de la API y proxy `/api` en Vercel.
- Seguridad: rate limiting, bloqueo de cuenta, cookies httpOnly y refresh
  token en cookies httpOnly.
- Lógica de liquidación con sus pruebas, formato de km y montos, y detección de
  rangos.

## [0.1.0-alpha] — 2026-08-12

MVP completo y desplegable.

### Agregado

- Modelos de negocio (`accounts` y `core`), admin de Django y endpoints
  probados con Postman.
- Autenticación de usuarios y correlación con los vehículos ya cargados en el
  backend.
- Crear y unirse a un grupo, crear vehículo y panel de administración del
  grupo.
- Menú del vehículo, registro de viaje con atajo de km y registro de carga.
- Resumen con últimos registros y gráfico de uso por integrante.
- Historial semanal y completo, con edición de viaje integrada.
- Detalle de liquidación y botón de volver estilo iOS.
- Tests automáticos de lógica de negocio y permisos de usuarios.

[1.1.2]: https://github.com/mariano-casarino/KmSplit/compare/v1.1.1...v1.1.2
[1.1.1]: https://github.com/mariano-casarino/KmSplit/compare/v1.1.0...v1.1.1
[1.1.0]: https://github.com/mariano-casarino/KmSplit/compare/v1.0.1...v1.1.0
[1.0.1]: https://github.com/mariano-casarino/KmSplit/compare/v1.0.0...v1.0.1
[1.0.0]: https://github.com/mariano-casarino/KmSplit/compare/v0.2.1-beta...v1.0.0
[0.2.1-beta]: https://github.com/mariano-casarino/KmSplit/compare/v0.2.0-beta...v0.2.1-beta
[0.2.0-beta]: https://github.com/mariano-casarino/KmSplit/compare/v0.1.0-alpha...v0.2.0-beta
[0.1.0-alpha]: https://github.com/mariano-casarino/KmSplit/releases/tag/v0.1.0-alpha
