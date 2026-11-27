const authScreen = document.querySelector("#auth-screen");
const boardScreen = document.querySelector("#board-screen");
const authForm = document.querySelector("#auth-form");
const authNameWrap = document.querySelector("#auth-name-wrap");
const authName = document.querySelector("#auth-name");
const authUsername = document.querySelector("#auth-username");
const authPassword = document.querySelector("#auth-password");
const authSubmit = document.querySelector("#auth-submit");
const authError = document.querySelector("#auth-error");
const memberGrid = document.querySelector("#member-grid");
const pendingList = document.querySelector("#pending-list");
const activityList = document.querySelector("#activity-list");
const memberDialog = document.querySelector("#member-dialog");
const choreDialog = document.querySelector("#chore-dialog");
const palette = [
  { className: "tone-0", color: "#ad834d" },
  { className: "tone-1", color: "#66846a" },
  { className: "tone-2", color: "#be756a" },
  { className: "tone-3", color: "#65869c" },
  { className: "tone-4", color: "#8f7198" },
  { className: "tone-5", color: "#aa904d" },
];
let authMode = "login";
let dashboard = { user: null, familyMembers: [], chores: [], totalDone: 0, totalPoints: 0 };
let chartMode = "chores";
let toastTimer;

// Convert text into HTML-safe text before it is inserted into the page.
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  })[char]);
}

function initials(name) {
  return name.trim().split(/\s+/).slice(0, 2).map((part) => part[0]).join("").toUpperCase();
}

function setAuthMode(mode) {
  authMode = mode;
  document.querySelectorAll(".auth-tab").forEach((tab) => {
    const selected = tab.dataset.mode === mode;
    tab.classList.toggle("is-active", selected);
    tab.setAttribute("aria-selected", String(selected));
  });
  authNameWrap.classList.toggle("is-hidden", mode !== "register");
  authName.required = mode === "register";
  authPassword.autocomplete = mode === "register" ? "new-password" : "current-password";
  authSubmit.innerHTML = mode === "register"
    ? 'Create account <span aria-hidden="true">↗</span>'
    : 'Sign in <span aria-hidden="true">↗</span>';
  authError.textContent = "";
}

// Show exactly one screen: the account form or the family board.
function showScreen(screen) {
  authScreen.classList.toggle("is-hidden", screen !== "auth");
  boardScreen.classList.toggle("is-hidden", screen !== "board");
}

