-- =====================================================================
-- Diagnóstico de SOLO LECTURA de los datos de liquidación (punto 7.2 de
-- AUDITORIA.md). No modifica nada:
--   * la sesión queda en default_transaction_read_only = on, y
--   * todo corre en una transacción READ ONLY que termina con ROLLBACK.
-- Si por error hubiera una escritura, Postgres la rechaza con
-- "cannot execute ... in a read-only transaction".
--
-- Cómo correrlo (Git Bash, desde la raíz del repo, con Docker andando):
--   1. En Railway: servicio Postgres > Variables > copiá DATABASE_PUBLIC_URL.
--   2. read -rs PGURL && export PGURL      (pegás la URL y Enter; no se ve)
--   3. docker compose exec -T -e PGURL db sh -c 'psql "$PGURL" -X -f -' < scripts/auditoria_liquidaciones.sql > ~/auditoria_prod.txt 2>&1
--   4. unset PGURL
-- El resultado queda en ~/auditoria_prod.txt, fuera del repo (tiene nombres
-- de integrantes y vehículos, no emails).
--
-- Cada sección lista las filas con problemas; "(0 rows)" = está todo bien.
-- La sección entre corchetes indica el hallazgo relacionado.
-- =====================================================================

\set ON_ERROR_STOP on
\encoding UTF8
\pset pager off
\pset null '-'

SET default_transaction_read_only = on;
SET statement_timeout = '60s';
SET lock_timeout = '5s';
SET idle_in_transaction_session_timeout = '5min';

-- Una sola foto de la base para todas las consultas.
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;

\echo
\echo '=== 0. Contexto ============================================'
SELECT version() AS postgres;

