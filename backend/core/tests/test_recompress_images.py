"""Tests del comando `recompress_images`.

Contexto: las fotos se guardan como data URI base64 y viajan dentro de cada
respuesta de la API. Las que se subieron con la compresión vieja del frontend
(1200px, calidad 0.82) pesan 100-380 KB cada una, y por eso un /auth/me llegó a
pesar 232 KB y el dashboard de un vehículo 694 KB. Este comando las pasa por
los mismos límites que hoy usa el frontend.
"""

import base64
import io
import json

import pytest
from django.core.cache import cache
from django.core.management import call_command
from PIL import ExifTags, Image, ImageFilter

from core.models import Group
from core.validators import MAX_IMAGE_DATA_URI_BYTES

pytestmark = pytest.mark.django_db


def data_uri_de(width, height, quality=95):
    """Arma un data URI JPEG real que se parezca a una foto.

    No usamos un color plano: uno solo pesa 1.5 KB y no representaría nada. Con
    nubes de ruido, una foto de 1200px queda en el orden de los cientos de KB,
    que es lo que pasaba en producción.
    """
    img = Image.effect_noise((width // 3, height // 3), 40).resize(
        (width, height), Image.Resampling.BICUBIC
    )
    img = img.filter(ImageFilter.GaussianBlur(1.2))
    buffer = io.BytesIO()
    img.save(buffer, format="JPEG", quality=quality)
    return "data:image/jpeg;base64," + base64.b64encode(buffer.getvalue()).decode()


def dimensiones_de(data_uri):
    payload = data_uri.partition(",")[2]
    with Image.open(io.BytesIO(base64.b64decode(payload))) as img:
        return img.size


def a_data_uri(img, formato, **opciones):
    buffer = io.BytesIO()
    img.save(buffer, format=formato, **opciones)
    payload = base64.b64encode(buffer.getvalue()).decode()
    return f"data:image/{formato.lower()};base64,{payload}"


def abrir(data_uri):
    img = Image.open(io.BytesIO(base64.b64decode(data_uri.partition(",")[2])))
    img.load()
    return img


def foto_acostada(orientacion):
    """JPEG de 1200x900 con la esquina superior izquierda roja y rotación EXIF."""
    img = Image.effect_noise((1200, 900), 40).convert("RGB")
    img.paste((255, 0, 0), (0, 0, 600, 450))
    exif = Image.Exif()
    exif[ExifTags.Base.Orientation] = orientacion
    return a_data_uri(img, "JPEG", quality=95, exif=exif)


def png_mitad_transparente(modo):
    """PNG de 600x600: izquierda con ruido gris, derecha negro transparente."""
    ruido = Image.effect_noise((600, 600), 40)
    derecha = (300, 0, 600, 600)
    if modo == "P":
        # el índice 0 (negro) es el transparente, como en un PNG con paleta
        img = ruido.point(lambda gris: max(gris, 1))
        img.paste(0, derecha)
        img.putpalette([canal for gris in range(256) for canal in (gris, gris, gris)])
        return a_data_uri(img, "PNG", transparency=0)
    alpha = Image.new("L", ruido.size, 255)
    alpha.paste(0, derecha)
    ruido.paste(0, derecha)
    img = ruido.convert(modo)
    img.putalpha(alpha)
    return a_data_uri(img, "PNG")


class TestRecomprimirFotos:
    def test_achica_un_avatar_de_1200px(self, family):
        """1200px es lo que producía la compresión vieja: tiene que bajar a 320."""
        user = family["owner"]
        user.avatar_url = data_uri_de(1200, 1200)
        user.save()

        call_command("recompress_images")

        user.refresh_from_db()
        assert dimensiones_de(user.avatar_url) == (320, 320)
        assert user.avatar_url.startswith("data:image/jpeg;base64,")

    def test_achica_el_avatar_de_un_grupo(self, family):
        family["group"].avatar_url = data_uri_de(1200, 900)
        family["group"].save()

        call_command("recompress_images")

        family["group"].refresh_from_db()
        assert dimensiones_de(family["group"].avatar_url) == (480, 360)

    def test_achica_la_foto_de_un_vehiculo(self, vehicle):
        vehicle.photo_url = data_uri_de(1200, 900)
        vehicle.save()

        call_command("recompress_images")

        vehicle.refresh_from_db()
        assert dimensiones_de(vehicle.photo_url) == (900, 675)

    def test_no_escala_hacia_arriba(self, family):
        """Una foto de 100px no se agranda (y desde luego no se infla)."""
        user = family["owner"]
        original = data_uri_de(100, 100)
        user.avatar_url = original
        user.save()

        call_command("recompress_images")

        user.refresh_from_db()
        assert dimensiones_de(user.avatar_url) == (100, 100)
        assert len(user.avatar_url) <= len(original)

    def test_una_imagen_ya_liviana_no_se_toca(self, family):
        """Re-codificar de más es pérdida de calidad gratis.

        Esta foto ya es un avatar de 320px y estáTan comprimida que volver a
        pasarla por el encoder solo la empeoraría, así que el comando la deja
        como está.
        """
        user = family["owner"]
        original = data_uri_de(320, 320, quality=25)
        user.avatar_url = original
        user.save()

        call_command("recompress_images")

        user.refresh_from_db()
        assert user.avatar_url == original

    def test_deja_intactas_las_urls_externas(self, family):
        user = family["owner"]
        url = "https://lh3.googleusercontent.com/a/abc123"
        user.avatar_url = url
        user.save()

        call_command("recompress_images")

        user.refresh_from_db()
        assert user.avatar_url == url

    def test_dry_run_no_escribe(self, family):
        user = family["owner"]
        user.avatar_url = data_uri_de(1200, 1200)
        user.save()
        original = user.avatar_url

        call_command("recompress_images", "--dry-run")

        user.refresh_from_db()
        assert user.avatar_url == original

    def test_una_foto_corrupta_no_rompe_el_comando(self, family, vehicle):
        user = family["owner"]
        rota = "data:image/jpeg;base64,no-soy-una-imagen"
        user.avatar_url = rota
        user.save()
        vehicle.photo_url = data_uri_de(1200, 1200)
        vehicle.save()

        call_command("recompress_images")

        user.refresh_from_db()
        vehicle.refresh_from_db()
        assert user.avatar_url == rota
        assert dimensiones_de(vehicle.photo_url) == (900, 900)

    @pytest.mark.parametrize(
        ("orientacion", "medida", "esquina_roja"),
        [
            (3, (320, 240), (240, 180)),  # 180°: abajo a la derecha
            (6, (240, 320), (180, 80)),  # 90° horario: arriba a la derecha
            (8, (240, 320), (60, 240)),  # 90° antihorario: abajo a la izquierda
        ],
    )
    def test_endereza_un_jpeg_con_rotacion_exif(self, family, orientacion, medida, esquina_roja):
        """El celular guarda la foto acostada y anota en EXIF cómo girarla.

        El JPEG nuevo no lleva EXIF, así que los píxeles tienen que quedar ya
        derechos: se mira la medida y también en qué esquina terminó el rojo.
        """
        user = family["owner"]
        user.avatar_url = foto_acostada(orientacion)
        user.save()

        call_command("recompress_images")

        user.refresh_from_db()
        img = abrir(user.avatar_url)
        assert img.size == medida
        assert ExifTags.Base.Orientation not in img.getexif()
        opuesta = (medida[0] - esquina_roja[0], medida[1] - esquina_roja[1])
        rojo, verde, azul = img.getpixel(esquina_roja)
        assert rojo > 200 and verde < 60 and azul < 60
        rojo, verde, azul = img.getpixel(opuesta)
        assert abs(rojo - verde) < 40 and abs(rojo - azul) < 40

    @pytest.mark.parametrize("modo", ["RGBA", "LA", "P"])
    def test_un_png_con_transparencia_queda_sobre_blanco(self, family, modo):
        """JPEG no tiene alpha: lo transparente tiene que quedar blanco, no negro."""
        original = png_mitad_transparente(modo)
        assert abrir(original).mode == modo  # que el PNG sea del tipo que se quiere probar
        user = family["owner"]
        user.avatar_url = original
        user.save()

        call_command("recompress_images")

        user.refresh_from_db()
        assert user.avatar_url.startswith("data:image/jpeg;base64,")
        img = abrir(user.avatar_url)
        assert (img.mode, img.size) == ("RGB", (320, 320))
        assert min(img.getpixel((240, 160))) > 240  # la mitad transparente
        assert max(img.getpixel((80, 160))) < 220  # la mitad opaca sigue siendo la foto


class TestPayloadDespuesDeRecomprimir:
    def test_el_dashboard_deja_de_pesar_lo_que_eran_las_fotos(self, family, vehicle):
        """La razón de todo esto: el dashboard es la request más pesada de la app.

        Antes de recomprimir, este payload era casi todo base64 de fotos: medido
        en 210 KiB de los cuales 198 KiB eran imágenes, y la pantalla ni siquiera
        dibuja ninguna.
        """
        vehicle.photo_url = data_uri_de(1200, 1200)
        vehicle.save()
        Group.objects.filter(pk=vehicle.group_id).update(avatar_url=data_uri_de(1200, 1200))
        for user in (family["owner"], family["admin"], family["member"]):
            user.avatar_url = data_uri_de(1200, 1200)
            user.save()

        cliente = auth_client(family["owner"])
        antes = len(json.dumps(cliente.get(f"/api/vehicles/{vehicle.id}/dashboard/").data))

        call_command("recompress_images")
        cache.clear()  # el dashboard se cachea 300s: hay que invalidarla
        despues = len(json.dumps(cliente.get(f"/api/vehicles/{vehicle.id}/dashboard/").data))

        vehicle.refresh_from_db()
        assert len(vehicle.photo_url) < MAX_IMAGE_DATA_URI_BYTES
        assert despues < antes / 2

    def test_auth_me_deja_de_ser_una_foto(self, family):
        """/auth/me llegó a pesar 232 KiB: era, casi entero, un avatar."""
        user = family["owner"]
        user.avatar_url = data_uri_de(1200, 1200)
        user.save()

        cliente = auth_client(user)
        antes = len(json.dumps(cliente.get("/api/auth/me/").data))
        assert antes > 100_000  # la foto se comía la respuesta entera

        call_command("recompress_images")
        user.refresh_from_db()  # el objeto en memoria quedó con la foto vieja
        despues = len(json.dumps(cliente.get("/api/auth/me/").data))

        assert despues < antes / 5


def auth_client(user):
    from rest_framework.test import APIClient

    client = APIClient()
    client.force_authenticate(user=user)
    return client
