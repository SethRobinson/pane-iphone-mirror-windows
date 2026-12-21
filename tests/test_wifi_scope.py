# SPDX-License-Identifier: GPL-3.0-only
"""Exercise Bonjour address selection with synthetic adapters and no network."""

import asyncio
import socket
import sys
import unittest
from unittest.mock import AsyncMock, patch

import ifaddr
from pymobiledevice3 import bonjour

from handset import wifi


class WifiScopeTests(unittest.TestCase):
    link_local = "fe80::1234:abcd:1234:abcd"

    def adapters(self, platform="win32", scope=17):
        ips = [
            ifaddr.IP(("fe80::1", 0, scope), 64, "Wi-Fi"),
            ifaddr.IP(("2001:db8::1", 0, 0), 64, "Wi-Fi"),
            ifaddr.IP("192.0.2.1", 24, "Wi-Fi"),
        ]
        adapter = ifaddr.Adapter("adapter", "x" * 39, ips, index=3)
        # Restore all hooks after each test, including the module's patch flag.
        for obj, name in ((bonjour, "_bind_ipv4"), (bonjour, "_send_query_all"),
                          (bonjour._Adapters, "pick_iface_for_ip")):
            self.enterContext(patch.object(obj, name, getattr(obj, name)))
        self.enterContext(patch.object(wifi, "_bonjour_patched", False))
        with patch.object(sys, "platform", platform), patch.object(ifaddr, "get_adapters", return_value=[adapter]):
            wifi._patch_bonjour()
            return bonjour._Adapters()

    def test_packet_scope_takes_precedence(self):
        adapters = self.adapters()
        with patch.object(socket, "if_indextoname", return_value="interface"):
            self.assertEqual(adapters.pick_iface_for_ip(self.link_local, socket.AF_INET6, 42), "42")

    def test_ipv4_reply_uses_ipv6_scope_instead_of_long_adapter_description(self):
        adapters = self.adapters()
        iface = adapters.pick_iface_for_ip(self.link_local, socket.AF_INET6, None)
        host = bonjour.Address(self.link_local, iface).full_ip
        self.assertEqual(host.encode("idna"), f"{self.link_local}%17".encode("ascii"))

    def test_zero_scope_uses_adapter_index(self):
        adapters = self.adapters(scope=0)
        self.assertEqual(adapters.pick_iface_for_ip(self.link_local, socket.AF_INET6, None), "3")

    def test_other_addresses_keep_original_interface(self):
        adapters = self.adapters()
        self.assertEqual(adapters.pick_iface_for_ip("192.0.2.2", socket.AF_INET, None), "x" * 39)
        self.assertEqual(adapters.pick_iface_for_ip("2001:db8::2", socket.AF_INET6, 42), "x" * 39)

    def test_non_windows_keeps_interface_names(self):
        adapters = self.adapters(platform="linux")
        with patch.object(socket, "if_indextoname", return_value="wlan0"):
            self.assertEqual(adapters.pick_iface_for_ip(self.link_local, socket.AF_INET6, 42), "wlan0")

    def test_stop_after_first_successful_address(self):
        from pymobiledevice3.remote import tunnel_service

        service = object()
        with (
            patch.object(wifi, "_patch_bonjour"),
            patch.object(tunnel_service, "get_remote_pairing_tunnel_services", return_value=[service]) as connect,
        ):
            provider = asyncio.run(wifi.wifi_tunnel("phone").provider_factory())
        self.assertIs(provider.service, service)
        connect.assert_awaited_once_with(udid="phone", bonjour_timeout=wifi.BONJOUR_TIMEOUT, first_address_only=True)

    def test_wifi_pairing_uses_the_cable(self):
        with (
            patch("pymobiledevice3.lockdown.create_using_usbmux", return_value=AsyncMock()) as open_mux,
            patch("pymobiledevice3.remote.tunnel_service.RemotePairingLockdownService.create", return_value=AsyncMock()),
            patch.object(wifi, "wifi_paired_udids", return_value=["phone"]),
        ):
            self.assertTrue(wifi.pair_for_wifi("phone")["ok"])
        open_mux.assert_awaited_once_with(serial="phone", connection_type="USB")
