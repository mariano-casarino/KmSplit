from decimal import ROUND_HALF_UP, Decimal

from django.core.cache import cache
from django.db import transaction

from .models import (
    FuelLoad,
    Group,
    GroupMembership,
    Notification,
    Settlement,
    SettlementDetail,
    Trip,
    Vehicle,
)

DASHBOARD_CACHE_TTL = 300

# Diferencia entre lo pagado y lo que corresponde que no devuelve un pago a
# "sin pagar" (D5): con el reparto al centavo, el primer recálculo de un período
# viejo puede mover algunos centavos, y no tiene sentido reclamarlos.
PAID_TOLERANCE = Decimal("0.05")


def dashboard_cache_key(vehicle_id):
    return f"dashboard:vehicle:{vehicle_id}"


def lock_vehicles(*vehicle_ids):
    """Bloquea las filas de esos vehículos hasta el final de la transacción
    (M-07): las escrituras de un mismo vehículo pasan de a una, desde la
    validación hasta el recálculo. Se bloquean en orden de id para que dos
    requests nunca se esperen mutuamente. Tiene que llamarse dentro de un
    transaction.atomic()."""
    ids = sorted({vehicle_id for vehicle_id in vehicle_ids if vehicle_id is not None})
    if ids:
        list(Vehicle.objects.select_for_update().filter(pk__in=ids).order_by("pk").only("pk"))


def lock_group(group_id, **conditions):
    """Bloquea los vehículos del grupo y después la fila del grupo, y
    devuelve el grupo releído, o None si ya no existe o no cumple
    `conditions`. Los vehículos van primero, como en toda escritura (M-07); la
    fila del grupo hace que unirse, salir y cambiar integrantes o el código
    pasen de a uno aunque el grupo no tenga vehículos. Tiene que llamarse
    dentro de un transaction.atomic()."""
    lock_vehicles(*Vehicle.objects.filter(group_id=group_id).values_list("pk", flat=True))
    return Group.objects.select_for_update().filter(pk=group_id, **conditions).first()


def invalidate_vehicle_dashboard(vehicle_id):
    """Invalida la cache del payload del dashboard cuando cambian sus datos
    (viajes, cargas, liquidaciones o miembros del grupo).

    Se borra después del commit (M-07): si la escritura se deshace, la cache
    sigue valiendo, y no se sale a Redis con el vehículo bloqueado."""
    key = dashboard_cache_key(vehicle_id)
    transaction.on_commit(lambda: cache.delete(key), robust=True)


def notify_members(actor, vehicle, kind, message, link="", record_id=None):
    """Crea una Notification para todos los integrantes ACTIVOS del grupo del
    vehículo, salvo el actor. No se notifica al propio autor (ya vio la
    acción) ni a miembros dados de baja. No hace nada si el actor es el único
    integrante.

    `record_id` guarda el id del viaje/carga que originó el aviso para que el
    frontend pueda abrir ese registro puntual y resaltarlo.

    Los avisos se crean después del commit (M-07): si la escritura se deshace
    no se avisa nada, y si falla el aviso el registro igual queda guardado.
    """
    transaction.on_commit(
        lambda: _create_notifications(actor, vehicle, kind, message, link, record_id),
        robust=True,
    )


def _create_notifications(actor, vehicle, kind, message, link, record_id):
    members = (
        GroupMembership.objects.filter(group_id=vehicle.group_id, is_active=True)
        .exclude(user=actor)
        .select_related("user")
    )
    notifications = [
        Notification(
            recipient=m.user,
            actor=actor,
            vehicle=vehicle,
            kind=kind,
            message=message,
            link=link,
            record_id=record_id,
        )
        for m in members
    ]
    if notifications:
        Notification.objects.bulk_create(notifications)


