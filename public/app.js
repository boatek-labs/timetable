const $ = (selector) => document.querySelector(selector);
const state = { token: localStorage.getItem("classtime_token"), user: null, school: null, view: "overview" };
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
  $("#schoolName").textContent = state.school?.name || "School workspace";
  document.querySelectorAll(".admin-only").forEach(el => el.hidden = state.user.role === "teacher");
  loadDashboard();
  const requestedView = new URLSearchParams(window.location.search).get("view") || "overview";
  navigate(requestedView, { pushHistory: false });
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
function navigate(view, options = {}) {
  const allowedViews = state.user?.role === "teacher"
    ? ["overview", "timetable"]
    : panels;
  if (!allowedViews.includes(view)) return;

  state.view = view;
  const panelByView = {
    overview: "overviewPanel",
    timetable: "timetablePanel",
    imports: "importsPanel",
    classes: "genericPanel",
    teachers: "genericPanel",
    academic: "genericPanel",
    distribution: "genericPanel",
    history: "genericPanel"
  };

  // Hide each physical panel once. The management views share one panel,
  // so iterating over logical views here used to hide it again after showing it.
  ["overviewPanel", "timetablePanel", "importsPanel", "genericPanel"].forEach(id => {
    const panel = document.getElementById(id);
    if (panel) panel.hidden = id !== panelByView[view];
  });

  const titles = {
    overview: "Overview",
    timetable: "My timetable",
    imports: "Import timetable",
    classes: "Classes & programmes",
    teachers: "Teachers",
    academic: "Academic years",
    distribution: "WhatsApp distribution",
    history: "Versions & history"
  };
  const title = titles[view] || "Overview";
  $("#breadcrumb").textContent = title;
  $("#pageTitle").textContent = title;
  $("#pageSubtitle").textContent = view === "timetable"
    ? "Your published teaching schedule."
    : view === "overview"
      ? "Here is what's happening with your timetable."
      : "Manage your school's timetable workspace.";

  document.querySelectorAll(".nav-item").forEach(el => {
    const active = el.dataset.view === view;
    el.classList.toggle("active", active);
    if (active) el.setAttribute("aria-current", "page");
    else el.removeAttribute("aria-current");
  });

  $("#sidebar").classList.remove("open");
  if (options.pushHistory !== false) {
    const url = new URL(window.location.href);
    url.searchParams.set("view", view);
    window.history.pushState({ view }, "", url);
  }
  if (view === "timetable") loadTimetable();
  if (["classes", "teachers", "academic", "distribution", "history"].includes(view)) {
    renderManagement(view);
  }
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


function optionList(items,labelKey="name") { return items.map(item=>`<option value="${escapeHtml(item.id)}">${escapeHtml(item[labelKey])}</option>`).join(""); }
function tableRows(items,columns) {
  if(!items.length) return '<div class="empty-state">No records yet.</div>';
  return `<div class="table-wrap"><table><thead><tr>${columns.map(c=>`<th>${c.label}</th>`).join("")}</tr></thead><tbody>${items.map(item=>`<tr>${columns.map(c=>`<td>${escapeHtml(c.render?c.render(item):item[c.key] ?? "—")}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}
function formField(label,name,type="text",required=true,placeholder="") {
  return `<label class="field">${label}<input name="${name}" type="${type}" ${required?"required":""} placeholder="${placeholder}"></label>`;
}
function selectField(label,name,items,required=true,labelKey="name") {
  return `<label class="field">${label}<select name="${name}" ${required?"required":""}><option value="">Choose…</option>${optionList(items,labelKey)}</select></label>`;
}
async function renderManagement(view) {
  const panel=$("#genericPanel");
  panel.innerHTML='<div class="panel-head"><div><h3>Loading workspace…</h3><p>Fetching your school records.</p></div></div>';
  try {
    if(view==="teachers") {
      const {teachers}=await api("/api/teachers");
      panel.innerHTML=`<div class="panel-head"><div><h3>Teacher directory</h3><p>Create individual teacher accounts and manage verified WhatsApp details.</p></div></div>
        <form class="management-form" data-form="teacher"><div class="form-grid">
          ${formField("Full name","full_name")}${formField("Email address","email","email")}${formField("Initial password (12+ characters)","initial_password","password")}${formField("Staff code","staff_code","text",false)}${formField("WhatsApp number (E.164)","phone_e164","tel",false,"+233…")}
          <label class="check-field"><input type="checkbox" name="whatsapp_opt_in" value="true"> Teacher has consented to timetable WhatsApp updates</label></div><button class="primary-btn">Create teacher account <span>→</span></button></form>
        <div class="section-title"><h3>Registered teachers</h3><span>${teachers.length} records</span></div>${tableRows(teachers,[{label:"Teacher",key:"full_name"},{label:"Staff code",key:"staff_code"},{label:"Email",key:"email"},{label:"WhatsApp",key:"phone_e164"},{label:"Consent",render:r=>r.whatsapp_opt_in?"Opted in":"Not opted in"},{label:"Verified",render:r=>r.whatsapp_verified?"Verified":"Pending"}])}`;
    } else if(view==="academic") {
      const [{academicYears},{classes}]=await Promise.all([api("/api/academic-years"),api("/api/classes")]);
      panel.innerHTML=`<div class="panel-head"><div><h3>Academic years</h3><p>Prepare new sessions without changing previous-year timetable records.</p></div></div>
        <form class="management-form" data-form="academic"><div class="form-grid">
          ${formField("Academic year label","label","text",true,"2026/2027")}${formField("Starts on","starts_on","date")}${formField("Ends on","ends_on","date")}
          <label class="field">Initial status<select name="status"><option value="planning">Planning</option><option value="active">Active</option></select></label></div><button class="primary-btn">Create academic year <span>→</span></button></form>
        <div class="section-title"><h3>School sessions</h3><span>${academicYears.length} records</span></div>${tableRows(academicYears,[{label:"Academic year",key:"label"},{label:"Start",key:"starts_on"},{label:"End",key:"ends_on"},{label:"Status",key:"status"}])}
        <div class="section-title"><h3>Promote a cohort</h3><span>New year only</span></div>
        <form class="management-form" data-form="promotion"><div class="form-grid">${selectField("From academic year","from_year",academicYears,true,"label")}${selectField("To academic year","target_academic_year_id",academicYears,true,"label")}${selectField("Source class","from_class_id",classes,true,"display_name")}${formField("New class name","display_name","text",true,"SHS 2 General Science")}</div><p class="hint">Promotion creates a new class record and keeps previous assignments untouched. SHS 3 is treated as graduating.</p><button class="secondary-btn">Promote selected class</button></form>`;
    } else if(view==="classes") {
      const [{classes},{academicYears:years},{programmes},{subjects},{teachers}]=await Promise.all([api("/api/classes"),api("/api/academic-years"),api("/api/programmes"),api("/api/subjects"),api("/api/teachers")]);
      panel.innerHTML=`<div class="panel-head"><div><h3>Classes, programmes & assignments</h3><p>Set up the school structure and assign teachers per academic year.</p></div></div>
        <form class="management-form" data-form="programme"><div class="section-title"><h3>Add programme</h3></div><div class="form-grid">${formField("Programme name","name")}${formField("Short code","code","text",false)}</div><button class="secondary-btn">Add programme</button></form>
        <form class="management-form" data-form="subject"><div class="section-title"><h3>Add subject</h3></div><div class="form-grid">${formField("Subject name","name")}${formField("Subject code","code","text",false)}</div><button class="secondary-btn">Add subject</button></form>
        <form class="management-form" data-form="class"><div class="section-title"><h3>Create class</h3></div><div class="form-grid">${selectField("Academic year","academic_year_id",years,true,"label")}${selectField("Programme","programme_id",programmes,false)}<label class="field">Level<select name="level"><option value="1">SHS 1</option><option value="2">SHS 2</option><option value="3">SHS 3</option></select></label>${formField("Stream / class group","stream","text",false)}${formField("Display name","display_name","text",true,"SHS 1 General Science")}</div><button class="primary-btn">Create class <span>→</span></button></form>
        <div class="section-title"><h3>Class directory</h3><span>${classes.length} classes</span></div>${tableRows(classes,[{label:"Class",key:"display_name"},{label:"Level",render:r=>"SHS "+r.level},{label:"Programme",key:"programme"},{label:"Academic year",key:"academic_year"}])}
        <form class="management-form" data-form="assignment"><div class="section-title"><h3>Assign a subject teacher</h3></div><div class="form-grid">${selectField("Academic year","academic_year_id",years,true,"label") }${selectField("Class","class_id",classes,true,"display_name")}${selectField("Subject","subject_id",subjects)}${selectField("Teacher","teacher_id",teachers,true,"full_name")}</div><button class="secondary-btn">Save teacher assignment</button></form>`;
    } else if(view==="distribution") {
      panel.innerHTML=`<div class="panel-head"><div><h3>WhatsApp distribution centre</h3><p>Deliver approved timetable update templates to teachers who opted in and verified their numbers.</p></div></div>
        <div class="distribution-callout"><b>Consent and verification are required.</b><p>Only opted-in, verified teacher numbers are added to the queue. Configure the WhatsApp Cloud API and approve the <code>timetable_update</code> template in Meta before dispatching.</p></div>
        <button class="primary-btn" data-action="dispatch">Dispatch pending notifications <span>→</span></button><p class="hint" id="dispatchResult"></p>`;
    } else if(view==="history") {
      const [{academicYears:years},{versions},{classes},{subjects},{teachers}]=await Promise.all([api("/api/academic-years"),api("/api/timetable-versions"),api("/api/classes"),api("/api/subjects"),api("/api/teachers")]);
      panel.innerHTML=`<div class="panel-head"><div><h3>Timetable versions</h3><p>Create drafts, validate clashes, review change impact and publish approved versions.</p></div></div>
        <form class="management-form" data-form="version"><div class="form-grid">${selectField("Academic year","academic_year_id",years,true,"label")}${formField("Version title","title","text",true,"Term 1 master timetable")}${formField("Effective from","effective_from","date",false)}${formField("Effective to","effective_to","date",false)}</div><button class="primary-btn">Create draft version <span>→</span></button></form>
        <form class="management-form" data-form="entry"><div class="section-title"><h3>Add a lesson to a draft</h3><span>Assignments required</span></div><div class="form-grid">${selectField("Timetable version","version_id",versions,true,"title")}${selectField("Class","class_id",classes,true,"display_name")}${selectField("Subject","subject_id",subjects)}${selectField("Teacher","teacher_id",teachers,true,"full_name")}<label class="field">Day<select name="day_of_week"><option value="1">Monday</option><option value="2">Tuesday</option><option value="3">Wednesday</option><option value="4">Thursday</option><option value="5">Friday</option><option value="6">Saturday</option></select></label><label class="field">Period number<input name="period_number" type="number" min="1" max="12" required></label>${formField("Starts at","starts_at","time")}${formField("Ends at","ends_at","time")}${formField("Room / venue","room","text",false)}</div><p class="hint">Create the teacher-subject-class assignment under Classes & programmes before adding its lesson.</p><button class="secondary-btn">Add lesson</button></form><div class="section-title"><h3>Version history</h3><span>${versions.length} versions</span></div>
        ${versions.length?versions.map(v=>`<div class="version-row"><div><b>${escapeHtml(v.title)}</b><small>Version ${v.version_number} · ${escapeHtml(v.academic_year)} · ${v.lesson_count} lessons · ${escapeHtml(v.status)}</small></div><div class="version-actions"><button class="secondary-btn" data-action="validate" data-id="${v.id}">Validate</button><button class="secondary-btn" data-action="impact" data-id="${v.id}">Impact</button>${["owner","school_admin"].includes(state.user.role)&&v.status==="review"?`<button class="primary-btn" data-action="publish" data-id="${v.id}">Publish</button>`:""}</div></div>`).join(""):'<div class="empty-state">No timetable versions yet.</div>'}
        <div id="versionResult" class="result-box" hidden></div>`;
    }
  } catch(error) { panel.innerHTML=`<div class="empty-state">${escapeHtml(error.message)}</div>`; }
}
$("#genericPanel").addEventListener("submit",async event=>{
  const form=event.target.closest("form[data-form]"); if(!form)return; event.preventDefault();
  const button=form.querySelector("button"); button.disabled=true;
  const data=Object.fromEntries(new FormData(form)); const kind=form.dataset.form;
  if(kind==="teacher") { data.whatsapp_opt_in=form.querySelector('[name="whatsapp_opt_in"]').checked; data.phone_e164=data.phone_e164||null; data.staff_code=data.staff_code||null; }
  if(kind==="programme"||kind==="subject") { if(!data.code)data.code=null; }
  if(kind==="class" && !data.programme_id)data.programme_id=null;
  if(kind==="assignment" && !data.effective_from)data.effective_from=null;
  try {
    let endpoint="",payload=data;
    if(kind==="teacher")endpoint="/api/teachers";
    if(kind==="academic")endpoint="/api/academic-years";
    if(kind==="programme")endpoint="/api/programmes";
    if(kind==="subject")endpoint="/api/subjects";
    if(kind==="class"){endpoint="/api/classes";payload.level=Number(data.level);}
    if(kind==="assignment")endpoint="/api/teacher-assignments";
    if(kind==="version"){endpoint="/api/timetable-versions";if(!payload.effective_from)payload.effective_from=null;if(!payload.effective_to)payload.effective_to=null;}
    if(kind==="entry"){endpoint="/api/timetable-versions/"+data.version_id+"/entries";payload={...data,day_of_week:Number(data.day_of_week),period_number:Number(data.period_number),room:data.room||null};delete payload.version_id;}
    if(kind==="promotion"){endpoint=`/api/academic-years/${data.from_year}/promote-classes`;payload={target_academic_year_id:data.target_academic_year_id,mappings:[{from_class_id:data.from_class_id,display_name:data.display_name}]};}
    await api(endpoint,{method:"POST",body:JSON.stringify(payload)}); toast("Saved successfully."); renderManagement(state.view);
  } catch(error){toast(error.message);}
  finally{button.disabled=false;}
});
$("#genericPanel").addEventListener("click",async event=>{
  const button=event.target.closest("[data-action]"); if(!button)return;
  try {
    if(button.dataset.action==="dispatch"){
      button.disabled=true;const result=await api("/api/whatsapp/dispatch",{method:"POST",body:"{}"});
      $("#dispatchResult").textContent=`Processed ${result.processed}: ${result.sent} sent, ${result.failed} failed.`;return;
    }
    const id=button.dataset.id;const box=$("#versionResult");box.hidden=false;box.textContent="Working…";
    if(button.dataset.action==="validate"){const result=await api(`/api/timetable-versions/${id}/validate`,{method:"POST",body:"{}"});box.textContent=JSON.stringify(result,null,2);}
    if(button.dataset.action==="impact"){const result=await api(`/api/timetable-versions/${id}/impact`);box.textContent=JSON.stringify(result,null,2);}
    if(button.dataset.action==="publish"){const result=await api(`/api/timetable-versions/${id}/publish`,{method:"POST",body:"{}"});box.textContent=result.message;toast(result.message);}
  }catch(error){toast(error.message);}
});

$("#loginForm").addEventListener("submit", async event => {
  event.preventDefault(); const button = event.currentTarget.querySelector("button"); button.disabled = true;
  $("#loginMessage").textContent = "Signing in…";
  try {
    const form = new FormData(event.currentTarget);
    const result = await api("/api/auth/login", { method:"POST", body:JSON.stringify(Object.fromEntries(form)) });
    state.token = result.token; state.user = result.user; localStorage.setItem("classtime_token", state.token);
    const profile = await api("/api/me"); state.user = profile.user; state.school = profile.school; showApp();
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
window.addEventListener("popstate", () => {
  const requestedView = new URLSearchParams(window.location.search).get("view") || "overview";
  navigate(requestedView, { pushHistory: false });
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape") $("#sidebar").classList.remove("open");
});

(async function init() {
  if (!state.token) return;
  try { const data = await api("/api/me"); state.user = data.user; state.school = data.school; showApp(); }
  catch { signOut(); }
})();
