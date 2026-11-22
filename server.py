"""LittleDeck's configuration editor and read-only status service."""

import hashlib
import hmac
import json
import logging
import mimetypes
import os
import re
import secrets
import shutil
import tempfile
import threading
import time
from http.cookies import CookieError, SimpleCookie
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import unquote, urlsplit


ROOT = Path(__file__).resolve().parent
DATA_DIR = Path(os.environ.get("DATA_DIR", ROOT / "data"))
CONFIG_FILE = DATA_DIR / "config.json"
STATUS_FILE = Path(os.environ.get("STATUS_FILE", DATA_DIR / "status.json"))
STATUS_MAX_AGE = int(os.environ.get("STATUS_MAX_AGE", "120"))
PUBLIC_ORIGIN = os.environ.get("PUBLIC_ORIGIN", "").rstrip("/")
COOKIE_SECURE = os.environ.get("COOKIE_SECURE", "auto").lower()
ALLOW_ANONYMOUS_EDIT = os.environ.get("ALLOW_ANONYMOUS_EDIT", "").lower() == "true"

MAX_DOCUMENT = 512 * 1024
COOKIE_NAME = "littledeck_editor"
COOKIE_LIFETIME = 8 * 60 * 60
ID = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}")
CONTAINER = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}")
CONTROL = re.compile(r"[\x00-\x1f\x7f\ud800-\udfff]")
LOCAL_ICON = re.compile(r"/(?:imported-assets|icons)/(?:[a-zA-Z0-9_.-]+/)*[a-zA-Z0-9_.-]+")
STATES = {"running", "exited", "created", "paused", "restarting", "removing", "dead"}
HEALTH_STATES = {"healthy", "unhealthy", "starting"}
CLI_HEALTH = re.compile(r"\((healthy|unhealthy|health: starting)\)$")

mimetypes.add_type("text/javascript", ".js")
mimetypes.add_type("image/svg+xml", ".svg")
mimetypes.add_type("image/webp", ".webp")


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def require_object(value, label, fields):
    if not isinstance(value, dict) or value.keys() - fields:
        raise ApiError(400, f"{label} has an invalid format.")
    return value


def field(source, key, label, max_length, required=False):
    value = source.get(key, "")
    if not isinstance(value, str) or len(value) > max_length or CONTROL.search(value):
        raise ApiError(400, f"{label} must be text no longer than {max_length} characters.")
    value = value.strip()
    if required and not value:
        raise ApiError(400, f"{label} is required.")
    return value


def collection(source, key, label, max_size):
    result = source.get(key)
    if not isinstance(result, list) or len(result) > max_size:
        raise ApiError(400, f"{label} must be a list with at most {max_size} items.")
    return result


def unique_id(source, seen, label):
    value = field(source, "id", f"{label} ID", 80, required=True)
    if ID.fullmatch(value) is None or value in seen:
        raise ApiError(400, f"{label} IDs must be unique and contain only letters, digits, hyphens, and underscores.")
    seen.add(value)
    return value


def validate_url(value, label, icon=False):
    if icon and (not value or value == "/favicon.svg"):
        return value
    if icon and LOCAL_ICON.fullmatch(value) and not {".", ".."}.intersection(value.split("/")):
        return value
    try:
        parsed = urlsplit(value)
        if (
            parsed.scheme in {"http", "https"}
            and parsed.hostname
            and parsed.username is None
            and parsed.port != 0
            and "\\" not in value
            and not any(char.isspace() for char in value)
        ):
            return value
    except ValueError:
        pass
    raise ApiError(400, f"{label} needs an HTTP or HTTPS URL.")