def largest_remainder(weights, denominator, units, tiebreak):
    """Reparte `units` (centavos, centésimos de punto o de km) en proporción a
    weights[k] / denominator, con números enteros y sin errores de redondeo.

    Cada uno recibe su parte redondeada hacia abajo, y lo que falta para llegar
    al total va de a una unidad a los restos más grandes. Si empatan, decide
    `tiebreak(k)`: el menor primero. Si los pesos suman `denominator`, el
    resultado suma exactamente `units`."""
    floors = {k: w * units // denominator for k, w in weights.items()}
    remainders = {k: w * units % denominator for k, w in weights.items()}
    exact_total = sum(weights.values()) * units
    target = (2 * exact_total + denominator) // (2 * denominator)  # redondeo half up
    missing = target - sum(floors.values())
    ranking = sorted(weights, key=lambda k: (-remainders[k], tiebreak(k)))
    for k in ranking[:missing]:
        floors[k] += 1
    return floors


def _hundredths(units):
    return Decimal(units).scaleb(-2)


def find_settlement_for_trip(trip):
    """
    Devuelve el Settlement existente cuyo rango de km contiene por completo a
    este viaje, o None si el viaje todavía cae en el período abierto (sin
    liquidar) o no encaja en ningún período conocido.
    """
    return Settlement.objects.filter(
        vehicle=trip.vehicle,
        period_start_km__lte=trip.start_km,
        period_end_km__gte=trip.end_km,
    ).first()


def split_all_members(settlement):
    """Regla de reparto de los km sin registrar de esta liquidación: la que
    tenía el auto al crearla. Las anteriores a que se guardara no la tienen y
    usan la del auto, porque no hay forma de saber cuál regía."""
    if settlement.split_all_members is not None:
        return settlement.split_all_members
    return settlement.vehicle.split_unassigned_km_all_members


def paid_reference(detail):
    """Cuánto pagó esta persona, o None si no pagó. Los pagos marcados antes de
    que se guardara el monto no lo tienen: se toma lo que debía en ese momento."""
    if detail.paid_amount is not None:
        return detail.paid_amount
    if detail.paid:
        return detail.amount_owed
    return None


def used_equal_split(settlement, details):
    """True si los km sin registrar se repartieron en partes iguales porque la
    regla es "solo entre quienes manejaron" y no manejó ningún integrante. El
    front lo aclara con una nota en la liquidación.

    Si nadie recibió km sin registrar, la liquidación es anterior a este
    cambio y todavía no se recalculó: ahí no corresponde la nota."""
    if settlement.unassigned_km == 0:
        return False
    if not any(d.unassigned_km_share > 0 for d in details):
        return False
    members = [d for d in details if d.was_active_member]
    if not members:
        return True
    if split_all_members(settlement):
        return False
    return not any(d.registered_km > 0 for d in members)


@transaction.atomic
def recalculate_settlement(settlement):
    """
    Recalcula desde cero el reparto de un settlement: vuelve a sumar los km de
    cada integrante, recalcula km_sin_asignar, y regenera los SettlementDetail.
    Se usa tanto al crear un settlement nuevo como al editar/agregar un viaje
    que cae dentro de un período ya liquidado.

    Los participantes quedan fijos al crear la liquidación: los integrantes
    activos en ese momento. Que alguien entre o salga del grupo después no
    cambia los períodos viejos. Quien maneja en el rango sin haber sido
    integrante al momento de la carga (se había ido o entró después) paga solo
    sus km y no entra en el reparto de los km sin registrar.

    Cada viaje se **prorratea** contra el rango del período: si un viaje cruza
    el límite de una liquidación (p. ej. viaje 200→400 km con cargas en 300 y
    400), aporta solo la parte que cae dentro de ESTE settlement (200→300 para
    la primera, 300→400 para la segunda). Así una carga siempre captura la parte
    del viaje que le corresponde, sin depender de a qué settlement apunta el FK.

    Corre en una transacción: si algo falla después de borrar las partes
    viejas, quedan las de antes (M-07).
    """
    vehicle = settlement.vehicle
    period_start = settlement.period_start_km
    period_end = settlement.period_end_km
    period_total_km = period_end - period_start

    # Viajes del vehículo que SOLAPAN el período (independiente del FK
    # settlement), con el km recortado al rango de esta liquidación.
    overlapping_trips = Trip.objects.filter(
        vehicle=vehicle,
        start_km__lt=period_end,
        end_km__gt=period_start,
    )

    registered_by_user = {}
    registered_km_total = 0
    for trip in overlapping_trips:
        clip_start = max(trip.start_km, period_start)
        clip_end = min(trip.end_km, period_end)
        clipped = clip_end - clip_start
        if clipped <= 0:
            continue
        registered_by_user[trip.user_id] = registered_by_user.get(trip.user_id, 0) + clipped
        registered_km_total += clipped

    # clamp a 0: si hay viajes superpuestos que suman más que el período real,
    # no dejamos que unassigned_km quede negativo. La prevención de solapamiento
    # se hace en TripSerializer.validate; esto es solo una red de seguridad.
    unassigned_km = max(period_total_km - registered_km_total, 0)

    settlement.unassigned_km = unassigned_km
    settlement.save(update_fields=["unassigned_km"])

    previous_details = list(settlement.details.all())
    if previous_details:
        members = {d.user_id for d in previous_details if d.was_active_member}
    else:
        # liquidación recién creada: los integrantes activos al momento de la carga
        members = set(
            GroupMembership.objects.filter(
                group=vehicle.group, is_active=True
            ).values_list("user_id", flat=True)
        )
    # Quien pagó y dejó de participar (se borró el único viaje de alguien que no
    # era integrante) conserva su fila en $0: así se ve que hay que devolverle.
    previous_by_user = {d.user_id: d for d in previous_details}
    paid_before = {
        user_id for user_id, d in previous_by_user.items()
        if (paid_reference(d) or 0) > 0
    }
    participants = members | set(registered_by_user) | paid_before

    if split_all_members(settlement):
        split_user_ids = set(members)
    else:
        # solo entre quienes manejaron en este período y eran integrantes
        split_user_ids = members & set(registered_by_user)
    if not split_user_ids:
        # No manejó ningún integrante: los km sin registrar van en partes
        # iguales entre los integrantes, y si no hay ninguno, entre todos los
        # que participan. Así nunca quedan sin pagar.
        split_user_ids = set(members) or set(registered_by_user)

    # Reparto al centavo (resto mayor). Los km de cada uno se multiplican por la
    # cantidad n de los que reparten los sin registrar, así todo queda en
    # enteros: la persona k pesa registered_k * n, más U si entra en el reparto,
    # sobre n * T km en total. Los empates van primero al que cargó y después
    # por id de usuario.
    loader_id = settlement.fuel_load.loaded_by_id
    share_count = len(split_user_ids) or 1  # evita división por cero
    total_km = max(period_total_km, registered_km_total, 1)
    weights = {
        user_id: registered_by_user.get(user_id, 0) * share_count
        + (unassigned_km if user_id in split_user_ids else 0)
        for user_id in participants
    }

    def tiebreak(user_id):
        return (user_id != loader_id, user_id)

    total_cents = int((settlement.total_amount * 100).to_integral_value(ROUND_HALF_UP))
    cents = largest_remainder(weights, share_count * total_km, total_cents, tiebreak)
    percent_hundredths = largest_remainder(weights, share_count * total_km, 10_000, tiebreak)
    share_hundredths = largest_remainder(
        {user_id: int(user_id in split_user_ids) for user_id in participants},
        share_count, 100 * unassigned_km, tiebreak,
    )

    settlement.details.all().delete()

    details = []
    for user_id in sorted(participants):
        registered_km = registered_by_user.get(user_id, 0)
        share = _hundredths(share_hundredths[user_id])
        amount_owed = _hundredths(cents[user_id])

        # Quien registró la carga queda siempre pagado. El resto sigue pagado
        # solo si lo que pagó está a $0,05 o menos de lo que le toca ahora: se
        # compara siempre contra lo pagado, para que los centavos no se acumulen.
        prev = previous_by_user.get(user_id)
        reference = paid_reference(prev) if prev else None
        undo = (None, None, None)  # lo que restaura destildar
        if user_id == loader_id:
            paid, paid_at, paid_by_id, paid_amount = True, None, None, None
        elif reference is None:
            paid, paid_at, paid_by_id, paid_amount = False, None, None, None
        else:
            paid = abs(amount_owed - reference) <= PAID_TOLERANCE
            paid_at, paid_by_id, paid_amount = prev.paid_at, prev.paid_by_id, reference
            undo = (prev.prev_paid_amount, prev.prev_paid_at, prev.prev_paid_by_id)

        details.append(
            SettlementDetail(
                settlement=settlement,
                user_id=user_id,
                was_active_member=user_id in members,
                registered_km=registered_km,
                unassigned_km_share=share,
                km_driven=registered_km + share,
                percentage=_hundredths(percent_hundredths[user_id]),
                amount_owed=amount_owed,
                paid=paid,
                paid_amount=paid_amount,
                paid_at=paid_at,
                paid_by_id=paid_by_id,
                prev_paid_amount=undo[0],
                prev_paid_at=undo[1],
                prev_paid_by_id=undo[2],
            )
        )

    SettlementDetail.objects.bulk_create(details)
    return settlement


def is_last_fuel_load(fuel_load: FuelLoad) -> bool:
    """True si esta carga es la más reciente del vehículo (no hay otra posterior)."""
    latest = FuelLoad.objects.filter(vehicle=fuel_load.vehicle).order_by("-id").first()
    return latest is not None and latest.id == fuel_load.id


def sync_settlement_for_fuel_load(fuel_load: FuelLoad):
    """Re-sincroniza la liquidación de una carga después de editarla.

    Solo tiene sentido para la carga MÁS RECIENTE (no hay posteriores que
    dependan de su checkpoint). Actualiza el rango y el monto del período y
    avanza el checkpoint del vehículo al nuevo odómetro."""
    settlement = Settlement.objects.filter(fuel_load=fuel_load).first()
    if settlement is None:
        return None

    vehicle = fuel_load.vehicle
    settlement.period_end_km = fuel_load.odometer_km
    settlement.total_amount = fuel_load.amount
    settlement.save(update_fields=["period_end_km", "total_amount"])

    vehicle.current_km = fuel_load.odometer_km
    vehicle.save(update_fields=["current_km"])

    recalculate_settlement(settlement)
    return settlement


def delete_settlement_for_fuel_load(fuel_load: FuelLoad):
    """Elimina la liquidación de una carga y revierte el checkpoint del vehículo.

    Solo tiene sentido para la carga MÁS RECIENTE: los viajes que apuntaban a
    esta liquidación vuelven a quedar "sueltos" y el km del vehículo retrocede
    al inicio de este período (al checkpoint previo a esta carga)."""
    settlement = (
        Settlement.objects.filter(fuel_load=fuel_load).select_related("vehicle").first()
    )
    if settlement is None:
        return

    Trip.objects.filter(settlement=settlement).update(settlement=None)

    vehicle = settlement.vehicle
    vehicle.current_km = settlement.period_start_km
    vehicle.save(update_fields=["current_km"])

    settlement.delete()


def create_settlement_for_fuel_load(fuel_load: FuelLoad) -> Settlement:
    """
    Se dispara al registrar una carga de combustible nueva. Cierra el período
    desde el último checkpoint conocido (vehicle.current_km) hasta el km de
    esta carga, y arma la liquidación completa.
    """
    vehicle = fuel_load.vehicle
    period_start_km = vehicle.current_km
    period_end_km = fuel_load.odometer_km

    settlement = Settlement.objects.create(
        vehicle=vehicle,
        fuel_load=fuel_load,
        period_start_km=period_start_km,
        period_end_km=period_end_km,
        total_amount=fuel_load.amount,
        unassigned_km=0,  # se recalcula abajo, placeholder inicial
        split_all_members=vehicle.split_unassigned_km_all_members,
    )

    # el checkpoint del vehículo avanza al km de esta carga, listo para el
    # próximo período
    vehicle.current_km = period_end_km
    vehicle.save(update_fields=["current_km"])

    recalculate_settlement(settlement)
    return settlement


def assign_and_recalculate_trip(trip: Trip, previous_range=None) -> Trip:
    """
    Se llama después de crear o editar un Trip. Si el viaje encaja dentro de
    un settlement ya existente, lo asigna y dispara el recálculo de ese
    settlement (y del anterior, si el viaje se "mudó" de período al editarlo).

    IMPORTANTE: el recálculo NO depende del FK `settlement`, porque ese FK solo
    apunta al período que CONTIENE al viaje por completo. Si el viaje cruza un
    límite (arranca dentro de una liquidación y termina en la siguiente) o los
    períodos ya estaban cerrados cuando se cargó el viaje (FK = None aunque el
    rango caiga dentro de un período liquidado), el settlement igual puede
    SOLAPAR su rango y debe recalcularse (recalculate_settlement prorratea por
    solapamiento/clip). Por eso se recalculan TODOS los settlements del vehículo
    que solapan el rango del viaje, más el que apuntaba el FK antes de editar.

    Al editar, `previous_range` es el (inicio, fin) de antes: los períodos que
    tocaba también se recalculan. El FK no alcanza, porque un viaje cargado
    antes de la carga que cerró su período, o que cruza un límite, no apunta a
    ninguno: sin esto, el período que dejaba seguía cobrando esos km.
    """
    old_settlement = trip.settlement
    new_settlement = find_settlement_for_trip(trip)

    if old_settlement != new_settlement:
        trip.settlement = new_settlement
        trip.save(update_fields=["settlement"])

    # períodos afectados: el anterior FK + todos los que solapan el rango del
    # viaje ahora mismo (incluye al nuevo FK). recalculate_settlement trata el
    # HashSet, así que cada settlement se recalcula exactamente una vez.
    affected = set()
    if old_settlement:
        affected.add(old_settlement.id)
    if new_settlement:
        affected.add(new_settlement.id)

    ranges = [(trip.start_km, trip.end_km)]
    if previous_range is not None:
        ranges.append(previous_range)
    for start_km, end_km in ranges:
        affected.update(
            s.id
            for s in Settlement.objects.filter(
                vehicle=trip.vehicle,
                period_start_km__lt=end_km,
                period_end_km__gt=start_km,
            )
        )

    for settlement_id in affected:
        recalculate_settlement(Settlement.objects.get(pk=settlement_id))

    return trip


def delete_trip_and_recalculate(trip: Trip) -> None:
    """Elimina un viaje y recalcula las liquidaciones que lo incluían.

    Es el atajo para deshacer una carga equivocada. Los períodos afectados se
    calculan ANTES de borrar (todos los que solapan el rango del viaje, más el
    que apuntaba su FK): al recalcular, los km de este viaje vuelven a contar
    como "sin asignar" del período, igual que si nunca se hubiera registrado.
    La sincronización con Sheets de la baja la hace la señal post_delete.
    """
    affected = set()
    if trip.settlement_id:
        affected.add(trip.settlement_id)
    affected.update(
        s.id
        for s in Settlement.objects.filter(
            vehicle=trip.vehicle,
            period_start_km__lt=trip.end_km,
            period_end_km__gt=trip.start_km,
        )
    )

    vehicle_id = trip.vehicle_id
    trip.delete()

    for settlement_id in affected:
        recalculate_settlement(Settlement.objects.get(pk=settlement_id))

    invalidate_vehicle_dashboard(vehicle_id)
