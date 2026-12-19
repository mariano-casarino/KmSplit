"""Escritura entre grupos (M-01).

Un usuario solo puede registrar viajes y cargas en vehículos de los grupos
donde es integrante activo, y crear vehículos en esos grupos. Un id ajeno
tiene que responder igual que uno que no existe, sin filtrar datos del otro
grupo en el mensaje de error. Al editar, el vehículo de un viaje o una carga
y el grupo de un vehículo no se pueden cambiar.
"""

from datetime import date
from decimal import Decimal

import pytest
from rest_framework.test import APIClient

from core.models import (
    FuelLoad,
    Group,
    GroupMembership,
    Notification,
    Settlement,
    Trip,
    Vehicle,
)

pytestmark = pytest.mark.django_db


def auth_client(user):
    client = APIClient()
    client.force_authenticate(user=user)
    return client


@pytest.fixture
def outsider(make_user):
    """Usuario con su propio grupo y vehículo, sin relación con `family`."""
    user = make_user("Ajeno", "ajeno@test.com")
    group = Group.objects.create(name="Grupo ajeno", created_by=user)
    GroupMembership.objects.create(group=group, user=user, role="owner")
    own_vehicle = Vehicle.objects.create(group=group, name="Auto propio", current_km=100)
    return {"user": user, "group": group, "vehicle": own_vehicle}


class TestCrearViajes:
    def test_externo_no_puede_crear_viaje_en_vehiculo_ajeno(self, family, vehicle, outsider):
        response = auth_client(outsider["user"]).post(
            "/api/trips/",
            {
                "vehicle": vehicle.id,
                "trip_date": "2026-12-02",
                "start_km": 1000,
                "end_km": 1010,
            },
            format="json",
        )

        assert response.status_code == 400
        assert "vehicle" in response.data
        assert not Trip.objects.filter(vehicle=vehicle).exists()
        assert not Notification.objects.filter(actor=outsider["user"]).exists()

    def test_vehiculo_ajeno_responde_igual_que_uno_inexistente(self, family, vehicle, outsider):
        client = auth_client(outsider["user"])
        payload = {"trip_date": "2026-12-02", "start_km": 1000, "end_km": 1010}

        ajeno = client.post("/api/trips/", {**payload, "vehicle": vehicle.id}, format="json")
        inexistente = client.post("/api/trips/", {**payload, "vehicle": 999_999}, format="json")

        assert ajeno.status_code == inexistente.status_code == 400
        assert ajeno.data["vehicle"][0].code == inexistente.data["vehicle"][0].code

    def test_error_de_solapamiento_no_filtra_datos_de_otro_grupo(self, family, vehicle, outsider):
        Trip.objects.create(
            vehicle=vehicle,
            user=family["member"],
            trip_date=date(2026, 12, 1),
            start_km=1000,
            end_km=1050,
        )

        response = auth_client(outsider["user"]).post(
            "/api/trips/",
            {
                "vehicle": vehicle.id,
                "trip_date": "2026-12-02",
                "start_km": 1010,
                "end_km": 1020,
            },
            format="json",
        )

        assert response.status_code == 400
        body = response.content.decode()
        assert family["member"].name not in body
        assert "1000-1050" not in body

    def test_ex_integrante_no_puede_crear_viaje(self, family, vehicle):
        GroupMembership.objects.filter(group=family["group"], user=family["member"]).update(
            is_active=False
        )

        response = auth_client(family["member"]).post(
            "/api/trips/",
            {
                "vehicle": vehicle.id,
                "trip_date": "2026-12-02",
                "start_km": 1000,
                "end_km": 1010,
            },
            format="json",
        )

        assert response.status_code == 400
        assert not Trip.objects.filter(vehicle=vehicle).exists()


