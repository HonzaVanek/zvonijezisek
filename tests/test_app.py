import base64
import io
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from PIL import Image

from app import create_app, ROOM_TTL, MAX_LATE_MS


class RoomTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.db = Path(self.temp.name) / "rooms.sqlite3"
        self.t = 1_800_000_000_000
        self.clock = patch("app.now_ms", side_effect=lambda: self.t)
        self.clock.start()
        self.client = TestClient(create_app(self.db, public_base="https://zvonijezisek.cz", max_rooms=4))

    def tearDown(self):
        self.client.close()
        self.clock.stop()
        self.temp.cleanup()

    @staticmethod
    def auth(token):
        return {"Authorization": "Bearer " + token}

    def create(self):
        response = self.client.post("/api/rooms", json={})
        self.assertEqual(response.status_code, 201, response.text)
        data = response.json()
        room, controller = data["controller_url"].split("#ovladac=")[1].split(".")
        self.assertEqual(room, data["room_id"])
        return data, room, controller

    def heartbeat(self, room, token, ready=True, seq=-1, status=""):
        response = self.client.post(f"/api/rooms/{room}/receiver",
                                    json={"ready": ready, "ack_seq": seq, "ack_status": status},
                                    headers=self.auth(token))
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def state(self, room, token):
        response = self.client.get(f"/api/rooms/{room}/state", headers=self.auth(token))
        self.assertEqual(response.status_code, 200, response.text)
        return response.json()

    def command(self, room, token, action, delay=0, expected=200):
        response = self.client.post(f"/api/rooms/{room}/command", json={"action": action, "delay": delay},
                                    headers=self.auth(token))
        self.assertEqual(response.status_code, expected, response.text)
        return response.json()

    def test_home_and_assets(self):
        home = self.client.get("/")
        self.assertEqual(home.status_code, 200)
        self.assertIn("Připravit zvoneček", home.text)
        self.assertIn("frame-ancestors 'none'", home.headers["Content-Security-Policy"])
        self.assertEqual(self.client.get("/assets/app.js").status_code, 200)
        self.assertIn('href="/assets/favicon.ico"', home.text)
        favicon = self.client.get("/assets/favicon.ico")
        self.assertEqual(favicon.status_code, 200)
        self.assertEqual(favicon.content[:4], b"\x00\x00\x01\x00")
        with Image.open(io.BytesIO(favicon.content)) as icon:
            self.assertIn((16, 16), icon.ico.sizes())
            self.assertIn((32, 32), icon.ico.sizes())

    def test_all_bell_presets_and_settings_order(self):
        page = self.client.get("/").text
        self.assertLess(page.index('id="bell-choice"'), page.index('id="qr"'))
        self.assertIn('option value="10" selected', page)
        file_contents = set()
        for name in ("classic", "silver", "christmas", "small", "traditional"):
            self.assertIn(f'<option value="{name}"', page)
            response = self.client.get(f"/assets/bells/{name}.mp3")
            self.assertEqual(response.status_code, 200)
            self.assertEqual(response.headers["content-type"], "audio/mpeg")
            # An ID3 tag or MPEG audio frame header; the asset must not be HTML.
            data = response.content
            self.assertTrue(data.startswith(b"ID3") or
                            (data[0] == 0xFF and data[1] & 0xE0 == 0xE0))
            self.assertGreater(len(data), 40_000)
            self.assertLess(len(data), 150_000)
            file_contents.add(data)
        self.assertEqual(len(file_contents), 5, "Each preset has distinct audio data")
        for obsolete in ("zvonecek.wav", "bells/classic.wav", "bells/silver.wav",
                         "bells/brass.wav", "bells/sleigh.wav"):
            self.assertEqual(self.client.get("/assets/" + obsolete).status_code, 404)

    def test_room_qr_and_separate_tokens(self):
        data, room, token = self.create()
        self.assertTrue(data["controller_url"].startswith("https://zvonijezisek.cz/#ovladac="))
        self.assertNotEqual(data["receiver_token"], token)
        image = Image.open(io.BytesIO(base64.b64decode(data["qr"].split(",")[1])))
        self.assertEqual(image.format, "PNG")
        self.assertGreater(image.width, 120)
        self.assertEqual(self.client.get(f"/api/rooms/{room}/state").status_code, 404)
        self.assertEqual(self.client.get(f"/api/rooms/{room}/state", headers=self.auth(data["receiver_token"])).status_code, 404)
        self.assertEqual(self.client.post(f"/api/rooms/{room}/receiver", json={"ready":True}, headers=self.auth(token)).status_code, 404)

    def test_isolation(self):
        a, room_a, token_a = self.create()
        b, room_b, token_b = self.create()
        self.heartbeat(room_a, a["receiver_token"])
        self.heartbeat(room_b, b["receiver_token"])
        self.command(room_a, token_b, "ring", expected=404)
        self.command(room_a, token_a, "ring")
        self.assertEqual(self.state(room_b, token_b)["status"], "idle")

    def test_countdown_and_acknowledgment(self):
        r, room, ctrl = self.create()
        receiver = r["receiver_token"]
        self.command(room, ctrl, "ring", expected=409)
        self.heartbeat(room, receiver)
        s = self.command(room, ctrl, "ring", 10)
        self.assertEqual(s["status"], "scheduled")
        self.assertEqual(s["remaining_ms"], 10000)
        self.t += 9900
        self.assertEqual(self.heartbeat(room,receiver)["status"], "scheduled")
        self.t += 100
        s = self.heartbeat(room, receiver)
        self.assertEqual(s["status"],"triggering")
        seq=s["seq"]
        self.heartbeat(room, receiver, seq=seq,status="playing")
        self.assertEqual(self.state(room, ctrl)["status"],"playing")
        self.heartbeat(room, receiver, seq=seq,status="done")
        self.assertEqual(self.state(room, ctrl)["status"],"done")

    def test_stop_cancels_and_ack_is_not_stale(self):
        r, room, ctrl = self.create()
        receiver = r["receiver_token"]
        self.heartbeat(room,receiver)
        old=self.command(room,ctrl,"ring",15)
        self.command(room,ctrl,"ring",0,expected=409)
        stopped=self.command(room,ctrl,"stop")
        self.assertGreater(stopped["seq"], old["seq"])
        self.t += 15000
        # A late acknowledgment from a previous ring cannot overwrite STOP.
        state=self.heartbeat(room,receiver,seq=old["seq"],status="playing")
        self.assertEqual(state["status"],"stopping")
        self.heartbeat(room,receiver,seq=stopped["seq"],status="stopped")
        self.assertEqual(self.state(room,ctrl)["status"],"stopped")

    def test_receiver_can_stop_but_not_remote_ring(self):
        r, room, ctrl=self.create()
        receiver=r["receiver_token"]
        self.heartbeat(room,receiver)
        self.command(room,receiver,"ring",expected=404)
        self.command(room,ctrl,"ring")
        self.command(room,receiver,"stop")
        self.assertEqual(self.state(room,ctrl)["kind"],"stop")

    def test_disconnected_or_late_receiver(self):
        r, room, ctrl=self.create()
        self.heartbeat(room,r["receiver_token"])
        self.command(room,ctrl,"ring",5)
        self.t += 5000 + MAX_LATE_MS + 1
        self.assertFalse(self.state(room,ctrl)["receiver_online"])
        self.assertEqual(self.heartbeat(room,r["receiver_token"])["status"],"missed")
        self.command(room,ctrl,"ring")

    def test_controller_returns_after_fifteen_minutes(self):
        r, room, ctrl = self.create()
        receiver = r["receiver_token"]
        self.heartbeat(room, receiver)
        self.assertTrue(self.state(room, ctrl)["ready"])
        # The mobile is locked/offline for 15 minutes. A receiver heartbeat
        # can still maintain readiness and must not require the phone online.
        self.t += 15 * 60 * 1000
        self.assertFalse(self.heartbeat(room, receiver)["controller_online"])
        s = self.state(room, ctrl)
        self.assertTrue(s["ready"])
        self.assertEqual(s["expires_at"], r["expires_at"])
        self.assertEqual(self.command(room, ctrl, "ring")["status"], "triggering")

    def test_receiver_can_rejoin_existing_room_after_connection_loss(self):
        r, room, ctrl = self.create()
        receiver = r["receiver_token"]
        self.heartbeat(room, receiver)
        self.t += 15 * 60 * 1000
        self.assertFalse(self.state(room, ctrl)["ready"])
        self.command(room, ctrl, "ring", expected=409)
        self.assertTrue(self.heartbeat(room, receiver)["ready"])
        self.assertEqual(self.command(room, ctrl, "ring")["status"], "triggering")

    def test_expiry_and_close(self):
        r, room, ctrl=self.create()
        self.t+=ROOM_TTL
        self.assertEqual(self.client.get(f"/api/rooms/{room}/state",headers=self.auth(ctrl)).status_code,404)
        r, room, ctrl=self.create()
        self.assertEqual(self.client.delete(f"/api/rooms/{room}",headers=self.auth(ctrl)).status_code,404)
        self.assertEqual(self.client.delete(f"/api/rooms/{room}",headers=self.auth(r["receiver_token"])).status_code,200)
        self.assertEqual(self.client.get(f"/api/rooms/{room}/state",headers=self.auth(ctrl)).status_code,404)

    def test_capacity_and_input_limits(self):
        r, room, ctrl=self.create()
        self.heartbeat(room,r["receiver_token"])
        for delay in (-1,999):
            self.command(room,ctrl,"ring",delay,expected=400)
        self.assertEqual(self.client.post("/api/rooms",data="x").status_code,415)
        self.assertEqual(self.client.post("/api/rooms",content=b"x"*4097,headers={"Content-Type":"application/json"}).status_code,413)
        for _ in range(3):self.create()
        self.assertEqual(self.client.post("/api/rooms",json={}).status_code,503)
        self.t+=ROOM_TTL
        self.create()


if __name__=="__main__":
    unittest.main()
