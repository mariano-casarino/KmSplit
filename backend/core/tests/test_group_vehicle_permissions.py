"""M-04: permisos para editar y borrar grupos y vehículos.

- Editar el grupo: owner y admin. Cualquier integrante activo puede cambiar
  SOLO la foto; si manda otro campo junto, 403 y no se guarda nada.
- Borrar el grupo o un vehículo: solo el owner. Si hay historial (un viaje o
  una carga alcanza), 409 y no se borra nada (antes podía ser un 500)."""

import pytest
from rest_framework.test import APIClient

from core.models import Group, GroupMembership, Settlement, Vehicle

pytestmark = pytest.mark.django_db

# 1x1 PNG transparente en base64 (data URI válida)
DATA_URI = (
    "data:image/png;base64,"
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
)


def auth_client(user):
    client = APIClient()
    client.force_authenticate(user=user)
    return client


def group_url(group):
    return f"/api/groups/{group.id}/"


def vehicle_url(vehicle):
    return f"/api/vehicles/{vehicle.id}/"


@pytest.fixture
def outsider(make_user):
    user = make_user("Externo", "externo@test.com")
    group = Group.objects.create(name="Grupo ajeno", created_by=user)
    GroupMembership.objects.create(group=group, user=user, role="owner")
    return user


def add_trip(family, vehicle):
    response = auth_client(family["member"]).post(
        "/api/trips/",
        {"vehicle": vehicle.id, "trip_date": "2026-12-01", "start_km": 1000, "end_km": 1050},
        format="json",
    )
    assert response.status_code == 201, response.data


def add_fuel_load(family, vehicle):
    """Por la API, así también se crea la liquidación (la que antes hacía
    explotar el borrado con ProtectedError)."""
    response = auth_client(family["owner"]).post(
        "/api/fuel-loads/",
        {
            "vehicle": vehicle.id,
            "load_date": "2026-12-02",
            "odometer_km": 1100,
            "amount": 5000,
            "liters": 30,
        },
        format="json",
    )
    assert response.status_code == 201, response.data
    assert Settlement.objects.filter(vehicle=vehicle).exists()


class TestEditarGrupo:
    def test_member_puede_cambiar_solo_la_foto(self, family):
        group = family["group"]

        response = auth_client(family["member"]).patch(
            group_url(group), {"avatar_url": DATA_URI}, format="json"
        )

        assert response.status_code == 200, response.data
        group.refresh_from_db()
        assert group.avatar_url == DATA_URI

    def test_member_no_puede_cambiar_el_nombre(self, family):
        group = family["group"]

        response = auth_client(family["member"]).patch(
            group_url(group), {"name": "Robado"}, format="json"
        )

        assert response.status_code == 403
        group.refresh_from_db()
        assert group.name == "Familia Test"

    def test_member_con_foto_y_nombre_no_guarda_nada(self, family):
        group = family["group"]

        response = auth_client(family["member"]).patch(
            group_url(group), {"avatar_url": DATA_URI, "name": "Robado"}, format="json"
        )

        assert response.status_code == 403
        group.refresh_from_db()
        assert group.name == "Familia Test"
        assert group.avatar_url == ""

    def test_externo_no_tiene_acceso(self, family, outsider):
        group = family["group"]

        response = auth_client(outsider).patch(
            group_url(group), {"avatar_url": DATA_URI}, format="json"
        )

        assert response.status_code == 404
        group.refresh_from_db()
        assert group.avatar_url == ""

    @pytest.mark.parametrize("role", ["owner", "admin"])
    def test_owner_y_admin_pueden_cambiar_nombre_y_foto(self, family, role):
        group = family["group"]

        response = auth_client(family[role]).patch(
            group_url(group), {"name": "Nuevo nombre", "avatar_url": DATA_URI}, format="json"
        )

        assert response.status_code == 200, response.data
        group.refresh_from_db()
        assert group.name == "Nuevo nombre"
        assert group.avatar_url == DATA_URI


class TestBorrarGrupo:
    @pytest.mark.parametrize("role", ["member", "admin"])
    def test_solo_el_owner_puede_borrarlo(self, family, vehicle, role):
        response = auth_client(family[role]).delete(group_url(family["group"]))

        assert response.status_code == 403
        assert Group.objects.filter(id=family["group"].id).exists()

    def test_owner_borra_un_grupo_sin_historial(self, family, vehicle):
        response = auth_client(family["owner"]).delete(group_url(family["group"]))

        assert response.status_code == 204
        assert not Group.objects.filter(id=family["group"].id).exists()
        assert not Vehicle.objects.filter(id=vehicle.id).exists()

    def test_con_un_viaje_responde_409(self, family, vehicle):
        add_trip(family, vehicle)

        response = auth_client(family["owner"]).delete(group_url(family["group"]))

        assert response.status_code == 409
        assert Group.objects.filter(id=family["group"].id).exists()
        assert Vehicle.objects.filter(id=vehicle.id).exists()

    def test_con_una_carga_responde_409_y_no_500(self, family, vehicle):
        add_fuel_load(family, vehicle)

        response = auth_client(family["owner"]).delete(group_url(family["group"]))

        assert response.status_code == 409
        assert Group.objects.filter(id=family["group"].id).exists()


class TestBorrarVehiculo:
    @pytest.mark.parametrize("role", ["member", "admin"])
    def test_solo_el_owner_puede_borrarlo(self, family, vehicle, role):
        response = auth_client(family[role]).delete(vehicle_url(vehicle))

        assert response.status_code == 403
        assert Vehicle.objects.filter(id=vehicle.id).exists()

    def test_externo_no_tiene_acceso(self, family, vehicle, outsider):
        response = auth_client(outsider).delete(vehicle_url(vehicle))

        assert response.status_code == 404
        assert Vehicle.objects.filter(id=vehicle.id).exists()

    def test_owner_borra_un_vehiculo_sin_historial(self, family, vehicle):
        response = auth_client(family["owner"]).delete(vehicle_url(vehicle))

        assert response.status_code == 204
        assert not Vehicle.objects.filter(id=vehicle.id).exists()

    def test_con_un_viaje_responde_409(self, family, vehicle):
        add_trip(family, vehicle)

        response = auth_client(family["owner"]).delete(vehicle_url(vehicle))

        assert response.status_code == 409
        assert Vehicle.objects.filter(id=vehicle.id).exists()

    def test_con_una_carga_responde_409_y_no_500(self, family, vehicle):
        add_fuel_load(family, vehicle)

        response = auth_client(family["owner"]).delete(vehicle_url(vehicle))

        assert response.status_code == 409
        assert Vehicle.objects.filter(id=vehicle.id).exists()
