"""Import a Homer YAML file into LittleDeck's JSON configuration."""

import argparse
import json
import re
import shutil
import unicodedata
from pathlib import Path
from urllib.parse import quote, unquote, urlsplit

import yaml


PROJECT = Path(__file__).resolve().parent.parent
ICON_TYPES = {
    "fa-film": "film",
    "fa-home": "home",
    "fa-server": "server",
    "fa-network-wired": "network",
    "fa-gamepad": "gamepad",
}
IMAGE_EXTENSIONS = {".avif", ".gif", ".ico", ".jpeg", ".jpg", ".png", ".svg", ".webp"}


def slug(text, used):
    ascii_text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode()
    base = re.sub(r"[^a-z0-9]+", "-", ascii_text.lower()).strip("-")[:55].rstrip("-") or "item"
    identifier = base
    suffix = 2
    while identifier in used:
        identifier = f"{base}-{suffix}"
        suffix += 1
    used.add(identifier)
    return identifier


def required_text(record, key, context):
    value = record.get(key)
    if key == "name" and type(value) in {int, float}:
        value = str(value)
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{context} needs a {key}.")
    return value.strip()


def optional_text(record, key):
    return str(record.get(key) or "").strip()


def http_url(value):
    parts = urlsplit(value)
    return parts.scheme in {"http", "https"} and bool(parts.hostname) and not parts.username and not parts.password


def import_icon(value, asset_root, copies):
    if not value or http_url(value):
        return value
    parts = urlsplit(value)
    if parts.scheme or parts.netloc:
        raise ValueError(f"Unsupported icon URL: {value}")
    relative = unquote(parts.path).removeprefix("./").lstrip("/").removeprefix("assets/")
    asset = (asset_root / relative).resolve()
    if not asset.is_relative_to(asset_root) or not asset.is_file() or asset.suffix.lower() not in IMAGE_EXTENSIONS:
        raise ValueError(f"Homer icon is missing or unsupported: {value}")
    name = asset.relative_to(asset_root / "icons") if asset.is_relative_to(asset_root / "icons") else asset.relative_to(asset_root)
    if name in copies and copies[name] != asset:
        raise ValueError(f"Multiple Homer icons use the destination {name}.")
    copies[name] = asset
    return f"/imported-assets/{quote(name.as_posix())}"


def import_dashboard(homer, containers, asset_root):
    if not isinstance(homer, dict) or not isinstance(homer.get("services"), list):
        raise ValueError("Expected a Homer YAML object with a services list.")
    copies = {}
    categories = []
    category_ids = set()
    entry_ids = set()
    for group in homer["services"]:
        if not isinstance(group, dict) or not isinstance(group.get("items", []), list):
            raise ValueError("Each Homer category must be an object with an items list.")
        name = required_text(group, "name", "Each Homer category")
        entries = []
        category_icon = next((ICON_TYPES[token] for token in optional_text(group, "icon").split() if token in ICON_TYPES), "folder")
        for item in group.get("items", []):
            if not isinstance(item, dict):
                raise ValueError(f"Expected a shortcut object in {name}.")
            item_name = required_text(item, "name", f"Shortcut in {name}")
            url = required_text(item, "url", item_name)
            if not http_url(url):
                raise ValueError(f"{item_name} needs an HTTP or HTTPS URL.")
            entries.append({
                "id": slug(item_name, entry_ids),
                "name": item_name,
                "description": optional_text(item, "subtitle"),
                "url": url,
                "icon": import_icon(optional_text(item, "logo"), asset_root, copies),
                "container": containers.get(url, ""),
            })
        categories.append({
            "id": slug(name, category_ids),
            "name": name,
            "icon": category_icon,
            "entries": entries,
        })
    return {
        "title": optional_text(homer, "title") or "LittleDeck",
        "subtitle": optional_text(homer, "subtitle"),
        "logo": import_icon(optional_text(homer, "logo"), asset_root, copies),
        "categories": categories,
    }, copies


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("homer", type=Path, help="Path to Homer's assets/config.yml")
    parser.add_argument("--containers", type=Path, help="JSON object mapping exact service URLs to Docker container names")
    parser.add_argument("--output", type=Path, default=PROJECT / "seed/config.local.json")
    parser.add_argument("--assets-output", type=Path, default=PROJECT / "imported-assets")
    args = parser.parse_args()

    try:
        containers = json.loads(args.containers.read_text(encoding="utf-8")) if args.containers else {}
        if not isinstance(containers, dict) or any(not isinstance(name, str) for name in containers.values()):
            raise ValueError("Container mappings must be a JSON object of URL and container name pairs.")
        homer = yaml.safe_load(args.homer.read_text(encoding="utf-8"))
        config, copies = import_dashboard(homer, containers, args.homer.resolve().parent)
        for name, asset in copies.items():
            destination = args.assets_output / name
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(asset, destination)
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    except (OSError, ValueError, yaml.YAMLError) as error:
        parser.exit(1, f"{error}\n")

    entry_count = sum(len(group["entries"]) for group in config["categories"])
    print(f"Imported {len(config['categories'])} categories, {entry_count} shortcuts, and {len(copies)} local icons.")


if __name__ == "__main__":
    main()
