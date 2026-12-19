"""M-10: un pago marcado tiene que tener en cuenta el monto.

Antes el recálculo conservaba "pagado" aunque la parte cambiara: Lucía pagaba
$5.500, se corregía un viaje, pasaba a deber $6.500 y seguía figurando pagada.

Ahora (D5 A con tolerancia) se guarda cuánto pagó. Al recalcular, el monto
nuevo se compara siempre contra lo pagado: si la diferencia es de hasta $0,05
sigue pagada; si es mayor, pasa a sin pagar y el front muestra la diferencia.
"""

from decimal import Decimal

import pytest
from rest_framework.test import APIClient

from core import services
from core.models import FuelLoad, GroupMembership, SettlementDetail, Trip
from core.tests.helpers import assert_parts_sum_total

pytestmark = pytest.mark.django_db


def create_trip(vehicle, user, start_km, end_km):
    trip = Trip.objects.create(
        vehicle=vehicle,
        user=user,
        trip_date="2026-07-01",
        start_km=start_km,
        end_km=end_km,
    )
    services.assign_and_recalculate_trip(trip)
    return trip


def move_trip(trip, start_km, end_km):
    trip.start_km, trip.end_km = start_km, end_km
    trip.save()
    services.assign_and_recalculate_trip(trip)


def loader_client(family):
    client = APIClient()
    client.force_authenticate(user=family["owner"])
    return client


def mark(client, settlement, detail, paid):
    response = client.patch(
        f"/api/settlements/{settlement.id}/details/{detail.id}/mark_paid/",
        {"paid": paid},
        format="json",
    )
    assert response.status_code == 200, response.data
    return response


def part(settlement, user):
    return SettlementDetail.objects.get(settlement=settlement, user=user)


@pytest.fixture
def period(family, vehicle):
    """$10.000 por 100 km, solo entre quienes manejaron: Mariano (el que cargó)
    manejó 45 km y Lucía 55. Lucía debe $5.500 y ya los pagó."""
    owner, admin = family["owner"], family["admin"]
    vehicle.split_unassigned_km_all_members = False
    vehicle.save()
    owner_trip = create_trip(vehicle, owner, 1000, 1045)
    create_trip(vehicle, admin, 1045, 1100)
    fuel_load = FuelLoad.objects.create(
        vehicle=vehicle,
        loaded_by=owner,
        load_date="2026-07-10",
        odometer_km=1100,
        amount=Decimal("10000.00"),
    )
    settlement = services.create_settlement_for_fuel_load(fuel_load)
    mark(loader_client(family), settlement, part(settlement, admin), True)
    return {"settlement": settlement, "owner_trip": owner_trip}


class TestMarkPaid:
    def test_marking_paid_stores_the_amount(self, family, period):
        lucia = part(period["settlement"], family["admin"])

        assert lucia.paid is True
        assert lucia.paid_amount == Decimal("5500.00")
        assert lucia.paid_at is not None

    def test_unmarking_clears_the_amount(self, family, period):
        settlement = period["settlement"]

        response = mark(loader_client(family), settlement, part(settlement, family["admin"]), False)

        lucia = part(settlement, family["admin"])
        assert lucia.paid is False
        assert lucia.paid_amount is None
        assert lucia.paid_at is None
        detail = next(d for d in response.data["details"] if d["user"] == family["admin"].id)
        assert detail["paid_amount"] is None

    def test_the_api_returns_the_paid_amount(self, family, period):
        client = loader_client(family)

        response = client.get(f"/api/settlements/{period['settlement'].id}/")

        detail = next(d for d in response.data["details"] if d["user"] == family["admin"].id)
        assert detail["paid_amount"] == "5500.00"


