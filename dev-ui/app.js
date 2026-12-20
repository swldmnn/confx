const $ = (selector) => document.querySelector(selector);
const message = $("#message");
let current;
let busy = false;
let sessionValidation = 0;
let validSessionPath = null;
let validationTimer;

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  const label = theme === "dark" ? "Switch to light mode" : "Switch to dark mode";
  $("#theme-toggle").setAttribute("aria-label", label);
  $("#theme-toggle").title = label;
  document.querySelectorAll("[data-theme-icon]").forEach((icon) => {
    icon.toggleAttribute("hidden", icon.dataset.themeIcon === theme);
  });
}

setTheme(localStorage.getItem("confx-dev-theme") === "light" ? "light" : "dark");
$("#theme-toggle").addEventListener("click", () => {
  const theme = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  setTheme(theme);
  localStorage.setItem("confx-dev-theme", theme);
});

function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
}

async function command(action, fields = {}) {
  if (busy) return;
  busy = true;
  document.querySelectorAll("main button:not(#theme-toggle), main input, main select").forEach((control) => { control.disabled = true; });
  message.textContent = "";
  message.className = "";
  try {
    const response = await fetch("/api", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        action,
        ...(current && action !== "start" && action !== "load" ? { storeDir: current.storeDir } : {}),
        ...fields,
      }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : JSON.stringify(data.error));
    current = { ...data, model: data.model ?? current?.model };
    if (data.model && data.model.path !== "<embedded>") $("#model-path").value = data.model.path;
    if (action === "load" || action === "clone") {
      $("#session-path").value = data.sessionPath;
      validateSessionFile();
    }
    render();
    const observations = [...data.notices];
    if (data.derivation?.droppedInputs.length) observations.push({ droppedInputs: data.derivation.droppedInputs });
    if (data.derivation?.baselineUnavailable) observations.push({ baselineUnavailable: data.derivation.baselineUnavailable });
    if (data.derivation?.flags.modelChanged || data.derivation?.flags.engineChanged) {
      observations.push({ derivationFlags: data.derivation.flags });
    }
    if (observations.length) message.textContent = `Notices: ${JSON.stringify(observations)}`;
    else if (action === "finish" && data.state.status !== "finished") message.textContent = "Finish refused: resolve the blockers below.";
  } catch (error) {
    message.textContent = action === "start"
      ? `Could not start session: ${error.message}`
      : `Request failed: ${error.message}. An operation may have succeeded; refresh the state before retrying.`;
    message.className = "error";
  } finally {
    busy = false;
    $("#model-path").disabled = false;
    $("#choose-model").disabled = false;
    $("#session-path").disabled = false;
    $("#choose-session").disabled = false;
    $("#load-session").disabled = validSessionPath !== $("#session-path").value.trim();
    if (current) render();
    validateModelFile();
  }
}

function update(id, value) {
  return command("set", { sessionId: current.state.sessionId, id, value });
}

let browseRequest = 0;
let browseParent = null;
let browseKind = "model";
async function browseDirectory(fields) {
  const request = ++browseRequest;
  const list = $("#browse-list");
  const status = $("#browse-status");
  status.className = "";
  status.textContent = "Loading directory...";
  $("#browse-up").disabled = true;
  list.querySelectorAll("button").forEach((button) => { button.disabled = true; });
  try {
    const response = await fetch("/api", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "browse", kind: browseKind, ...fields }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : JSON.stringify(data.error));
    if (request !== browseRequest) return;
    browseParent = data.parent;
    $("#browse-directory").textContent = data.directory;
    list.replaceChildren(...data.entries.map((entry) => {
      const description = entry.type === "directory" ? "Directory" : entry.type === "file" ? "File" : "Unavailable";
      const button = element("button", `${description}: ${entry.name}${entry.error ? ` (${entry.error})` : ""}`);
      button.type = "button";
      button.disabled = entry.type === "unavailable";
      button.dataset.unavailable = String(button.disabled);
      button.addEventListener("click", () => {
        if (entry.type === "directory") browseDirectory({ directory: entry.path });
        else {
          $(browseKind === "session" ? "#session-path" : "#model-path").value = entry.path;
          $("#file-chooser").close();
        }
      });
      return button;
    }));
    status.textContent = data.entries.length ? "" : `No directories or ${browseKind === "session" ? "JSON" : "YAML"} files.`;
  } catch (error) {
    if (request !== browseRequest) return;
    status.textContent = `Could not browse: ${error.message}`;
    status.className = "error";
  } finally {
    if (request === browseRequest) {
      $("#browse-up").disabled = browseParent === null;
      list.querySelectorAll("button").forEach((button) => { button.disabled = button.dataset.unavailable === "true"; });
    }
  }
}

