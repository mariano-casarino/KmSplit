"""El healthcheck de Railway (Settings > Healthcheck Path = /api/health/).

Railway lo hace con el host healthcheck.railway.app y solo cuenta como sano un
2xx. No documenta si entra por HTTP o HTTPS, así que /api/health/ no puede
depender de la redirección a HTTPS de producción: un 301 también lo tira.
"""

import pytest
from django.test import Client

pytestmark = pytest.mark.django_db

RAILWAY_HOST = "healthcheck.railway.app"


@pytest.fixture
def https_redirect(settings):
    """La configuración de producción: redirección a HTTPS y el proxy que
    avisa con X-Forwarded-Proto."""
    settings.SECURE_SSL_REDIRECT = True
    settings.SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")


def test_the_railway_healthcheck_host_is_allowed():
    response = Client().get("/api/health/", HTTP_HOST=RAILWAY_HOST)

    assert response.status_code == 200
    assert response.json()["status"] == "ok"


def test_any_other_host_is_still_rejected():
    response = Client().get("/api/health/", HTTP_HOST="otro-host.railway.app")

    assert response.status_code == 400


def test_with_https_redirect_the_healthcheck_over_http_gets_a_200(https_redirect):
    """Como lo llama Railway: por HTTP, sin X-Forwarded-Proto."""
    response = Client().get("/api/health/", HTTP_HOST=RAILWAY_HOST)

    assert response.status_code == 200


def test_with_https_redirect_the_rest_still_goes_to_https(https_redirect):
    client = Client()

    trips = client.get("/api/trips/", HTTP_HOST="kmsplit.vercel.app")
    root_health = client.get("/health/", HTTP_HOST="kmsplit.vercel.app")

    assert trips.status_code == 301
    assert trips["Location"] == "https://kmsplit.vercel.app/api/trips/"
    assert root_health.status_code == 301
