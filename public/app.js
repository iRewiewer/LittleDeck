const $ = selector => document.querySelector(selector);
const board = $("#board");
const dialog = $("#editor-dialog");
const search = $("#search");
const editorButton = $("#edit-button");
const refreshButton = $("#refresh-button");
const saveButton = $("#save-button");
const state = {
  config: null, revision: null, draft: null, status: null,
  editor: { enabled: false, unlocked: false },
  busy: false, conflict: false,
};
let statusRequest;
let noticeTimer;
let editTarget;

const icons = {
  stack: '<rect x="4" y="4" width="7" height="7" rx="1.5"/><rect x="13" y="4" width="7" height="7" rx="1.5"/><rect x="4" y="13" width="7" height="7" rx="1.5"/><rect x="13" y="13" width="7" height="7" rx="1.5"/>',
  film: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M8 4v16m8-16v16M3 9h5m-5 6h5m8-6h5m-5 6h5"/>',
  home: '<path d="m3 11 9-8 9 8v9h-6v-6H9v6H3z"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01m8-9h3m-3 9h3"/>',
  network: '<rect x="9" y="3" width="6" height="5" rx="1"/><rect x="2" y="16" width="6" height="5" rx="1"/><rect x="16" y="16" width="6" height="5" rx="1"/><path d="M12 8v4M5 16v-4h14v4"/>',
  gamepad: '<path d="M8 7h8c3 0 4 2 5 6l.7 3c.3 2-2 3-3.3 1.8L16 15H8l-2.4 2.8c-1.3 1.2-3.6.2-3.3-1.8l.7-3c1-4 2-6 5-6Z"/><path d="M8 9.5v4m-2-2h4m5.5-.6h.01m2.4 2h.01"/>',
  tools: '<path d="M15 4a5 5 0 0 0-6 6L4.6 15a2.9 2.9 0 1 0 4 4l5-4.4a5 5 0 0 0 6-6l-2.4 2.4-3-3L15 4Z"/>',
  folder: '<path d="M3 6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"/>',
  pencil: '<path d="m4 16-1 5 5-1L20 8l-4-4Zm10-10 4 4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  search: '<circle cx="10.5" cy="10.5" r="6"/><path d="m15 15 4.5 4.5"/>',
  refresh: '<path d="M5 10a7 7 0 1 1 1 6M5 5v5h5"/>',
};
const categoryIcons = {
  stack: "Grid", film: "Film", home: "Home", server: "Server",
  network: "Network", gamepad: "Games", tools: "Tools", folder: "Folder",
};