def validate_config(value):
    source = require_object(value, "Dashboard", {"title", "subtitle", "logo", "categories"})
    category_ids = set()
    entry_ids = set()
    categories = []
    for category in collection(source, "categories", "Categories", 80):
        category = require_object(category, "Category", {"id", "name", "icon", "entries"})
        category_name = field(category, "name", "Category name", 120, required=True)
        entries = []
        for entry in collection(category, "entries", "Category entries", 250):
            entry = require_object(entry, "Entry", {"id", "name", "description", "url", "icon", "container"})
            name = field(entry, "name", "Entry name", 120, required=True)
            container = field(entry, "container", f"{name} container name", 128)
            if container and CONTAINER.fullmatch(container) is None:
                raise ApiError(400, f"{name} needs a valid Docker container name.")
            entries.append({
                "id": unique_id(entry, entry_ids, "Entry"),
                "name": name,
                "description": field(entry, "description", f"{name} description", 400),
                "url": validate_url(field(entry, "url", f"{name} URL", 2048, required=True), f"{name} URL"),
                "icon": validate_url(field(entry, "icon", f"{name} icon", 2048), f"{name} icon", icon=True),
                "container": container,
            })
        categories.append({
            "id": unique_id(category, category_ids, "Category"),
            "name": category_name,
            "icon": field(category, "icon", f"{category_name} category icon", 48),
            "entries": entries,
        })

    return {
        "title": field(source, "title", "Dashboard title", 120, required=True),
        "subtitle": field(source, "subtitle", "Dashboard subtitle", 240),
        "logo": validate_url(field(source, "logo", "Dashboard logo", 2048), "Dashboard logo", icon=True),
        "categories": categories,
    }


def read_document(stream):
    data = stream.read(MAX_DOCUMENT + 1)
    if len(data) > MAX_DOCUMENT:
        raise ValueError("JSON document exceeds the size limit")
    return data


def read_json(path):
    with path.open("rb") as stream:
        return json.loads(read_document(stream))


