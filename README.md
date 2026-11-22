# LittleDeck

LittleDeck is a self-hosted dashboard for opening and organizing services. It keeps a JSON configuration, shows Docker status beside shortcuts, and lets you edit categories and entries in the browser.

## Run

From the LittleDeck directory, copy `.env.example` to `.env` if you are setting up a new host. The example publishes to `http://127.0.0.1:8085/`. Set `LITTLEDECK_PUBLISH` to the address and port for your network, or to a port alone to listen on all host interfaces. Set `LITTLEDECK_SUBNET` to a free subnet if the example overlaps existing Docker or LAN routes.

Create the editor password file once, as the account with UID 1000 that owns the checkout.

```sh
mkdir -m 700 -p secrets runtime/status
(
  umask 077
  set -C
  python3 -c 'import secrets; print(secrets.token_urlsafe(18))' > secrets/editor-password
)
docker compose up -d --build --wait
```

## Edit the dashboard

Select **Edit dashboard**, unlock editing, and add or update a category or shortcut. Save to write the changes to `/data/config.json` in the `littledeck_config` volume. That file survives rebuilds and container restarts. To take a copy of the current configuration, run `docker compose cp web:/data/config.json ./dashboard-backup.json`.

Set an entry’s **Docker container** to its exact container name to show its state. LittleDeck reports running, stopped, paused, and restarting containers, including Docker healthcheck results when configured. Entries without a container show as unmonitored. LittleDeck reads the Docker status snapshot from a read-only mount.

To refresh the snapshot once per minute, add the command below to the Docker operator’s crontab and substitute the absolute checkout path. Cron replaces the snapshot only after the Docker command succeeds.

```cron
* * * * * umask 077 && /usr/bin/timeout 10 /usr/bin/docker ps --all --format '{"name":{{json .Names}},"state":{{json .State}},"status":{{json .Status}}}' > /path/to/LittleDeck/runtime/status/.docker-status.next && /bin/mv -f /path/to/LittleDeck/runtime/status/.docker-status.next /path/to/LittleDeck/runtime/status/docker-status.ndjson
```

## Import Homer

With PyYAML available on the host, import your Homer YAML before the first run. The importer preserves categories, shortcuts, and icons and writes `seed/config.local.json`.

```sh
python3 scripts/import_homer.py /path/to/homer/assets/config.yml
```

Pass `--containers /path/to/containers.json` to assign Docker containers during import. That file should be a JSON object keyed by exact shortcut URL, with container names as the values.

LittleDeck seeds a fresh volume from `seed/config.local.json` when available, or from the bundled `seed/config.json`. Existing edits stay in the live JSON file.
