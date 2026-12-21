# SPDX-License-Identifier: GPL-3.0-only
"""Exercise the mirror supervisor with real spawned processes and no devices."""

from __future__ import annotations

import asyncio
import multiprocessing
import os
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from functools import partial
from types import SimpleNamespace
from unittest.mock import patch

from handset import screen


# Spawn imports these functions by name. Only the parent needs to patch run_worker.
def _ready(control, udid, transport):
    control.send({
        "phase": "running", "url": "fake", "udid": udid, "transport": transport,
        "note": str(os.getpid()), "productVersion": "27.1", "iosMajor": 27,
    })


def _normal_worker(control, clipboard, udid, transport, password, *, stopped=None):
    _ready(control, udid, transport)
    if control.recv() != "stop":
        raise AssertionError("Expected a stop request")
    if stopped is not None:
        stopped.set()


def _hung_worker(control, clipboard, udid, transport, password):
    _ready(control, udid, transport)
    if control.recv() == "stop":
        # Simulate a stalled device RPC during teardown. Outlast the test deadline.
        time.sleep(30)


def _starting_worker(control, clipboard, udid, transport, password):
    control.send({"phase": "starting", "note": "opening tunnel"})
    if control.recv() == "stop":
        # Simulate startup completing just as the parent requests cancellation.
        _ready(control, udid, transport)
        time.sleep(0.2)
        control.send({"phase": "error", "error": "old session"})


def _failed_worker(control, clipboard, udid, transport, password):
    control.send({"phase": "error", "error": "simulated tunnel failure"})


def _silent_worker(control, clipboard, udid, transport, password):
    # The worker exits before it can publish any status.
    return


def _reset_worker(control, clipboard, udid, transport, password, *, drops=None):
    _ready(control, udid, transport)
    if drops is None or not drops.is_set():
        if drops is not None:
            drops.set()
        control.send({"phase": "stopping", "url": None})
    else:
        control.send({"note": "reconnected"})
    if control.recv() != "stop":
        raise AssertionError("Expected stop")


def _disconnecting_worker(control, clipboard, udid, transport, password, *, closed):
    """Exercise the real worker and its cancel path with a simulated USB transport."""
    from handset import screen_worker, stream

    class Tunnel:
        async def __aenter__(self):
            self.rsd = SimpleNamespace(
                peer_info={"Services": {screen_worker.DISPLAY_SERVICE: {}}},
                service=SimpleNamespace(address=("127.0.0.1", 0)),
            )
            return self.rsd

        async def __aexit__(self, *args):
            closed.set()

    tunnel = Tunnel()

    async def simulate_stream(server):
        # Simulate the upstream listener's first background task, then lose
        # the underlying tunnel with the HTTP server still waiting.
        server._on_listening()
        await asyncio.sleep(0.15)
        tunnel.rsd = None
        await asyncio.Future()

    with (
        patch.object(screen_worker, "_usb_udids", return_value=[udid]),
        patch.object(screen_worker, "wifi_paired_udids", return_value=[]),
        patch.object(screen_worker, "developer_mode_enabled", return_value=True),
        patch.object(screen_worker, "product_version", return_value="27.1"),
        patch.object(screen_worker, "_open_tunnel", return_value=tunnel),
        patch.object(stream.PaneStreamServer, "serve", simulate_stream),
    ):
        screen_worker.run_worker(control, clipboard, udid, transport, password)


class ScreenLifecycleTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(screen, "run_worker", _normal_worker))
        self.addCleanup(self.stop_and_check_idle)

    def wait_for(self, phase, *, note=None, during=(), timeout=10):
        deadline = time.monotonic() + timeout
        while True:
            state = screen.screen_status()
            if state["phase"] == phase and (note is None or state["note"] == note):
                return state
            if during:
                self.assertIn(state["phase"], during, state)
            if time.monotonic() >= deadline:
                self.fail(f"Timed out waiting for {phase}, last state {state}")
            time.sleep(0.01)

    def start(self, udid="first", transport="usb"):
        self.assertEqual(screen.start_screen(udid, transport)["phase"], "starting")
        state = self.wait_for("running", during=("starting",))
        self.assertEqual((state["udid"], state["transport"], state["url"]), (udid, transport, "fake"))
        return state

    def stop_and_check_idle(self):
        self.assertIn(screen.stop_screen()["phase"], ("stopping", "idle"))
        idle = self.wait_for("idle", during=("stopping",))
        for key in ("udid", "transport", "url", "note", "error", "productVersion", "iosMajor"):
            self.assertIsNone(idle[key], key)
        return idle

    def test_stop_clears_state_and_allows_a_fresh_start(self):
        stopped = multiprocessing.get_context("spawn").Event()
        with patch.object(screen, "run_worker", partial(_normal_worker, stopped=stopped)):
            first = self.start()
            self.stop_and_check_idle()
        self.assertTrue(stopped.is_set(), "Worker never received the cooperative stop request")
        self.assertNotIn(int(first["note"]), {child.pid for child in multiprocessing.active_children()})
        self.start("second", "wifi")

    def test_concurrent_starts_keep_the_existing_session(self):
        active = self.start()
        with ThreadPoolExecutor(max_workers=4) as pool:
            requests = [pool.submit(screen.start_screen, "other", "wifi") for _ in range(4)]
            for request in requests:
                self.assertEqual(request.result(timeout=5), active)
        self.assertEqual(screen.screen_status(), active)

    def test_stop_during_startup_ignores_late_worker_updates(self):
        with patch.object(screen, "run_worker", _starting_worker):
            self.assertEqual(screen.start_screen("first", "usb")["phase"], "starting")
            self.wait_for("starting", note="opening tunnel")
            self.stop_and_check_idle()
        self.start("second")

    def test_hung_shutdown_is_bounded_and_reaps_the_worker(self):
        with patch.object(screen, "run_worker", _hung_worker), patch.object(screen, "_STOP_GRACE", 0.3):
            active = self.start()
            started = time.monotonic()
            self.assertEqual(screen.stop_screen()["phase"], "stopping")
            self.assertIn(screen.stop_screen()["phase"], ("stopping", "idle"))
            self.wait_for("idle", during=("stopping",), timeout=5)
            self.assertLess(time.monotonic() - started, 5)
            self.assertNotIn(int(active["note"]), {child.pid for child in multiprocessing.active_children()})
        self.start()

    def test_early_failure_can_be_cleared(self):
        with patch.object(screen, "run_worker", _failed_worker):
            self.assertEqual(screen.start_screen("first", "usb")["phase"], "starting")
            state = self.wait_for("error", during=("starting",))
            self.assertEqual(state["error"], "simulated tunnel failure")
            self.assertIsNone(state["url"])
            self.stop_and_check_idle()
        self.start()

    def test_unexpected_exit_does_not_leave_starting_state(self):
        with patch.object(screen, "run_worker", _silent_worker):
            screen.start_screen("first", "usb")
            failed = self.wait_for("error", during=("starting",))
            self.assertTrue(failed["error"])
            self.assertIsNone(failed["url"])

    def test_idle_stop_is_idempotent(self):
        idle = self.stop_and_check_idle()
        self.assertEqual(screen.stop_screen(), idle)

    def test_transport_loss_cancels_the_stream_and_releases_the_tunnel(self):
        closed = multiprocessing.get_context("spawn").Event()
        with (
            patch.object(screen, "run_worker", partial(_disconnecting_worker, closed=closed)),
            patch.object(screen, "_USB_RETRY_DELAYS", (0,)),
            patch.object(screen, "_usb_udids", return_value=["other"]),
        ):
            screen.start_screen("first", "usb")
            self.wait_for("running", during=("starting",))
            self.wait_for("idle", during=("running", "starting"))
            self.assertTrue(closed.is_set())
        self.start("second")

    def test_same_usb_phone_recovers_in_a_fresh_worker(self):
        drops = multiprocessing.get_context("spawn").Event()
        with (
            patch.object(screen, "run_worker", partial(_reset_worker, drops=drops)),
            patch.object(screen, "_USB_RETRY_DELAYS", (0,)),
            patch.object(screen, "_usb_udids", return_value=["first"]) as scan,
        ):
            screen.start_screen("first", "usb")
            live = self.wait_for("running", note="reconnected")
            self.assertEqual((live["udid"], live["transport"]), ("first", "usb"))
            scan.assert_called_once_with()

    def test_stop_during_reconnect_cancels_retry(self):
        with (
            patch.object(screen, "run_worker", _reset_worker),
            patch.object(screen, "_USB_RETRY_DELAYS", (30,)),
            patch.object(screen, "_usb_udids") as scan,
        ):
            screen.start_screen("first", "usb")
            self.wait_for("starting", note="USB connection lost. Reconnecting…")
            self.stop_and_check_idle()
            scan.assert_not_called()

    def test_persistent_usb_loss_has_a_retry_limit(self):
        with (
            patch.object(screen, "run_worker", _reset_worker),
            patch.object(screen, "_USB_RETRY_DELAYS", (0, 0)),
            patch.object(screen, "_usb_udids", return_value=["first"]) as scan,
        ):
            screen.start_screen("first", "usb")
            self.assertIn("USB", self.wait_for("error")["error"])
            self.assertEqual(scan.call_count, 2)
