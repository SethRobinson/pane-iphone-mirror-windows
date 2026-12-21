# SPDX-License-Identifier: GPL-3.0-only
"""Xcode's device screen, on Windows.

After Trust, iOS 17.4+ exposes CoreDeviceProxy over the USB service broker,
or RemotePairing over Wi-Fi once paired for it. Either tunnel carries a
display service. The phone then sends the screen as HEVC video. The browser
decodes it.
"""

from __future__ import annotations

import asyncio
import contextlib
import os
import sys
import threading
from pathlib import Path

from handset.device import developer_mode_enabled, product_version
from handset.mux import MuxError, list_devices
from handset.wifi import wifi_paired_udids, wifi_tunnel

DEVELOPER_MODE_MESSAGE = (
    "The picture stays black because Developer Mode is off. On the iPhone open Settings, "
    "Privacy & Security, Developer Mode, turn it on, and let the phone restart. After it boots, "
    "unlock it, tap Turn On, then press Show screen again."
)

MIN_IOS_MAJOR_FOR_VIDEO = 27

IOS_VIDEO_VERSION_MESSAGE = (
    "Live video mirroring needs iOS 27 or later. This iPhone does not send a display video "
    "stream on older iOS — control can still work, but the preview stays black. Update to iOS 27+ "
    "for a picture."
)

VIEW_URL = "http://127.0.0.1:8766/"


def run_worker(control, clipboard, udid: str | None, transport: str, password: str) -> None:
    """Own all per-connection state, including the process-wide userspace TCP stack."""
    if getattr(sys, "frozen", False):
        from handset import logs

        # A separate handle on pane.log would prevent rotation on Windows.
        logs.setup(Path(os.environ.get("LOCALAPPDATA", Path.home())) / "Pane", "mirror.log")
    try:
        asyncio.run(_connect(control, clipboard, udid, transport, password))
    except asyncio.CancelledError:
        pass
    except Exception as error:
        control.send({"phase": "error", "error": _plain(error)})


async def _connect(control, clipboard, udid, transport, password) -> None:
    loop, task = asyncio.get_running_loop(), asyncio.current_task()

    def watch_parent() -> None:
        try:
            while True:
                if control.recv() == "stop":
                    loop.call_soon_threadsafe(task.cancel)
        except (EOFError, OSError):
            # The window process disappeared. Never leave a listener behind.
            os._exit(0)

    threading.Thread(target=watch_parent, name="mirror-stop", daemon=True).start()
    # Lockdown probes use asyncio.run themselves and may block on a lost phone.
    info = await asyncio.to_thread(_prepare, udid, transport)
    control.send(info)
    if info["phase"] != "starting":
        return
    threading.Thread(target=_clipboard_requests, args=(clipboard,), name="mirror-clipboard", daemon=True).start()
    await _serve(info["udid"], info["transport"], password, lambda **values: control.send(values))


def _clipboard_requests(pipe) -> None:
    from handset.clipboard import clipboard_from_device, clipboard_to_device

    try:
        while True:
            direction, text = pipe.recv()
            try:
                result = clipboard_from_device() if direction == "from-device" else clipboard_to_device(text)
            except Exception:
                result = {"ok": False, "error": "Clipboard failed."}
            pipe.send(result)
    except (EOFError, OSError):
        return


def _prepare(udid: str | None, transport: str) -> dict:
    usb = _usb_udids()
    wifi = wifi_paired_udids()
    chosen = (udid or "").strip() or _only_udid(usb, wifi, transport)
    if not chosen:
        if transport == "wifi":
            return dict(phase="idle", udid=None, url=None, error="Set up Wi-Fi once with the cable plugged in.")
        return dict(phase="idle", udid=None, url=None, error="Connect the iPhone first.")

    if transport == "auto":
        transport = "usb" if chosen in usb else "wifi"
    if transport == "usb" and chosen not in usb:
        return dict(phase="error", udid=chosen, url=None, error="The iPhone is not on the cable. Plug it in or choose Wi-Fi.")
    if transport == "wifi" and chosen not in wifi:
        return dict(phase="error", udid=chosen, url=None, error="Set up Wi-Fi once with the cable plugged in.")
    if transport == "wifi" and chosen in usb:
        return dict(
            phase="error",
            udid=chosen,
            url=None,
            error=(
                "The iPhone is still plugged in, so it is not announcing itself on Wi-Fi. "
                "Choose Cable and press Start mirroring. For Wi-Fi, unplug the cable, keep the phone unlocked "
                "on the same Wi-Fi, then start again."
            ),
            transport="wifi",
        )
    if transport == "usb" and developer_mode_enabled(chosen) is False:
        return dict(phase="error", udid=chosen, url=None, error=DEVELOPER_MODE_MESSAGE)

    product_ver = product_version(chosen) if chosen in usb else None
    ios_major = _parse_ios_major(product_ver)
    if ios_major is not None and ios_major < MIN_IOS_MAJOR_FOR_VIDEO:
        return dict(
            phase="error",
            udid=chosen,
            url=None,
            error=IOS_VIDEO_VERSION_MESSAGE,
            transport=transport,
            productVersion=product_ver,
            iosMajor=ios_major,
        )

    return dict(
        phase="starting", udid=chosen, transport=transport, productVersion=product_ver, iosMajor=ios_major,
        note="Looking for the iPhone on Wi-Fi..." if transport == "wifi" else None,
    )


DISPLAY_SERVICE = "com.apple.coredevice.displayservice"