def config_record(config):
    canonical = json.dumps(config, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return {"revision": hashlib.sha256(canonical).hexdigest(), "config": config}


class ConfigStore:
    def __init__(self):
        self.lock = threading.Lock()
        DATA_DIR.mkdir(parents=True, exist_ok=True)
        if not CONFIG_FILE.exists():
            seed_path = ROOT / "seed/config.local.json"
            if not seed_path.exists():
                seed_path = ROOT / "seed/config.json"
            seed = validate_config(read_json(seed_path))
            self.write(seed)
        self.read()

    def read(self):
        try:
            return config_record(validate_config(read_json(CONFIG_FILE)))
        except (OSError, ValueError, ApiError) as error:
            logging.error("Could not read configuration: %s", error)
            raise ApiError(503, "The dashboard configuration could not be read.") from error

    def update(self, body):
        obj = require_object(body, "Save request", {"revision", "config"})
        updated = validate_config(obj.get("config"))
        revision = obj.get("revision")
        with self.lock:
            current = self.read()
            if revision != current["revision"]:
                raise ApiError(409, "The dashboard changed since you started editing. Reload the latest configuration before saving.")
            result = config_record(updated)
            if result["revision"] != revision:
                self.write(updated)
            return result

    @staticmethod
    def write(config):
        data = (json.dumps(config, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
        if len(data) > MAX_DOCUMENT:
            raise ApiError(400, "The dashboard configuration is too large.")
        temporary = None
        try:
            with tempfile.NamedTemporaryFile(dir=DATA_DIR, prefix=".config-", delete=False) as stream:
                temporary = Path(stream.name)
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            temporary.replace(CONFIG_FILE)
        finally:
            if temporary is not None:
                temporary.unlink(missing_ok=True)


def read_status_snapshot():
    if STATUS_FILE.suffix != ".ndjson":
        return read_json(STATUS_FILE)
    with STATUS_FILE.open("rb") as stream:
        data = read_document(stream)
        updated_at = os.fstat(stream.fileno()).st_mtime_ns // 1_000_000
    statuses = {}
    for line in data.splitlines():
        if not line.strip():
            continue
        row = json.loads(line)
        if not isinstance(row, dict) or not isinstance(row.get("name"), str):
            raise ValueError("Invalid Docker status row")
        status = row.get("status")
        match = CLI_HEALTH.search(status) if isinstance(status, str) else None
        statuses[row["name"]] = {
            "state": row.get("state"),
            "health": match.group(1).removeprefix("health: ") if match else None,
        }
    return {"updatedAt": updated_at, "statuses": statuses}


def status_payload():
    empty = {"available": False, "updatedAt": None, "statuses": {}}
    try:
        snapshot = read_status_snapshot()
        if not isinstance(snapshot, dict):
            return empty
        updated_at = snapshot.get("updatedAt")
        containers = snapshot.get("statuses")
        if type(updated_at) is not int or not isinstance(containers, dict):
            return empty
        elapsed = time.time_ns() // 1_000_000 - updated_at
        if elapsed > STATUS_MAX_AGE * 1000 or elapsed < -30_000 or snapshot.get("available") is False:
            return {**empty, "updatedAt": updated_at}
    except (OSError, ValueError):
        return empty

    statuses = {}
    for name, value in containers.items():
        if not CONTAINER.fullmatch(name) or not isinstance(value, dict):
            continue
        state = value.get("state")
        health = value.get("health")
        if isinstance(state, str) and state in STATES:
            statuses[name] = {
                "state": state,
                "health": health if isinstance(health, str) and health in HEALTH_STATES else None,
            }
    return {"available": True, "updatedAt": updated_at, "statuses": statuses}


class Editor:
    def __init__(self):
        path = os.environ.get("EDIT_PASSWORD_FILE")
        if path:
            password = Path(path).read_text(encoding="utf-8").rstrip("\r\n")
            if not password:
                raise ValueError("The configured editor password file is empty")
        else:
            password = os.environ.get("EDIT_PASSWORD", "")
        self.password = self.digest(password) if password else None
        self.anonymous = ALLOW_ANONYMOUS_EDIT and self.password is None
        self.enabled = self.anonymous or self.password is not None
        self.tokens = {}
        self.attempts = {}
        self.lock = threading.Lock()

    @staticmethod
    def digest(value):
        return hashlib.sha256(value.encode("utf-8")).digest()

    def unlocked(self, token):
        if self.anonymous:
            return True
        with self.lock:
            return self.tokens.get(token, 0) > time.monotonic()

    def unlock(self, password, client):
        if self.anonymous:
            return None
        if not self.enabled:
            raise ApiError(403, "Editing is disabled.")
        if not isinstance(password, str) or CONTROL.search(password) or len(password) > 512:
            raise ApiError(400, "Enter the editor password.")
        now = time.monotonic()
        with self.lock:
            self.attempts = {key: (expires, count) for key, (expires, count) in self.attempts.items() if expires > now}
            expiry, count = self.attempts.get(client, (now + 60, 0))
            if count >= 10 or (client not in self.attempts and len(self.attempts) >= 256):
                raise ApiError(429, "Too many attempts. Try again in a minute.")
            if not hmac.compare_digest(self.digest(password), self.password):
                self.attempts[client] = (expiry, count + 1)
                raise ApiError(401, "The editor password is incorrect.")
            self.attempts.pop(client, None)
            self.tokens = {token: expires for token, expires in self.tokens.items() if expires > now}
            if len(self.tokens) >= 128:
                del self.tokens[min(self.tokens, key=self.tokens.get)]
            token = secrets.token_urlsafe(32)
            self.tokens[token] = now + COOKIE_LIFETIME
            return token

    def revoke(self, token):
        with self.lock:
            self.tokens.pop(token, None)


class LittleDeckHandler(BaseHTTPRequestHandler):
    server_version = "LittleDeck"
    sys_version = ""
    timeout = 15

    def do_GET(self):
        self.dispatch("GET")

    def do_HEAD(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_PUT(self):
        self.dispatch("PUT")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def dispatch(self, method):
        route = self.path.partition("?")[0]
        try:
            if method == "GET" and route == "/healthz":
                self.server.store.read()
                self.send_json(200, {"ok": True})
            elif route == "/api/config":
                if method == "GET":
                    self.send_json(200, self.server.store.read())
                elif method == "PUT":
                    self.check_origin()
                    if not self.server.editor.unlocked(self.token()):
                        raise ApiError(403, "Unlock editing before saving.")
                    self.send_json(200, self.server.store.update(self.request_json()))
                else:
                    raise ApiError(405, "Method not allowed.")
            elif route == "/api/status" and method == "GET":
                self.send_json(200, status_payload())
            elif route == "/api/editor":
                self.editor_route(method)
            elif route.startswith("/api/") or method != "GET":
                raise ApiError(404, "Page not found.")
            else:
                self.serve_static(route)
        except ApiError as error:
            self.send_json(error.status, {"error": str(error)})
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            return
        except Exception:
            logging.exception("LittleDeck request failed")
            self.send_json(500, {"error": "LittleDeck could not complete this request."})

    def request_json(self):
        if self.headers.get_content_type() != "application/json":
            raise ApiError(415, "Send the request as JSON.")
        try:
            size = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            raise ApiError(400, "Invalid request size.") from None
        if size <= 0 or size > MAX_DOCUMENT:
            raise ApiError(413, "The request size is outside the allowed limit.")
        try:
            return json.loads(self.rfile.read(size))
        except (UnicodeError, ValueError):
            raise ApiError(400, "Invalid JSON request.") from None

    def check_origin(self):
        origin = self.headers.get("Origin")
        if not origin and self.headers.get("Referer"):
            referer = urlsplit(self.headers["Referer"])
            origin = f"{referer.scheme}://{referer.netloc}"
        expected = PUBLIC_ORIGIN or f"http://{self.headers.get('Host', '')}"
        if (
            not origin
            or origin != expected
            or self.headers.get("Sec-Fetch-Site", "same-origin") not in {"same-origin", "none"}
        ):
            raise ApiError(403, "Open LittleDeck directly to make this change.")

    def token(self):
        try:
            cookie = SimpleCookie(self.headers.get("Cookie", "")).get(COOKIE_NAME)
        except CookieError:
            return None
        return cookie.value if cookie and re.fullmatch(r"[a-zA-Z0-9_-]{43}", cookie.value) else None

    def auth_cookie(self, token, lifetime):
        cookie = f"{COOKIE_NAME}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age={lifetime}"
        secure = COOKIE_SECURE == "true" or (COOKIE_SECURE == "auto" and PUBLIC_ORIGIN.startswith("https://"))
        return cookie + ("; Secure" if secure else "")

    def editor_route(self, method):
        editor = self.server.editor
        token = self.token()
        if method == "GET":
            self.send_json(200, {"enabled": editor.enabled, "unlocked": editor.unlocked(token)})
            return
        if method not in {"POST", "DELETE"}:
            raise ApiError(405, "Method not allowed.")

        self.check_origin()
        if method == "POST":
            body = require_object(self.request_json(), "Unlock request", {"password"})
            new_token = editor.unlock(body.get("password"), self.client_address[0])
            if new_token:
                editor.revoke(token)
            cookie = self.auth_cookie(new_token, COOKIE_LIFETIME) if new_token else None
            self.send_json(200, {"enabled": editor.enabled, "unlocked": True}, cookie)
        else:
            editor.revoke(token)
            cookie = self.auth_cookie("", 0)
            self.send_json(200, {"enabled": editor.enabled, "unlocked": editor.anonymous}, cookie)

    def end_headers(self):
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "same-origin")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; img-src 'self' http: https: data:; "
            "style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; "
            "frame-ancestors 'none'; form-action 'self'",
        )
        super().end_headers()

    def send_json(self, status, value, cookie=None):
        data = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        if cookie:
            self.send_header("Set-Cookie", cookie)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def serve_static(self, route):
        if route.startswith("/imported-assets/"):
            directory = ROOT / "imported-assets"
            relative = unquote(route.removeprefix("/imported-assets/"))
        else:
            directory = ROOT / "public"
            relative = unquote(route.lstrip("/")) or "index.html"
        parts = Path(relative).parts
        if any(part.startswith(".") for part in parts):
            raise ApiError(404, "File not found.")
        path = (directory / relative).resolve()
        if not path.is_relative_to(directory) or not path.is_file():
            raise ApiError(404, "File not found.")
        content_type = mimetypes.guess_type(path)[0] or "application/octet-stream"
        if content_type.startswith("text/"):
            content_type += "; charset=utf-8"
        with path.open("rb") as stream:
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(os.fstat(stream.fileno()).st_size))
            self.send_header("Cache-Control", "no-cache")
            self.end_headers()
            if self.command != "HEAD":
                shutil.copyfileobj(stream, self.wfile)


def main():
    logging.basicConfig(level=logging.INFO)
    with ThreadingHTTPServer((os.environ.get("HOST", "0.0.0.0"), int(os.environ.get("PORT", "8080"))), LittleDeckHandler) as server:
        server.store = ConfigStore()
        server.editor = Editor()
        logging.info("LittleDeck is listening on port %s", server.server_port)
        server.serve_forever()


if __name__ == "__main__":
    main()