class TestRecalculation:
    def test_a_bigger_part_goes_back_to_unpaid(self, family, period):
        """Mariano en realidad manejó 25 km: quedan 20 sin registrar entre los
        dos y Lucía pasa a deber $6.500. Pagó $5.500: faltan $1.000."""
        settlement = period["settlement"]

        move_trip(period["owner_trip"], 1000, 1025)

        lucia = part(settlement, family["admin"])
        assert lucia.amount_owed == Decimal("6500.00")
        assert lucia.paid is False
        assert lucia.paid_amount == Decimal("5500.00")
        assert_parts_sum_total(settlement)

    def test_back_to_what_was_paid_is_paid_again(self, family, period):
        settlement = period["settlement"]
        move_trip(period["owner_trip"], 1000, 1025)

        move_trip(period["owner_trip"], 1000, 1045)

        lucia = part(settlement, family["admin"])
        assert lucia.amount_owed == Decimal("5500.00")
        assert lucia.paid is True
        assert lucia.paid_amount == Decimal("5500.00")

    @pytest.mark.parametrize(
        "difference, still_paid",
        [
            ("-0.06", False),
            ("-0.05", True),
            ("0.00", True),
            ("0.05", True),
            ("0.06", False),
        ],
    )
    def test_tolerance_edges(self, family, period, difference, still_paid):
        """La parte sigue en $5.500; lo pagado difiere en `difference`."""
        settlement = period["settlement"]
        paid_amount = Decimal("5500.00") + Decimal(difference)
        SettlementDetail.objects.filter(settlement=settlement, user=family["admin"]).update(
            paid_amount=paid_amount,
        )

        services.recalculate_settlement(settlement)

        lucia = part(settlement, family["admin"])
        assert lucia.amount_owed == Decimal("5500.00")
        assert lucia.paid is still_paid
        assert lucia.paid_amount == paid_amount

    def test_compares_against_what_was_paid_not_the_previous_amount(self, family, period):
        """Pagó $5.499,94. Un recálculo anterior dejó la parte en $5.499,97
        (dentro de la tolerancia) y ahora vuelve a $5.500: contra lo pagado son
        $0,06, así que pasa a sin pagar aunque el salto sea de $0,03."""
        settlement = period["settlement"]
        SettlementDetail.objects.filter(settlement=settlement, user=family["admin"]).update(
            amount_owed=Decimal("5499.97"),
            paid_amount=Decimal("5499.94"),
        )

        services.recalculate_settlement(settlement)

        lucia = part(settlement, family["admin"])
        assert lucia.paid is False
        assert lucia.paid_amount == Decimal("5499.94")

    def test_unpaid_part_within_tolerance_is_paid_again(self, family, period):
        settlement = period["settlement"]
        SettlementDetail.objects.filter(settlement=settlement, user=family["admin"]).update(
            paid=False,
            paid_amount=Decimal("5500.02"),
        )

        services.recalculate_settlement(settlement)

        assert part(settlement, family["admin"]).paid is True

    def test_marking_paid_again_stores_the_new_amount(self, family, period):
        settlement = period["settlement"]
        move_trip(period["owner_trip"], 1000, 1025)

        mark(loader_client(family), settlement, part(settlement, family["admin"]), True)

        lucia = part(settlement, family["admin"])
        assert lucia.paid is True
        assert lucia.paid_amount == Decimal("6500.00")

    def test_whoever_loaded_is_always_paid(self, family, period):
        settlement = period["settlement"]

        move_trip(period["owner_trip"], 1000, 1025)

        mariano = part(settlement, family["owner"])
        assert mariano.paid is True
        assert mariano.paid_amount is None


class TestPaymentsBeforeThisChange:
    """Los pagos marcados antes del deploy no tienen el monto guardado: se toma
    lo que debía justo antes del primer recálculo, y queda guardado."""

    def test_same_amount_stays_paid_and_is_stored(self, family, period):
        settlement = period["settlement"]
        SettlementDetail.objects.filter(settlement=settlement, user=family["admin"]).update(
            paid_amount=None,
        )

        services.recalculate_settlement(settlement)

        lucia = part(settlement, family["admin"])
        assert lucia.paid is True
        assert lucia.paid_amount == Decimal("5500.00")

    def test_different_amount_goes_back_to_unpaid(self, family, period):
        settlement = period["settlement"]
        SettlementDetail.objects.filter(settlement=settlement, user=family["admin"]).update(
            paid_amount=None,
            amount_owed=Decimal("4000.00"),
        )

        services.recalculate_settlement(settlement)

        lucia = part(settlement, family["admin"])
        assert lucia.amount_owed == Decimal("5500.00")
        assert lucia.paid is False
        assert lucia.paid_amount == Decimal("4000.00")


