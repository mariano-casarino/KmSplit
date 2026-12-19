"""Preguntas sobre la restricción 0012 (rangos de km sin superponerse).

1. Un rango invertido (inicio > fin) en la base no da IntegrityError sino un
   error de datos: la API lo tiene que frenar con 400 antes de escribir.
2. Las columnas de km no aceptan NULL (un rango sin fin chocaría con todo).
3. La restricción no es diferible: ninguna operación puede cambiar los km de
   varias filas a la vez, porque un estado intermedio podría chocar.
"""

import re

import pytest
from django.db import DataError, connection, transaction
from django.test.utils import CaptureQueriesContext
from rest_framework.test import APIClient

from core.models import FuelLoad, Settlement, Trip

pytestmark = pytest.mark.django_db


def client_for(user):
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def post_trip(client, vehicle, start_km, end_km):
    return client.post(
        "/api/trips/",
        {
            "vehicle": vehicle.id,
            "trip_date": "2026-07-01",
            "start_km": start_km,
            "end_km": end_km,
        },
        format="json",
    )


def post_fuel_load(client, vehicle, odometer_km, amount="10000.00"):
    return client.post(
        "/api/fuel-loads/",
        {
            "vehicle": vehicle.id,
            "load_date": "2026-07-10",
            "odometer_km": odometer_km,
            "amount": amount,
            "liters": "20.00",
        },
        format="json",
    )


def writes_to(queries, table):
    return [
        q["sql"]
        for q in queries
        if q["sql"].startswith(("INSERT", "UPDATE", "DELETE")) and f'"{table}"' in q["sql"]
    ]


def periods(vehicle):
    return list(
        Settlement.objects.filter(vehicle=vehicle)
        .order_by("period_start_km")
        .values_list("period_start_km", "period_end_km")
    )


KM_COLUMNS = ('"start_km"', '"end_km"', '"period_start_km"', '"period_end_km"')


def km_updates(queries):
    """Los UPDATE que cambian km, con si filtran por una sola fila (por id)."""
    found = []
    for q in queries:
        sql = q["sql"]
        if not sql.startswith("UPDATE"):
            continue
        set_part, _, where = sql.partition(" WHERE ")
        if any(column in set_part for column in KM_COLUMNS):
            found.append((sql, bool(re.fullmatch(r'"\w+"\."id" = \d+', where.strip()))))
    return found


def assert_one_row_at_a_time(queries):
    updates = km_updates(queries)
    assert updates, "la prueba no cambió ningún km"
    assert [sql for sql, one_row in updates if not one_row] == []


def assert_parts_add_up(vehicle):
    for settlement in Settlement.objects.filter(vehicle=vehicle):
        parts = [d.amount_owed for d in settlement.details.all()]
        assert sum(parts) == settlement.total_amount, (settlement.pk, parts)


