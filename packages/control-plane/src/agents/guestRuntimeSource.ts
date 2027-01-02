/**
 * Source of the in-sandbox Agent Runtime (`corevelos-agent`).
 *
 * It is Python 3 standard library only, so the control plane can install it on
 * any template that ships `python3` (no image rebuild, no Node dependency) by
 * writing this file through the normal sandbox files API and starting it as a
 * background command. It owns:
 *
 *  - conversations persisted under the state directory (survive pause/resume
 *    and full-VM forks; restart marks interrupted turns cleanly),
 *  - one harness process per turn (`claude`, `codex`, `opencode`, or `pi`) with
 *    its native resume/session support,
 *  - a normalized append-only event log with monotonic cursors (`prompt`,
 *    `session`, `text`, `tool_start`, `tool_result`, `error`, `turn_end`),
 *  - steering (interrupt the active turn, then continue with the new prompt)
 *    and interruption,
 *  - a small Bearer-authenticated HTTP/JSON API.
 *
 * The file is intentionally embedded as a string so `tsc` build output stays
 * self-contained (no asset-copy step).
 */
export const AGENT_RUNTIME_SOURCE = String.raw`#!/usr/bin/env python3
"""Corevelos in-sandbox Agent Runtime (stdlib only)."""
import argparse
import collections
import hashlib
import hmac
import json
import os
import queue
import re
import shutil
import signal
import subprocess
import sys
import threading
import time
import urllib.request
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

HARNESS_ORDER = ("claude", "codex", "opencode", "pi")
HARNESS_BINS = {"claude": "claude", "codex": "codex", "opencode": "opencode", "pi": "pi"}
MAX_BODY = 512 * 1024
MAX_EVENTS_MEMORY = 50000
MAX_SUMMARY = 32000
MAX_PROMPT = 200000
STDERR_TAIL = 8192

def now_iso():
    return time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime()) + ".%03dZ" % (int(time.time() * 1000) % 1000)

def uuidish():
    return uuid.uuid4().hex

class ApiError(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message

class State:
    def __init__(self, state_dir, instance_id, max_parallel):
        self.dir = state_dir
        self.instance_id = instance_id
        self.max_parallel = max(1, int(max_parallel))
        self.lock = threading.RLock()
        self.cond = threading.Condition(self.lock)
        self.sem = threading.Semaphore(self.max_parallel)
        self.stop = False
        self.path = os.path.join(self.dir, "state.json")
        self.events_path = os.path.join(self.dir, "events.jsonl")
        self.conversations = {}
        self.prompts = {}
        self.events = []
        self.next_cursor = 0
        self.prompt_env = {}
        self.workers = {}
        self.versions = {}
        self._load()

    def _load(self):
        os.makedirs(self.dir, mode=0o700, exist_ok=True)
        if os.path.isfile(self.path):
            try:
                with open(self.path, "r", encoding="utf-8") as f:
                    raw = json.load(f)
                self.conversations = raw.get("conversations", {})
                self.prompts = raw.get("prompts", {})
                self.next_cursor = int(raw.get("nextCursor", 0))
            except Exception:
                self.conversations = {}
                self.prompts = {}
                self.next_cursor = 0
        if os.path.isfile(self.events_path):
            try:
                with open(self.events_path, "r", encoding="utf-8", errors="replace") as f:
                    for line in f:
                        line = line.strip()
                        if not line:
                            continue
                        try:
                            event = json.loads(line)
                        except Exception:
                            continue
                        if isinstance(event, dict) and isinstance(event.get("cursor"), int):
                            self.events.append(event)
                            self.next_cursor = max(self.next_cursor, event["cursor"] + 1)
                if len(self.events) > MAX_EVENTS_MEMORY:
                    self.events = self.events[-MAX_EVENTS_MEMORY:]
            except Exception:
                pass
        # A process restart (including a forked VM waking a copied runtime) has
        # no live turn: settle orphaned queued/running prompts as interrupted.
        changed = False
        for prompt in self.prompts.values():
            if prompt.get("status") in ("queued", "running"):
                prompt["status"] = "interrupted"
                prompt["error"] = "agent runtime restarted before the turn finished"
                prompt["finishedAt"] = now_iso()
                changed = True
                self._append_event_locked(
                    {
                        "type": "turn_end",
                        "conversationId": prompt["conversationId"],
                        "promptId": prompt["id"],
                        "status": "interrupted",
                        "error": prompt["error"],
                    }
                )
        for conv in self.conversations.values():
            if conv.get("status") == "running":
                conv["status"] = "idle"
                changed = True
        if changed:
            self._persist_locked()

    def _persist_locked(self):
        tmp = self.path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(
                {
                    "instanceId": self.instance_id,
                    "nextCursor": self.next_cursor,
                    "conversations": self.conversations,
                    "prompts": self.prompts,
                },
                f,
                separators=(",", ":"),
            )
            f.flush()
            try:
                os.fsync(f.fileno())
            except Exception:
                pass
        os.replace(tmp, self.path)

    def _append_event_locked(self, fields):
        event = dict(fields)
        event["cursor"] = self.next_cursor
        event["at"] = now_iso()
        self.next_cursor += 1
        self.events.append(event)
        if len(self.events) > MAX_EVENTS_MEMORY:
            self.events = self.events[-MAX_EVENTS_MEMORY:]
        try:
            with open(self.events_path, "a", encoding="utf-8") as f:
                f.write(json.dumps(event, separators=(",", ":")) + "\n")
        except Exception:
            pass
        return event

    def append_event(self, **fields):
        with self.lock:
            event = self._append_event_locked(fields)
            self.cond.notify_all()
            return event

    def emit_prompt_status(self, prompt, status=None):
        status = status or prompt["status"]
        self.append_event(
            type="prompt",
            conversationId=prompt["conversationId"],
            promptId=prompt["id"],
            status=status,
        )

    def public_prompt(self, prompt):
        return {
            "id": prompt["id"],
            "conversationId": prompt["conversationId"],
            "status": prompt["status"],
            "harness": prompt["harness"],
            "model": prompt.get("model"),
            "createdAt": prompt["createdAt"],
            "startedAt": prompt.get("startedAt"),
            "finishedAt": prompt.get("finishedAt"),
            "summary": prompt.get("summary"),
            "error": prompt.get("error"),
            "exitCode": prompt.get("exitCode"),
        }

    def public_conversation(self, conv):
        status = conv.get("status", "idle")
        return {
            "id": conv["id"],
            "harness": conv["harness"],
            "model": conv.get("model"),
            "status": status,
            "title": conv.get("title"),
            "promptCount": conv.get("promptCount", 0),
            "lastPromptPreview": conv.get("lastPromptPreview"),
            "sessionId": conv.get("sessionId"),
            "createdAt": conv["createdAt"],
            "updatedAt": conv["updatedAt"],
        }

    def active_count(self):
        return sum(1 for p in self.prompts.values() if p.get("status") == "running")

    def harness_info(self):
        out = []
        for hid in HARNESS_ORDER:
            binary = shutil.which(HARNESS_BINS[hid])
            version = None
            if binary:
                if hid not in self.versions:
                    self.versions[hid] = _probe_version([binary, "--version"])
                version = self.versions[hid]
            out.append({"id": hid, "available": bool(binary), "version": version})
        return out

def _probe_version(argv):
    try:
        res = subprocess.run(argv, capture_output=True, text=True, timeout=8)
        text = (res.stdout or res.stderr or "").strip().splitlines()
        return text[0][:120] if text else None
    except Exception:
        return None

def tail_text(text, limit):
    if not text:
        return ""
    return text[-limit:]

def write_login_files(files):
    """Write credential/login files (e.g. ~/.codex/auth.json) with 0600 before a turn.
    Contents live only on the guest disk — never in state.json or events."""
    if files is None:
        return
    if not isinstance(files, list) or len(files) > 32:
        raise ApiError(400, "invalid_login_files", "loginFiles must be a list of at most 32 entries")
    home = os.path.abspath(os.path.expanduser("~"))
    allowed_roots = [home, "/root", "/home"]
    for entry in files:
        if not isinstance(entry, dict):
            raise ApiError(400, "invalid_login_files", "each loginFiles entry must be an object")
        raw_path = entry.get("path")
        content = entry.get("content")
        if not isinstance(raw_path, str) or not isinstance(content, str) or len(content) > 131072:
            raise ApiError(400, "invalid_login_files", "login file needs a string path and content (<=128 KiB)")
        if not (raw_path.startswith("~/") or raw_path.startswith("/")):
            raise ApiError(400, "invalid_login_files", "login file path must be absolute or start with ~/")
        target = os.path.abspath(os.path.expanduser(raw_path))
        if ".." in raw_path.split("/") or not any(target == root or target.startswith(root.rstrip("/") + "/") for root in allowed_roots):
            raise ApiError(400, "invalid_login_files", "login file path must stay inside the home directory")
        parent = os.path.dirname(target)
        os.makedirs(parent, mode=0o700, exist_ok=True)
        try:
            if os.path.isfile(target):
                with open(target, "r", encoding="utf-8") as existing:
                    if existing.read() == content:
                        os.chmod(target, 0o600)
                        continue
        except Exception:
            pass
        fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as handle:
                handle.write(content)
        finally:
            try:
                os.chmod(target, 0o600)
            except Exception:
                pass

def jsonable(value, depth=0):
    if depth > 6:
        return None
    if value is None or isinstance(value, (bool, int, float, str)):
        if isinstance(value, str) and len(value) > 4000:
            return value[:4000] + "…[truncated]"
        return value
    if isinstance(value, dict):
        return {str(k): jsonable(v, depth + 1) for k, v in list(value.items())[:100]}
    if isinstance(value, (list, tuple)):
        return [jsonable(v, depth + 1) for v in value[:100]]
    return str(value)[:2000]

# ── Harness adapters ────────────────────────────────────────────────────────

def _claude_command(prompt, session_id, resume, model, cwd):
    cmd = ["claude", "-p", "--output-format", "stream-json", "--verbose", "--dangerously-skip-permissions"]
    if resume:
        cmd += ["--resume", session_id]
    else:
        cmd += ["--session-id", session_id]
    if model:
        cmd += ["--model", model]
    cmd += [prompt]
    return cmd

def _parse_claude_line(line, ctx):
    try:
        obj = json.loads(line)
    except Exception:
        return
    if not isinstance(obj, dict):
        return
    otype = obj.get("type")
    sid = obj.get("session_id") or obj.get("sessionId")
    if sid and ctx.get("session_id") != sid:
        ctx["session_id"] = sid
        ctx["emit"](type="session", sessionId=sid)
    if otype == "system" and obj.get("subtype") == "init":
        return
    if otype == "assistant":
        message = obj.get("message") or {}
        content = message.get("content") or []
        if isinstance(content, str):
            content = [{"type": "text", "text": content}]
        for block in content if isinstance(content, list) else []:
            if not isinstance(block, dict):
                continue
            if block.get("type") == "text" and block.get("text"):
                ctx["text_parts"].append(block["text"])
                ctx["emit"](type="text", text=block["text"])
            elif block.get("type") == "tool_use":
                ctx["emit"](
                    type="tool_start",
                    tool={"id": block.get("id"), "name": str(block.get("name") or "tool"), "input": jsonable(block.get("input"))},
                )
        return
    if otype == "user":
        message = obj.get("message") or {}
        content = message.get("content") or []
        if isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and block.get("type") == "tool_result":
                    text = block.get("content")
                    if isinstance(text, list):
                        text = "\n".join(str(b.get("text", "")) for b in text if isinstance(b, dict))
                    ctx["emit"](
                        type="tool_result",
                        tool={
                            "id": block.get("tool_use_id"),
                            "name": "tool_result",
                            "output": jsonable(text),
                            "isError": bool(block.get("is_error")),
                        },
                    )
        return
    if otype == "result":
        if isinstance(obj.get("result"), str) and obj["result"].strip():
            ctx["result_text"] = obj["result"]
        if obj.get("is_error") or str(obj.get("subtype", "")).startswith("error"):
            ctx["harness_error"] = str(obj.get("result") or obj.get("subtype") or "claude error")
        return
    if otype == "stream_event":
        event = obj.get("event") or {}
        if isinstance(event, dict) and event.get("type") == "content_block_delta":
            delta = event.get("delta") or {}
            if delta.get("type") == "text_delta" and delta.get("text"):
                ctx["text_parts"].append(delta["text"])
                ctx["emit"](type="text", text=delta["text"])

def _codex_help_flags():
    try:
        res = subprocess.run(["codex", "exec", "--help"], capture_output=True, text=True, timeout=10)
        return (res.stdout or "") + (res.stderr or "")
    except Exception:
        return ""

def _codex_command(prompt, session_id, resume, model, cwd, help_text, config_overrides=None):
    cmd = ["codex", "exec"]
    if resume:
        cmd += ["resume"]
    cmd += ["--json"]
    for override in config_overrides or []:
        cmd += ["--config", override]
    if "--skip-git-repo-check" in help_text:
        cmd += ["--skip-git-repo-check"]
    if "--dangerously-bypass-approvals-and-sandbox" in help_text:
        cmd += ["--dangerously-bypass-approvals-and-sandbox"]
    elif "--full-auto" in help_text:
        cmd += ["--full-auto"]
    if model:
        cmd += ["--model", model]
    if resume:
        cmd += [session_id, prompt]
    else:
        cmd += [prompt]
    return cmd

def _parse_codex_line(line, ctx):
    try:
        obj = json.loads(line)
    except Exception:
        return
    if not isinstance(obj, dict):
        return
    otype = obj.get("type")
    if otype == "thread.started" or otype == "session.created":
        sid = obj.get("thread_id") or obj.get("session_id") or obj.get("sessionId")
        if sid:
            ctx["session_id"] = str(sid)
            ctx["emit"](type="session", sessionId=str(sid))
        return
    if otype in ("item.completed", "item.started", "item.updated"):
        item = obj.get("item") or {}
        if not isinstance(item, dict):
            return
        itype = item.get("type")
        if itype == "agent_message":
            text = item.get("text") or item.get("message") or ""
            if otype == "item.completed" and text:
                ctx["text_parts"].append(text)
                ctx["emit"](type="text", text=text)
        elif itype == "reasoning":
            return
        elif itype == "command_execution":
            if otype == "item.started":
                ctx["emit"](
                    type="tool_start",
                    tool={"id": item.get("id"), "name": "command_execution", "input": jsonable(item.get("command"))},
                )
            elif otype == "item.completed":
                ctx["emit"](
                    type="tool_result",
                    tool={
                        "id": item.get("id"),
                        "name": "command_execution",
                        "output": jsonable(tail_text(str(item.get("aggregated_output") or ""), 4000)),
                        "isError": bool(item.get("exit_code") not in (0, None)),
                    },
                )
        elif itype in ("file_change", "mcp_tool_call", "web_search", "todo_list"):
            if otype == "item.completed":
                ctx["emit"](
                    type="tool_result",
                    tool={"id": item.get("id"), "name": str(itype), "output": jsonable(item)},
                )
        return
    if otype == "turn.completed":
        ctx["tokens"] = obj.get("usage")
        # Retry notices arrive as transient error events; a completed turn wins.
        ctx["harness_error"] = None
        return
    if otype == "turn.failed":
        err = obj.get("error") or {}
        ctx["harness_error"] = str(err.get("message") if isinstance(err, dict) else err or "codex turn failed")
        return
    if otype == "error":
        msg = obj.get("message") or obj.get("error")
        if msg:
            ctx["harness_error"] = str(msg)
        return
    # Legacy codex --json shape: {"id": "0", "msg": {"type": "agent_message", "message": "..."}}
    msg = obj.get("msg")
    if isinstance(msg, dict):
        if msg.get("type") == "agent_message" and msg.get("message"):
            ctx["text_parts"].append(str(msg["message"]))
            ctx["emit"](type="text", text=str(msg["message"]))
        elif msg.get("type") == "session_configured" and msg.get("session_id"):
            ctx["session_id"] = str(msg["session_id"])
            ctx["emit"](type="session", sessionId=str(msg["session_id"]))

def _opencode_command(prompt, session_id, resume, model, cwd):
    cmd = ["opencode", "run", "--format", "json"]
    if model:
        cmd += ["--model", model]
    if resume and session_id:
        cmd += ["--session", session_id]
    cmd += [prompt]
    return cmd

def _opencode_discover_models(base_url, api_key):
    try:
        req = urllib.request.Request(
            base_url.rstrip("/") + "/models",
            headers={
                "Authorization": "Bearer " + api_key,
                "Accept": "application/json",
                # Cloudflare rejects Python's default urllib User-Agent (error 1010).
                "User-Agent": "corevelos-agent/1.0",
            },
        )
        with urllib.request.urlopen(req, timeout=8) as resp:
            body = json.loads(resp.read().decode("utf-8"))
        models = body.get("data") if isinstance(body, dict) else body
        found = []
        for item in models if isinstance(models, list) else []:
            if not isinstance(item, dict) or not item.get("id"):
                continue
            entry = {"id": str(item["id"])}
            context = item.get("context_length")
            output = item.get("max_output_tokens")
            if isinstance(context, int) and not isinstance(context, bool) and context > 0:
                entry["context"] = context
            if isinstance(output, int) and not isinstance(output, bool) and output > 0:
                entry["output"] = output
            found.append(entry)
        return found
    except Exception:
        return []

def _opencode_gateway_env(env, requested_model):
    """Configure an OpenAI-compatible Corevelos gateway provider when COREVELOS_AI_* is set."""
    base = (env.get("COREVELOS_AI_BASE_URL") or "").strip()
    key = (env.get("COREVELOS_AI_API_KEY") or "").strip()
    if not base or not key:
        return None
    if requested_model and "/" in requested_model and not requested_model.startswith("corevelos/"):
        return None
    preferred = requested_model or env.get("COREVELOS_AI_MODEL") or None
    discovered = _opencode_discover_models(base, key)
    model_limits = {entry["id"]: entry for entry in discovered}
    models = [entry["id"] for entry in discovered]
    if preferred and preferred.startswith("corevelos/"):
        preferred = preferred.split("/", 1)[1]
    if not preferred and models:
        preferred = models[0]
    if not preferred:
        preferred = "default"
    if preferred not in models:
        models = [preferred] + [m for m in models if m != preferred]
    model_config = {}
    for m in models:
        entry = {"name": m}
        info = model_limits.get(m, {})
        limit = {}
        if "context" in info:
            limit["context"] = info["context"]
        if "output" in info:
            limit["output"] = info["output"]
        if limit:
            entry["limit"] = limit
        model_config[m] = entry
    config = {
        "$schema": "https://opencode.ai/config.json",
        "enabled_providers": ["corevelos"],
        "model": "corevelos/" + preferred,
        "provider": {
            "corevelos": {
                "npm": "@ai-sdk/openai-compatible",
                "name": "Corevelos",
                "options": {"baseURL": base, "apiKey": "{env:COREVELOS_AI_API_KEY}"},
                "models": model_config,
            }
        },
    }
    return preferred, json.dumps(config, separators=(",", ":"))

def _parse_opencode_line(line, ctx):
    try:
        obj = json.loads(line)
    except Exception:
        return
    if not isinstance(obj, dict):
        return
    part = obj.get("part") if isinstance(obj.get("part"), dict) else {}
    sid = obj.get("sessionID") or obj.get("sessionId") or obj.get("session_id") or part.get("sessionID")
    if sid and ctx.get("session_id") != sid:
        ctx["session_id"] = str(sid)
        ctx["emit"](type="session", sessionId=str(sid))
    otype = obj.get("type")
    if otype in ("text", "message.part.updated"):
        text = obj.get("text") or part.get("text")
        if otype == "text" and isinstance(text, str) and text:
            ctx["text_parts"].append(text)
            ctx["emit"](type="text", text=text)
        elif otype == "message.part.updated" and part.get("type") == "text" and ctx.get("last_part_text") != part.get("text"):
            new_text = str(part.get("text") or "")
            previous = ctx.get("last_part_text") or ""
            delta = new_text[len(previous):] if new_text.startswith(previous) else new_text
            ctx["last_part_text"] = new_text
            if delta:
                ctx["text_parts"].append(delta)
                ctx["emit"](type="text", text=delta)
        return
    if otype in ("tool_use", "tool_use_error", "tool"):
        tool_name = part.get("tool") or obj.get("tool") or obj.get("name") or "tool"
        state = part.get("state") if isinstance(part.get("state"), dict) else {}
        call_id = part.get("callID") or part.get("id") or obj.get("callID")
        status = state.get("status") or obj.get("status")
        key = str(call_id) if call_id else ""
        started = ctx.get("tool_starts")
        if not isinstance(started, set):
            started = set()
            ctx["tool_starts"] = started
        if status in ("completed", "error") or otype == "tool_use_error" or state.get("output") is not None:
            if not key or key not in started:
                if key:
                    started.add(key)
                ctx["emit"](
                    type="tool_start",
                    tool={"id": call_id, "name": str(tool_name), "input": jsonable(state.get("input", obj.get("input")))},
                )
            ctx["emit"](
                type="tool_result",
                tool={
                    "id": call_id,
                    "name": str(tool_name),
                    "output": jsonable(state.get("output", state.get("error"))),
                    "isError": status == "error" or otype == "tool_use_error",
                },
            )
        else:
            if key:
                started.add(key)
            ctx["emit"](
                type="tool_start",
                tool={"id": call_id, "name": str(tool_name), "input": jsonable(state.get("input", obj.get("input")))},
            )
        return
    if otype in ("error", "session.error"):
        err = obj.get("error") or obj.get("message")
        if isinstance(err, dict):
            data = err.get("data") if isinstance(err.get("data"), dict) else {}
            err = data.get("message") or err.get("message") or err.get("name")
        if err:
            ctx["harness_error"] = str(err)

def _pi_command(prompt, session_id, resume, model, cwd, provider):
    cmd = ["pi", "--print", "--mode", "json", "--approve"]
    if provider:
        cmd += ["--provider", provider]
    if model:
        cmd += ["--model", model]
    if session_id:
        cmd += ["--session-id", session_id]
    cmd += [prompt]
    return cmd

def _pi_configure(st, env, requested_model):
    """Build a Pi models.json in an isolated config dir and return (provider, model)."""
    base = (env.get("COREVELOS_AI_BASE_URL") or "").strip()
    key = (env.get("COREVELOS_AI_API_KEY") or "").strip()
    api_key_ref = "$COREVELOS_AI_API_KEY"
    if not (base and key):
        base = (env.get("OPENAI_BASE_URL") or "").strip()
        key = (env.get("OPENAI_API_KEY") or "").strip()
        api_key_ref = "$OPENAI_API_KEY"
    if base and key:
        original_dir = env.get("PI_CODING_AGENT_DIR") or os.path.join(env.get("HOME") or "/root", ".pi", "agent")
        config = {}
        try:
            existing_path = os.path.join(original_dir, "models.json")
            if os.path.isfile(existing_path):
                with open(existing_path, "r", encoding="utf-8") as handle:
                    parsed = json.load(handle)
                if isinstance(parsed, dict):
                    config = parsed
        except Exception:
            config = {}
        providers = config.get("providers") if isinstance(config.get("providers"), dict) else {}
        preferred = requested_model or env.get("COREVELOS_AI_MODEL") or None
        if preferred and "/" in preferred and preferred.startswith("corevelos/"):
            preferred = preferred.split("/", 1)[1]
        discovered = _opencode_discover_models(base, key)
        model_limits = {entry["id"]: entry for entry in discovered}
        models = [entry["id"] for entry in discovered]
        if not preferred and models:
            preferred = models[0]
        if not preferred:
            preferred = "default"
        if preferred not in models:
            models = [preferred] + [m for m in models if m != preferred]
        providers["corevelos"] = {
            "baseUrl": base,
            "api": "openai-completions",
            "apiKey": api_key_ref,
            "compat": {
                "supportsDeveloperRole": False,
                "supportsReasoningEffort": True,
                "supportsUsageInStreaming": True,
                "maxTokensField": "max_tokens",
            },
            "models": [
                {
                    "id": m,
                    "name": m,
                    "reasoning": True,
                    "input": ["text"],
                    "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
                    "contextWindow": model_limits.get(m, {}).get("context", 128000),
                    "maxTokens": model_limits.get(m, {}).get("output", 8192),
                }
                for m in models
            ],
        }
        config["providers"] = providers
        config_dir = os.path.join(st.dir, "pi-config")
        os.makedirs(config_dir, mode=0o700, exist_ok=True)
        try:
            os.chmod(config_dir, 0o700)
        except Exception:
            pass
        target = os.path.join(config_dir, "models.json")
        tmp = target + ".tmp"
        with open(tmp, "w", encoding="utf-8") as handle:
            json.dump(config, handle, separators=(",", ":"))
        try:
            os.chmod(tmp, 0o600)
        except Exception:
            pass
        os.replace(tmp, target)
        env["PI_CODING_AGENT_DIR"] = config_dir
        env.setdefault("PI_CODING_AGENT_SESSION_DIR", os.path.join(original_dir, "sessions"))
        env.setdefault("PI_SKIP_VERSION_CHECK", "1")
        env.setdefault("PI_TELEMETRY", "0")
        return "corevelos", preferred
    mapping = [
        ("ANTHROPIC_API_KEY", "anthropic"),
        ("OPENAI_API_KEY", "openai"),
        ("MISTRAL_API_KEY", "mistral"),
        ("XAI_API_KEY", "xai"),
        ("OPENROUTER_API_KEY", "openrouter"),
        ("GEMINI_API_KEY", "google"),
        ("GOOGLE_API_KEY", "google"),
        ("DEEPSEEK_API_KEY", "deepseek"),
        ("MOONSHOT_API_KEY", "moonshotai"),
        ("KIMI_API_KEY", "kimi-coding"),
    ]
    for variable, provider in mapping:
        if (env.get(variable) or "").strip():
            model = requested_model
            if model and model.startswith(provider + "/"):
                model = model.split("/", 1)[1]
            return provider, model
    return None, requested_model

def _pi_result_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, str):
                parts.append(part)
            elif isinstance(part, dict) and part.get("type") in ("text", "input_text", "output_text"):
                text = part.get("text")
                if isinstance(text, str):
                    parts.append(text)
        return "\n".join(parts)
    return jsonable(content)

def _parse_pi_line(line, ctx):
    try:
        obj = json.loads(line)
    except Exception:
        return
    if not isinstance(obj, dict):
        return
    otype = obj.get("type")
    if otype == "session":
        sid = obj.get("id")
        if isinstance(sid, str) and sid:
            ctx["session_id"] = sid
            ctx["emit"](type="session", sessionId=sid)
        return
    if otype == "message_update":
        ev = obj.get("assistantMessageEvent")
        if not isinstance(ev, dict):
            return
        etype = ev.get("type")
        if etype == "text_delta":
            delta = ev.get("delta")
            if isinstance(delta, str) and delta:
                ctx["text_parts"].append(delta)
                ctx["emit"](type="text", text=delta)
        elif etype == "toolcall_end":
            tool_call = ev.get("toolCall")
            if isinstance(tool_call, dict):
                ctx["emit"](
                    type="tool_start",
                    tool={
                        "id": tool_call.get("id"),
                        "name": str(tool_call.get("name") or "tool"),
                        "input": jsonable(tool_call.get("arguments")),
                    },
                )
        return
    if otype == "tool_execution_end":
        result = obj.get("result")
        content = result.get("content") if isinstance(result, dict) else result
        is_error = bool(obj.get("isError") or (isinstance(result, dict) and result.get("isError")))
        ctx["emit"](
            type="tool_result",
            tool={
                "id": obj.get("toolCallId"),
                "name": str(obj.get("toolName") or "tool"),
                "output": _pi_result_text(content),
                "isError": is_error,
            },
        )
        return
    if otype == "message_end":
        msg = obj.get("message")
        if isinstance(msg, dict) and msg.get("role") == "assistant" and msg.get("stopReason") == "error":
            ctx["harness_error"] = str(msg.get("errorMessage") or "pi error")
        return
    if otype == "error":
        err = obj.get("error") or obj.get("message")
        if isinstance(err, dict):
            err = err.get("message") or str(err)
        if err:
            ctx["harness_error"] = str(err)

PARSERS = {"claude": _parse_claude_line, "codex": _parse_codex_line, "opencode": _parse_opencode_line, "pi": _parse_pi_line}

# ── Conversation worker ─────────────────────────────────────────────────────

class ConversationWorker(threading.Thread):
    def __init__(self, state, conversation_id):
        super().__init__(daemon=True)
        self.state = state
        self.cid = conversation_id
        self.cond = threading.Condition()
        self.queue = collections.deque()
        self.stopped = False
        self.current_pid = None
        self.current_process = None
        self.running_pid = None
        self.interrupt_reason = None

    def enqueue(self, prompt_id):
        with self.cond:
            self.queue.append(prompt_id)
            self.cond.notify_all()

    def request_interrupt(self, reason="user", only_pid=None):
        with self.cond:
            # The prompt is "running" from the moment its status event is emitted,
            # which can precede harness spawn (semaphore wait / process startup).
            # Remember the pending reason so _run_prompt honors interrupts that
            # arrive in that window instead of dropping them.
            active_pid = self.current_pid if self.current_pid is not None else self.running_pid
            if active_pid is None:
                return None
            if only_pid is not None and active_pid != only_pid:
                return None
            self.interrupt_reason = reason
            proc = self.current_process if self.current_pid == active_pid else None
            pid = active_pid
            self.cond.notify_all()
        if proc is not None:
            _terminate_process_tree(proc)
        return pid

    def run(self):
        while True:
            with self.cond:
                while not self.queue and not self.stopped:
                    self.cond.wait(0.5)
                if self.stopped:
                    return
                prompt_id = self.queue.popleft()
            try:
                self._run_prompt(prompt_id)
            except Exception as exc:  # pragma: no cover - defensive
                self._fail_prompt(prompt_id, "agent runtime error: " + str(exc))

    def _fail_prompt(self, prompt_id, message):
        st = self.state
        with st.lock:
            prompt = st.prompts.get(prompt_id)
            if prompt is None or prompt.get("status") not in ("queued", "running"):
                return
            prompt["status"] = "failed"
            prompt["error"] = message[:2000]
            prompt["finishedAt"] = now_iso()
            conv = st.conversations.get(prompt["conversationId"])
            if conv is not None:
                conv["status"] = "idle"
                conv["updatedAt"] = now_iso()
            st._persist_locked()
            st.append_event(
                type="error",
                conversationId=prompt["conversationId"],
                promptId=prompt_id,
                error=message[:2000],
            )
            st.emit_prompt_status(prompt, "failed")
            st.append_event(
                type="turn_end",
                conversationId=prompt["conversationId"],
                promptId=prompt_id,
                status="failed",
                error=message[:2000],
            )

    def _run_prompt(self, prompt_id):
        st = self.state
        with st.lock:
            prompt = st.prompts.get(prompt_id)
            if prompt is None:
                return
            if prompt["status"] != "queued":
                return
            conv = st.conversations.get(prompt["conversationId"])
            if conv is None:
                self._fail_prompt(prompt_id, "conversation missing")
                return
            prompt_env = dict(st.prompt_env.pop(prompt_id, {}) or {})
            conv["status"] = "running"
            conv["updatedAt"] = now_iso()
            prompt["status"] = "running"
            prompt["startedAt"] = now_iso()
            with self.cond:
                self.running_pid = prompt_id
                self.interrupt_reason = None
            st._persist_locked()
            st.emit_prompt_status(prompt, "running")
        acquired = False
        proc = None
        try:
            # Bound concurrent harness processes; a queued prompt stays queued until a slot frees.
            while not st.sem.acquire(timeout=0.5):
                if st.stop or self.stopped:
                    raise ApiError(499, "cancelled", "runtime stopping")
            acquired = True
            with st.lock:
                if prompt.get("status") != "running":
                    return
            with self.cond:
                pre_interrupt = self.interrupt_reason is not None
            if pre_interrupt:
                # An interrupt arrived after the prompt was marked running but before
                # the harness could be spawned: settle as interrupted without spawning.
                proc = None
                ctx = {}
                status, summary, error, exit_code = "interrupted", "", None, None
            else:
                proc, ctx = spawn_harness(st, conv, prompt, prompt_env)
                with self.cond:
                    self.current_pid = prompt_id
                    self.current_process = proc
                    pending_reason = self.interrupt_reason
                if pending_reason is not None:
                    _terminate_process_tree(proc)
                status, summary, error, exit_code = monitor_turn(st, self, conv, prompt, proc, ctx)
                with self.cond:
                    self.current_pid = None
                    self.current_process = None
                    self.running_pid = None
                    reason = self.interrupt_reason
                if reason == "user" and status == "completed":
                    status = "interrupted"
            with st.lock:
                prompt["status"] = status
                prompt["summary"] = summary[:MAX_SUMMARY] if summary else None
                prompt["error"] = error[:2000] if error else None
                prompt["exitCode"] = exit_code
                prompt["finishedAt"] = now_iso()
                if ctx.get("session_id"):
                    conv["sessionId"] = ctx["session_id"]
                    prompt["sessionId"] = ctx["session_id"]
                conv["status"] = "idle"
                conv["updatedAt"] = now_iso()
                conv["model"] = prompt.get("model")
                st._persist_locked()
                if error:
                    st.append_event(
                        type="error",
                        conversationId=prompt["conversationId"],
                        promptId=prompt_id,
                        error=error[:2000],
                    )
                st.emit_prompt_status(prompt, status)
                end_fields = {
                    "type": "turn_end",
                    "conversationId": prompt["conversationId"],
                    "promptId": prompt_id,
                    "status": status,
                    "exitCode": exit_code if exit_code is not None else None,
                }
                if summary:
                    end_fields["summary"] = summary[:MAX_SUMMARY]
                st.append_event(**end_fields)
        except Exception as exc:
            if proc is not None:
                _terminate_process_tree(proc)
            self._fail_prompt(prompt_id, str(exc))
        finally:
            with self.cond:
                if self.running_pid == prompt_id:
                    self.running_pid = None
                if self.current_pid == prompt_id:
                    self.current_pid = None
                    self.current_process = None
                self.interrupt_reason = None
            if acquired:
                st.sem.release()

def _terminate_process_tree(proc, grace=2.0):
    if proc is None or proc.poll() is not None:
        return
    try:
        os.killpg(os.getpgid(proc.pid), signal.SIGINT)
    except Exception:
        try:
            proc.send_signal(signal.SIGINT)
        except Exception:
            pass
    deadline = time.time() + grace
    while time.time() < deadline and proc.poll() is None:
        time.sleep(0.1)
    if proc.poll() is None:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGTERM)
        except Exception:
            pass
        deadline = time.time() + 1.0
        while time.time() < deadline and proc.poll() is None:
            time.sleep(0.1)
    if proc.poll() is None:
        try:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

def spawn_harness(st, conv, prompt, prompt_env):
    harness = prompt["harness"]
    binary = shutil.which(HARNESS_BINS.get(harness, harness))
    if not binary:
        raise ApiError(501, "harness_unavailable", "coding-agent harness not found in sandbox: " + harness)
    child_env = {}
    for key, value in os.environ.items():
        if key in ("COREVELOS_AGENT_KEY", "COREVELOS_AGENT_INSTANCE", "COREVELOS_AGENT_STATE"):
            continue
        child_env[key] = value
    child_env.update({k: str(v) for k, v in prompt_env.items() if v is not None})
    child_env.setdefault("HOME", os.environ.get("HOME") or "/root")
    cwd = prompt.get("cwd") or conv.get("cwd") or "/workspace"
    if not os.path.isdir(cwd):
        if cwd != "/workspace":
            raise ApiError(400, "invalid_cwd", "cwd does not exist in sandbox: " + str(cwd))
        fallback = child_env.get("HOME") or "/"
        cwd = fallback if os.path.isdir(fallback) else "/"
    model = prompt.get("model")
    session_id = conv.get("sessionId")
    resume = bool(session_id)
    emit_lock = threading.Lock()

    def emit(**fields):
        fields.setdefault("conversationId", prompt["conversationId"])
        fields.setdefault("promptId", prompt["id"])
        with emit_lock:
            st.append_event(**fields)

    ctx = {"emit": emit, "text_parts": [], "session_id": session_id, "result_text": None, "harness_error": None}

    if harness == "claude":
        if not any(child_env.get(k) for k in ("ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN")):
            deepseek_key = child_env.get("DEEPSEEK_API_KEY")
            if deepseek_key:
                child_env["ANTHROPIC_BASE_URL"] = child_env.get("ANTHROPIC_BASE_URL") or "https://api.deepseek.com/anthropic"
                child_env["ANTHROPIC_AUTH_TOKEN"] = deepseek_key
                child_env.pop("ANTHROPIC_API_KEY", None)
        if not resume:
            ctx["session_id"] = str(uuid.uuid4())
        cmd = _claude_command(prompt["prompt"], ctx["session_id"], resume, model, cwd)
    elif harness == "codex":
        help_text = _codex_help_flags()
        base_url = child_env.get("COREVELOS_AI_BASE_URL")
        api_key = child_env.get("COREVELOS_AI_API_KEY")
        has_openai = bool(child_env.get("OPENAI_API_KEY") or child_env.get("CODEX_API_KEY"))
        configure = None
        configure_key = None
        if base_url and api_key and not has_openai:
            configure, configure_key = base_url, api_key
        elif not has_openai and child_env.get("DEEPSEEK_API_KEY"):
            configure, configure_key = "https://api.deepseek.com/v1", child_env.get("DEEPSEEK_API_KEY")
        if configure and configure_key:
            helper = shutil.which("corevelos-codex-configure")
            if helper:
                cfg_cmd = [helper, "--base-url", configure]
                if model:
                    cfg_cmd += ["--model", model]
                try:
                    subprocess.run(cfg_cmd, capture_output=True, text=True, timeout=15, env=child_env)
                except Exception:
                    pass
            child_env["CODEX_API_KEY"] = configure_key
        elif child_env.get("OPENAI_API_KEY") and not child_env.get("CODEX_API_KEY"):
            # Codex CLI reads CODEX_API_KEY (from env or auth.json); OPENAI_API_KEY
            # alone is not sufficient for non-interactive exec.
            child_env["CODEX_API_KEY"] = child_env.get("OPENAI_API_KEY")
        codex_base = (child_env.get("OPENAI_BASE_URL") or configure or "").strip()
        codex_overrides = []
        if codex_base:
            # Codex ignores the OPENAI_BASE_URL environment variable for API turns;
            # translate it to the supported config override explicitly.
            codex_overrides.append("openai_base_url=" + json.dumps(codex_base))
        codex_model = model or child_env.get("COREVELOS_AI_MODEL")
        cmd = _codex_command(prompt["prompt"], session_id, resume, codex_model, cwd, help_text, codex_overrides)
        if cmd and len(cmd) > 1 and cmd[1] == "resume" and ctx.get("session_id") is None:
            resume = False
    elif harness == "opencode":
        base_url = child_env.get("COREVELOS_AI_BASE_URL")
        api_key = child_env.get("COREVELOS_AI_API_KEY")
        if base_url and api_key:
            configured = _opencode_gateway_env(child_env, model)
            if configured is not None:
                chosen, config_json = configured
                child_env["OPENCODE_CONFIG_CONTENT"] = config_json
                model = "corevelos/" + chosen
                prompt["model"] = chosen
        cmd = _opencode_command(prompt["prompt"], session_id, resume, model, cwd)
    elif harness == "pi":
        if not resume:
            ctx["session_id"] = str(uuid.uuid4())
        pi_provider, pi_model = _pi_configure(st, child_env, model)
        if model is None and pi_model:
            prompt["model"] = pi_model
        cmd = _pi_command(prompt["prompt"], ctx["session_id"], resume, pi_model, cwd, pi_provider)
    if not resume and harness == "claude":
        cmd = _claude_command(prompt["prompt"], ctx["session_id"], False, model, cwd)
    proc = subprocess.Popen(
        cmd,
        cwd=cwd,
        env=child_env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
        start_new_session=True,
    )
    return proc, ctx

def monitor_turn(st, worker, conv, prompt, proc, ctx):
    lines = queue.Queue()
    stderr_chunks = []

    def read_stdout():
        try:
            assert proc.stdout is not None
            for line in proc.stdout:
                lines.put(line)
        except Exception:
            pass
        finally:
            lines.put(None)

    def read_stderr():
        try:
            assert proc.stderr is not None
            for line in proc.stderr:
                stderr_chunks.append(line)
                if sum(len(x) for x in stderr_chunks) > STDERR_TAIL * 2:
                    del stderr_chunks[: len(stderr_chunks) // 2]
        except Exception:
            pass

    t_out = threading.Thread(target=read_stdout, daemon=True)
    t_err = threading.Thread(target=read_stderr, daemon=True)
    t_out.start()
    t_err.start()
    parser = PARSERS.get(prompt["harness"])
    deadline = None
    timeout_seconds = prompt.get("timeoutSeconds")
    if timeout_seconds:
        deadline = time.time() + float(timeout_seconds)
    timed_out = False
    eof = False
    while not eof:
        if st.stop:
            _terminate_process_tree(proc)
            break
        if deadline is not None and time.time() > deadline:
            timed_out = True
            _terminate_process_tree(proc)
            break
        try:
            line = lines.get(timeout=0.25)
        except queue.Empty:
            if proc.poll() is not None:
                # Drain remaining stdout lines.
                try:
                    while True:
                        line = lines.get_nowait()
                        if line is None:
                            eof = True
                            break
                        if parser:
                            parser(line, ctx)
                except queue.Empty:
                    eof = True
                break
            continue
        if line is None:
            eof = True
            break
        text = line.strip()
        if text and parser:
            try:
                parser(text, ctx)
            except Exception:
                pass
    try:
        exit_code = proc.wait(timeout=5)
    except Exception:
        _terminate_process_tree(proc)
        try:
            exit_code = proc.wait(timeout=2)
        except Exception:
            exit_code = None
    t_err.join(timeout=1.0)
    text = ctx.get("result_text") or "".join(ctx.get("text_parts") or [])
    summary = text.strip()
    stderr_tail = tail_text("".join(stderr_chunks).strip(), 1500)
    if timed_out:
        return "failed", summary, "agent turn timed out after %ss" % timeout_seconds, exit_code
    with worker.cond:
        reason = worker.interrupt_reason
    if reason is not None and proc.returncode != 0:
        return "interrupted", summary, None, exit_code
    if ctx.get("harness_error"):
        return "failed", summary, str(ctx["harness_error"]), exit_code
    if exit_code == 0:
        return "completed", summary, None, 0
    error = "harness exited with code %s" % exit_code
    if stderr_tail:
        error += ": " + stderr_tail
    return "failed", summary, error, exit_code

# ── Runtime service ─────────────────────────────────────────────────────────

class Runtime:
    def __init__(self, state, api_key, port, bind):
        self.state = state
        self.api_key = api_key
        self.port = port
        self.bind = bind
        self.httpd = None

    def worker_for(self, conversation_id):
        with self.state.lock:
            worker = self.state.workers.get(conversation_id)
            if worker is None:
                worker = ConversationWorker(self.state, conversation_id)
                self.state.workers[conversation_id] = worker
                worker.start()
            return worker

    def default_harness(self, requested):
        if requested:
            return requested
        info = self.state.harness_info()
        for item in info:
            if item["available"]:
                return item["id"]
        raise ApiError(501, "no_harness", "no coding-agent harness (claude, codex, opencode, pi) is installed in this sandbox")

    def submit_prompt(self, body):
        if not isinstance(body, dict):
            raise ApiError(400, "invalid_request", "JSON object body required")
        prompt_text = body.get("prompt")
        if not isinstance(prompt_text, str) or not prompt_text.strip():
            raise ApiError(400, "invalid_prompt", "prompt must be a non-empty string")
        if len(prompt_text) > MAX_PROMPT:
            raise ApiError(413, "prompt_too_large", "prompt exceeds %d characters" % MAX_PROMPT)
        harness = body.get("harness")
        if harness is not None and harness not in HARNESS_ORDER:
            raise ApiError(400, "invalid_harness", "harness must be one of: claude, codex, opencode, pi")
        model = body.get("model")
        if model is not None and (not isinstance(model, str) or not model.strip()):
            raise ApiError(400, "invalid_model", "model must be a non-empty string")
        conversation_id = body.get("conversationId")
        new_conversation = bool(body.get("newConversation"))
        if new_conversation and conversation_id:
            raise ApiError(400, "invalid_request", "conversationId and newConversation are mutually exclusive")
        cwd = body.get("cwd")
        if cwd is not None and (not isinstance(cwd, str) or not cwd.startswith("/")):
            raise ApiError(400, "invalid_cwd", "cwd must be an absolute path")
        env = body.get("env")
        if env is not None and (not isinstance(env, dict) or any(not isinstance(k, str) or not isinstance(v, str) for k, v in env.items())):
            raise ApiError(400, "invalid_env", "env must be an object of string values")
        timeout_seconds = body.get("timeoutSeconds", 3600)
        if not isinstance(timeout_seconds, int) or isinstance(timeout_seconds, bool) or timeout_seconds < 1 or timeout_seconds > 86400:
            raise ApiError(400, "invalid_timeout", "timeoutSeconds must be an integer from 1 to 86400")
        title = body.get("title")
        idem = body.get("idempotencyKey")
        if idem is not None and (not isinstance(idem, str) or len(idem) < 8 or len(idem) > 200):
            raise ApiError(400, "invalid_idempotency_key", "idempotencyKey must be 8-200 characters")
        write_login_files(body.get("loginFiles"))
        st = self.state
        with st.lock:
            if idem:
                for existing in st.prompts.values():
                    if existing.get("idempotencyKey") == idem:
                        status = 200
                        return status, st.public_prompt(existing)
            if conversation_id:
                conv = st.conversations.get(conversation_id)
                if conv is None:
                    raise ApiError(404, "conversation_not_found", "unknown conversation: " + conversation_id)
                if harness and harness != conv.get("harness"):
                    conv["harness"] = harness
                    conv["sessionId"] = None
                    conv["model"] = model
                elif model:
                    conv["model"] = model
                if cwd:
                    conv["cwd"] = cwd
            else:
                conversation_id = "conv_" + uuidish()[:16]
                chosen_harness = self.default_harness(harness)
                now = now_iso()
                conv = {
                    "id": conversation_id,
                    "harness": chosen_harness,
                    "model": model,
                    "title": title,
                    "cwd": cwd or "/workspace",
                    "sessionId": None,
                    "status": "idle",
                    "promptCount": 0,
                    "lastPromptPreview": None,
                    "createdAt": now,
                    "updatedAt": now,
                }
                st.conversations[conversation_id] = conv
            if conv.get("cwd") and cwd is None:
                cwd = conv["cwd"]
            prompt_id = "prm_" + uuidish()[:16]
            now = now_iso()
            prompt = {
                "id": prompt_id,
                "conversationId": conversation_id,
                "status": "queued",
                "harness": conv["harness"],
                "model": model if model is not None else conv.get("model"),
                "prompt": prompt_text,
                "cwd": cwd or conv.get("cwd") or "/workspace",
                "timeoutSeconds": timeout_seconds,
                "createdAt": now,
                "startedAt": None,
                "finishedAt": None,
                "summary": None,
                "error": None,
                "exitCode": None,
                "idempotencyKey": idem,
            }
            if title and not conv.get("title"):
                conv["title"] = title
            conv["promptCount"] = int(conv.get("promptCount", 0)) + 1
            conv["lastPromptPreview"] = prompt_text.strip().replace("\n", " ")[:160]
            conv["updatedAt"] = now
            st.prompts[prompt_id] = prompt
            if env:
                st.prompt_env[prompt_id] = env
            st._persist_locked()
            st.emit_prompt_status(prompt, "queued")
            worker = self.worker_for(conversation_id)
            worker.enqueue(prompt_id)
            return 202, st.public_prompt(prompt)

    def steer(self, body):
        if not isinstance(body, dict):
            raise ApiError(400, "invalid_request", "JSON object body required")
        conversation_id = body.get("conversationId")
        prompt_text = body.get("prompt")
        if not isinstance(conversation_id, str) or not conversation_id:
            raise ApiError(400, "invalid_conversation", "conversationId is required")
        if not isinstance(prompt_text, str) or not prompt_text.strip():
            raise ApiError(400, "invalid_prompt", "prompt must be a non-empty string")
        with self.state.lock:
            if conversation_id not in self.state.conversations:
                raise ApiError(404, "conversation_not_found", "unknown conversation: " + conversation_id)
        worker = self.state.workers.get(conversation_id)
        interrupted = worker.request_interrupt("steer") if worker is not None else None
        follow_up = {
            "prompt": prompt_text,
            "conversationId": conversation_id,
            "timeoutSeconds": body.get("timeoutSeconds", 3600),
            "model": body.get("model"),
        }
        if body.get("env"):
            follow_up["env"] = body.get("env")
        if body.get("loginFiles"):
            follow_up["loginFiles"] = body.get("loginFiles")
        status, prompt = self.submit_prompt(follow_up)
        return {"conversationId": conversation_id, "interruptedPromptId": interrupted, "prompt": prompt}

    def interrupt(self, body):
        conversation_id = body.get("conversationId") if isinstance(body, dict) else None
        interrupted = []
        with self.state.lock:
            workers = list(self.state.workers.values())
            if conversation_id:
                if conversation_id not in self.state.conversations:
                    raise ApiError(404, "conversation_not_found", "unknown conversation: " + conversation_id)
                workers = [w for w in workers if w.cid == conversation_id]
        for worker in workers:
            pid = worker.request_interrupt("user")
            if pid:
                interrupted.append(pid)
        return {"interrupted": interrupted}

    def events(self, params):
        after = params.get("after", -1)
        conversation_id = params.get("conversationId")
        prompt_id = params.get("promptId")
        limit = params.get("limit", 100)
        wait_ms = params.get("waitMs", 0)
        deadline = time.time() + (max(0, min(wait_ms, 30000)) / 1000.0)
        st = self.state

        def collect():
            matched = []
            for event in st.events:
                cursor = event.get("cursor", -1)
                if cursor <= after:
                    continue
                if conversation_id and event.get("conversationId") != conversation_id:
                    continue
                if prompt_id and event.get("promptId") != prompt_id:
                    continue
                matched.append(event)
            has_more = len(matched) > limit
            page = matched[:limit]
            active = None
            active_status = None
            for prompt in st.prompts.values():
                if prompt.get("status") == "running":
                    if conversation_id and prompt["conversationId"] != conversation_id:
                        continue
                    if prompt_id and prompt["id"] != prompt_id:
                        continue
                    active = {
                        "promptId": prompt["id"],
                        "conversationId": prompt["conversationId"],
                        "status": prompt["status"],
                    }
                    active_status = active
                    break
            next_cursor = page[-1]["cursor"] if page else after
            return {
                "events": page,
                "nextCursor": next_cursor,
                "hasMore": has_more,
                "active": active,
            }

        with st.cond:
            result = collect()
            while wait_ms > 0 and not result["events"] and result["active"] is not None and time.time() < deadline and not st.stop:
                remaining = deadline - time.time()
                if remaining <= 0:
                    break
                st.cond.wait(min(remaining, 0.5))
                result = collect()
            return result

def make_handler(runtime):
    class Handler(BaseHTTPRequestHandler):
        server_version = "corevelos-agent/1"

        def log_message(self, fmt, *args):
            return

        def _send(self, status, payload):
            body = json.dumps(payload, separators=(",", ":")).encode("utf-8")
            self.send_response(status)
            self.send_header("content-type", "application/json")
            self.send_header("cache-control", "no-store")
            self.send_header("x-content-type-options", "nosniff")
            self.send_header("content-length", str(len(body)))
            self.end_headers()
            try:
                self.wfile.write(body)
            except Exception:
                pass

        def _error(self, status, code, message):
            self._send(status, {"error": {"code": code, "message": message}})

        def _authorized(self):
            if self.headers.get("Origin"):
                self._error(403, "origin_rejected", "browser origins are not allowed")
                return False
            supplied = self.headers.get("Authorization", "")
            expected = "Bearer " + runtime.api_key
            if not hmac.compare_digest(supplied.encode("utf-8"), expected.encode("utf-8")):
                self._error(401, "unauthorized", "invalid agent runtime key")
                return False
            return True

        def _body(self):
            length = int(self.headers.get("Content-Length") or 0)
            if length <= 0:
                return {}
            if length > MAX_BODY:
                raise ApiError(413, "request_too_large", "request body exceeds 512 KiB")
            raw = self.rfile.read(length)
            try:
                return json.loads(raw.decode("utf-8"))
            except Exception:
                raise ApiError(400, "invalid_json", "request body is not valid JSON")

        def _query(self):
            from urllib.parse import urlparse, parse_qs
            parsed = urlparse(self.path)
            query = parse_qs(parsed.query)
            params = {}
            for key in ("conversationId", "promptId", "taskId"):
                if key in query and query[key]:
                    params[key] = query[key][0]
            for key, default in (("after", -1), ("limit", 100), ("waitMs", 0)):
                if key in query and query[key]:
                    try:
                        params[key] = int(query[key][0])
                    except Exception:
                        raise ApiError(400, "invalid_query", key + " must be an integer")
                else:
                    params[key] = default
            if params["after"] < -1:
                raise ApiError(400, "invalid_query", "after must be >= -1")
            if params["limit"] < 1 or params["limit"] > 200:
                raise ApiError(400, "invalid_query", "limit must be 1-200")
            if params["waitMs"] < 0 or params["waitMs"] > 30000:
                raise ApiError(400, "invalid_query", "waitMs must be 0-30000")
            return parsed.path, params

        def do_GET(self):
            if not self._authorized():
                return
            try:
                path, params = self._query()
                st = runtime.state
                if path == "/v1/health" or path == "/v1/capabilities":
                    with st.lock:
                        caps = {
                            "application": "corevelos-agent",
                            "protocolVersion": 1,
                            "instanceId": st.instance_id,
                            "port": runtime.port,
                            "harnesses": st.harness_info(),
                            "maxParallelConversations": st.max_parallel,
                            "activeRuns": st.active_count(),
                        }
                    self._send(200, caps)
                    return
                if path == "/v1/conversations":
                    with st.lock:
                        convs = [st.public_conversation(c) for c in st.conversations.values()]
                        convs.sort(key=lambda c: c["updatedAt"], reverse=True)
                        self._send(
                            200,
                            {
                                "conversations": convs,
                                "activeRuns": st.active_count(),
                                "maxParallelConversations": st.max_parallel,
                            },
                        )
                    return
                match = re.match(r"^/v1/conversations/([^/]+)$", path)
                if match:
                    with st.lock:
                        conv = st.conversations.get(match.group(1))
                        if conv is None:
                            raise ApiError(404, "conversation_not_found", "unknown conversation")
                        self._send(200, st.public_conversation(conv))
                    return
                match = re.match(r"^/v1/prompts/([^/]+)$", path)
                if match:
                    with st.lock:
                        prompt = st.prompts.get(match.group(1))
                        if prompt is None:
                            raise ApiError(404, "prompt_not_found", "unknown prompt")
                        self._send(200, st.public_prompt(prompt))
                    return
                if path == "/v1/events":
                    self._send(200, runtime.events(params))
                    return
                raise ApiError(404, "not_found", "unknown route")
            except ApiError as exc:
                self._error(exc.status, exc.code, exc.message)
            except Exception as exc:
                self._error(500, "internal_error", str(exc)[:500])

        def do_POST(self):
            if not self._authorized():
                return
            try:
                path, _ = self._query()
                body = self._body()
                if path == "/v1/prompts":
                    status, payload = runtime.submit_prompt(body)
                    self._send(status, payload)
                    return
                if path == "/v1/steer":
                    self._send(200, runtime.steer(body))
                    return
                if path == "/v1/interrupt":
                    self._send(200, runtime.interrupt(body))
                    return
                if path == "/v1/shutdown":
                    st = runtime.state
                    with st.lock:
                        active = st.active_count()
                    if active:
                        raise ApiError(409, "active_runs", "interrupt active turns before shutdown")
                    self._send(200, {"stopped": True})
                    threading.Thread(target=runtime.shutdown, daemon=True).start()
                    return
                raise ApiError(404, "not_found", "unknown route")
            except ApiError as exc:
                self._error(exc.status, exc.code, exc.message)
            except Exception as exc:
                self._error(500, "internal_error", str(exc)[:500])

    return Handler

class RuntimeServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

def cleanup_previous(state_dir, script_path):
    """A forked VM may wake a copied runtime process; replace it so state is single-writer."""
    try:
        my_pid = os.getpid()
        own_path = os.path.abspath(script_path)
        for entry in os.listdir("/proc"):
            if not entry.isdigit():
                continue
            pid = int(entry)
            if pid == my_pid:
                continue
            try:
                with open("/proc/%d/cmdline" % pid, "rb") as f:
                    parts = f.read().split(b"\x00")
                args = [p.decode("utf-8", "replace") for p in parts if p]
            except Exception:
                continue
            if not any(os.path.abspath(a) == own_path for a in args if a.endswith(".py")):
                continue
            if "--state-dir" in args:
                idx = args.index("--state-dir")
                if idx + 1 < len(args) and os.path.abspath(args[idx + 1]) != os.path.abspath(state_dir):
                    continue
            try:
                os.kill(pid, signal.SIGTERM)
            except Exception:
                pass
        time.sleep(0.2)
    except Exception:
        pass

def main():
    parser = argparse.ArgumentParser(prog="corevelos-agent-runtime")
    parser.add_argument("--port", type=int, default=int(os.environ.get("COREVELOS_AGENT_PORT", "8671")))
    parser.add_argument("--bind", default=os.environ.get("COREVELOS_AGENT_BIND", "0.0.0.0"))
    parser.add_argument("--state-dir", default=None)
    parser.add_argument("--max-parallel", type=int, default=int(os.environ.get("COREVELOS_AGENT_MAX_PARALLEL", "4")))
    args = parser.parse_args()
    api_key = os.environ.get("COREVELOS_AGENT_KEY", "")
    if len(api_key) < 16:
        print("COREVELOS_AGENT_KEY is required (16+ characters)", file=sys.stderr)
        return 2
    instance_id = os.environ.get("COREVELOS_AGENT_INSTANCE") or ("inst_" + uuidish())
    state_dir = args.state_dir or os.environ.get("COREVELOS_AGENT_STATE") or os.path.join(os.path.expanduser("~"), ".corevelos", "agent")
    cleanup_previous(state_dir, sys.argv[0])
    state = State(state_dir, instance_id, args.max_parallel)
    runtime = Runtime(state, api_key, args.port, args.bind)
    handler = make_handler(runtime)
    httpd = None
    last_error = None
    for _ in range(60):
        try:
            httpd = RuntimeServer((args.bind, args.port), handler)
            break
        except OSError as exc:
            last_error = exc
            time.sleep(0.1)
    if httpd is None:
        print("could not bind %s:%s: %s" % (args.bind, args.port, last_error), file=sys.stderr)
        return 3
    runtime.httpd = httpd

    def on_term(_signum, _frame):
        threading.Thread(target=runtime.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, on_term)
    signal.signal(signal.SIGINT, on_term)

    def shutdown(self):
        st = self.state
        st.stop = True
        for worker in list(st.workers.values()):
            worker.request_interrupt("shutdown")
        with st.cond:
            st.cond.notify_all()
        try:
            self.httpd.shutdown()
        except Exception:
            pass

    Runtime.shutdown = shutdown
    try:
        httpd.serve_forever(poll_interval=0.2)
    finally:
        try:
            httpd.server_close()
        except Exception:
            pass
    return 0

if __name__ == "__main__":
    raise SystemExit(main())
`