def test_someone_who_paid_and_stops_taking_part_keeps_a_row(family, vehicle, make_user):
    """Ana entró después de la carga, registró un viaje viejo y pagó $3.000.
    Si ese viaje se borra, deja de deber, pero el que cargó le tiene que
    devolver la plata: su fila queda en $0 con lo que pagó."""
    owner = family["owner"]
    create_trip(vehicle, owner, 1000, 1040)
    fuel_load = FuelLoad.objects.create(
        vehicle=vehicle,
        loaded_by=owner,
        load_date="2026-07-10",
        odometer_km=1100,
        amount=Decimal("10000.00"),
    )
    settlement = services.create_settlement_for_fuel_load(fuel_load)
    ana = make_user("Ana", "ana@test.com")
    GroupMembership.objects.create(group=family["group"], user=ana, role="member")
    ana_trip = create_trip(vehicle, ana, 1040, 1070)
    client = loader_client(family)
    mark(client, settlement, part(settlement, ana), True)

    services.delete_trip_and_recalculate(ana_trip)

    row = part(settlement, ana)
    assert row.amount_owed == Decimal("0.00")
    assert row.paid is False
    assert row.paid_amount == Decimal("3000.00")
    assert row.was_active_member is False
    assert_parts_sum_total(settlement)

    # el que cargó marca que ya se lo devolvió: en el próximo recálculo la
    # fila desaparece
    mark(client, settlement, row, True)
    services.recalculate_settlement(settlement)
    assert not SettlementDetail.objects.filter(settlement=settlement, user=ana).exists()


class TestMoneyToRefundIsNeverLost:
    """Una parte con algo pagado y monto nuevo en $0 no desaparece en ningún
    recálculo mientras no esté tildada como devuelta."""

    def assert_refund_row(self, settlement, user, paid_amount):
        row = part(settlement, user)
        assert row.amount_owed == Decimal("0.00")
        assert row.paid is False
        assert row.paid_amount == paid_amount
        assert_parts_sum_total(settlement)

    @pytest.mark.parametrize("paid_before_this_change", [False, True])
    def test_someone_who_left_the_period(self, family, vehicle, make_user, paid_before_this_change):
        """Ana no era integrante al cargar: entra por su viaje y pagó $3.000.
        Si el pago es de antes del deploy no tiene monto guardado y se toma lo
        que debía."""
        owner = family["owner"]
        owner_trip = create_trip(vehicle, owner, 1000, 1040)
        fuel_load = FuelLoad.objects.create(
            vehicle=vehicle,
            loaded_by=owner,
            load_date="2026-07-10",
            odometer_km=1100,
            amount=Decimal("10000.00"),
        )
        settlement = services.create_settlement_for_fuel_load(fuel_load)
        ana = make_user("Ana", "ana@test.com")
        GroupMembership.objects.create(group=family["group"], user=ana, role="member")
        ana_trip = create_trip(vehicle, ana, 1040, 1070)
        mark(loader_client(family), settlement, part(settlement, ana), True)
        if paid_before_this_change:
            SettlementDetail.objects.filter(settlement=settlement, user=ana).update(
                paid_amount=None
            )

        services.delete_trip_and_recalculate(ana_trip)
        self.assert_refund_row(settlement, ana, Decimal("3000.00"))

        # más recálculos, por cualquier motivo: la fila sigue
        services.recalculate_settlement(settlement)
        move_trip(owner_trip, 1000, 1060)
        move_trip(owner_trip, 1000, 1040)
        services.recalculate_settlement(settlement)
        self.assert_refund_row(settlement, ana, Decimal("3000.00"))

    def test_a_member_who_no_longer_drove(self, family, vehicle, period):
        """Lucía es integrante, pagó $5.500 y se borra su viaje: con la regla
        "solo entre quienes manejaron" su parte pasa a $0."""
        settlement = period["settlement"]
        lucia_trip = Trip.objects.get(vehicle=vehicle, user=family["admin"])

        services.delete_trip_and_recalculate(lucia_trip)
        self.assert_refund_row(settlement, family["admin"], Decimal("5500.00"))

        services.recalculate_settlement(settlement)
        move_trip(period["owner_trip"], 1000, 1050)
        services.recalculate_settlement(settlement)
        self.assert_refund_row(settlement, family["admin"], Decimal("5500.00"))