class TestReversedRangesNeverReachTheDatabase:
    def test_the_database_alone_would_answer_with_a_data_error(self, family, vehicle):
        """Por eso la API los tiene que frenar antes: un DataError sería un 500."""
        trip = Trip.objects.create(
            vehicle=vehicle,
            user=family["owner"],
            trip_date="2026-07-01",
            start_km=1000,
            end_km=1050,
        )
        with pytest.raises(DataError), transaction.atomic():
            Trip.objects.filter(pk=trip.pk).update(start_km=1050, end_km=1000)

        fuel_load = FuelLoad.objects.create(
            vehicle=vehicle,
            loaded_by=family["owner"],
            load_date="2026-07-10",
            odometer_km=1100,
            amount=1000,
        )
        settlement = Settlement.objects.create(
            vehicle=vehicle,
            fuel_load=fuel_load,
            period_start_km=1000,
            period_end_km=1100,
            total_amount=1000,
        )
        with pytest.raises(DataError), transaction.atomic():
            Settlement.objects.filter(pk=settlement.pk).update(period_start_km=1200)

    @pytest.mark.parametrize("start_km, end_km", [(1050, 1000), (1000, 1000)])
    def test_a_new_trip(self, family, vehicle, start_km, end_km):
        with CaptureQueriesContext(connection) as ctx:
            response = post_trip(client_for(family["owner"]), vehicle, start_km, end_km)

        assert response.status_code == 400
        assert response.data["non_field_errors"] == ["El km final debe ser mayor al km inicial"]
        assert writes_to(ctx.captured_queries, "core_trip") == []
        assert not Trip.objects.exists()

    @pytest.mark.parametrize("change", [{"end_km": 990}, {"start_km": 1060}, {"end_km": 1000}])
    def test_editing_a_trip(self, family, vehicle, change):
        client = client_for(family["owner"])
        trip_id = post_trip(client, vehicle, 1000, 1050).data["id"]

        with CaptureQueriesContext(connection) as ctx:
            response = client.patch(f"/api/trips/{trip_id}/", change, format="json")

        assert response.status_code == 400
        assert response.data["non_field_errors"] == ["El km final debe ser mayor al km inicial"]
        assert writes_to(ctx.captured_queries, "core_trip") == []
        trip = Trip.objects.get(pk=trip_id)
        assert (trip.start_km, trip.end_km) == (1000, 1050)

    @pytest.mark.parametrize("odometer_km", [900, 1000])
    def test_a_new_fuel_load(self, family, vehicle, odometer_km):
        """La liquidación va de vehicle.current_km (1000) al odómetro."""
        with CaptureQueriesContext(connection) as ctx:
            response = post_fuel_load(client_for(family["owner"]), vehicle, odometer_km)

        assert response.status_code == 400
        assert "mayor al último registro (1000 km)" in response.data["odometer_km"][0]
        assert writes_to(ctx.captured_queries, "core_fuelload") == []
        assert writes_to(ctx.captured_queries, "core_settlement") == []
        assert not Settlement.objects.exists()

    @pytest.mark.parametrize("odometer_km", [900, 1000])
    def test_editing_the_last_fuel_load(self, family, vehicle, odometer_km):
        client = client_for(family["owner"])
        fuel_load_id = post_fuel_load(client, vehicle, 1100).data["id"]

        with CaptureQueriesContext(connection) as ctx:
            response = client.patch(
                f"/api/fuel-loads/{fuel_load_id}/", {"odometer_km": odometer_km}, format="json"
            )

        assert response.status_code == 400
        assert "inicio de esta liquidación (1000 km)" in response.data["odometer_km"][0]
        assert writes_to(ctx.captured_queries, "core_settlement") == []
        assert periods(vehicle) == [(1000, 1100)]
        vehicle.refresh_from_db()
        assert vehicle.current_km == 1100


class TestKmColumnsAreNeverNull:
    def test_in_the_database(self):
        with connection.cursor() as cursor:
            cursor.execute("""
                SELECT table_name, column_name, is_nullable
                FROM information_schema.columns
                WHERE (table_name, column_name) IN (
                    ('core_trip', 'start_km'), ('core_trip', 'end_km'),
                    ('core_settlement', 'period_start_km'), ('core_settlement', 'period_end_km'))
            """)
            rows = cursor.fetchall()

        assert len(rows) == 4
        assert {row[2] for row in rows} == {"NO"}

    def test_the_api_requires_them(self, family, vehicle):
        response = client_for(family["owner"]).post(
            "/api/trips/",
            {
                "vehicle": vehicle.id,
                "trip_date": "2026-07-01",
                "start_km": 1000,
                "end_km": None,
            },
            format="json",
        )

        assert response.status_code == 400
        assert "end_km" in response.data


