"""M-07: requests concurrentes contra Postgres.

Cada request corre en su propio hilo, con su propia conexión a la base, y los
tests son transaccionales (commits de verdad), así que los bloqueos se
comportan como en producción. Para que el cruce sea siempre el mismo se
agrega una pausa en el medio de la primera request: sin bloqueo por vehículo,
la segunda se mete en el medio.
"""
import threading
import time
from decimal import Decimal

import pytest
from django.db import connections
from rest_framework.test import APIClient

from core import services, views
from core.models import (
    FuelLoad, Group, GroupMembership, Settlement, SettlementDetail, Trip, Vehicle,
)
from core.serializers import FuelLoadSerializer, TripSerializer, VehicleSerializer

pytestmark = pytest.mark.django_db(transaction=True)

PAUSE = 0.6  # pausa dentro de la primera request
HEAD_START = 0.2  # ventaja de la primera request sobre la segunda


def client_for(user):
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def run_concurrently(*calls):
    """Corre cada llamada en su hilo; la k-ésima arranca k * HEAD_START
    segundos después. Devuelve las respuestas en el mismo orden."""
    results = [None] * len(calls)
    errors = []
    # La primera request del proceso carga las urls y DRF (unos 0,15 s): sin
    # esto, la primera llamada a veces llegaba al bloqueo después de la segunda.
    APIClient().get("/api/trips/")

    def worker(i, call):
        try:
            time.sleep(i * HEAD_START)
            results[i] = call()
        except Exception as exc:  # noqa: BLE001
            errors.append(exc)
        finally:
            connections.close_all()

    threads = [threading.Thread(target=worker, args=(i, c)) for i, c in enumerate(calls)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(timeout=30)
    assert not errors, errors
    return results


def pause_after(monkeypatch, cls, name, once=True):
    """Pausa después del método `name`: la primera vez (once) o siempre."""
    original = getattr(cls, name)
    state = {"done": False}

    def slow(*args, **kwargs):
        result = original(*args, **kwargs)
        if not (once and state["done"]):
            state["done"] = True
            time.sleep(PAUSE)
        return result

    monkeypatch.setattr(cls, name, slow)


def post_trip(user, vehicle, start_km, end_km):
    return lambda: client_for(user).post("/api/trips/", {
        "vehicle": vehicle.id, "trip_date": "2026-07-01", "start_km": start_km, "end_km": end_km,
    }, format="json")


def post_fuel_load(user, vehicle, odometer_km, amount="10000.00"):
    return lambda: client_for(user).post("/api/fuel-loads/", {
        "vehicle": vehicle.id, "load_date": "2026-07-10", "odometer_km": odometer_km,
        "amount": amount, "liters": "20.00",
    }, format="json")


def assert_consistent(vehicle):
    """Períodos sin superponerse ni huecos, el checkpoint en el último, y cada
    liquidación con una parte por persona que suma exactamente el total."""
    periods = list(
        Settlement.objects.filter(vehicle=vehicle)
        .order_by("period_start_km")
        .values_list("id", "period_start_km", "period_end_km", "total_amount")
    )
    for (_, _, prev_end, _), (_, start, _, _) in zip(periods, periods[1:]):
        assert start == prev_end, periods
    vehicle.refresh_from_db()
    if periods:
        assert vehicle.current_km == periods[-1][2]
    for settlement_id, _, _, total in periods:
        details = list(SettlementDetail.objects.filter(settlement_id=settlement_id))
        users = [d.user_id for d in details]
        assert len(users) == len(set(users)), f"partes repetidas en {settlement_id}"
        assert sum(d.amount_owed for d in details) == total


def test_two_overlapping_trips_at_once(family, vehicle, monkeypatch):
    pause_after(monkeypatch, TripSerializer, "validate")

    first, second = run_concurrently(
        post_trip(family["owner"], vehicle, 1000, 1100),
        post_trip(family["admin"], vehicle, 1050, 1150),
    )

    assert first.status_code == 201, first.data
    assert second.status_code == 400, second.data
    assert "se superponen" in second.data["non_field_errors"][0]
    assert Trip.objects.filter(vehicle=vehicle).count() == 1


def test_two_fuel_loads_at_once(family, vehicle, monkeypatch):
    """Antes: períodos (1000, 1100) y (1000, 1200), superpuestos."""
    pause_after(monkeypatch, FuelLoadSerializer, "validate_odometer_km")

    first, second = run_concurrently(
        post_fuel_load(family["owner"], vehicle, 1100),
        post_fuel_load(family["admin"], vehicle, 1200),
    )

    assert (first.status_code, second.status_code) == (201, 201), (first.data, second.data)
    periods = list(
        Settlement.objects.filter(vehicle=vehicle)
        .order_by("period_start_km")
        .values_list("period_start_km", "period_end_km")
    )
    assert periods == [(1000, 1100), (1100, 1200)]
    assert_consistent(vehicle)


def test_editing_the_vehicle_while_someone_loads_fuel(family, vehicle, monkeypatch):
    """Editar el nombre guardaba el vehículo entero con el km leído al
    empezar: si en el medio entraba una carga, el checkpoint volvía atrás."""
    pause_after(monkeypatch, VehicleSerializer, "validate")
    edit = lambda: client_for(family["owner"]).patch(  # noqa: E731
        f"/api/vehicles/{vehicle.id}/", {"name": "Fiesta Nuevo"}, format="json",
    )

    edited, loaded = run_concurrently(edit, post_fuel_load(family["admin"], vehicle, 1100))

    assert (edited.status_code, loaded.status_code) == (200, 201), (edited.data, loaded.data)
    vehicle.refresh_from_db()
    assert vehicle.name == "Fiesta Nuevo"
    assert vehicle.current_km == 1100
    assert_consistent(vehicle)


def test_marking_paid_while_a_trip_is_edited(family, vehicle, monkeypatch):
    """El recálculo borra y vuelve a crear las partes. Si mark_paid leía la
    parte antes y la guardaba después, la volvía a insertar: Lucía quedaba
    con dos partes y la suma no daba el total."""
    owner, admin = family["owner"], family["admin"]
    vehicle.split_unassigned_km_all_members = False
    vehicle.save()
    owner_trip = Trip.objects.create(
        vehicle=vehicle, user=owner, trip_date="2026-07-01", start_km=1000, end_km=1045,
    )
    Trip.objects.create(vehicle=vehicle, user=admin, trip_date="2026-07-01", start_km=1045, end_km=1100)
    fuel_load = FuelLoad.objects.create(
        vehicle=vehicle, loaded_by=owner, load_date="2026-07-10", odometer_km=1100,
        amount=Decimal("10000.00"),
    )
    settlement = services.create_settlement_for_fuel_load(fuel_load)
    lucia = SettlementDetail.objects.get(settlement=settlement, user=admin)
    pause_before_save(monkeypatch)

    marked, edited = run_concurrently(
        lambda: client_for(owner).patch(
            f"/api/settlements/{settlement.id}/details/{lucia.id}/mark_paid/",
            {"paid": True}, format="json",
        ),
        lambda: client_for(owner).patch(
            f"/api/trips/{owner_trip.id}/", {"end_km": 1040}, format="json",
        ),
    )

    assert (marked.status_code, edited.status_code) == (200, 200), (marked.data, edited.data)
    assert SettlementDetail.objects.filter(settlement=settlement, user=admin).count() == 1
    assert_consistent(vehicle)
    # el pago quedó registrado y el recálculo lo comparó contra lo pagado
    row = SettlementDetail.objects.get(settlement=settlement, user=admin)
    assert row.paid_amount == Decimal("5500.00")


def pause_before(monkeypatch, cls, name):
    """Pausa antes de la primera llamada a `name`: entre lo que la request ya
    leyó y lo que va a guardar."""
    original = getattr(cls, name)
    state = {"done": False}

    def slow(*args, **kwargs):
        if not state["done"]:
            state["done"] = True
            time.sleep(PAUSE)
        return original(*args, **kwargs)

    monkeypatch.setattr(cls, name, slow)


def pause_before_save(monkeypatch):
    pause_before(monkeypatch, SettlementDetail, "save")


def test_consecutive_loads_and_trips_by_several_people(family, vehicle):
    """Sin pausas: varias personas cargando viajes y cargas casi a la vez.
    Todo queda consistente."""
    owner, admin, member = family["owner"], family["admin"], family["member"]
    Vehicle.objects.filter(pk=vehicle.pk).update(split_unassigned_km_all_members=False)

    responses = run_concurrently(
        post_trip(owner, vehicle, 1000, 1030),
        post_trip(admin, vehicle, 1030, 1060),
        post_trip(member, vehicle, 1060, 1090),
        post_fuel_load(owner, vehicle, 1090),
        post_trip(admin, vehicle, 1090, 1120),
        post_fuel_load(admin, vehicle, 1120, amount="4000.00"),
    )

    assert [r.status_code for r in responses] == [201] * 6, [r.data for r in responses]
    assert_consistent(vehicle)
    periods = Settlement.objects.filter(vehicle=vehicle).order_by("period_start_km")
    assert [(s.period_start_km, s.period_end_km) for s in periods] == [(1000, 1090), (1090, 1120)]


def test_runs_against_postgres():
    """Estos tests solo valen contra Postgres (bloqueos de fila, restricciones
    de exclusión); con SQLite no probarían nada."""
    from django.db import connection

    assert connection.vendor == "postgresql"


def test_deleting_the_group_while_its_first_trip_is_saved(family, vehicle, monkeypatch):
    """Borrar un grupo sin historial mientras alguien guarda el primer viaje.
    Antes el borrado no bloqueaba el vehículo: revisaba el historial (vacío),
    esperaba al viaje y el borrado en cascada fallaba al final con un error
    genérico. Ahora bloquea primero los vehículos, como toda escritura, y
    revisa el historial ya con el bloqueo: responde el 409 de siempre."""
    pause_after(monkeypatch, TripSerializer, "validate")

    created, deleted = run_concurrently(
        post_trip(family["admin"], vehicle, 1000, 1050),
        lambda: client_for(family["owner"]).delete(f"/api/groups/{family['group'].id}/"),
    )

    assert created.status_code == 201, created.data
    assert deleted.status_code == 409, deleted.data
    assert "viajes o cargas registradas" in deleted.data["detail"]
    assert Trip.objects.filter(vehicle=vehicle).count() == 1


def test_changing_the_status_while_a_trip_is_edited(family, vehicle, monkeypatch):
    """mark_status guardaba la liquidación entera con lo leído al empezar: si
    en el medio un recálculo cambiaba los km sin registrar, los volvía atrás."""
    owner, admin = family["owner"], family["admin"]
    trip = Trip.objects.create(
        vehicle=vehicle, user=admin, trip_date="2026-07-01", start_km=1000, end_km=1050,
    )
    fuel_load = FuelLoad.objects.create(
        vehicle=vehicle, loaded_by=owner, load_date="2026-07-10", odometer_km=1100,
        amount=Decimal("10000.00"),
    )
    settlement = services.create_settlement_for_fuel_load(fuel_load)
    assert settlement.unassigned_km == 50
    pause_before(monkeypatch, Settlement, "save")

    marked, edited = run_concurrently(
        lambda: client_for(owner).patch(
            f"/api/settlements/{settlement.id}/mark_status/", {"status": "pagado"}, format="json",
        ),
        lambda: client_for(admin).patch(f"/api/trips/{trip.id}/", {"end_km": 1080}, format="json"),
    )

    assert (marked.status_code, edited.status_code) == (200, 200), (marked.data, edited.data)
    settlement.refresh_from_db()
    assert settlement.status == "pagado"
    assert settlement.unassigned_km == 20
    assert_consistent(vehicle)


# Grupos sin vehículos: no hay vehículo que bloquear, así que unirse, salir y
# cambiar el código se serializan con la fila del grupo (después de los
# vehículos, si los hay).

def group_without_vehicles(owner, *members):
    group = Group.objects.create(name="Sin vehículos", created_by=owner)
    GroupMembership.objects.create(group=group, user=owner, role="owner")
    for user in members:
        GroupMembership.objects.create(group=group, user=user, role="member")
    return group


def join_with(user, code):
    return lambda: client_for(user).post("/api/groups/join/", {"invite_code": code}, format="json")


def leave(user, group):
    return lambda: client_for(user).post(f"/api/groups/{group.id}/leave/")


def test_two_members_leave_a_group_without_vehicles_at_once(make_user, monkeypatch):
    """Antes cada una veía a la otra como integrante: salían las dos y el
    grupo quedaba sin nadie, sin borrarse ni archivarse."""
    lucia = make_user("Lucía", "lucia.sinauto@test.com")
    sofia = make_user("Sofía", "sofia.sinauto@test.com")
    group = group_without_vehicles(lucia, sofia)
    pause_before(monkeypatch, GroupMembership, "save")

    first, second = run_concurrently(leave(lucia, group), leave(sofia, group))

    assert (first.status_code, second.status_code) == (200, 200), (first.data, second.data)
    assert first.data["detail"] == "Saliste del grupo."
    assert second.data["detail"] == "Eras el único integrante, así que el grupo se eliminó."
    assert not Group.objects.filter(pk=group.pk).exists()


def test_joining_while_the_last_member_leaves_a_group_without_vehicles(make_user, monkeypatch):
    """Sofía, sola y sin historial, sale mientras Ana se une con el código.
    Antes Ana recibía 200 y el grupo se borraba igual, con ella adentro."""
    sofia = make_user("Sofía", "sofia.sinauto@test.com")
    ana = make_user("Ana", "ana.sinauto@test.com")
    group = group_without_vehicles(sofia)
    pause_after(monkeypatch, views, "_has_history")

    left, joined = run_concurrently(leave(sofia, group), join_with(ana, group.invite_code))

    assert left.status_code == 200, left.data
    assert left.data["detail"] == "Eras el único integrante, así que el grupo se eliminó."
    assert joined.status_code == 400, joined.data
    assert joined.data["invite_code"] == ["Código de invitación inválido"]
    assert not Group.objects.filter(pk=group.pk).exists()
    assert not GroupMembership.objects.filter(user=ana).exists()


def test_joining_with_the_code_that_is_being_replaced(make_user, monkeypatch):
    """Sofía genera un código nuevo mientras Ana se une con el anterior.
    Antes Ana entraba igual; ahora espera y el código viejo ya no sirve."""
    sofia = make_user("Sofía", "sofia.sinauto@test.com")
    ana = make_user("Ana", "ana.sinauto@test.com")
    group = group_without_vehicles(sofia)
    old_code = group.invite_code
    pause_after(monkeypatch, Group, "save")

    regenerated, joined = run_concurrently(
        lambda: client_for(sofia).post(f"/api/groups/{group.id}/invite-code/"),
        join_with(ana, old_code),
    )

    assert regenerated.status_code == 200, regenerated.data
    assert regenerated.data["invite_code"] != old_code
    assert joined.status_code == 400, joined.data
    assert not GroupMembership.objects.filter(group=group, user=ana).exists()