function renderParameter(variable) {
  const field = element("div", undefined, variable.available ? "field" : "field unavailable");
  const label = element("label", `${variable.id}${variable.mandatory ? " *" : ""}`);
  const info = element("small", [
    variable.type,
    variable.status,
    `source: ${variable.source}`,
    variable.min !== null ? `min: ${variable.min}` : null,
    variable.max !== null ? `max: ${variable.max}` : null,
    !variable.available ? "unavailable" : null,
  ].filter(Boolean).join(" · "));
  const locked = current.state.status === "finished";
  field.append(label, info);
  let control;
  if (variable.type === "choice" && variable.multiple) {
    control = element("div");
    control.setAttribute("role", "group");
    control.setAttribute("aria-label", variable.id);
    for (const choice of variable.choices ?? []) {
      const choiceLabel = element("label", undefined, "choice");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.value = choice.id;
      checkbox.checked = Array.isArray(variable.value) && variable.value.includes(choice.id);
      checkbox.disabled = locked || !variable.available || (!choice.available && !checkbox.checked);
      checkbox.addEventListener("change", () => {
        const selected = [...control.querySelectorAll("input:checked")].map((input) => input.value);
        update(variable.id, selected);
      });
      choiceLabel.append(checkbox, document.createTextNode(` ${choice.label ?? choice.id}${choice.available ? "" : " (unavailable)"}`));
      control.append(choiceLabel);
    }
  } else if (variable.type === "choice" || variable.type === "bool") {
    control = document.createElement("select");
    control.append(new Option("— unset —", ""));
    const choices = variable.type === "bool"
      ? [{ id: "true", available: true }, { id: "false", available: true }]
      : variable.choices ?? [];
    for (const choice of choices) {
      const option = new Option(`${choice.label ?? choice.id}${choice.available ? "" : " (unavailable)"}`, choice.id);
      option.disabled = !choice.available && variable.value !== choice.id;
      control.add(option);
    }
    control.value = variable.value === null ? "" : String(variable.value);
    control.addEventListener("change", () => {
      if (control.value === "") command("reset", { sessionId: current.state.sessionId, id: variable.id });
      else update(variable.id, variable.type === "bool" ? control.value === "true" : control.value);
    });
  } else {
    control = document.createElement("input");
    control.type = variable.type === "int" || variable.type === "float" ? "number" : "text";
    if (control.type === "number") control.step = variable.type === "int" ? "1" : "any";
    control.value = variable.value === null ? "" : String(variable.value);
    control.addEventListener("change", () => {
      if (control.type === "number" && control.value === "") {
        message.textContent = "Use Reset to clear a number.";
        message.className = "error";
        return;
      }
      update(variable.id, control.type === "number" ? Number(control.value) : control.value);
    });
  }
  if (control.tagName !== "DIV") {
    control.id = `parameter-${variable.id}`;
    label.htmlFor = control.id;
    control.disabled = locked || !variable.available;
  }
  field.append(control);
  const reset = element("button", "Reset", "reset");
  reset.type = "button";
  reset.disabled = locked;
  reset.setAttribute("aria-label", `Reset ${variable.id}`);
  reset.addEventListener("click", () => command("reset", { sessionId: current.state.sessionId, id: variable.id }));
  field.append(reset);
  return field;
}

function renderSection(section, variables) {
  const fields = section.variables
    .map((id) => variables[id])
    .filter((variable) => variable?.kind === "parameter")
    .map(renderParameter);
  const children = section.children.map((child) => renderSection(child, variables)).filter(Boolean);
  if (!fields.length && !children.length) return null;
  const group = element("div", undefined, "parameter-group");
  group.append(element("h3", section.id), ...fields, ...children);
  return group;
}

function render() {
  const { state, result } = current;
  $("#session").hidden = false;
  $("#new-session").disabled = false;
  $("#refresh").disabled = false;
  $("#clone").disabled = false;
  $("#session-info").textContent = `Session ${state.sessionId} · ${state.status} · model ${state.model ?? "unnamed"} ${state.modelVersion}`;
  const parameters = $("#parameters");
  const ungrouped = Object.values(state.variables).filter((variable) => variable.kind === "parameter" && variable.section === null);
  const groups = state.sections.map((section) => renderSection(section, state.variables)).filter(Boolean);
  parameters.replaceChildren(...ungrouped.map(renderParameter), ...groups);
  const resultNode = $("#result");
  resultNode.replaceChildren();
  const table = element("table");
  const heading = element("tr");
  for (const name of ["Item", "Status", "Article", "Quantity", "Price", "Total", "Data"]) heading.append(element("th", name));
  table.append(heading);
  for (const item of result.items) {
    const row = element("tr");
    for (const value of [item.id, item.status, item.article, item.quantity, item.unitPrice, item.total, item.data ? JSON.stringify(item.data) : null]) {
      row.append(element("td", value === null ? "—" : String(value)));
    }
    table.append(row);
  }
  resultNode.append(table, element("p", `Total: ${result.total === null ? "unknown" : result.total} ${result.currency ?? ""} (${result.status})`));
  const diagnostics = $("#diagnostics");
  diagnostics.replaceChildren();
  for (const [title, entries] of Object.entries({
    Conflicts: state.conflicts,
    Errors: state.errors,
    Warnings: state.warnings,
    Blockers: state.completion.blockers,
  })) {
    diagnostics.append(element("strong", `${title} (${entries.length})`));
    if (entries.length) diagnostics.append(element("pre", JSON.stringify(entries, null, 2)));
    else diagnostics.append(element("p", "None"));
  }
  $("#finish").disabled = state.status === "finished" || !state.completion.canFinish;
  $("#raw").textContent = JSON.stringify({ state, result }, null, 2);
  $("#loaded-model-path").textContent = current.model.path;
  $("#model-text").textContent = current.model.text;
}

