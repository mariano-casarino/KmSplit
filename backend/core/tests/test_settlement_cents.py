"""M-08: el reparto tiene que sumar exacto, al centavo.

Antes cada parte se redondeaba por separado: $100 entre 3 daba 3 × $33,33 =
$99,99 y los porcentajes sumaban 99,99. Ahora se usa el resto mayor (D3 A): se
redondea hacia abajo y los centavos que faltan van a quien tenga el resto más
grande. Si empatan, primero el que cargó y después por id de usuario. Lo mismo
para los porcentajes (suman 100,00) y para los km sin registrar.
"""

import random
from datetime import date, timedelta
from decimal import Decimal
from fractions import Fraction

import pytest
from django.contrib.auth import get_user_model
from django.db.models import Max

from core import services
from core.models import FuelLoad, Group, GroupMembership, Settlement, Trip, Vehicle
from core.tests.helpers import assert_parts_sum_total

pytestmark = pytest.mark.django_db

User = get_user_model()


def settle(vehicle, user, odometer_km, amount):
    fuel_load = FuelLoad.objects.create(
        vehicle=vehicle,
        loaded_by=user,
        load_date="2026-07-10",
        odometer_km=odometer_km,
        amount=Decimal(amount),
    )
    return services.create_settlement_for_fuel_load(fuel_load)


def by_user(settlement, field):
    return {d.user_id: getattr(d, field) for d in settlement.details.all()}


class TestEqualSplit:
    """Nadie registró viajes y la regla es "entre todos": partes iguales."""

    def test_200_among_3(self, family, vehicle):
        owner, admin, member = family["owner"], family["admin"], family["member"]

        settlement = settle(vehicle, owner, 1100, "200.00")

        assert by_user(settlement, "amount_owed") == {
            owner.id: Decimal("66.67"),
            admin.id: Decimal("66.67"),
            member.id: Decimal("66.66"),
        }
        assert by_user(settlement, "percentage") == {
            owner.id: Decimal("33.34"),
            admin.id: Decimal("33.33"),
            member.id: Decimal("33.33"),
        }
        assert by_user(settlement, "unassigned_km_share") == {
            owner.id: Decimal("33.34"),
            admin.id: Decimal("33.33"),
            member.id: Decimal("33.33"),
        }
        assert_parts_sum_total(settlement)

    def test_ties_go_first_to_whoever_loaded(self, family, vehicle):
        owner, admin, member = family["owner"], family["admin"], family["member"]

        settlement = settle(vehicle, member, 1100, "200.00")

        assert by_user(settlement, "amount_owed") == {
            owner.id: Decimal("66.67"),
            admin.id: Decimal("66.66"),
            member.id: Decimal("66.67"),
        }
        assert by_user(settlement, "percentage")[member.id] == Decimal("33.34")
        assert_parts_sum_total(settlement)

    def test_100_among_3(self, family, vehicle):
        owner, admin, member = family["owner"], family["admin"], family["member"]

        settlement = settle(vehicle, owner, 1100, "100.00")

        assert by_user(settlement, "amount_owed") == {
            owner.id: Decimal("33.34"),
            admin.id: Decimal("33.33"),
            member.id: Decimal("33.33"),
        }
        assert_parts_sum_total(settlement)

    def test_one_cent_among_3(self, family, vehicle):
        """El mínimo que acepta una carga (M-11)."""
        owner, admin, member = family["owner"], family["admin"], family["member"]

        settlement = settle(vehicle, owner, 1100, "0.01")

        assert by_user(settlement, "amount_owed") == {
            owner.id: Decimal("0.01"),
            admin.id: Decimal("0.00"),
            member.id: Decimal("0.00"),
        }
        assert_parts_sum_total(settlement)


class TestLargestRemainder:
    def test_the_cent_goes_to_the_largest_remainder(self, family, vehicle):
        """$100 por 3 km: Mariano 2 km ($66,666…) y Lucía 1 km ($33,333…).
        Sobra un centavo y va a Mariano, que tiene el resto más grande, aunque
        la carga la hizo Sofía: el empate solo se mira con restos iguales."""
        owner, admin, member = family["owner"], family["admin"], family["member"]
        for user, start, end in ((owner, 1000, 1002), (admin, 1002, 1003)):
            trip = Trip.objects.create(
                vehicle=vehicle,
                user=user,
                trip_date="2026-07-01",
                start_km=start,
                end_km=end,
            )
            services.assign_and_recalculate_trip(trip)

        settlement = settle(vehicle, member, 1003, "100.00")

        assert by_user(settlement, "amount_owed") == {
            owner.id: Decimal("66.67"),
            admin.id: Decimal("33.33"),
            member.id: Decimal("0.00"),
        }
        assert by_user(settlement, "percentage") == {
            owner.id: Decimal("66.67"),
            admin.id: Decimal("33.33"),
            member.id: Decimal("0.00"),
        }
        assert_parts_sum_total(settlement)


def random_amount(rng):
    return (
        Decimal(
            rng.choice(
                [
                    rng.randint(1, 99),  # centavos
                    rng.randint(100, 99_999),  # hasta $999,99
                    rng.randint(100_000, 9_999_999),  # hasta $99.999,99
                    rng.choice([10_000, 20_000, 6_001_700]),
                ]
            )
        )
        / 100
    )


