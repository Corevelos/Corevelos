#!/usr/bin/env python3
"""
Corevelos Desktop Computer-Use Client & Multi-Provider Agent Adapter.

Stdlib-only Python driver for `corevelos-desktop-cua` supporting:
  1. Direct Desktop Gateway (`http://127.0.0.1:<port>`) — local Docker & in-VM loops
  2. Corevelos Control-Plane API (`COREVELOS_API_URL` + `COREVELOS_API_KEY`) — boots
     hardware-isolated KVM MicroVMs, mints signed port-6080 preview URLs, supports
     pause/resume, CoW snapshots, rollback, fork, per-tenant metadata, and clean teardown.
  3. OpenAI Agents SDK `AsyncComputer` compatible interface (`OpenAIComputerAdapter`)
     plus Anthropic & Google CUA action translators.
"""

from __future__ import annotations

import base64
import json
import os
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from typing import Any


@dataclass(frozen=True)
class CorevelosRateCard:
    """Default Corevelos standard USD rate card (micros per unit-hour)."""

    vcpu_micros_per_vcpu_hour: float = 3_600.0      # $0.0036 / vCPU-hour
    memory_micros_per_gib_hour: float = 1_440.0     # $0.00144 / GiB-hour
    storage_micros_per_gib_hour: float = 28.8       # $0.0000288 / GiB-hour

    def estimate_usd(self, *, vcpus: float, memory_gib: float, storage_gib: float, duration_sec: float) -> float:
        hours = max(0.0, duration_sec) / 3600.0
        micros = (
            vcpus * self.vcpu_micros_per_vcpu_hour * hours
            + memory_gib * self.memory_micros_per_gib_hour * hours
            + storage_gib * self.storage_micros_per_gib_hour * hours
        )
        return micros / 1_000_000.0


class DesktopError(RuntimeError):
    def __init__(self, message: str, *, status: int = 0, payload: Any = None) -> None:
        super().__init__(message)
        self.status = status
        self.payload = payload