async function api(url, options = {}) {
  const response = await fetch(url, {
    credentials: "same-origin",
    headers: { "Content-Type": "application/json", ...options.headers },
    ...options,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || "Something went wrong. Please try again.");
  return data;
}

function memberColor(index) {
  return palette[index % palette.length];
}

function renderMembers() {
  const members = dashboard.familyMembers;
  document.querySelector("#member-total").textContent = members.length;
  memberGrid.innerHTML = members.length
    ? members.map((member, index) => `
      <article class="member-card ${memberColor(index).className}">
        <div class="member-top">
          <span class="member-avatar">${escapeHtml(initials(member.name))}</span>
          <span class="member-name">${escapeHtml(member.name)}</span>
        </div>
        <p class="member-count"><strong>${member.choreCount}</strong> ${member.choreCount === 1 ? "chore done" : "chores done"} <span class="member-points">${member.points} pts</span>
          <button class="deduct-point-button" type="button" data-deduct-point="${member.id}" aria-label="Remove one point from ${escapeHtml(member.name)}" title="Remove one point" ${member.points === 0 ? "disabled" : ""}>-1</button>
        </p>
      </article>
    `).join("")
    : '<div class="empty-state member-grid-empty">Add family members to get started.</div>';
}

function renderChart() {
  const { familyMembers, totalDone, totalPoints } = dashboard;
  const metric = chartMode === "points" ? "points" : "choreCount";
  const metricTotal = chartMode === "points" ? totalPoints : totalDone;
  const unit = chartMode === "points" ? "points" : "chores";
  document.querySelector("#total-done").textContent = totalDone;
  document.querySelector("#total-points").textContent = totalPoints;
  document.querySelector("#chart-total").textContent = metricTotal;
  document.querySelector("#chart-unit").textContent = unit;
  document.querySelectorAll("[data-chart-mode]").forEach((button) => {
    button.setAttribute("aria-pressed", String(button.dataset.chartMode === chartMode));
  });
  const empty = metricTotal === 0;
  const emptyMessage = chartMode === "points"
    ? "Contribution percentages appear after points are earned."
    : "Contribution percentages appear after chores are completed.";
  const emptyMessageElement = document.querySelector("#chart-empty");
  emptyMessageElement.textContent = emptyMessage;
  emptyMessageElement.classList.toggle("is-hidden", !empty);
  const chart = document.querySelector("#donut-chart");
  const circumference = 2 * Math.PI * 40;
  let offset = 0;
  const contributors = familyMembers.filter((member) => member[metric] > 0);
  const segments = contributors.map((member) => {
    const index = familyMembers.findIndex((person) => person.id === member.id);
    const length = (member[metric] / metricTotal) * circumference;
    const segment = `<circle class="donut-segment" cx="50" cy="50" r="40" stroke="${memberColor(index).color}" stroke-dasharray="${length} ${circumference - length}" stroke-dashoffset="${-offset}"></circle>`;
    offset += length;
    return segment;
  });
  document.querySelector("#donut-segments").innerHTML = segments.join("");
  chart.setAttribute(
    "aria-label",
    empty ? (chartMode === "points" ? "No points earned yet" : "No chores completed yet") : `Contribution share of ${metricTotal} ${unit}`,
  );
  const legend = document.querySelector("#chart-legend");
  legend.setAttribute("aria-label", `Member share of ${unit}`);
  legend.innerHTML = contributors.length
    ? contributors.map((member) => {
      const index = familyMembers.findIndex((person) => person.id === member.id);
      const share = Math.round((member[metric] / metricTotal) * 100);
      return `<div class="legend-item"><span class="legend-dot ${memberColor(index).className}"></span><span class="legend-name">${escapeHtml(member.name)}</span><span class="legend-percent">${share}%</span></div>`;
    }).join("")
    : `<span class="legend-item">${chartMode === "points" ? "No points earned yet" : "No completed chores yet"}</span>`;
}

function renderChores() {
  const pending = dashboard.chores.filter((chore) => chore.status === "pending");
  const completed = dashboard.chores.filter((chore) => chore.status === "done");
  document.querySelector("#pending-total").textContent = pending.length;
  document.querySelector("#done-total").textContent = completed.length;
  pendingList.innerHTML = pending.map((chore) => `
    <article class="chore-card">
      <button class="complete-button" type="button" data-complete="${chore.id}" aria-label="Mark ${escapeHtml(chore.title)} done">✓</button>
      <div class="chore-copy"><p class="chore-title">${escapeHtml(chore.title)}</p>
      ${chore.description ? `<p class="chore-description">${escapeHtml(chore.description)}</p>` : ""}</div>
      <span class="chore-assignee">${escapeHtml(chore.memberName)}</span>
      ${chore.permanent ? '<span class="chore-repeat">Repeat</span>' : ""}
      <span class="chore-points">${chore.points} pts</span>
    </article>
  `).join("");
  document.querySelector("#empty-pending").classList.toggle("is-hidden", pending.length > 0);
  activityList.innerHTML = completed.map((chore) => `
    <article class="activity-item">
      <span class="activity-check" aria-hidden="true">✓</span>
      <div class="activity-main"><p class="activity-title">${escapeHtml(chore.title)}</p><p class="activity-meta">${escapeHtml(chore.memberName)}${chore.description ? ` · ${escapeHtml(chore.description)}` : ""}</p></div>
      ${chore.permanent ? '<span class="chore-repeat">Repeat</span>' : ""}
      <span class="chore-points">${chore.points} pts</span>
    </article>
  `).join("");
  document.querySelector("#empty-activity").classList.toggle("is-hidden", completed.length > 0);
}

function renderDashboard(data) {
  dashboard = data;
  document.querySelector("#user-name").textContent = data.user.name;
  document.querySelector("#user-initial").textContent = initials(data.user.name).slice(0, 1);
  renderMembers();
  renderChart();
  renderChores();
  showScreen("board");
}

function updateMemberOptions() {
  const select = document.querySelector("#chore-member");
  select.innerHTML = dashboard.familyMembers.map((member) =>
    `<option value="${member.id}">${escapeHtml(member.name)}</option>`
  ).join("");
}

function showToast(message) {
  const toast = document.querySelector("#toast");
  toast.textContent = message;
  toast.classList.add("is-visible");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("is-visible"), 2600);
}

document.querySelectorAll(".auth-tab").forEach((tab) => {
  tab.addEventListener("click", () => setAuthMode(tab.dataset.mode));
});

document.querySelectorAll("[data-chart-mode]").forEach((button) => {
  button.addEventListener("click", () => {
    chartMode = button.dataset.chartMode;
    renderChart();
  });
});

authForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  authSubmit.disabled = true;
  authError.textContent = "";
  try {
    const body = {
      username: authUsername.value.trim(),
      password: authPassword.value,
      ...(authMode === "register" ? { name: authName.value.trim() } : {}),
    };
    const data = await api(`/api/${authMode}`, { method: "POST", body: JSON.stringify(body) });
    renderDashboard(data);
    authForm.reset();
  } catch (error) {
    authError.textContent = error.message;
  } finally {
    authSubmit.disabled = false;
  }
});

