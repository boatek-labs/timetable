const $ = (selector) => document.querySelector(selector);
const state = { token: localStorage.getItem("classtime_token"), user: null, view: "overview" };
const panels = ["overview","timetable","imports","classes","teachers","academic","distribution","history"];

function api(path, options = {}) {
  return fetch(path, {
    ...options,
    headers: { ...(options.body instanceof FormData ? {} : { "Content-Type": "application/json" }), ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}), ...(options.headers || {}) }
  }).then(async response => {
    const data = await response.json().catch(() => ({}));
    if (response.status === 401) signOut();
    if (!response.ok) throw new Error(data.error || "Request failed.");
    return data;
  });
}
function toast(message) {
  const el = $("#toast"); el.textContent = message; el.classList.add("show");
  setTimeout(() => el.classList.remove("show"), 2800);
}
function signOut() {
  state.token = null; state.user = null; localStorage.removeItem("classtime_token");
  $("#appView").hidden = true; $("#loginView").hidden = false;
}
function showApp() {
  $("#loginView").hidden = true; $("#appView").hidden = false;
  $("#avatar").textContent = state.user.full_name.split(/\s+/).map(x => x[0]).slice(0,2).join("").toUpperCase();
  $("#schoolName").textContent = state.user.full_name;
  document.querySelectorAll(".admin-only").forEach(el => el.hidden = state.user.role === "teacher");
  loadDashboard();
}
async function loadDashboard() {
  try {
    const data = await api("/api/dashboard");
    $("#yearStat").textContent = data.academicYear?.label || "Not set";
    $("#teacherStat").textContent = data.counts.teachers;
    $("#classStat").textContent = data.counts.classes;
    $("#versionStat").textContent = data.counts.publishedVersions;
    $("#pageTitle").textContent = `Welcome, ${state.user.full_name.split(" ")[0]}.`;
  } catch (error) { toast(error.message); }
}
function navigate(view) {
  state.view = view;
  panels.forEach(name => {
    const id = name === "overview" ? "overviewPanel" : name === "timetable" ? "timetablePanel" : name === "imports" ? "importsPanel" : "genericPanel";
    const el = document.getElementById(id);
    if (el && (name === view || (view !== "overview" && view !== "timetable" && view !== "imports" && name === "classes"))) el.hidden = false;
    else if (el) el.hidden = true;
  });
  const titles = { overview:"Overview", timetable:"My timetable", imports:"Import timetable", classes:"Classes & programmes", teachers:"Teachers", academic:"Academic years", distribution:"WhatsApp distribution", history:"Versions & history" };
  $("#breadcrumb").textContent = titles[view] || "Overview";
  $("#pageTitle").textContent = titles[view] || "Overview";
  $("#pageSubtitle").textContent = view === "timetable" ? "Your published teaching schedule." : "Manage your school's timetable workspace.";
  document.querySelectorAll(".nav-item").forEach(el => el.classList.toggle("active", el.dataset.view === view));
  $("#sidebar").classList.remove("open");
  if (view === "timetable") loadTimetable();
}
async function loadTimetable() {
  const target = $("#timetableContent"); target.textContent = "Loading timetable…";
  try {
    const { entries } = await api("/api/timetables/current");
    if (!entries.length) { target.textContent = "No published timetable is available for this account yet."; return; }
    const days = ["","Monday","Tuesday","Wednesday","Thursday","Friday","Saturday"];
    target.innerHTML = entries.map(entry => `<div class="timetable-row"><b>${days[entry.day_of_week]}</b><span>${entry.starts_at.slice(0,5)}–${entry.ends_at.slice(0,5)}</span><strong>${escapeHtml(entry.subject_name)}</strong><span>${escapeHtml(entry.class_name)}</span><small>${escapeHtml(entry.teacher_name)}</small></div>`).join("");
  } catch (error) { target.textContent = error.message; }
}
function escapeHtml(value) { return String(value ?? "").replace(/[&<>"']/g, char => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;" }[char])); }

$("#loginForm").addEventListener("submit", async event => {
  event.preventDefault(); const button = event.currentTarget.querySelector("button"); button.disabled = true;
  $("#loginMessage").textContent = "Signing in…";
  try {
    const form = new FormData(event.currentTarget);
    const result = await api("/api/auth/login", { method:"POST", body:JSON.stringify(Object.fromEntries(form)) });
    state.token = result.token; state.user = result.user; localStorage.setItem("classtime_token", state.token); showApp();
  } catch (error) { $("#loginMessage").textContent = error.message; }
  finally { button.disabled = false; }
});
$("#importForm").addEventListener("submit", async event => {
  event.preventDefault(); const button = event.currentTarget.querySelector("button"); button.disabled = true;
  const result = $("#importResult"); result.hidden = false; result.textContent = "Extracting file…";
  try {
    const data = await api("/api/imports/preview", { method:"POST", body:new FormData(event.currentTarget) });
    result.textContent = JSON.stringify(data, null, 2); toast("Extraction complete. Review the preview before using it.");
  } catch (error) { result.textContent = error.message; }
  finally { button.disabled = false; }
});
document.querySelectorAll(".nav-item").forEach(el => el.addEventListener("click", () => navigate(el.dataset.view)));
document.querySelectorAll('[data-action="import"]').forEach(el => el.addEventListener("click", () => navigate("imports")));
$("#logoutBtn").addEventListener("click", signOut);
$("#refreshTimetable").addEventListener("click", loadTimetable);
$("#menuToggle").addEventListener("click", () => $("#sidebar").classList.toggle("open"));

(async function init() {
  if (!state.token) return;
  try { const data = await api("/api/me"); state.user = data.user; showApp(); }
  catch { signOut(); }
})();