const esc = value => String(value ?? "").replace(/[&<>"']/g, char =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

function icon(name) {
  return `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${icons[name] || icons.stack}</svg>`;
}

function categoryIcon(name) {
  const key = name.replace(/^.*\bfa-/, "");
  return Object.hasOwn(categoryIcons, key === "network-wired" ? "network" : key)
    ? key.replace("network-wired", "network") : "stack";
}

function safeUrl(value, image = false) {
  if (!value) return "";
  try {
    const parsed = new URL(value, location.origin);
    if (image && parsed.origin === location.origin &&
        (value === "/favicon.svg" || /^\/(?:imported-assets|icons)\//.test(value) &&
          /^\/(?:imported-assets|icons)\//.test(parsed.pathname))) {
      return parsed.href;
    }
    if (/^https?:\/\//i.test(value) && ["http:", "https:"].includes(parsed.protocol) &&
        !parsed.username && !parsed.password) return parsed.href;
  } catch {}
  return "";
}

async function request(path, method = "GET", body) {
  const response = await fetch(`/api/${path}`, {
    method, cache: "no-store",
    ...(body === undefined ? {} : {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.error || `LittleDeck returned HTTP ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function notice(message, error = false) {
  const element = $("#notice");
  clearTimeout(noticeTimer);
  element.textContent = message;
  element.classList.toggle("error", error);
  element.hidden = false;
  noticeTimer = setTimeout(() => { element.hidden = true; }, 4200);
}

function isDirty() {
  return state.draft !== null && JSON.stringify(state.draft) !== JSON.stringify(state.config);
}

function displayStatus(container) {
  if (!container) return { tone: "link", label: "Link", detail: "No Docker container assigned" };
  if (!state.status) return { tone: "checking", label: "Checking", detail: `${container}: checking status` };
  if (!state.status.available) return { tone: "unknown", label: "Unknown", detail: `${container}: Docker status unavailable` };
  const status = Object.hasOwn(state.status.statuses, container) ? state.status.statuses[container] : null;
  if (!status) return { tone: "unknown", label: "Missing", detail: `${container}: container name not found` };
  const detail = `${container}: ${status.state}${status.health ? ` · ${status.health}` : ""}`;
  if (status.state === "running" && status.health === "unhealthy") return { tone: "warning", label: "Unhealthy", detail };
  if (status.state === "running" && status.health === "starting") return { tone: "warning", label: "Starting", detail };
  if (status.state === "running") return { tone: "running", label: "Running", detail };
  if (status.state === "paused" || status.state === "restarting") {
    return { tone: "warning", label: status.state === "paused" ? "Paused" : "Restarting", detail };
  }
  if (["exited", "created", "dead", "removing", "stopped"].includes(status.state)) {
    return { tone: "stopped", label: "Stopped", detail };
  }
  return { tone: "unknown", label: "Unknown", detail };
}

function dot(tone) {
  return `<span class="status-dot ${tone}" aria-hidden="true"></span>`;
}

function statusChip(container) {
  const { tone, label, detail } = displayStatus(container);
  return `<span class="status-chip ${tone}" data-status="${esc(container)}" title="${esc(detail)}">${dot(tone)}<span>${label}</span></span>`;
}

function renderSummary() {
  const summary = $("#status-summary");
  const containers = new Set(state.config?.categories.flatMap(group => group.entries.map(entry => entry.container).filter(Boolean)) || []);
  let content;
  if (!state.status) {
    content = `<span class="summary-message">Checking containers…</span>`;
  } else if (!state.status.available) {
    content = `<span class="summary-message">Docker status unavailable</span>`;
  } else if (!containers.size) {
    content = `<span class="summary-message">No containers assigned</span>`;
  } else {
    const counts = { running: 0, stopped: 0, warning: 0, unknown: 0 };
    for (const container of containers) counts[displayStatus(container).tone]++;
    content = [["running", "running"], ["stopped", "stopped"], ["warning", "attention"], ["unknown", "unknown"]]
      .filter(([tone]) => counts[tone] || tone === "running")
      .map(([tone, label]) => `<span class="summary-part">${dot(tone)}${counts[tone]} ${label}</span>`).join("");
  }
  if (summary.dataset.content !== content) {
    summary.dataset.content = content;
    summary.innerHTML = content;
  }
  const updated = state.status?.updatedAt;
  summary.title = updated ? `Last checked ${new Date(updated).toLocaleTimeString()}` : "";
}

async function refreshStatus() {
  if (statusRequest) return statusRequest;
  refreshButton.setAttribute("aria-busy", "true");
  statusRequest = (async () => {
    try {
      state.status = await request("status");
    } catch {
      state.status = { available: false, updatedAt: null, statuses: {} };
    } finally {
      refreshButton.setAttribute("aria-busy", "false");
    }
    renderSummary();
    for (const chip of board.querySelectorAll("[data-status]")) {
      const { tone, label, detail } = displayStatus(chip.dataset.status);
      chip.className = `status-chip ${tone}`;
      chip.firstElementChild.className = `status-dot ${tone}`;
      chip.lastElementChild.textContent = label;
      chip.title = detail;
    }
    const list = $("#container-names");
    if (list) list.innerHTML = containerOptions();
  })().finally(() => { statusRequest = null; });
  return statusRequest;
}

function shortcutImage(entry) {
  const name = entry.name.trim().split(/\s+/).slice(0, 2).map(word => Array.from(word)[0]).join("").toUpperCase();
  const url = safeUrl(entry.icon, true);
  return `<span class="shortcut-icon" aria-hidden="true"><span ${url ? "hidden" : ""}>${esc(name)}</span>
    ${url ? `<img src="${esc(url)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ""}</span>`;
}

function shortcut(entry, group, editing) {
  const url = safeUrl(entry.url);
  const caption = `${shortcutImage(entry)}<span class="shortcut-copy">
    <strong class="shortcut-name">${esc(entry.name)}</strong>
    ${entry.description ? `<span class="shortcut-description">${esc(entry.description)}</span>` : ""}</span>
    ${statusChip(entry.container || "")}`;
  if (editing) {
    return `<li class="shortcut"><div class="shortcut-edit">${caption}
      <button type="button" class="button quiet micro" data-action="edit-entry" data-group="${esc(group.id)}" data-id="${esc(entry.id)}" aria-label="Edit ${esc(entry.name)}">Edit</button>
    </div></li>`;
  }
  return `<li class="shortcut">${url ? `<a class="shortcut-link" href="${esc(url)}">${caption}</a>`
    : `<div class="shortcut-link">${caption}</div>`}</li>`;
}

function renderBoard() {
  const editing = !!state.draft;
  const config = state.draft || state.config;
  if (!config) return;
  const query = editing ? [] : search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const categories = config.categories.map(group => ({
    ...group,
    entries: query.length ? group.entries.filter(entry => {
      const text = [group.name, entry.name, entry.description, entry.container, entry.url].join(" ").toLowerCase();
      return query.every(term => text.includes(term));
    }) : group.entries,
  })).filter(group => !query.length || group.entries.length);
  const count = categories.reduce((total, group) => total + group.entries.length, 0);
  const searchCount = $("#search-count");
  searchCount.hidden = !query.length;
  searchCount.textContent = `${count} ${count === 1 ? "shortcut" : "shortcuts"}`;
  board.innerHTML = categories.map(group => `<section class="category" aria-labelledby="group-${esc(group.id)}">
    <div class="category-header">
      <span class="category-symbol">${icon(categoryIcon(group.icon || ""))}</span>
      <h2 id="group-${esc(group.id)}">${esc(group.name)}</h2>
      ${editing ? `<button type="button" class="button quiet micro" data-action="edit-category" data-id="${esc(group.id)}" aria-label="Edit ${esc(group.name)} category">Edit category</button>` : ""}
    </div>
    <ul class="shortcut-list">
      ${group.entries.map(entry => shortcut(entry, group, editing)).join("")}
      ${editing ? `<li class="shortcut-editing-controls"><button type="button" class="button quiet" data-action="add-entry" data-group="${esc(group.id)}">${icon("plus")} Add shortcut</button></li>`
        : group.entries.length ? "" : `<li class="empty">No shortcuts in this category.</li>`}
    </ul>
  </section>`).join("") || `<p class="empty">${query.length ? "No shortcuts match your search."
    : editing ? "Add a category to start organizing shortcuts." : "No categories yet."}</p>`;
  board.setAttribute("aria-busy", "false");
}

function renderShell() {
  const config = state.draft || state.config;
  if (!config) return;
  document.title = `${config.title} · LittleDeck`;
  $("#dashboard-title").textContent = config.title;
  const subtitle = $("#dashboard-subtitle");
  subtitle.hidden = !config.subtitle;
  subtitle.textContent = config.subtitle || "";
  const logo = $("#dashboard-logo");
  const logoUrl = safeUrl(config.logo, true);
  if (logo.dataset.url !== logoUrl) {
    logo.dataset.url = logoUrl;
    logo.hidden = !logoUrl;
    logo.innerHTML = logoUrl ? `<img src="${esc(logoUrl)}" alt="" referrerpolicy="no-referrer">` : "";
  }
  editorButton.hidden = !state.editor.enabled || !!state.draft;
  $("#toolbar").hidden = !!state.draft;
  $("#editing-bar").hidden = !state.draft;
  const dirty = isDirty();
  $("#edit-note").textContent = state.conflict ? "A newer dashboard was saved. Cancel to load it."
    : dirty ? "You have unsaved changes." : "Add, edit, or rearrange your categories and shortcuts.";
  saveButton.disabled = state.busy || !dirty || state.conflict;
  $("#editing-bar [data-action='cancel-edit']").disabled = state.busy;
  $("#editing-bar [data-action='add-category']").disabled = state.busy;
  board.inert = state.busy;
  renderSummary();
  renderBoard();
}

function openDialog(title, markup) {
  dialog.innerHTML = `<div class="dialog-head"><h2 id="dialog-title">${esc(title)}</h2>
    <button type="button" class="icon-button quiet" data-action="close-dialog" aria-label="Close">${icon("close")}</button></div>${markup}`;
  if (!dialog.open) dialog.showModal();
  dialog.scrollTop = 0;
  dialog.querySelector("[data-focus]")?.focus();
}

function closeDialog() {
  if (dialog.open) dialog.close();
}

function dialogButtons(label, removeAction = "") {
  return `<div class="dialog-actions">
    ${removeAction ? `<button type="button" class="button danger" data-action="${removeAction}">Remove</button>` : ""}
    <button type="button" class="button quiet" data-action="close-dialog">Cancel</button>
    <button type="submit" class="button primary">${esc(label)}</button></div>`;
}

function showUnlock() {
  openDialog("Unlock editing", `<form class="dialog-body" data-form="unlock">
    <label class="field"><span>Editor password</span><input required name="password" type="password" autocomplete="current-password" data-focus></label>
    <p class="form-error" role="alert" hidden></p>
    ${dialogButtons("Unlock")}</form>`);
}

function positionOptions(items, skipId, selected) {
  const others = items.filter(item => item.id !== skipId);
  return Array.from({ length: others.length + 1 }, (_, index) => {
    const label = index === 0 ? "First" : index === others.length ? "Last" : `After ${others[index - 1].name}`;
    return `<option value="${index}" ${selected === index ? "selected" : ""}>${esc(label)}</option>`;
  }).join("");
}

function showCategory(entry) {
  editTarget = entry ? { type: "category", id: entry.id } : null;
  const all = state.draft.categories;
  const position = entry ? all.indexOf(entry) : all.length;
  const images = Object.entries(categoryIcons).map(([key, label]) =>
    `<option value="${key}" ${categoryIcon(entry?.icon || "") === key ? "selected" : ""}>${label}</option>`).join("");
  openDialog(entry ? "Edit category" : "Add category", `<form class="dialog-body" data-form="category">
    <label class="field"><span>Name</span><input name="name" required maxlength="120" value="${esc(entry?.name)}" data-focus></label>
    <div class="form-row">
      <label class="field"><span>Icon</span><select name="icon">${images}</select></label>
      <label class="field"><span>Position</span><select name="position">${positionOptions(all, entry?.id, position)}</select></label>
    </div>
    ${dialogButtons(entry ? "Apply changes" : "Add category", entry ? "remove-item" : "")}
  </form>`);
}

function containerOptions() {
  return Object.keys(state.status?.statuses || {}).sort((a, b) => a.localeCompare(b))
    .map(name => `<option value="${esc(name)}"></option>`).join("");
}

function showEntry(group, entry) {
  editTarget = { type: "entry", group: group.id, id: entry?.id };
  const position = entry ? group.entries.indexOf(entry) : group.entries.length;
  const groups = state.draft.categories.map(item =>
    `<option value="${esc(item.id)}" ${item === group ? "selected" : ""}>${esc(item.name)}</option>`).join("");
  openDialog(entry ? "Edit shortcut" : "Add shortcut", `<form class="dialog-body" data-form="entry">
    <label class="field"><span>Name</span><input name="name" required maxlength="120" value="${esc(entry?.name)}" data-focus></label>
    <label class="field"><span>Description</span><input name="description" maxlength="400" value="${esc(entry?.description)}"></label>
    <label class="field"><span>URL</span><input name="url" type="url" required maxlength="2048" placeholder="http://…" value="${esc(entry?.url)}"></label>
    <label class="field"><span>Icon URL</span><input name="icon" maxlength="2048" placeholder="https://…" value="${esc(entry?.icon)}"></label>
    <label class="field"><span>Docker container name</span>
      <input name="container" list="container-names" maxlength="128" value="${esc(entry?.container)}" autocomplete="off">
      <datalist id="container-names">${containerOptions()}</datalist>
      <small>Leave blank for a shortcut without a container.</small>
    </label>
    <div class="form-row">
      <label class="field"><span>Category</span><select name="category" id="entry-category">${groups}</select></label>
      <label class="field"><span>Position</span><select name="position">${positionOptions(group.entries, entry?.id, position)}</select></label>
    </div>
    <p class="form-error" role="alert" hidden></p>
    ${dialogButtons(entry ? "Apply changes" : "Add shortcut", entry ? "remove-item" : "")}
  </form>`);
}

function showConfirmation(title, message, action, label) {
  openDialog(title, `<div class="dialog-body"><p>${esc(message)}</p>
    <div class="dialog-actions"><button type="button" class="button quiet" data-action="close-dialog" data-focus>Cancel</button>
    <button type="button" class="button danger" data-action="${action}">${esc(label)}</button></div></div>`);
}

function getGroup(id) {
  return state.draft.categories.find(group => group.id === id);
}

function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, "0")).join("");
}

function setConfig(envelope) {
  state.config = envelope.config;
  state.revision = envelope.revision;
  state.conflict = false;
}

function startEdit() {
  state.draft = structuredClone(state.config);
  renderShell();
  $("#editing-bar [data-action='add-category']").focus();
}

async function beginEdit() {
  editorButton.disabled = true;
  try {
    state.editor = await request("editor");
    if (state.editor.unlocked) startEdit();
    else if (state.editor.enabled) showUnlock();
    else renderShell();
  } catch (error) {
    notice(error.message, true);
  } finally {
    editorButton.disabled = false;
  }
}

async function exitEdit() {
  state.draft = null;
  const conflict = state.conflict;
  state.conflict = false;
  closeDialog();
  if (conflict) {
    try {
      setConfig(await request("config"));
    } catch (error) {
      notice(error.message, true);
    }
  }
  renderShell();
  editorButton.focus();
}

async function save() {
  if (!isDirty() || state.busy || state.conflict) return;
  state.busy = true;
  renderShell();
  try {
    setConfig(await request("config", "PUT", { config: state.draft, revision: state.revision }));
    state.draft = null;
    notice("Dashboard saved.");
  } catch (error) {
    if (error.status === 409) state.conflict = true;
    if (error.status === 401 || error.status === 403) {
      state.editor = await request("editor").catch(() => state.editor);
      if (state.editor.enabled && !state.editor.unlocked) showUnlock();
    }
    notice(error.message, true);
  } finally {
    state.busy = false;
    renderShell();
    if (!state.draft) editorButton.focus();
  }
}

document.addEventListener("click", event => {
  const button = event.target.closest("button[data-action]");
  if (!button) return;
  const { action, id, group } = button.dataset;
  if (action === "refresh") { refreshStatus(); return; }
  if (action === "begin-edit") { beginEdit(); return; }
  if (action === "close-dialog") { closeDialog(); return; }
  if (action === "retry") { init(); return; }
  if (!state.draft || state.busy) return;
  switch (action) {
    case "add-category": showCategory(); break;
    case "edit-category": showCategory(getGroup(id)); break;
    case "add-entry": showEntry(getGroup(group)); break;
    case "edit-entry": {
      const category = getGroup(group);
      showEntry(category, category.entries.find(entry => entry.id === id));
      break;
    }
    case "remove-item":
      showConfirmation(editTarget.type === "category" ? "Remove category?" : "Remove shortcut?",
        editTarget.type === "category" ? "This also removes the shortcuts in this category when you save." : "This removes the shortcut when you save.",
        "confirm-remove", "Remove");
      break;
    case "confirm-remove":
      if (editTarget.type === "category") {
        state.draft.categories = state.draft.categories.filter(category => category.id !== editTarget.id);
      } else {
        const category = getGroup(editTarget.group);
        category.entries = category.entries.filter(entry => entry.id !== editTarget.id);
      }
      closeDialog();
      renderShell();
      break;
    case "cancel-edit":
      if (isDirty()) showConfirmation("Discard edits?", "Your unsaved dashboard changes will be discarded.", "discard-edit", "Discard changes");
      else exitEdit();
      break;
    case "discard-edit": exitEdit(); break;
    case "save": save(); break;
  }
});

dialog.addEventListener("change", event => {
  if (event.target.id !== "entry-category") return;
  const group = getGroup(event.target.value);
  const position = group.id === editTarget.group && editTarget.id
    ? group.entries.findIndex(entry => entry.id === editTarget.id) : group.entries.length;
  event.target.form.elements.position.innerHTML = positionOptions(group.entries, editTarget.id, position);
});

dialog.addEventListener("submit", async event => {
  const form = event.target;
  if (!form.dataset.form) return;
  event.preventDefault();
  const fields = Object.fromEntries(new FormData(form));
  const errorLabel = form.querySelector(".form-error");
  if (errorLabel) errorLabel.hidden = true;
  if (form.dataset.form === "unlock") {
    const submit = form.querySelector('button[type="submit"]');
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      state.editor = await request("editor", "POST", { password: fields.password });
      if (!dialog.open || !form.isConnected) return;
      closeDialog();
      if (!state.draft) startEdit();
      else saveButton.focus();
    } catch (error) {
      errorLabel.textContent = error.message;
      errorLabel.hidden = false;
    } finally {
      submit.disabled = false;
    }
    return;
  }

  const name = fields.name.trim();
  if (!name) {
    const input = form.elements.name;
    input.setCustomValidity("Enter a name.");
    input.reportValidity();
    input.addEventListener("input", () => input.setCustomValidity(""), { once: true });
    return;
  }
  if (form.dataset.form === "category") {
    const categories = state.draft.categories;
    const existing = editTarget && getGroup(editTarget.id);
    const updated = { id: existing?.id || newId(), name, icon: fields.icon, entries: existing?.entries || [] };
    if (existing) categories.splice(categories.indexOf(existing), 1);
    categories.splice(Number(fields.position), 0, updated);
  } else {
    const url = fields.url.trim();
    const image = fields.icon.trim();
    if (!safeUrl(url) || (image && !safeUrl(image, true))) {
      errorLabel.textContent = "Use an HTTP or HTTPS URL. Icons can also use an imported asset path.";
      errorLabel.hidden = false;
      return;
    }
    const source = getGroup(editTarget.group);
    const target = getGroup(fields.category);
    if (editTarget.id) source.entries = source.entries.filter(entry => entry.id !== editTarget.id);
    target.entries.splice(Number(fields.position), 0, {
      id: editTarget.id || newId(), name, description: fields.description.trim(), url,
      icon: image, container: fields.container.trim(),
    });
  }
  closeDialog();
  renderShell();
  saveButton.focus();
});

document.addEventListener("error", event => {
  if (event.target.matches?.(".shortcut-icon img")) {
    event.target.hidden = true;
    event.target.previousElementSibling.hidden = false;
  } else if (event.target.matches?.("#dashboard-logo img")) {
    event.target.parentElement.hidden = true;
  }
}, true);

search.addEventListener("input", renderBoard);
document.addEventListener("keydown", event => {
  const typing = event.target.matches?.("input, textarea, select, [contenteditable='true']");
  if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey &&
      !typing && !state.draft && !$("#toolbar").hidden && !dialog.open) {
    event.preventDefault();
    search.focus();
  }
});
window.addEventListener("beforeunload", event => {
  if (isDirty()) { event.preventDefault(); event.returnValue = ""; }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refreshStatus();
});

async function init() {
  board.setAttribute("aria-busy", "true");
  refreshStatus();
  try {
    const [config, editor] = await Promise.all([
      request("config"), request("editor").catch(() => ({ enabled: false, unlocked: false })),
    ]);
    setConfig(config);
    state.editor = editor;
    renderShell();
  } catch (error) {
    board.setAttribute("aria-busy", "false");
    board.innerHTML = `<div class="empty"><p>Could not load the dashboard. ${esc(error.message)}</p>
      <button class="button" type="button" data-action="retry">Try again</button></div>`;
  }
}

editorButton.innerHTML = `${icon("pencil")}<span>Edit<span class="edit-label-detail"> dashboard</span></span>`;
refreshButton.innerHTML = icon("refresh");
$(".search-icon").innerHTML = icon("search");
init();
setInterval(() => { if (!document.hidden) refreshStatus(); }, 15000);