class DesktopClient:
    """Low-latency HTTP client for the Corevelos Desktop Gateway (:6080)."""

    def __init__(
        self,
        gateway_base_url: str,
        *,
        preview_token: str | None = None,
        timeout: float = 30.0,
    ) -> None:
        self.base_url = gateway_base_url.rstrip("/")
        self.preview_token = preview_token
        self.timeout = timeout

    def _request(
        self,
        method: str,
        path: str,
        *,
        body: dict[str, Any] | None = None,
        timeout: float | None = None,
        expect_json: bool = True,
    ) -> tuple[int, Any]:
        url = f"{self.base_url}{path}"
        headers: dict[str, str] = {}
        if self.preview_token:
            headers["X-Corevelos-Preview-Token"] = self.preview_token
        data: bytes | None = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"

        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout or self.timeout) as resp:
                raw = resp.read()
                if expect_json:
                    return resp.status, json.loads(raw.decode("utf-8")) if raw else {}
                return resp.status, raw
        except urllib.error.HTTPError as err:
            raw = err.read()
            parsed: Any
            try:
                parsed = json.loads(raw.decode("utf-8"))
            except Exception:  # noqa: BLE001
                parsed = {"raw": raw.decode("utf-8", errors="ignore")}
            return err.code, parsed

    def health(self) -> dict[str, Any]:
        code, data = self._request("GET", "/cua/health")
        if code != 200:
            raise DesktopError(f"Desktop health failed ({code}): {data}", status=code, payload=data)
        return data

    def wait_ready(self, timeout_sec: float = 45.0) -> dict[str, Any]:
        deadline = time.time() + timeout_sec
        last_err: Any = None
        while time.time() < deadline:
            try:
                h = self.health()
                if h.get("ok") and h.get("services", {}).get("xfce"):
                    return h
            except Exception as err:  # noqa: BLE001
                last_err = err
            time.sleep(0.35)
        raise DesktopError(f"Desktop not ready after {timeout_sec}s: {last_err}")

    def screenshot(
        self,
        *,
        quality: int = 78,
        max_edge: int = 0,
        region: tuple[int, int, int, int] | None = None,
    ) -> dict[str, Any]:
        params = {"format": "json", "quality": str(quality)}
        if max_edge > 0:
            params["maxEdge"] = str(max_edge)
        if region is not None:
            params["region"] = ",".join(str(v) for v in region)
        qs = urllib.parse.urlencode(params)
        code, data = self._request("GET", f"/cua/screenshot?{qs}")
        if code != 200:
            raise DesktopError(f"Screenshot failed ({code}): {data}", status=code, payload=data)
        return data

    def screenshot_bytes(self, *, fmt: str = "png", quality: int = 80) -> bytes:
        code, raw = self._request(
            "GET",
            f"/cua/screenshot?format={fmt}&quality={quality}",
            expect_json=False,
        )
        if code != 200:
            raise DesktopError(f"Screenshot bytes failed ({code})", status=code)
        return raw

    def action(self, payload: dict[str, Any], *, timeout: float | None = None) -> dict[str, Any]:
        code, data = self._request("POST", "/cua/action", body=payload, timeout=timeout)
        if code not in (200, 409):
            raise DesktopError(f"Desktop action failed ({code}): {data}", status=code, payload=data)
        return data

    def click(self, x: int, y: int, *, button: str = "left", coord_space: str = "pixels", **extra: Any) -> dict[str, Any]:
        return self.action({"type": "click", "x": x, "y": y, "button": button, "coordSpace": coord_space, **extra})

    def double_click(self, x: int, y: int, *, coord_space: str = "pixels", **extra: Any) -> dict[str, Any]:
        return self.action({"type": "double_click", "x": x, "y": y, "coordSpace": coord_space, **extra})

    def right_click(self, x: int, y: int, *, coord_space: str = "pixels", **extra: Any) -> dict[str, Any]:
        return self.action({"type": "right_click", "x": x, "y": y, "coordSpace": coord_space, **extra})

    def move(self, x: int, y: int, *, coord_space: str = "pixels") -> dict[str, Any]:
        return self.action({"type": "move", "x": x, "y": y, "coordSpace": coord_space})

    def drag(self, start_x: int, start_y: int, end_x: int, end_y: int, *, coord_space: str = "pixels") -> dict[str, Any]:
        return self.action(
            {
                "type": "drag",
                "startX": start_x,
                "startY": start_y,
                "endX": end_x,
                "endY": end_y,
                "coordSpace": coord_space,
            }
        )

    def scroll(self, dy: int, *, dx: int = 0, x: int | None = None, y: int | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {"type": "scroll", "dx": dx, "dy": dy}
        if x is not None and y is not None:
            body["x"] = x
            body["y"] = y
        return self.action(body)

    def type_text(self, text: str, *, delay_ms: int = 6, **extra: Any) -> dict[str, Any]:
        return self.action({"type": "type", "text": text, "delayMs": delay_ms, **extra})

    def press(self, keys: str | list[str], **extra: Any) -> dict[str, Any]:
        return self.action({"type": "press", "keys": keys, **extra})

    def wait(self, ms: int = 400) -> dict[str, Any]:
        return self.action({"type": "wait", "ms": ms})

    def launch(self, app: str | None = None, *, command: str | None = None, args: list[str] | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {"type": "launch"}
        if app:
            body["app"] = app
        if command:
            body["command"] = command
        if args:
            body["args"] = args
        return self.action(body)

    def windows(self) -> list[dict[str, Any]]:
        return self.action({"type": "windows"}).get("result", {}).get("windows", [])

    def focus_window(self, *, window_id: str | None = None, title: str | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {"type": "focus_window"}
        if window_id:
            body["windowId"] = window_id
        if title:
            body["title"] = title
        return self.action(body)

    def clipboard_get(self) -> str:
        return self.action({"type": "clipboard_get"}).get("result", {}).get("text", "")

    def clipboard_set(self, text: str) -> dict[str, Any]:
        return self.action({"type": "clipboard_set", "text": text})

    def a11y_tree(self, *, max_nodes: int = 80) -> dict[str, Any]:
        code, data = self._request("GET", f"/cua/a11y?maxNodes={max_nodes}")
        if code != 200:
            raise DesktopError(f"a11y_tree failed ({code}): {data}", status=code, payload=data)
        return data

    def set_policy(self, policy: str, *, audit_screenshots: bool | None = None) -> dict[str, Any]:
        body: dict[str, Any] = {"approvalPolicy": policy}
        if audit_screenshots is not None:
            body["auditScreenshots"] = audit_screenshots
        code, data = self._request("POST", "/cua/policy", body=body)
        if code != 200:
            raise DesktopError(f"set_policy failed ({code}): {data}", status=code, payload=data)
        return data

    def list_approvals(self) -> list[dict[str, Any]]:
        code, data = self._request("GET", "/cua/approvals")
        if code != 200:
            raise DesktopError(f"list_approvals failed ({code}): {data}", status=code, payload=data)
        return data.get("items", [])

    def resolve_approval(self, approval_id: str, decision: str, *, resolved_by: str = "operator", note: str = "") -> dict[str, Any]:
        code, data = self._request(
            "POST",
            f"/cua/approvals/{urllib.parse.quote(approval_id, safe='')}/resolve",
            body={"decision": decision, "resolvedBy": resolved_by, "note": note},
        )
        if code != 200:
            raise DesktopError(f"resolve_approval failed ({code}): {data}", status=code, payload=data)
        return data

    def audit_log(self, *, limit: int = 100) -> dict[str, Any]:
        code, data = self._request("GET", f"/cua/audit?limit={limit}")
        if code != 200:
            raise DesktopError(f"audit_log failed ({code}): {data}", status=code, payload=data)
        return data

    def set_resolution(self, width: int, height: int) -> dict[str, Any]:
        code, data = self._request("POST", "/cua/resolution", body={"width": width, "height": height})
        if code != 200:
            raise DesktopError(f"set_resolution failed ({code}): {data}", status=code, payload=data)
        return data

    def reset(self) -> dict[str, Any]:
        code, data = self._request("POST", "/cua/reset", body={})
        if code != 200:
            raise DesktopError(f"reset failed ({code}): {data}", status=code, payload=data)
        return data

    def opensky_status(self) -> dict[str, Any]:
        _, data = self._request("GET", "/cua/opensky/status")
        return data

    def opensky_start(self) -> dict[str, Any]:
        _, data = self._request("POST", "/cua/opensky/start", body={})
        return data

    def opensky_stop(self, *, quit_app: bool = False) -> dict[str, Any]:
        _, data = self._request("POST", "/cua/opensky/stop", body={"quit": quit_app})
        return data

    def opensky_task(
        self,
        prompt: str,
        *,
        provider: str | None = None,
        model: str | None = None,
        env: dict[str, str] | None = None,
        timeout: float = 90.0,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {"prompt": prompt}
        if provider:
            body["provider"] = provider
        if model:
            body["model"] = model
        if env:
            body["env"] = env
        _, data = self._request("POST", "/cua/opensky/task", body=body, timeout=timeout)
        return data


class OpenAIComputerAdapter:
    """
    Drop-in adapter matching OpenAI Agents SDK's `Computer` / `AsyncComputer`
    tool contract (and Anthropic / Google computer-use action primitives).
    """

    environment = "linux"

    def __init__(self, desktop: DesktopClient) -> None:
        self.desktop = desktop
        h = desktop.health()
        res = h.get("resolution", {"width": 1920, "height": 1080})
        self._dimensions = (int(res["width"]), int(res["height"]))

    @property
    def dimensions(self) -> tuple[int, int]:
        return self._dimensions

    async def screenshot(self) -> str:
        shot = self.desktop.screenshot(quality=78)
        return str(shot["base64"])

    async def click(self, x: int, y: int, button: str = "left") -> None:
        self.desktop.click(x, y, button=button)

    async def double_click(self, x: int, y: int) -> None:
        self.desktop.double_click(x, y)

    async def scroll(self, x: int, y: int, scroll_x: int, scroll_y: int) -> None:
        self.desktop.scroll(scroll_y, dx=scroll_x, x=x, y=y)

    async def type(self, text: str) -> None:
        self.desktop.type_text(text)

    async def wait(self, ms: int = 1000) -> None:
        self.desktop.wait(ms)

    async def move(self, x: int, y: int) -> None:
        self.desktop.move(x, y)

    async def keypress(self, keys: list[str]) -> None:
        self.desktop.press(keys)

    async def drag(self, path: list[tuple[int, int]]) -> None:
        if len(path) >= 2:
            self.desktop.drag(path[0][0], path[0][1], path[-1][0], path[-1][1])


class CorevelosDesktopSandbox:
    """
    Full-lifecycle Corevelos API controller for `corevelos-desktop-cua` KVM MicroVMs.

    Supports creating hardware-isolated desktops (with optional `tenant_id`,
    `COREVELOS_DESKTOP_MODE`, `COREVELOS_APPROVAL_POLICY`, `autoPause`,
    `idleTimeoutSeconds`), minting signed browser URLs, executing guest commands,
    pausing/resuming, CoW snapshots, rollback, fork, and guaranteed teardown.
    """

    def __init__(
        self,
        *,
        api_url: str | None = None,
        api_key: str | None = None,
        sandbox_id: str,
        preview_url: str,
        preview_token: str,
    ) -> None:
        self.api_url = (api_url or os.environ["COREVELOS_API_URL"]).rstrip("/")
        self.api_key = api_key or os.environ["COREVELOS_API_KEY"]
        self.sandbox_id = sandbox_id
        self.preview_url = preview_url
        self.preview_token = preview_token
        gateway_base = preview_url.split("?", 1)[0].rstrip("/")
        self.desktop = DesktopClient(gateway_base, preview_token=preview_token)

    @classmethod
    def _api(cls, api_url: str, api_key: str, method: str, path: str, body: dict[str, Any] | None = None, timeout: float = 60.0) -> Any:
        url = f"{api_url.rstrip('/')}{path}"
        headers = {"Authorization": f"Bearer {api_key}"}
        data = None
        if body is not None:
            data = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
        req = urllib.request.Request(url, data=data, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw = resp.read()
                return json.loads(raw.decode("utf-8")) if raw else {}
        except urllib.error.HTTPError as err:
            raise DesktopError(
                f"Corevelos API {method} {path} -> {err.code}: {err.read().decode('utf-8', errors='ignore')}",
                status=err.code,
            ) from err

    @classmethod
    def create(
        cls,
        *,
        api_url: str | None = None,
        api_key: str | None = None,
        template: str = "corevelos-desktop-cua",
        mode: str = "standard",
        resolution: str = "1920x1080",
        approval_policy: str = "off",
        cpu: int = 2000,
        memory: int = 4096,
        timeout_seconds: int = 900,
        auto_pause: bool = True,
        auto_resume: bool = True,
        idle_timeout_seconds: int | None = 300,
        metadata: dict[str, str] | None = None,
        envs: dict[str, str] | None = None,
        network: dict[str, Any] | None = None,
    ) -> "CorevelosDesktopSandbox":
        resolved_url = (api_url or os.environ["COREVELOS_API_URL"]).rstrip("/")
        resolved_key = api_key or os.environ["COREVELOS_API_KEY"]
        merged_envs = {
            "COREVELOS_DESKTOP_MODE": mode,
            "COREVELOS_RESOLUTION": resolution,
            "COREVELOS_APPROVAL_POLICY": approval_policy,
            **(envs or {}),
        }
        payload: dict[str, Any] = {
            "template": template,
            "cpu": cpu,
            "memory": memory,
            "timeoutSeconds": timeout_seconds,
            "autoPause": auto_pause,
            "autoResume": auto_resume,
            "exposure": "restricted",
            "envs": merged_envs,
        }
        if idle_timeout_seconds is not None:
            payload["idleTimeoutSeconds"] = idle_timeout_seconds
        if metadata:
            payload["metadata"] = metadata
        if network:
            payload["network"] = network

        created = cls._api(resolved_url, resolved_key, "POST", "/api/v1/sandboxes", payload, timeout=120.0)
        sandbox_id = created["sandboxId"]
        minted = cls._api(
            resolved_url,
            resolved_key,
            "POST",
            f"/api/v1/sandboxes/{urllib.parse.quote(sandbox_id, safe='')}/preview-token",
            {"port": 6080, "ttlSeconds": 3600},
        )
        sb = cls(
            api_url=resolved_url,
            api_key=resolved_key,
            sandbox_id=sandbox_id,
            preview_url=minted["url"],
            preview_token=minted["token"],
        )
        sb.desktop.wait_ready(timeout_sec=60.0)
        return sb

    def run_command(self, cmd: str, *, timeout_ms: int = 30_000) -> dict[str, Any]:
        return self._api(
            self.api_url,
            self.api_key,
            "POST",
            f"/api/v1/sandboxes/{urllib.parse.quote(self.sandbox_id, safe='')}/commands",
            {"cmd": cmd, "timeoutMs": timeout_ms},
            timeout=(timeout_ms / 1000.0) + 15.0,
        )

    def pause(self) -> dict[str, Any]:
        return self._api(self.api_url, self.api_key, "POST", f"/api/v1/sandboxes/{urllib.parse.quote(self.sandbox_id, safe='')}/pause", {})

    def resume(self) -> dict[str, Any]:
        return self._api(self.api_url, self.api_key, "POST", f"/api/v1/sandboxes/{urllib.parse.quote(self.sandbox_id, safe='')}/resume", {})

    def create_snapshot(self, name: str, *, mode: str = "full") -> dict[str, Any]:
        return self._api(
            self.api_url,
            self.api_key,
            "POST",
            f"/api/v1/sandboxes/{urllib.parse.quote(self.sandbox_id, safe='')}/snapshots",
            {"name": name, "mode": mode},
            timeout=180.0,
        )

    def rollback(self, snapshot_id: str) -> dict[str, Any]:
        return self._api(
            self.api_url,
            self.api_key,
            "POST",
            f"/api/v1/sandboxes/{urllib.parse.quote(self.sandbox_id, safe='')}/rollback",
            {"snapshotId": snapshot_id},
            timeout=120.0,
        )

    def fork(self, *, metadata: dict[str, str] | None = None) -> "CorevelosDesktopSandbox":
        forked = self._api(
            self.api_url,
            self.api_key,
            "POST",
            f"/api/v1/sandboxes/{urllib.parse.quote(self.sandbox_id, safe='')}/fork",
            {"metadata": metadata or {}},
            timeout=120.0,
        )
        child_id = forked["sandboxId"]
        minted = self._api(
            self.api_url,
            self.api_key,
            "POST",
            f"/api/v1/sandboxes/{urllib.parse.quote(child_id, safe='')}/preview-token",
            {"port": 6080, "ttlSeconds": 3600},
        )
        sb = CorevelosDesktopSandbox(
            api_url=self.api_url,
            api_key=self.api_key,
            sandbox_id=child_id,
            preview_url=minted["url"],
            preview_token=minted["token"],
        )
        sb.desktop.wait_ready(timeout_sec=60.0)
        return sb

    def kill(self) -> None:
        try:
            self._api(self.api_url, self.api_key, "DELETE", f"/api/v1/sandboxes/{urllib.parse.quote(self.sandbox_id, safe='')}")
        except DesktopError:
            pass
