import {archiveFormat, defaults, findUpdate, maximumArchiveBytes, parseArchive, parseBuild, project} from "./guide-state.js";

const key = "lumensight-guide-profile-v1";
const name = channel => channel === "nightly" ? "Nightly" : "Stable";

export function mountSettings(routes, progress) {
  const $ = selector => document.querySelector(selector);
  const dialog = $(".guide-settings");
  const running = parseBuild($('meta[name="guide-version"]').content);
  const banner = $(".guide-notice");
  const message = $("[data-result]");
  const status = $("[data-status]");
  const warning = $(".storage-warning");
  let preferences = {...defaults};
  let answered = false;
  let dismissed = "";
  let previous;
  let offered;
  let request;
  let timer;

  function archive() {
    return {format: archiveFormat, route: progress.route(), preferences,
      progress: Object.fromEntries(routes.map(r => [r.id, [...r.completed]]))};
  }
  function save() {
    try {
      localStorage.setItem(key, JSON.stringify({archive: archive(), answered, dismissed, previous}));
      warning.hidden = true;
    } catch { warning.hidden = false; }
  }
  function apply(data) {
    for (const route of routes) route.completed = new Set(data.progress[route.id]);
    preferences = data.preferences;
    progress.restore(data.route);
  }
  function restore(raw) {
    const stored = JSON.parse(raw);
    const saved = parseArchive(JSON.stringify(stored.archive), routes);
    answered = stored.answered === true;
    if (!answered) saved.preferences.automatic = false;
    dismissed = typeof stored.dismissed === "string" ? stored.dismissed : "";
    previous = stored.previous ? parseArchive(JSON.stringify(stored.previous), routes) : undefined;
    apply(saved);
  }
  try {
    const local = localStorage.getItem(key);
    if (local) restore(local);
  } catch { warning.hidden = false; }

  function render() {
    const {channel, automatic, alerts} = preferences;
    $("[data-channel]").value = channel;
    $("[data-automatic]").checked = automatic;
    $("[data-alerts]").checked = alerts;
    $("[data-switch]").hidden = channel === running.channel;
    $("[data-switch]").textContent = "Switch pending. Open the " + name(channel) + " guide to change builds.";
    $("[data-check]").disabled = !!request;
    $("[data-cancel-check]").hidden = !request;
    $("[data-undo]").hidden = !previous;
    $("[data-count]").textContent = routes.reduce((sum, r) => sum + r.completed.size, 0) + " of " +
      routes.reduce((sum, r) => sum + r.steps.length, 0) + " steps complete on this device.";
    $(".guide-offer").hidden = !offered;
    if (offered) {
      $("[data-offer-title]").textContent = "What’s new in " + name(channel) + " v" + offered.version;
      $("[data-offer-notes]").textContent = offered.notes;
      $("[data-guide-digest]").textContent = offered.sha256;
      $("[data-download]").href = offered.href;
    } else {
      $("[data-download]").removeAttribute("href");
    }
    banner.hidden = answered && !(alerts && offered && dismissed !== offered.version);
    $("[data-accept]").hidden = $("[data-decline]").hidden = answered;
    $("[data-review]").hidden = $("[data-dismiss]").hidden = !answered;
    if (!banner.hidden) {
      $("[data-message]").textContent = answered
        ? name(channel) + " guide v" + offered.version + " is available"
        : "Check for guide updates automatically?";
      $("[data-reason]").textContent = answered
        ? "Review the changes before switching. Your current guide stays available."
        : "Check GitHub Releases at launch and daily while open. Change this anytime in Guide settings.";
    }
  }
  function cancel() {
    request?.abort();
    request = undefined;
  }
  async function check() {
    if (request) return;
    const current = request = new AbortController();
    const timeout = setTimeout(() => current.abort(), 12000);
    status.textContent = "Checking " + name(preferences.channel) + "…";
    render();
    try {
      const next = await findUpdate(running, preferences.channel, current.signal);
      if (request !== current) return;
      offered = next;
      status.textContent = next ? "A new guide is available." : "This guide is up to date.";
    } catch (error) {
      if (request !== current) return;
      offered = undefined;
      status.textContent = current.signal.aborted ? "The check timed out. Check your connection and try again." : error.message;
    } finally {
      clearTimeout(timeout);
      if (request === current) {
        request = undefined;
        render();
      }
    }
  }
  function schedule() {
    clearInterval(timer);
    cancel();
    offered = undefined;
    status.textContent = "";
    render();
    if (preferences.automatic) {
      void check();
      timer = setInterval(check, 86400000);
    }
  }
  function updatePreferences(value) {
    const changed = value.channel !== preferences.channel || value.automatic !== preferences.automatic;
    if (value.channel !== preferences.channel) dismissed = "";
    preferences = value;
    save();
    if (changed) schedule();
    else render();
  }
  function consent(allow) {
    answered = true;
    updatePreferences({...preferences, automatic: allow});
  }
  function dismiss() { dismissed = offered.version; save(); render(); }

  function openSettings(review) {
    message.textContent = "";
    render();
    dialog.showModal();
    $(".settings-content").scrollTop = 0;
    if (review) $(".guide-offer").scrollIntoView({block: "nearest"});
  }
  $("[data-running]").textContent = "LumenSight Guide v" + running.version + " · " + name(running.channel);
  $("[data-settings]").onclick = () => openSettings(false);
  $("[data-review]").onclick = () => openSettings(true);
  $("[data-close-settings]").onclick = () => dialog.close();
  $("[data-channel]").onchange = event => updatePreferences({...preferences, channel: event.target.value});
  $("[data-automatic]").onchange = event => consent(event.target.checked);
  $("[data-alerts]").onchange = event => updatePreferences({...preferences, alerts: event.target.checked});
  $("[data-accept]").onclick = () => consent(true);
  $("[data-decline]").onclick = () => consent(false);
  $("[data-check]").onclick = check;
  $("[data-cancel-check]").onclick = () => {
    cancel();
    status.textContent = "Check canceled. Choose Check now to retry.";
    render();
  };
  $("[data-dismiss]").onclick = dismiss;
  $("[data-later]").onclick = () => { dismiss(); dialog.close(); };

  function replace(data, result) {
    previous = archive();
    if (preferences.channel !== data.preferences.channel) dismissed = "";
    // A backup must never enroll this browser in automatic checks.
    apply({...data, preferences: {...data.preferences, automatic: preferences.automatic}});
    save();
    if (previous.preferences.channel !== preferences.channel) schedule();
    else render();
    message.textContent = result;
  }
  for (const button of document.querySelectorAll("[data-export]")) button.onclick = () => {
    const link = document.createElement("a");
    const url = URL.createObjectURL(new Blob([JSON.stringify(archive(), null, 2)], {type: "application/json"}));
    link.href = url;
    link.download = "LumenSight-Guide-Progress.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
    message.textContent = "Export requested. Check your browser’s downloads.";
  };
  const input = $("[data-file]");
  $("[data-import]").onclick = () => { input.value = ""; input.click(); };
  input.onchange = async () => {
    const file = input.files[0];
    if (!file) return;
    message.textContent = "Reading progress…";
    try {
      if (file.size > maximumArchiveBytes) throw new Error();
      const data = parseArchive(await file.text(), routes);
      if (!dialog.open) return;
      if (!confirm("Replace your four checklists, release channel and alerts? This browser keeps its update permission.")) {
        message.textContent = "Import canceled.";
        return;
      }
      replace(data, "Progress imported. This browser kept its update permission.");
    } catch { message.textContent = "This file couldn’t be imported. Choose an unmodified guide export. Your progress is unchanged."; }
  };
  $("[data-clear]").onclick = () => {
    if (confirm("Clear the progress for all four setups in this browser?")) {
      replace({...archive(), progress: Object.fromEntries(routes.map(r => [r.id, []]))}, "Progress cleared.");
    }
  };
  $("[data-undo]").onclick = () => {
    if (previous) replace(previous, "Previous checklists and preferences restored.");
  };
  $("[data-defaults]").onclick = () => {
    if (confirm("Restore Stable and update alerts, and turn off automatic checks? All setup progress stays on this device.")) {
      dismissed = "";
      answered = true;
      updatePreferences({...defaults});
      message.textContent = "Defaults restored. Your checklists are unchanged.";
    }
  };
  for (const [key, type] of [["bug", "Bug report"], ["idea", "Suggestion"]]) {
    const query = new URLSearchParams({title: "[Guide] " + type,
      body: "LumenSight Guide v" + running.version + " · " + name(running.channel) +
        "\n\n" + (key === "bug" ? "Steps to reproduce\n\nExpected result\n\nActual result\n" : "What would help?\n")});
    $("[data-" + key + "]").href = project + "/issues/new?" + query;
  }
  window.addEventListener("storage", event => {
    if (event.key !== key && event.key !== null) return;
    const before = preferences;
    try {
      if (!event.newValue) throw new Error();
      restore(event.newValue);
    } catch {
      preferences = {...defaults};
      answered = false;
    }
    if (before.automatic !== preferences.automatic || before.channel !== preferences.channel) schedule();
    else render();
  });
  window.addEventListener("pagehide", () => { clearInterval(timer); cancel(); });
  window.addEventListener("pageshow", event => { if (event.persisted) schedule(); });
  schedule();
  return {save};
}