document.querySelector("#logout-button").addEventListener("click", async () => {
  try {
    await api("/api/logout", { method: "POST", body: "{}" });
    dashboard = { user: null, familyMembers: [], chores: [], totalDone: 0, totalPoints: 0 };
    authForm.reset();
    setAuthMode("login");
    showScreen("auth");
  } catch (error) {
    showToast(error.message);
  }
});

const deleteProfileDialog = document.querySelector("#delete-profile-dialog");
const deleteProfileForm = document.querySelector("#delete-profile-form");
const deleteUsernameInput = document.querySelector("#delete-confirm-username");
const deleteProfileSubmit = document.querySelector("#delete-profile-confirm");
const deleteProfileError = document.querySelector("#delete-profile-error");

document.querySelector("#delete-profile-button").addEventListener("click", () => {
  deleteUsernameInput.value = "";
  deleteProfileError.textContent = "";
  deleteProfileSubmit.disabled = true;
  deleteProfileDialog.showModal();
  deleteUsernameInput.focus();
});

deleteUsernameInput.addEventListener("input", () => {
  deleteProfileSubmit.disabled = deleteUsernameInput.value.trim().toLowerCase() !== dashboard.user?.username;
});

deleteProfileForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (deleteProfileSubmit.disabled) return;
  deleteProfileSubmit.disabled = true;
  deleteProfileError.textContent = "";
  try {
    await api("/api/profile", { method: "DELETE" });
    deleteProfileDialog.close();
    authForm.reset();
    setAuthMode("login");
    dashboard = { user: null, familyMembers: [], chores: [], totalDone: 0, totalPoints: 0 };
    showScreen("auth");
    showToast("Profile and family data deleted.");
  } catch (error) {
    deleteProfileError.textContent = error.message;
    deleteProfileSubmit.disabled = false;
  }
});

document.querySelector("#add-member-button").addEventListener("click", () => {
  document.querySelector("#member-error").textContent = "";
  document.querySelector("#member-name").value = "";
  memberDialog.showModal();
  document.querySelector("#member-name").focus();
});

document.querySelector("#add-chore-button").addEventListener("click", () => {
  if (!dashboard.familyMembers.length) {
    showToast("Add a family member before creating a chore.");
    return;
  }
  document.querySelector("#chore-error").textContent = "";
  document.querySelector("#chore-form").reset();
  updateMemberOptions();
  choreDialog.showModal();
  document.querySelector("#chore-title").focus();
});

document.querySelectorAll("[data-close]").forEach((button) => {
  button.addEventListener("click", () => document.getElementById(button.dataset.close).close());
});

document.querySelector("#member-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = document.querySelector("#member-name");
  try {
    const data = await api("/api/members", { method: "POST", body: JSON.stringify({ name: input.value.trim() }) });
    renderDashboard({ user: dashboard.user, ...data });
    memberDialog.close();
    showToast("Family member added.");
  } catch (error) {
    document.querySelector("#member-error").textContent = error.message;
  }
});

memberGrid.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-deduct-point]");
  if (!button || button.disabled) return;
  button.disabled = true;
  try {
    const data = await api(`/api/members/${button.dataset.deductPoint}/deduct-point`, {
      method: "POST",
      body: "{}",
    });
    renderDashboard({ user: dashboard.user, ...data });
    showToast("One point removed.");
  } catch (error) {
    button.disabled = false;
    showToast(error.message);
  }
});

document.querySelector("#chore-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    const data = await api("/api/chores", {
      method: "POST",
      body: JSON.stringify({
        title: document.querySelector("#chore-title").value.trim(),
        description: document.querySelector("#chore-description").value.trim(),
        memberId: Number(document.querySelector("#chore-member").value),
        points: Number(document.querySelector("#chore-points").value),
        permanent: document.querySelector("#chore-permanent").checked,
      }),
    });
    renderDashboard({ user: dashboard.user, ...data });
    choreDialog.close();
    showToast("Chore added to the list.");
  } catch (error) {
    document.querySelector("#chore-error").textContent = error.message;
  }
});

pendingList.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-complete]");
  if (!button) return;
  button.disabled = true;
  try {
    const data = await api(`/api/chores/${button.dataset.complete}/complete`, { method: "POST", body: "{}" });
    renderDashboard({ user: dashboard.user, ...data });
    showToast("Chore done. Points added.");
  } catch (error) {
    button.disabled = false;
    showToast(error.message);
  }
});

api("/api/dashboard")
  .then(renderDashboard)
  .catch((error) => {
    if (!error.message.includes("sign in")) showToast(error.message);
  });