def build_history(rng, index):
    """Un vehículo con su historia al azar, armada como la arma la API: viajes
    (algunos cruzan una carga), cargas, viajes cargados tarde, ediciones,
    integrantes que salen y entran, y cambios de la regla de reparto."""
    # sin contraseña: hashearla con PBKDF2 hace que el test tarde un minuto
    users = [
        User.objects.create_user(email=f"r{index}_{k}@test.com", name=f"R{index}_{k}")
        for k in range(rng.randint(1, 5))
    ]
    group = Group.objects.create(name=f"Azar {index}", created_by=users[0])
    for k, user in enumerate(users):
        GroupMembership.objects.create(group=group, user=user, role="owner" if k == 0 else "member")
    vehicle = Vehicle.objects.create(
        group=group,
        name=f"Auto {index}",
        current_km=1000,
        split_unassigned_km_all_members=rng.random() < 0.5,
    )

    cursor, day, loads, extra = 1000, date(2026, 7, 1), 0, 0
    while loads < 10:
        day += timedelta(days=1)
        active = list(
            GroupMembership.objects.filter(group=group, is_active=True)
            .select_related("user")
            .order_by("id")
        )
        event = rng.random()
        if event < 0.45:
            # como la API: un viaje nuevo nunca se superpone con otro (un viaje
            # editado o cargado tarde puede haber pasado el cursor)
            last_end = Trip.objects.filter(vehicle=vehicle).aggregate(m=Max("end_km"))["m"]
            cursor = max(cursor, last_end or cursor)
            start = cursor + rng.choice([0, 0, 0, rng.randint(1, 40)])
            end = start + rng.randint(1, 120)
            trip = Trip.objects.create(
                vehicle=vehicle,
                user=rng.choice(active).user,
                trip_date=day,
                start_km=start,
                end_km=end,
            )
            services.assign_and_recalculate_trip(trip)
            cursor = end
        elif event < 0.65:
            vehicle.refresh_from_db()
            odometer = max(vehicle.current_km + rng.randint(1, 30), cursor + rng.choice([0, 5, 30]))
            open_trips = list(Trip.objects.filter(vehicle=vehicle, start_km__gt=vehicle.current_km))
            if open_trips and rng.random() < 0.3:
                inside = rng.choice(open_trips)
                if inside.end_km - inside.start_km > 1:
                    odometer = rng.randint(inside.start_km + 1, inside.end_km - 1)
            fuel_load = FuelLoad.objects.create(
                vehicle=vehicle,
                loaded_by=rng.choice(active).user,
                load_date=day,
                odometer_km=odometer,
                amount=random_amount(rng),
            )
            services.create_settlement_for_fuel_load(fuel_load)
            cursor = max(cursor, odometer)
            loads += 1
        elif event < 0.72:
            vehicle.refresh_from_db()
            if vehicle.current_km <= 1001:
                continue
            start = rng.randint(1000, vehicle.current_km - 1)
            end = start + rng.randint(1, 80)
            if Trip.objects.filter(vehicle=vehicle, start_km__lt=end, end_km__gt=start).exists():
                continue
            trip = Trip.objects.create(
                vehicle=vehicle,
                user=rng.choice(active).user,
                trip_date=day,
                start_km=start,
                end_km=end,
            )
            services.assign_and_recalculate_trip(trip)
        elif event < 0.78 and len(active) > 1:
            leaving = rng.choice(active[1:])
            leaving.is_active = False
            leaving.save(update_fields=["is_active"])
        elif event < 0.83:
            extra += 1
            newcomer = User.objects.create_user(
                email=f"r{index}_n{extra}@test.com",
                name=f"R{index}_n{extra}",
            )
            GroupMembership.objects.create(group=group, user=newcomer)
        elif event < 0.93:
            trips = list(Trip.objects.filter(vehicle=vehicle))
            if trips:
                trip = rng.choice(trips)
                end = trip.start_km + rng.randint(1, 120)
                clash = Trip.objects.filter(
                    vehicle=vehicle,
                    start_km__lt=end,
                    end_km__gt=trip.start_km,
                ).exclude(pk=trip.pk)
                if not clash.exists():
                    trip.end_km = end
                    trip.save()
                    services.assign_and_recalculate_trip(trip)
        else:
            vehicle.split_unassigned_km_all_members = not vehicle.split_unassigned_km_all_members
            vehicle.save(update_fields=["split_unassigned_km_all_members"])


def test_300_random_settlements_add_up_exactly():
    rng = random.Random(20261217)
    for index in range(30):
        build_history(rng, index)

    settlements = list(Settlement.objects.select_related("vehicle", "fuel_load"))
    assert len(settlements) == 300
    for settlement in settlements:
        details = list(settlement.details.all())
        period_km = settlement.period_end_km - settlement.period_start_km
        registered = sum(d.registered_km for d in details)
        total_km = max(period_km, registered)
        in_split = [d for d in details if d.unassigned_km_share > 0]
        n = len(in_split) or 1
        context = f"liquidación {settlement.id}"

        assert sum(d.amount_owed for d in details) == settlement.total_amount, context
        assert sum(d.percentage for d in details) == Decimal("100.00"), context
        assert sum(d.unassigned_km_share for d in details) == settlement.unassigned_km, context
        assert sum(d.km_driven for d in details) == total_km, context
        for d in details:
            assert d.km_driven == d.registered_km + d.unassigned_km_share, context
            # nadie se aleja un centavo o más de lo que le toca exacto
            weight = d.registered_km * n + (settlement.unassigned_km if d in in_split else 0)
            exact = Fraction(settlement.total_amount) * weight / (n * total_km)
            assert abs(Fraction(d.amount_owed) - exact) < Fraction(1, 100), context