def _open_tunnel(udid: str, transport: str):
    if transport == "wifi":
        return wifi_tunnel(udid)
    from pymobiledevice3.lockdown import create_using_usbmux
    from pymobiledevice3.remote.tunnel_service import CoreDeviceTunnelProxy
    from pymobiledevice3.remote.userspace_tunnel import TunnelProvider, UserspaceRsdTunnel

    async def cable_provider():
        # A reconnect can race the USB entry disappearing. Never silently
        # switch to a network alias with the same serial number.
        lockdown = await create_using_usbmux(serial=udid, connection_type="USB")
        try:
            return TunnelProvider(await CoreDeviceTunnelProxy.create(lockdown), lockdown)
        except BaseException:
            await lockdown.close()
            raise

    return UserspaceRsdTunnel(serial=udid, provider_factory=cable_provider)


async def _serve(udid: str, transport: str, password: str, report) -> None:
    from handset.stream import PaneStreamServer
    from pymobiledevice3.services.mobile_image_mounter import auto_mount

    for attempt in range(2):
        tunnel = _open_tunnel(udid, transport)
        async with tunnel as rsd:
            if DISPLAY_SERVICE in (rsd.peer_info or {}).get("Services", {}):
                # The tunnel can notice a lost phone while the HTTP server
                # keeps waiting for clients forever. Trigger the same bounded
                # cleanup as Stop, even if server.serve() ignores cancellation.
                watcher = asyncio.create_task(_watch_disconnect(tunnel, report))
                try:
                    await _stream(rsd, PaneStreamServer, password, report)
                finally:
                    watcher.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await watcher
                return
            if attempt:
                raise RuntimeError(
                    "The developer image mounted, but the iPhone still offers no display service. "
                    "Unplug it, plug it back in, and press Show screen again."
                )
            report(note="Mounting the developer image on the iPhone. This downloads it the first time.")
            await auto_mount(rsd)


async def _watch_disconnect(tunnel, report) -> None:
    # UserspaceRsdTunnel clears rsd when the underlying transport closes.
    while tunnel.rsd is not None:
        await asyncio.sleep(1)
    report(phase="stopping", url=None, note="iPhone disconnected. Resetting the connection...")


async def _stream(rsd, ScreenStreamServer, password: str, report) -> None:
    from pymobiledevice3.remote.core_device.display_service import is_media_in_use_error

    server = ScreenStreamServer(
        rsd,
        bind="127.0.0.1",
        http_port=8766,
        # Every request to 8766 must carry this launch's password. Pane's proxy
        # adds it; web pages cannot.
        password=password,
        on_listening=lambda: report(phase="running", url=VIEW_URL, note=None),
        audio_default_on=False,
    )

    async def _eager_video_only() -> None:
        # Windows cannot decode AAC-ELD; skip eager audio so logs stay clean and
        # the display tunnel still comes up for /codec and /stream.bin.
        try:
            await server._ensure_fresh_stream(force=False)
        except Exception as error:
            if is_media_in_use_error(error):
                raise
            import logging

            logging.getLogger(__name__).warning(
                "eager video start failed (will retry on /codec)",
                exc_info=True,
            )

    server._eager_stream_start = _eager_video_only
    from handset.clipboard import bind_tunnel

    bind_tunnel(asyncio.get_running_loop(), rsd)
    try:
        await server.serve()
    finally:
        bind_tunnel(None, None)


def _usb_udids() -> list[str]:
    try:
        return [device["udid"] for device in list_devices()]
    except MuxError:
        return []


def _parse_ios_major(version: str | None) -> int | None:
    if not version:
        return None
    token = version.strip().split("-", 1)[0].split(" ", 1)[0]
    head = token.split(".", 1)[0]
    try:
        return int(head)
    except ValueError:
        return None


def _only_udid(usb: list[str] | None = None, wifi: list[str] | None = None, transport: str = "auto") -> str | None:
    usb = _usb_udids() if usb is None else usb
    wifi = wifi_paired_udids() if wifi is None else wifi
    if transport != "wifi" and len(usb) == 1:
        return usb[0]
    if transport != "usb" and len(wifi) == 1:
        return wifi[0]
    return None


def _plain(error: Exception) -> str:
    text = str(error).strip() or type(error).__name__
    name = type(error).__name__
    lower = text.lower()
    if "ios 27" in lower or "screen streaming isn't possible" in lower or "does not send" in lower:
        return IOS_VIDEO_VERSION_MESSAGE
    if name == "WifiNotFoundError":
        return text
    if name in {"ConnectionFailedToUsbmuxdError", "MuxError"} or "27015" in text or "usbmux" in text.lower():
        return "Apple Mobile Device Service is not running. Install Apple Devices, reconnect the iPhone, and tap Trust."
    if name == "UserspaceTunnelUnavailableError":
        return "This phone did not open the display tunnel. It needs iOS 17.4 or later, Trust, and Developer Mode."
    if "CoreDeviceProxy" in text or name == "InvalidServiceError":
        return "The phone did not offer its display tunnel. Turn on Developer Mode, unlock the phone, and tap Trust."
    if name == "DeviceNotFoundError":
        return "The iPhone is not on the cable. Plug it in, unlock it, and press Show screen again."
    if name in {"DeveloperModeIsNotEnabledError", "DeveloperModeError"}:
        return DEVELOPER_MODE_MESSAGE
    if "PasswordProtected" in text or "locked" in text.lower():
        return "Unlock the iPhone and keep it unlocked, then press Show screen again."
    if "PairingDialog" in text or "Trust" in text:
        return "Unlock the iPhone and tap Trust, then show the screen again."
    return text