class TestCrearCargas:
    def test_externo_no_puede_crear_carga_en_vehiculo_ajeno(self, family, vehicle, outsider):
        response = auth_client(outsider["user"]).post(
            "/api/fuel-loads/",
            {
                "vehicle": vehicle.id,
                "load_date": "2026-12-02",
                "odometer_km": 1100,
                "amount": "1000",
            },
            format="json",
        )

        assert response.status_code == 400
        assert not FuelLoad.objects.filter(vehicle=vehicle).exists()
        assert not Settlement.objects.filter(vehicle=vehicle).exists()
        vehicle.refresh_from_db()
        assert vehicle.current_km == 1000

    def test_error_del_odometro_no_filtra_el_km_del_vehiculo_ajeno(self, family, vehicle, outsider):
        vehicle.current_km = 98_765
        vehicle.save(update_fields=["current_km"])

        response = auth_client(outsider["user"]).post(
            "/api/fuel-loads/",
            {
                "vehicle": vehicle.id,
                "load_date": "2026-12-02",
                "odometer_km": 1,
                "amount": "1000",
            },
            format="json",
        )

        assert response.status_code == 400
        assert "98765" not in response.content.decode()
        assert "odometer_km" not in response.data


class TestCrearVehiculos:
    def test_externo_no_puede_crear_vehiculo_en_grupo_ajeno(self, family, outsider):
        client = auth_client(outsider["user"])

        ajeno = client.post(
            "/api/vehicles/",
            {
                "group": family["group"].id,
                "name": "Auto infiltrado",
            },
            format="json",
        )
        inexistente = client.post(
            "/api/vehicles/",
            {
                "group": 999_999,
                "name": "Auto infiltrado",
            },
            format="json",
        )

        # Igual que un grupo que no existe: no confirma que el grupo exista.
        assert ajeno.status_code == inexistente.status_code == 400
        assert ajeno.data["group"][0].code == inexistente.data["group"][0].code
        assert not Vehicle.objects.filter(group=family["group"], name="Auto infiltrado").exists()


class TestEditarSinCambiarDeGrupo:
    def test_editar_un_viaje_propio_no_lo_mueve_a_otro_vehiculo(self, family, vehicle, outsider):
        own_trip = Trip.objects.create(
            vehicle=outsider["vehicle"],
            user=outsider["user"],
            trip_date=date(2026, 12, 1),
            start_km=100,
            end_km=110,
        )

        response = auth_client(outsider["user"]).patch(
            f"/api/trips/{own_trip.id}/",
            {
                "vehicle": vehicle.id,
                "start_km": 100,
                "end_km": 120,
            },
            format="json",
        )

        assert response.status_code == 200
        own_trip.refresh_from_db()
        assert own_trip.vehicle_id == outsider["vehicle"].id
        assert own_trip.end_km == 120
        assert not Trip.objects.filter(vehicle=vehicle).exists()

    def test_editar_la_ultima_carga_no_la_mueve_a_otro_vehiculo(self, family, vehicle, outsider):
        client = auth_client(outsider["user"])
        created = client.post(
            "/api/fuel-loads/",
            {
                "vehicle": outsider["vehicle"].id,
                "load_date": "2026-12-02",
                "odometer_km": 200,
                "amount": "1000",
            },
            format="json",
        )
        assert created.status_code == 201

        response = client.patch(
            f"/api/fuel-loads/{created.data['id']}/",
            {
                "vehicle": vehicle.id,
                "amount": "1500",
            },
            format="json",
        )

        assert response.status_code == 200
        load = FuelLoad.objects.get(pk=created.data["id"])
        assert load.vehicle_id == outsider["vehicle"].id
        assert load.amount == Decimal("1500")
        vehicle.refresh_from_db()
        assert vehicle.current_km == 1000
        assert not Settlement.objects.filter(vehicle=vehicle).exists()

    def test_editar_un_vehiculo_no_lo_mueve_a_otro_grupo(self, family, outsider):
        response = auth_client(outsider["user"]).patch(
            f"/api/vehicles/{outsider['vehicle'].id}/",
            {"group": family["group"].id, "name": "Renombrado"},
            format="json",
        )

        assert response.status_code == 200
        outsider["vehicle"].refresh_from_db()
        assert outsider["vehicle"].group_id == outsider["group"].id
        assert outsider["vehicle"].name == "Renombrado"