class TestFlowsThatTouchSeveralRows:
    """Con períodos y viajes pegados ([inicio, fin)), los flujos que tocan
    varias filas cambian los km de una sola por vez: no hay estado intermedio
    que choque con la restricción, aunque no sea diferible."""

    def test_editing_the_last_load_next_to_the_previous_period(self, family, vehicle):
        owner, admin = client_for(family["owner"]), client_for(family["admin"])
        post_trip(owner, vehicle, 1000, 1060)
        post_trip(admin, vehicle, 1060, 1100)
        post_trip(admin, vehicle, 1100, 1200)
        post_fuel_load(owner, vehicle, 1100)
        last_id = post_fuel_load(owner, vehicle, 1200).data["id"]

        with CaptureQueriesContext(connection) as ctx:
            for odometer_km in (1250, 1101, 1200):
                response = owner.patch(
                    f"/api/fuel-loads/{last_id}/", {"odometer_km": odometer_km}, format="json"
                )
                assert response.status_code == 200, response.data
                assert periods(vehicle) == [(1000, 1100), (1100, odometer_km)]

        assert_one_row_at_a_time(ctx.captured_queries)
        assert_parts_add_up(vehicle)

    def test_deleting_the_last_load_and_loading_again(self, family, vehicle):
        owner, admin = client_for(family["owner"]), client_for(family["admin"])
        post_fuel_load(owner, vehicle, 1100)
        last_id = post_fuel_load(owner, vehicle, 1200).data["id"]
        # cargados después de las cargas: quedan apuntando a su período
        post_trip(owner, vehicle, 1000, 1100)
        post_trip(owner, vehicle, 1100, 1150)
        post_trip(admin, vehicle, 1150, 1200)

        with CaptureQueriesContext(connection) as ctx:
            assert owner.delete(f"/api/fuel-loads/{last_id}/").status_code == 204
            # los dos viajes del período borrado quedan sueltos en un solo UPDATE
            assert Trip.objects.filter(vehicle=vehicle, settlement__isnull=True).count() == 2
            assert periods(vehicle) == [(1000, 1100)]

            assert post_fuel_load(owner, vehicle, 1150).status_code == 201
            assert post_fuel_load(owner, vehicle, 1200).status_code == 201

        assert periods(vehicle) == [(1000, 1100), (1100, 1150), (1150, 1200)]
        assert set(Settlement.objects.values_list("unassigned_km", flat=True)) == {0}
        assert [sql for sql, one_row in km_updates(ctx.captured_queries) if not one_row] == []
        assert_parts_add_up(vehicle)

    def test_moving_a_trip_across_a_period_boundary(self, family, vehicle):
        owner, admin = client_for(family["owner"]), client_for(family["admin"])
        post_trip(owner, vehicle, 1000, 1060)
        middle_id = post_trip(admin, vehicle, 1060, 1100).data["id"]
        last_id = post_trip(admin, vehicle, 1100, 1200).data["id"]
        post_fuel_load(owner, vehicle, 1100)
        post_fuel_load(owner, vehicle, 1200)

        def unassigned():
            return list(
                Settlement.objects.order_by("period_start_km").values_list(
                    "unassigned_km", flat=True
                )
            )

        with CaptureQueriesContext(connection) as ctx:
            assert (
                owner.patch(f"/api/trips/{last_id}/", {"start_km": 1150}, format="json").status_code
                == 200
            )
            assert unassigned() == [0, 50]
            # cruza el límite de 1100: se recalculan los dos períodos
            assert (
                owner.patch(f"/api/trips/{middle_id}/", {"end_km": 1150}, format="json").status_code
                == 200
            )
            assert unassigned() == [0, 0]
            assert_parts_add_up(vehicle)

            # se deshace borrando y volviendo a cargar
            assert owner.delete(f"/api/trips/{middle_id}/").status_code == 204
            assert unassigned() == [40, 50]
            assert post_trip(admin, vehicle, 1060, 1100).status_code == 201
            assert (
                owner.patch(f"/api/trips/{last_id}/", {"start_km": 1100}, format="json").status_code
                == 200
            )
            assert unassigned() == [0, 0]

        assert_one_row_at_a_time(ctx.captured_queries)
        assert_parts_add_up(vehicle)

    def test_deleting_a_middle_trip_and_filling_the_gap(self, family, vehicle):
        owner, member = client_for(family["owner"]), client_for(family["member"])
        post_trip(owner, vehicle, 1000, 1040)
        middle_id = post_trip(member, vehicle, 1040, 1070).data["id"]
        post_trip(owner, vehicle, 1070, 1100)
        post_fuel_load(owner, vehicle, 1100)

        assert owner.delete(f"/api/trips/{middle_id}/").status_code == 204
        assert Settlement.objects.get().unassigned_km == 30
        assert_parts_add_up(vehicle)

        assert post_trip(member, vehicle, 1040, 1070).status_code == 201
        assert Settlement.objects.get().unassigned_km == 0
        assert_parts_add_up(vehicle)