SELECT current_user AS usuario,
       (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS es_superusuario,
       has_database_privilege(current_database(), 'CREATE') AS puede_crear_en_la_base,
       (SELECT default_version FROM pg_available_extensions WHERE name = 'btree_gist') AS btree_gist_disponible,
       (SELECT extversion FROM pg_extension WHERE extname = 'btree_gist') AS btree_gist_instalada;

SELECT name AS ultimas_migraciones_core
FROM django_migrations WHERE app = 'core' ORDER BY id DESC LIMIT 3;

SELECT (SELECT count(*) FROM core_group) AS grupos,
       (SELECT count(*) FROM core_vehicle) AS vehiculos,
       (SELECT count(*) FROM core_trip) AS viajes,
       (SELECT count(*) FROM core_fuelload) AS cargas,
       (SELECT count(*) FROM core_settlement) AS liquidaciones,
       (SELECT count(*) FROM core_settlementdetail) AS partes,
       (SELECT count(*) FROM core_settlementdetail WHERE paid AND paid_at IS NOT NULL) AS partes_marcadas_pagadas;

\echo
\echo '=== 1. Liquidaciones superpuestas del mismo vehículo [M-06, M-07] ==='
\echo '    (los km en común se cobraron dos veces)'
SELECT a.vehicle_id, v.name AS vehiculo,
       a.id AS liq_a, a.period_start_km AS desde_a, a.period_end_km AS hasta_a,
       b.id AS liq_b, b.period_start_km AS desde_b, b.period_end_km AS hasta_b,
       LEAST(a.period_end_km, b.period_end_km)
         - GREATEST(a.period_start_km, b.period_start_km) AS km_en_comun
FROM core_settlement a
JOIN core_settlement b
  ON b.vehicle_id = a.vehicle_id AND b.id > a.id
 AND a.period_start_km < b.period_end_km AND b.period_start_km < a.period_end_km
JOIN core_vehicle v ON v.id = a.vehicle_id
ORDER BY a.vehicle_id, a.id, b.id;

\echo
\echo '=== 2. Huecos entre liquidaciones (km que nunca se liquidaron) [M-06] ==='
WITH s AS (
  SELECT id, vehicle_id, period_start_km, period_end_km,
         MAX(period_end_km) OVER (
           PARTITION BY vehicle_id ORDER BY period_start_km, id
           ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
         ) AS fin_previo
  FROM core_settlement
)
SELECT s.vehicle_id, v.name AS vehiculo, s.fin_previo AS liquidado_hasta,
       s.id AS liq, s.period_start_km AS arranca_en,
       s.period_start_km - s.fin_previo AS km_sin_liquidar
FROM s JOIN core_vehicle v ON v.id = s.vehicle_id
WHERE s.fin_previo IS NOT NULL AND s.period_start_km > s.fin_previo
ORDER BY s.vehicle_id, s.period_start_km;

\echo
\echo '=== 3. Vehículos cuyo km actual no coincide con el fin de su última liquidación [M-06] ==='
\echo '    (la próxima carga arrancaría desde un km equivocado)'
SELECT v.id AS vehicle_id, v.name AS vehiculo, v.current_km AS km_actual,
       s.id AS ultima_liq, s.period_end_km AS fin_ultima_liq,
       v.current_km - s.period_end_km AS diferencia
FROM core_vehicle v
JOIN LATERAL (
  SELECT id, period_end_km FROM core_settlement
  WHERE vehicle_id = v.id ORDER BY fuel_load_id DESC LIMIT 1
) s ON true
WHERE v.current_km <> s.period_end_km
ORDER BY v.id;

\echo
\echo '=== 4. Viajes superpuestos del mismo vehículo [M-07] ==='
SELECT a.vehicle_id, v.name AS vehiculo,
       a.id AS viaje_a, ua.name AS quien_a, a.start_km AS desde_a, a.end_km AS hasta_a,
       b.id AS viaje_b, ub.name AS quien_b, b.start_km AS desde_b, b.end_km AS hasta_b,
       LEAST(a.end_km, b.end_km) - GREATEST(a.start_km, b.start_km) AS km_en_comun
FROM core_trip a
JOIN core_trip b
  ON b.vehicle_id = a.vehicle_id AND b.id > a.id
 AND a.start_km < b.end_km AND b.start_km < a.end_km
JOIN core_vehicle v ON v.id = a.vehicle_id
JOIN accounts_user ua ON ua.id = a.user_id
JOIN accounts_user ub ON ub.id = b.user_id
ORDER BY a.vehicle_id, a.id, b.id;

\echo
\echo '=== 5. Liquidaciones cuyas partes no suman el total [M-05, M-08, M-09] ==='
\echo '    tipo "redondeo": diferencia de hasta $0,05 (M-08). "faltan o sobran partes": el resto.'
WITH d AS (
  SELECT settlement_id, SUM(amount_owed) AS suma, SUM(percentage) AS suma_pct, COUNT(*) AS partes
  FROM core_settlementdetail GROUP BY settlement_id
)
SELECT s.id AS liq, s.vehicle_id, v.name AS vehiculo, f.load_date AS fecha_carga,
       s.period_start_km AS desde, s.period_end_km AS hasta,
       s.total_amount AS total, COALESCE(d.suma, 0) AS suma_partes,
       s.total_amount - COALESCE(d.suma, 0) AS diferencia,
       COALESCE(d.suma_pct, 0) AS suma_porcentajes, COALESCE(d.partes, 0) AS partes,
       CASE WHEN ABS(s.total_amount - COALESCE(d.suma, 0)) <= 0.05 THEN 'redondeo'
            ELSE 'faltan o sobran partes' END AS tipo
FROM core_settlement s
JOIN core_vehicle v ON v.id = s.vehicle_id
JOIN core_fuelload f ON f.id = s.fuel_load_id
LEFT JOIN d ON d.settlement_id = s.id
WHERE COALESCE(d.suma, 0) <> s.total_amount
ORDER BY ABS(s.total_amount - COALESCE(d.suma, 0)) DESC, s.id;

\echo
\echo '--- 5b. Conteo por tipo'
WITH d AS (
  SELECT settlement_id, SUM(amount_owed) AS suma FROM core_settlementdetail GROUP BY settlement_id
)
SELECT CASE WHEN ABS(s.total_amount - COALESCE(d.suma, 0)) <= 0.05 THEN 'redondeo'
            ELSE 'faltan o sobran partes' END AS tipo,
       COUNT(*) AS liquidaciones,
       SUM(s.total_amount - COALESCE(d.suma, 0)) AS plata_sin_asignar
FROM core_settlement s LEFT JOIN d ON d.settlement_id = s.id
WHERE COALESCE(d.suma, 0) <> s.total_amount
GROUP BY 1 ORDER BY 1;

\echo
\echo '=== 6. Montos, litros y rangos inválidos [M-11] ==='
SELECT 'carga con monto <= 0' AS problema, f.id, f.vehicle_id,
       'monto ' || f.amount || ', litros ' || COALESCE(f.liters::text, '-') AS detalle
FROM core_fuelload f WHERE f.amount <= 0
UNION ALL
SELECT 'carga con litros <= 0', f.id, f.vehicle_id,
       'monto ' || f.amount || ', litros ' || f.liters
FROM core_fuelload f WHERE f.liters IS NOT NULL AND f.liters <= 0
UNION ALL
SELECT 'liquidación con total <= 0', s.id, s.vehicle_id, 'total ' || s.total_amount
FROM core_settlement s WHERE s.total_amount <= 0
UNION ALL
SELECT 'liquidación con total distinto al monto de su carga', s.id, s.vehicle_id,
       'total ' || s.total_amount || ' vs carga ' || f.amount
FROM core_settlement s JOIN core_fuelload f ON f.id = s.fuel_load_id
WHERE s.total_amount <> f.amount
UNION ALL
SELECT 'liquidación que no termina en el odómetro de su carga', s.id, s.vehicle_id,
       'hasta ' || s.period_end_km || ' vs odómetro ' || f.odometer_km
FROM core_settlement s JOIN core_fuelload f ON f.id = s.fuel_load_id
WHERE s.period_end_km <> f.odometer_km
UNION ALL
SELECT 'liquidación con período vacío o invertido', s.id, s.vehicle_id,
       s.period_start_km || ' -> ' || s.period_end_km
FROM core_settlement s WHERE s.period_end_km <= s.period_start_km
UNION ALL
SELECT 'parte con monto negativo', d.settlement_id, s.vehicle_id,
       'usuario ' || d.user_id || ', monto ' || d.amount_owed
FROM core_settlementdetail d JOIN core_settlement s ON s.id = d.settlement_id
WHERE d.amount_owed < 0
UNION ALL
SELECT 'parte con porcentaje fuera de 0..100', d.settlement_id, s.vehicle_id,
       'usuario ' || d.user_id || ', ' || d.percentage || ' %'
FROM core_settlementdetail d JOIN core_settlement s ON s.id = d.settlement_id
WHERE d.percentage < 0 OR d.percentage > 100
UNION ALL
SELECT 'viaje con km inconsistentes', t.id, t.vehicle_id,
       t.start_km || ' -> ' || t.end_km || ', km_traveled ' || t.km_traveled
FROM core_trip t WHERE t.end_km <= t.start_km OR t.km_traveled <> t.end_km - t.start_km
ORDER BY 1, 2;

\echo
\echo '=== 7. Viajes cuyos km se cobraron más de una vez [M-06, M-07] ==='
SELECT t.id AS viaje, t.vehicle_id, u.name AS quien, t.start_km AS desde, t.end_km AS hasta,
       t.end_km - t.start_km AS km_del_viaje,
       SUM(LEAST(t.end_km, s.period_end_km) - GREATEST(t.start_km, s.period_start_km)) AS km_liquidados,
       COUNT(*) AS liquidaciones, string_agg(s.id::text, ', ' ORDER BY s.id) AS ids_liq
FROM core_trip t
JOIN core_settlement s
  ON s.vehicle_id = t.vehicle_id
 AND s.period_start_km < t.end_km AND s.period_end_km > t.start_km
JOIN accounts_user u ON u.id = t.user_id
GROUP BY t.id, t.vehicle_id, u.name, t.start_km, t.end_km
HAVING SUM(LEAST(t.end_km, s.period_end_km) - GREATEST(t.start_km, s.period_start_km))
       > t.end_km - t.start_km
ORDER BY t.vehicle_id, t.start_km;

\echo
\echo '=== 8. Partes faltantes o desactualizadas [M-05, M-07] ==='
\echo '--- 8a. Km por persona según los viajes vs. lo guardado en la liquidación'
\echo '        "manejó y no tiene parte": alguien manejó en el período y nadie le cobra esos km'
WITH calc AS (
  SELECT s.id AS liq, t.user_id,
         SUM(LEAST(t.end_km, s.period_end_km) - GREATEST(t.start_km, s.period_start_km)) AS km
  FROM core_settlement s
  JOIN core_trip t
    ON t.vehicle_id = s.vehicle_id
   AND t.start_km < s.period_end_km AND t.end_km > s.period_start_km
  GROUP BY s.id, t.user_id
),
guardado AS (
  SELECT settlement_id AS liq, user_id, registered_km AS km FROM core_settlementdetail
)
SELECT COALESCE(c.liq, g.liq) AS liq, s.vehicle_id,
       COALESCE(c.user_id, g.user_id) AS user_id, u.name AS quien,
       c.km AS km_segun_viajes, g.km AS km_en_la_liquidacion,
       CASE WHEN g.liq IS NULL THEN 'manejó y no tiene parte'
            WHEN c.liq IS NULL THEN 'tiene km sin viajes que los respalden'
            ELSE 'km distintos (recálculo pendiente o fallido)' END AS problema,
       CASE WHEN g.liq IS NULL AND s.period_end_km > s.period_start_km
            THEN ROUND(c.km * s.total_amount / (s.period_end_km - s.period_start_km), 2) END
         AS plata_que_nadie_cobra_aprox
FROM calc c
FULL JOIN guardado g ON g.liq = c.liq AND g.user_id = c.user_id
JOIN core_settlement s ON s.id = COALESCE(c.liq, g.liq)
JOIN accounts_user u ON u.id = COALESCE(c.user_id, g.user_id)
WHERE COALESCE(c.km, 0) <> COALESCE(g.km, 0)
ORDER BY 1, 3;

\echo
\echo '--- 8b. Liquidaciones sin ninguna parte'
SELECT s.id AS liq, s.vehicle_id, s.period_start_km AS desde, s.period_end_km AS hasta,
       s.total_amount AS total
FROM core_settlement s
WHERE NOT EXISTS (SELECT 1 FROM core_settlementdetail d WHERE d.settlement_id = s.id)
ORDER BY s.id;

\echo
\echo '--- 8c. Km del período que no paga nadie (registrados en partes + sin asignar < km del período)'
SELECT s.id AS liq, s.vehicle_id, s.period_end_km - s.period_start_km AS km_periodo,
       COALESCE(SUM(d.registered_km), 0) AS km_registrados_en_partes,
       s.unassigned_km AS km_sin_asignar,
       (s.period_end_km - s.period_start_km) - COALESCE(SUM(d.registered_km), 0) - s.unassigned_km
         AS km_que_no_paga_nadie
FROM core_settlement s
LEFT JOIN core_settlementdetail d ON d.settlement_id = s.id
GROUP BY s.id
HAVING (s.period_end_km - s.period_start_km) - COALESCE(SUM(d.registered_km), 0) - s.unassigned_km <> 0
ORDER BY s.id;

\echo
\echo '--- 8d. Km sin asignar que no se repartió entre nadie (más de 0,05 km de diferencia) [M-05, M-09]'
SELECT s.id AS liq, s.vehicle_id, s.unassigned_km AS km_sin_asignar,
       COALESCE(SUM(d.unassigned_km_share), 0) AS km_repartidos,
       s.unassigned_km - COALESCE(SUM(d.unassigned_km_share), 0) AS km_sin_repartir
FROM core_settlement s
LEFT JOIN core_settlementdetail d ON d.settlement_id = s.id
GROUP BY s.id
HAVING ABS(s.unassigned_km - COALESCE(SUM(d.unassigned_km_share), 0)) > 0.05
ORDER BY s.id;

\echo
\echo '--- 8e. Partes duplicadas (misma persona dos veces en una liquidación)'
SELECT settlement_id AS liq, user_id, COUNT(*) AS veces
FROM core_settlementdetail
GROUP BY settlement_id, user_id HAVING COUNT(*) > 1
ORDER BY 1, 2;

\echo
\echo '--- 8f. Gente que entró al grupo después de la carga y absorbió km sin asignar de ese período [M-05]'
SELECT d.settlement_id AS liq, s.created_at::date AS liquidada_el, u.name AS quien,
       m.joined_at::date AS entro_el, d.unassigned_km_share AS km_absorbidos, d.amount_owed AS monto
FROM core_settlementdetail d
JOIN core_settlement s ON s.id = d.settlement_id
JOIN core_vehicle v ON v.id = s.vehicle_id
JOIN core_groupmembership m ON m.group_id = v.group_id AND m.user_id = d.user_id
JOIN accounts_user u ON u.id = d.user_id
WHERE m.joined_at > s.created_at AND d.unassigned_km_share > 0
ORDER BY 1, 3;

\echo
\echo '--- 8g. (Aproximado) Integrantes activos al liquidarse que hoy no tienen parte [M-05]'
\echo '        Aproximado: si alguien salió y volvió a entrar, su fecha de baja se borró.'
SELECT s.id AS liq, s.created_at::date AS liquidada_el, u.name AS quien,
       m.is_active AS activo_hoy, m.joined_at::date AS entro_el, m.removed_at::date AS salio_el
FROM core_settlement s
JOIN core_vehicle v ON v.id = s.vehicle_id
JOIN core_groupmembership m ON m.group_id = v.group_id
JOIN accounts_user u ON u.id = m.user_id
WHERE m.joined_at <= s.created_at
  AND (m.removed_at IS NULL OR m.removed_at > s.created_at)
  AND NOT EXISTS (
    SELECT 1 FROM core_settlementdetail d
    WHERE d.settlement_id = s.id AND d.user_id = m.user_id
  )
ORDER BY 1, 3;

\echo
\echo '=== 9. Liquidaciones con total > 0 donde nadie debe nada [M-09] ==='
SELECT s.id AS liq, s.vehicle_id, v.name AS vehiculo,
       v.split_unassigned_km_all_members AS reparte_entre_todos_hoy,
       s.total_amount AS total, s.unassigned_km AS km_sin_asignar
FROM core_settlement s
JOIN core_vehicle v ON v.id = s.vehicle_id
WHERE s.total_amount > 0
  AND NOT EXISTS (
    SELECT 1 FROM core_settlementdetail d
    WHERE d.settlement_id = s.id AND d.amount_owed <> 0
  )
ORDER BY s.id;

\echo
\echo '=== 10. (Posible) Pagos marcados antes de un cambio en los viajes del período [M-10] ==='
\echo '        El monto pudo cambiar después de marcar el pago. Revisar a mano.'
SELECT d.settlement_id AS liq, u.name AS quien, d.amount_owed AS monto_hoy,
       d.paid_at AS marcado_pagado, MAX(t.updated_at) AS ultimo_cambio_en_viajes
FROM core_settlementdetail d
JOIN core_settlement s ON s.id = d.settlement_id
JOIN core_trip t
  ON t.vehicle_id = s.vehicle_id
 AND t.start_km < s.period_end_km AND t.end_km > s.period_start_km
JOIN accounts_user u ON u.id = d.user_id
WHERE d.paid AND d.paid_at IS NOT NULL
GROUP BY d.id, d.settlement_id, u.name, d.amount_owed, d.paid_at
HAVING MAX(t.updated_at) > d.paid_at
ORDER BY 1, 2;

\echo
\echo '=== 11. Cargas sin liquidación (alta a medias) [M-07] ==='
SELECT f.id AS carga, f.vehicle_id, f.load_date AS fecha, f.odometer_km AS odometro, f.amount AS monto
FROM core_fuelload f
WHERE NOT EXISTS (SELECT 1 FROM core_settlement s WHERE s.fuel_load_id = f.id)
ORDER BY f.id;

\echo
\echo '=== 12. Grupos sin exactamente un owner activo [W-04, M-13] ==='
SELECT g.id AS grupo, g.name AS nombre,
       COUNT(m.id) FILTER (WHERE m.is_active) AS integrantes_activos,
       COUNT(m.id) FILTER (WHERE m.is_active AND m.role = 'owner') AS owners_activos,
       EXISTS (
         SELECT 1 FROM core_vehicle v
         WHERE v.group_id = g.id
           AND (EXISTS (SELECT 1 FROM core_trip t WHERE t.vehicle_id = v.id)
                OR EXISTS (SELECT 1 FROM core_fuelload f WHERE f.vehicle_id = v.id))
       ) AS tiene_historial
FROM core_group g
LEFT JOIN core_groupmembership m ON m.group_id = g.id
GROUP BY g.id, g.name
HAVING COUNT(m.id) FILTER (WHERE m.is_active AND m.role = 'owner') <> 1
ORDER BY g.id;

ROLLBACK;

\echo
\echo '=== Fin. No se modificó nada (transacción de solo lectura + ROLLBACK). ==='