function validateModelFile() {
  const modelPath = $("#model-path").value.trim();
  if (!modelPath) {
    $("#new-session").disabled = true;
    message.textContent = "Select a model file to start a session";
    message.className = "error";
    return false;
  }
  if (modelPath.endsWith("/") || !modelPath.endsWith(".yaml")) {
    $("#new-session").disabled = true;
    message.textContent = "Select a model file to start a session";
    message.className = "error";
    return false;
  }
  $("#new-session").disabled = false;
  if (message.textContent === "Select a model file to start a session") {
    message.textContent = "";
    message.className = "";
  }
  return true;
}

async function validateSessionFile() {
  const request = ++sessionValidation;
  const path = $("#session-path").value.trim();
  validSessionPath = null;
  $("#load-session").disabled = true;
  $("#session-path-status").textContent = "";
  if (!path.endsWith(".json")) return;
  try {
    const response = await fetch("/api", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "session-file", sessionPath: path }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : JSON.stringify(data.error));
    if (request !== sessionValidation || path !== $("#session-path").value.trim()) return;
    validSessionPath = path;
    $("#load-session").disabled = busy;
  } catch (error) {
    if (request !== sessionValidation || path !== $("#session-path").value.trim()) return;
    $("#session-path-status").textContent = `Invalid session file: ${error.message}`;
    $("#session-path-status").className = "error";
  }
}

function openChooser(kind) {
  browseKind = kind;
  browseParent = null;
  $("#file-chooser-title").textContent = `Choose a ${kind === "session" ? "session" : "model"} file`;
  $("#browse-list").setAttribute("aria-label", `Directories and ${kind === "session" ? "session" : "model"} files`);
  $("#file-chooser").showModal();
  const path = $(kind === "session" ? "#session-path" : "#model-path").value.trim();
  browseDirectory(path ? { [kind === "session" ? "sessionPath" : "modelPath"]: path } : {});
}

$("#new-session").addEventListener("click", () => command("start", { modelPath: $("#model-path").value.trim() }));
$("#choose-model").addEventListener("click", () => openChooser("model"));
$("#choose-session").addEventListener("click", () => openChooser("session"));
$("#load-session").addEventListener("click", () => command("load", { sessionPath: $("#session-path").value.trim() }));
$("#browse-up").addEventListener("click", () => browseDirectory({ directory: browseParent }));
$("#browse-cancel").addEventListener("click", () => $("#file-chooser").close());
$("#file-chooser").addEventListener("close", () => {
  browseRequest++;
  if (browseKind === "session") validateSessionFile();
  else validateModelFile();
});
$("#model-path").addEventListener("change", validateModelFile);
$("#session-path").addEventListener("input", () => {
  sessionValidation++;
  validSessionPath = null;
  $("#load-session").disabled = true;
  $("#session-path-status").textContent = "";
  clearTimeout(validationTimer);
  validationTimer = setTimeout(validateSessionFile, 200);
});
$("#refresh").addEventListener("click", () => command("state", { sessionId: current.state.sessionId }));
$("#clone").addEventListener("click", () => command("clone", { sessionId: current.state.sessionId }));
$("#finish").addEventListener("click", () => command("finish", { sessionId: current.state.sessionId }));
validateModelFile();
fetch("/api", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ action: "config" }),
}).then(async (response) => {
  const data = await response.json();
  if (!response.ok) throw new Error(typeof data.error === "string" ? data.error : JSON.stringify(data.error));
  if ($("#session-path").value === ".confx") $("#session-path").value = data.storeDir;
}).catch((error) => {
  $("#session-path-status").textContent = `Could not determine session directory: ${error.message}`;
  $("#session-path-status").className = "error";
});
