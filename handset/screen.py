# SPDX-License-Identifier: GPL-3.0-only
"""One disposable iPhone connection at a time, independent of Pane's window."""

from __future__ import annotations

import http.client
import logging
import multiprocessing
import threading
from contextlib import ExitStack

from handset.screen_worker import _usb_udids, run_worker
from handset.security import UPSTREAM_PASSWORD, upstream_authorization

# Give the display service time to release its session normally. The transport
# can hang indefinitely when a phone vanishes, even during asyncio shutdown.
_STOP_GRACE = 10
_USB_RETRY_DELAYS = (1, 2)
_LOCK = threading.Lock()
_IDLE = {
    "phase": "idle",
    "udid": None,
    "url": None,
    "error": None,
    "note": None,
    "transport": None,
    "productVersion": None,
    "iosMajor": None,
}
_STATE = dict(_IDLE)
_active: _Session | None = None


def screen_status() -> dict:
    with _LOCK:
        return dict(_STATE)


def start_screen(udid: str | None, transport: str = "auto") -> dict:
    global _active
    with _LOCK:
        if _active is None:
            session = _Session(udid, transport)
            session.start()
            _active = session
            _STATE.update(_IDLE, phase="starting", udid=udid, transport=transport)
        return dict(_STATE)


def stop_screen() -> dict:
    """Block proxy traffic immediately. Never wait for a device in the HTTP handler."""
    with _LOCK:
        if _active is None:
            _STATE.update(_IDLE)
        else:
            _STATE.update(phase="stopping", url=None, note="Resetting the device connection...")
            _active.stop.set()
        return dict(_STATE)


def shutdown_screen() -> None:
    stop_screen()
    with _LOCK:
        session = _active
    if session is not None:
        session.join(_STOP_GRACE + 2)


class _Session(threading.Thread):
    def __init__(self, udid: str | None, transport: str) -> None:
        super().__init__(name="handset-screen", daemon=True)
        self.udid, self.transport = udid, transport
        self.stop = threading.Event()
        self.clipboard_lock = threading.Lock()
        self.clipboard = None

    def run(self) -> None:
        global _active
        try:
            result = self._run_session()
        except Exception:
            logging.exception("Screen worker failed")
            result = {"phase": "error", "error": "Could not run mirroring. Try starting again."}
        with _LOCK:
            # The old worker must be gone before a new one can bind 8766.
            if _active is self:
                _active = None
                _STATE.update(_IDLE)
                if not self.stop.is_set():
                    _STATE.update(result)

    def _run_session(self) -> dict:
        # Retry only a previously live USB session. An explicit stop, a
        # missing phone or an authorization failure must not trigger a start.
        for delay in (*_USB_RETRY_DELAYS, None):
            result = self._supervise()
            if result is not None:
                return result
            if self.transport != "usb" or self.stop.is_set():
                return {}
            if delay is None:
                break
            if self.stop.wait(delay) or self.udid not in _usb_udids():
                return {}
        return {"phase": "error", "error": "USB connection keeps dropping. Check the cable and start again."}

    def _supervise(self) -> dict | None:
        ctx = multiprocessing.get_context("spawn")
        with ExitStack() as resources:
            control, events = ctx.Pipe()
            self.clipboard, requests = ctx.Pipe()
            for pipe in (control, events, self.clipboard, requests):
                resources.enter_context(pipe)
            if self.stop.is_set():
                return {}
            # The launch password travels in the private spawn pipe, never argv.
            worker = ctx.Process(
                name="pane-mirror", target=run_worker, daemon=True,
                args=(events, requests, self.udid, self.transport, UPSTREAM_PASSWORD),
            )
            worker.start()
            events.close()
            requests.close()
            live = False
            disconnected = False
            try:
                while not self.stop.is_set():
                    if not control.poll(0.1):
                        continue
                    update = control.recv()
                    if update.get("phase") in ("idle", "error"):
                        return update
                    if update.get("phase") == "stopping":
                        disconnected = True
                        break
                    with _LOCK:
                        if not self.stop.is_set():
                            _STATE.update(update)
                            if update.get("phase") == "running":
                                live = True
                                self.udid, self.transport = _STATE["udid"], _STATE["transport"]
            except (EOFError, OSError):
                pass
            finally:
                with _LOCK:
                    if (live or disconnected) and not self.stop.is_set():
                        if live and self.transport == "usb":
                            _STATE.update(phase="starting", url=None, note="USB connection lost. Reconnecting…")
                        else:
                            _STATE.update(phase="stopping", url=None, note="Closing the connection…")
                if self.stop.is_set() or disconnected:
                    try:
                        control.send("stop")
                    except (EOFError, OSError):
                        pass
                worker.join(_STOP_GRACE)
                if worker.is_alive():
                    logging.warning("Screen worker did not shut down in time, resetting it")
                    worker.terminate()
                    worker.join()
                worker.close()
        if live:
            return None
        return {"phase": "error", "error": "The screen stream stopped. Start mirroring again."}


def restart_screen(udid: str | None = None) -> dict:
    """Refresh a live video stream. A late refresh must never start a new session."""
    with _LOCK:
        session = _active
    succeeded = False
    for path in ("/restart", "/pli"):
        with _LOCK:
            if _active is not session or _STATE["phase"] != "running":
                return dict(_STATE)
        conn = http.client.HTTPConnection("127.0.0.1", 8766, timeout=5)
        try:
            conn.request("POST", path, body=b"", headers={"Authorization": upstream_authorization()})
            response = conn.getresponse()
            response.read()
            if 200 <= response.status < 300:
                succeeded = True
        except (OSError, http.client.HTTPException):
            continue
        finally:
            conn.close()
    with _LOCK:
        result = dict(_STATE)
        if _active is session and result["phase"] == "running" and not succeeded:
            result["error"] = "The stream did not respond. Stop mirroring, then start again."
        return result


def _clipboard_request(direction: str, text: str | None = None) -> dict:
    # Separate from stop/status so a busy pasteboard can never block a reset.
    with _LOCK:
        session = _active
    if session is None:
        return {"ok": False, "error": "Start mirroring first."}
    with session.clipboard_lock:
        with _LOCK:
            if session is not _active or _STATE["phase"] != "running":
                return {"ok": False, "error": "Start mirroring first."}
        try:
            session.clipboard.send((direction, text))
            return session.clipboard.recv()
        except (EOFError, OSError):
            return {"ok": False, "error": "The screen connection closed."}


def clipboard_from_device() -> dict:
    return _clipboard_request("from-device")


def clipboard_to_device(text: str | None = None) -> dict:
    return _clipboard_request("to-device", text)
