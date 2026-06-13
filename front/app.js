const centerQuito = { lat: -0.1807, lng: -78.4678 };
const $ = (id) => document.getElementById(id);
const perf = (() => {
  const cores = navigator.hardwareConcurrency || 8;
  const memory = navigator.deviceMemory || 8;
  const coarsePointer = window.matchMedia?.('(pointer: coarse)').matches || false;
  const smallScreen = window.matchMedia?.('(max-width: 760px)').matches || false;
  const lowEnd = cores <= 4 || memory <= 4 || coarsePointer || smallScreen;
  return {
    lowEnd,
    hoverInfo: !lowEnd && (window.matchMedia?.('(hover: hover)').matches ?? true),
    jobMarkerLimit: lowEnd ? 80 : 240,
    talentMarkerLimit: lowEnd ? 40 : 120,
    listLimit: lowEnd ? 60 : 160,
    labelZoom: lowEnd ? 17 : 15,
    searchDebounceMs: lowEnd ? 420 : 220,
    insightDebounceMs: lowEnd ? 520 : 260
  };
})();

const state = {
  role: 'candidate',
  filters: null,
  jobs: [],
  journey: null,
  selectedJob: null,
  selectedApplication: null,
  challenge: null,
  dashboard: null,
  companyId: null,
  map: null,
  mapDraftPoint: null,
  markerPool: new Map(),
  draftMarker: null,
  geocoder: null,
  infoWindow: null,
  mapRenderTimer: null,
  mapCreateLock: false,
  jobsRequestSeq: 0,
  dashboardRequestSeq: 0,
  chatApplicationId: null,
  chatPollTimer: null,
  chatMessagesHash: ''
};

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.message || `Error ${response.status}`);
  return data;
}

function profile() {
  return {
    fullName: $('profileName').value.trim(),
    email: $('profileEmail').value.trim(),
    phone: $('profilePhone').value.trim()
  };
}

function statusClass(status) {
  if (['in_review', 'viewed', 'shortlisted'].includes(status)) return 'yellow';
  if (['interview', 'offered'].includes(status)) return 'blue';
  if (status === 'hired') return 'green';
  if (status === 'rejected') return 'red';
  return 'gray';
}

function statusFlowIndex(status) {
  if (status === 'rejected' || status === 'withdrawn') return -1;
  if (['hired'].includes(status)) return 3;
  if (['interview', 'offered'].includes(status)) return 2;
  if (['in_review', 'viewed', 'shortlisted'].includes(status)) return 1;
  return 0;
}

function renderStatusFlow(status) {
  const current = statusFlowIndex(status);
  const steps = [
    'Aplicó',
    'Revisión',
    'Entrevista',
    'Contratado'
  ];
  if (current < 0) {
    return `
      <div class="status-flow">
        <div class="status-step done">Aplicó</div>
        <div class="status-step current">No avanza</div>
        <div class="status-step">Entrevista</div>
        <div class="status-step">Contratado</div>
      </div>
    `;
  }
  return `
    <div class="status-flow">
      ${steps.map((label, index) => {
        const cls = current >= index ? (current === index ? 'current' : 'done') : '';
        return `<div class="status-step ${cls}">${label}</div>`;
      }).join('')}
    </div>
  `;
}

function shortDate(value) {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('es-EC', { dateStyle: 'medium', timeStyle: 'short' });
}

function journeyForApplication(applicationId) {
  if (!applicationId) return null;
  return (state.journey?.applications || []).find((item) => item.application.id === applicationId) || null;
}

function renderJourneyNotes(item) {
  if (!item) return '';
  const interviews = (item.interviews || []).filter((interview) => interview.id);
  const courses = (item.courses || []).filter((course) => course.id);
  if (!interviews.length && !courses.length) return '';
  return `
    <div class="journey-notes">
      ${interviews.map((interview) => `
        <div class="journey-chip">
          <strong>Entrevista ${escapeHtml(interview.status || 'programada')}</strong>
          <span>${shortDate(interview.scheduledAt)}${interview.locationText ? ` · ${escapeHtml(interview.locationText)}` : ''}</span>
        </div>
      `).join('')}
      ${courses.map((course) => `
        <div class="journey-chip">
          <strong>${escapeHtml(course.title || 'Microcurso')}</strong>
          <span>${escapeHtml(course.status || 'pendiente')} · ${course.progressPercent || 0}%</span>
        </div>
      `).join('')}
    </div>
  `;
}

function pinIcon(job) {
  const status = job.application?.status;
  const color = status ? statusClass(status) : job.publicationBadge === 'old' ? 'red' : job.publicationBadge === 'mid' ? 'orange' : 'green';
  return markerSymbol(color, state.selectedJob?.id === job.id);
}

function markerSymbol(color, selected = false) {
  const fill = {
    yellow: '#e2a51a',
    blue: '#246fce',
    green: '#27b94a',
    red: '#d85045',
    orange: '#e89428',
    gray: '#667085',
    purple: '#7c3aed'
  }[color] || '#27b94a';
  return {
    path: google.maps.SymbolPath.CIRCLE,
    fillColor: fill,
    fillOpacity: 1,
    strokeColor: selected ? '#111827' : '#ffffff',
    strokeWeight: selected ? 3 : 2,
    scale: selected ? 9 : perf.lowEnd ? 6 : 7
  };
}

function debounce(fn, wait) {
  let timer = null;
  return (...args) => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => fn(...args), wait);
  };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

function showToast(message) {
  const toast = $('toast');
  toast.textContent = message;
  toast.classList.add('show');
  window.setTimeout(() => toast.classList.remove('show'), 2800);
}

function setBusy(element, busy, label = null) {
  if (!element) return;
  element.disabled = busy;
  if (label) {
    if (!element.dataset.label) element.dataset.label = element.textContent;
    element.textContent = busy ? label : element.dataset.label;
  }
}

async function loadFilters() {
  state.filters = await api('/api/filters');
  $('companyFilter').innerHTML = '<option value="all">Empresa: todas</option>' +
    state.filters.companies.map((item) => `<option value="${item.value}">${escapeHtml(item.label)}</option>`).join('');
  $('areaFilter').innerHTML = '<option value="all">Área: todas</option>' +
    state.filters.areas.map((item) => `<option value="${item.label}">${escapeHtml(item.label)}</option>`).join('');
  $('contractFilter').innerHTML = '<option value="all">Contrato: todos</option>' +
    state.filters.employmentTypes.map((item) => `<option value="${item.value}">${escapeHtml(item.label)}</option>`).join('');
}

function currentJobQuery() {
  const firstJob = $('firstJobFilter').checked;
  const params = new URLSearchParams({
    lat: centerQuito.lat,
    lng: centerQuito.lng,
    radiusKm: $('radiusFilter').value,
    search: $('searchInput').value.trim(),
    company: $('companyFilter').value,
    area: $('areaFilter').value,
    employmentType: $('contractFilter').value,
    experience: firstJob ? 'zero' : 'all',
    email: profile().email,
    limit: perf.jobMarkerLimit
  });
  return params;
}

async function loadJobs() {
  const requestSeq = ++state.jobsRequestSeq;
  $('radiusValue').textContent = `${$('radiusFilter').value} km`;
  const data = await api(`/api/jobs?${currentJobQuery()}`);
  if (requestSeq !== state.jobsRequestSeq) return;
  state.jobs = data.jobs;
  renderJobList();
  renderMap();
}

async function loadJourney() {
  const email = profile().email;
  if (!email) return;
  state.journey = await api(`/api/candidate/journey?email=${encodeURIComponent(email)}`);
  renderJobList();
}

function renderJobList() {
  const applications = state.journey?.applications || [];
  const tracking = applications.length ? `
    <section class="tracking-block">
      <h3>Seguimiento</h3>
      ${applications.slice(0, 4).map((item) => `
        <button class="tracking-row" data-job-id="${item.job.id}" type="button">
          <span class="dot ${statusClass(item.application.status)}"></span>
          <span><strong>${escapeHtml(item.job.title)}</strong><small>${escapeHtml(item.application.statusLabel)} · ${item.application.matchScore || 0}%</small></span>
        </button>
      `).join('')}
    </section>
  ` : '<section class="tracking-block empty">Aún no hay postulaciones activas.</section>';

  const renderedJobs = state.jobs.slice(0, perf.listLimit);
  const overflowCount = Math.max(0, state.jobs.length - renderedJobs.length);
  const jobsHtml = renderedJobs.map((job) => {
    const app = job.application;
    const status = app ? `<span class="badge ${statusClass(app.status)}">${escapeHtml(app.statusLabel)}</span>` : `<span class="badge ${job.publicationBadge}">${escapeHtml(job.publicationBadge)}</span>`;
    const selected = state.selectedJob?.id === job.id ? ' selected' : '';
    return `
      <article class="job-card${selected}" data-id="${job.id}">
        <img src="${escapeHtml(job.imageUrl || '')}" alt="" loading="lazy" decoding="async" />
        <div>
          <strong>${escapeHtml(job.salaryLabel)}</strong>
          <div>${escapeHtml(job.title)}</div>
          <small>${escapeHtml(job.company)} · ${escapeHtml(job.area)}</small>
          <div>${status} <span class="mini">${job.distanceKm || '?'} km</span></div>
        </div>
      </article>
    `;
  }).join('');

  $('jobList').innerHTML = state.role === 'candidate'
    ? `${tracking}<h3 class="section-title">Vacantes cercanas</h3>${jobsHtml || '<p class="empty">No hay vacantes con esos filtros.</p>'}${overflowCount ? `<p class="empty">Mostrando las ${renderedJobs.length} más relevantes para ahorrar batería.</p>` : ''}`
    : renderRecruiterJobList();

  document.querySelectorAll('.job-card').forEach((card) => {
    card.addEventListener('click', () => openJob(card.dataset.id));
  });
  document.querySelectorAll('.tracking-row').forEach((row) => {
    row.addEventListener('click', () => openJob(row.dataset.jobId));
  });
}

function renderRecruiterJobList() {
  const jobs = (state.dashboard?.jobs || []).slice(0, perf.listLimit);
  if (!jobs.length) return '<h3 class="section-title">Ofertas publicadas</h3><p class="empty">Registra una empresa o publica una oferta.</p>';
  return `
    <h3 class="section-title">Ofertas publicadas</h3>
    ${jobs.map((job) => `
      <article class="job-card${state.selectedJob?.id === job.id ? ' selected' : ''}" data-id="${job.id}">
        <img src="${escapeHtml(job.imageUrl || '')}" alt="" loading="lazy" decoding="async" />
        <div>
          <strong>${escapeHtml(job.salaryLabel)}</strong>
          <div>${escapeHtml(job.title)}</div>
          <small>${escapeHtml(job.company)} · ${job.applicationCount || 0} aplicantes</small>
          <div><span class="badge green">publicada</span> <span class="mini">${job.viewCount || 0} vistas</span></div>
        </div>
      </article>
    `).join('')}
  `;
}

function pickMapItems(items, limit, selectedId = null) {
  const valid = items.filter((item) => Number.isFinite(item.lat) && Number.isFinite(item.lng));
  if (valid.length <= limit) return valid;
  const picked = valid.slice(0, limit);
  if (selectedId && !picked.some((item) => item.id === selectedId)) {
    const selected = valid.find((item) => item.id === selectedId);
    if (selected) return [selected, ...picked.slice(0, limit - 1)];
  }
  return picked;
}

function jobMarkerLabel(job) {
  const selected = state.selectedJob?.id === job.id;
  if (!selected && state.map.getZoom() < perf.labelZoom) return null;
  return {
    text: job.title.slice(0, perf.lowEnd ? 10 : 16),
    color: '#111827',
    fontWeight: '800',
    fontSize: perf.lowEnd ? '10px' : '11px'
  };
}

function showCandidateDetail(candidate) {
  $('details').innerHTML = `
    <h2>${escapeHtml(candidate.name)}</h2>
    <p><b>Perfil:</b> ${escapeHtml(candidate.talentAvatar || 'Talento cercano')}</p>
    <p><b>Psicométrico:</b> ${candidate.psychometricScore || 0}%</p>
    <p><b>Distancia:</b> ${Math.round((candidate.distanceMeters || 0) / 1000)} km</p>
  `;
}

function upsertMarker(key, type, payload) {
  let record = state.markerPool.get(key);
  const position = { lat: payload.lat, lng: payload.lng };
  if (!record) {
    record = {
      type,
      payload,
      lat: payload.lat,
      lng: payload.lng,
      listeners: []
    };
    record.marker = new google.maps.Marker({
      position,
      map: state.map,
      optimized: true,
      clickable: true
    });
    record.listeners.push(record.marker.addListener('click', () => {
      if (record.type === 'job') openJob(record.payload.id);
      else showCandidateDetail(record.payload);
    }));
    if (perf.hoverInfo && type === 'job') {
      record.listeners.push(record.marker.addListener('mouseover', () => {
        const job = record.payload;
        state.infoWindow.setContent(`<strong>${escapeHtml(job.title)}</strong><br>${escapeHtml(job.company)} · ${escapeHtml(job.salaryLabel)}`);
        state.infoWindow.open({ anchor: record.marker, map: state.map });
      }));
    }
    state.markerPool.set(key, record);
  } else {
    record.payload = payload;
    if (record.lat !== payload.lat || record.lng !== payload.lng) {
      record.marker.setPosition(position);
      record.lat = payload.lat;
      record.lng = payload.lng;
    }
    if (record.marker.getMap() !== state.map) record.marker.setMap(state.map);
  }

  if (type === 'job') {
    const selected = state.selectedJob?.id === payload.id;
    record.marker.setTitle(`${payload.title} · ${payload.salaryLabel}`);
    record.marker.setIcon(pinIcon(payload));
    record.marker.setLabel(jobMarkerLabel(payload));
    record.marker.setZIndex(selected ? 1000 : 100);
  } else {
    record.marker.setTitle(payload.name);
    record.marker.setIcon(markerSymbol('blue'));
    record.marker.setLabel(null);
    record.marker.setZIndex(70);
  }
}

function pruneMarkers(activeKeys) {
  for (const [key, record] of state.markerPool) {
    if (activeKeys.has(key)) continue;
    record.listeners.forEach((listener) => listener.remove());
    record.marker.setMap(null);
    state.markerPool.delete(key);
  }
}

function refreshMarkerLabels() {
  if (!state.map || !window.google) return;
  for (const record of state.markerPool.values()) {
    if (record.type !== 'job') continue;
    record.marker.setLabel(jobMarkerLabel(record.payload));
    record.marker.setIcon(pinIcon(record.payload));
  }
}

function renderMap() {
  if (!state.map || !window.google) return;
  const activeKeys = new Set();
  const jobs = pickMapItems(
    state.role === 'recruiter' ? (state.dashboard?.jobs || []) : state.jobs,
    perf.jobMarkerLimit,
    state.selectedJob?.id
  );

  jobs.forEach((job) => {
    const key = `job:${job.id}`;
    activeKeys.add(key);
    upsertMarker(key, 'job', job);
  });

  if (state.role === 'recruiter') {
    pickMapItems(state.dashboard?.talentRadar || [], perf.talentMarkerLimit).forEach((candidate) => {
      const key = `talent:${candidate.id}`;
      activeKeys.add(key);
      upsertMarker(key, 'talent', candidate);
    });
  }

  pruneMarkers(activeKeys);
}

function setRecruiterDraftPoint(point) {
  if (!state.map || !window.google) return;
  if (!state.draftMarker) {
    state.draftMarker = new google.maps.Marker({
      position: point,
      map: state.map,
      draggable: true,
      animation: perf.lowEnd ? null : google.maps.Animation.DROP,
      optimized: true,
      icon: markerSymbol('yellow', true)
    });
    state.draftMarker.addListener('dragend', async (event) => {
      const draggedPoint = { lat: event.latLng.lat(), lng: event.latLng.lng() };
      await fillRecruiterPointFromMap(draggedPoint, { reverse: true });
      showToast('Punto de oferta actualizado.');
    });
  } else {
    state.draftMarker.setMap(state.map);
    state.draftMarker.setPosition(point);
  }
}

async function reverseGeocode(point) {
  if (!state.geocoder) return null;
  return new Promise((resolve) => {
    state.geocoder.geocode({ location: point }, (results, status) => {
      if (status === 'OK' && results?.[0]) resolve(results[0].formatted_address);
      else resolve(null);
    });
  });
}

async function fillRecruiterPointFromMap(point, { reverse = false } = {}) {
  $('jobLatInput').value = point.lat.toFixed(6);
  $('jobLngInput').value = point.lng.toFixed(6);
  if (reverse) {
    const address = await reverseGeocode(point);
    if (address) $('companyAddressInput').value = address;
  }
  if (!$('companyReferenceInput').value.trim()) $('companyReferenceInput').value = 'Punto geolocalizado';
  await updateSalaryInsight();
}

async function handleRecruiterMapClick(event) {
  if (state.role !== 'recruiter' || !event.latLng) return;
  if (state.mapCreateLock) {
    showToast('Terminando la oferta anterior...');
    return;
  }

  const point = { lat: event.latLng.lat(), lng: event.latLng.lng() };
  state.mapCreateLock = true;
  state.mapDraftPoint = point;
  setRecruiterDraftPoint(point);
  state.map.panTo(point);
  if (state.map.getZoom() < 15) state.map.setZoom(15);

  try {
    await fillRecruiterPointFromMap(point, { reverse: true });
    openMapJobDialog(point);
  } catch (error) {
    showToast(error.message);
  } finally {
    state.mapCreateLock = false;
  }
}

function openMapJobDialog(point) {
  $('mapJobTitleInput').value = $('jobTitleInput').value;
  $('mapJobAreaInput').value = $('jobAreaInput').value;
  $('mapJobEmploymentInput').value = $('jobEmploymentInput').value;
  $('mapJobSalaryInput').value = $('jobSalaryInput').value;
  $('mapJobDescriptionInput').value = $('jobDescriptionInput').value;
  $('mapZeroExperienceInput').checked = $('zeroExperienceInput').checked;
  $('mapPsychometricInput').checked = $('psychometricInput').checked;
  $('mapJobAddress').textContent = `${$('companyAddressInput').value || 'Punto seleccionado'} · ${point.lat.toFixed(5)}, ${point.lng.toFixed(5)}`;
  $('mapJobDialog').showModal();
}

async function submitMapJob(event) {
  event.preventDefault();
  if (!state.mapDraftPoint) return;
  $('jobTitleInput').value = $('mapJobTitleInput').value;
  $('jobAreaInput').value = $('mapJobAreaInput').value;
  $('jobEmploymentInput').value = $('mapJobEmploymentInput').value;
  $('jobSalaryInput').value = $('mapJobSalaryInput').value;
  $('jobDescriptionInput').value = $('mapJobDescriptionInput').value;
  $('zeroExperienceInput').checked = $('mapZeroExperienceInput').checked;
  $('psychometricInput').checked = $('mapPsychometricInput').checked;

  const submitButton = event.submitter || $('mapJobForm').querySelector('.btn-main');
  setBusy(submitButton, true, 'Publicando...');
  try {
    await publishJob({ fromMap: true });
    $('mapJobDialog').close();
    state.draftMarker?.setMap(null);
    state.draftMarker = null;
    state.mapDraftPoint = null;
  } catch (error) {
    showToast(error.message);
  } finally {
    setBusy(submitButton, false);
  }
}

async function openJob(jobId) {
  try {
    const localJob = [...state.jobs, ...(state.dashboard?.jobs || [])].find((job) => job.id === jobId);
    if (localJob) {
      state.selectedJob = localJob;
      renderJobList();
      focusJobOnMap(localJob);
    }
    const email = encodeURIComponent(profile().email);
    const detail = await api(`/api/jobs/${jobId}?email=${email}`);
    state.selectedJob = detail.job;
    state.selectedApplication = detail.application;
    await api(`/api/jobs/${jobId}/view`, {
      method: 'POST',
      body: JSON.stringify({ email: profile().email })
    }).catch(() => null);
    renderDetails(detail);
    renderJobList();
    focusJobOnMap(detail.job);
  } catch (error) {
    showToast(error.message);
  }
}

function focusJobOnMap(job) {
  if (!state.map || !job || !Number.isFinite(job.lat) || !Number.isFinite(job.lng)) return;
  state.map.panTo({ lat: job.lat, lng: job.lng });
  if (state.map.getZoom() < 15) state.map.setZoom(15);
}

function renderMedia(media) {
  if (!media?.length) return '';
  return `
    <div class="media-strip">
      ${media.map((item) => item.type === 'video'
        ? `<video src="${escapeHtml(item.url)}" controls muted playsinline></video>`
        : `<img src="${escapeHtml(item.url)}" alt="${escapeHtml(item.title || '')}" loading="lazy" decoding="async" />`
      ).join('')}
    </div>
  `;
}

function renderDetails(detail) {
  const job = detail.job;
  const app = detail.application;
  const journeyItem = journeyForApplication(app?.id);
  const appActions = app ? `
    <div class="status-card ${statusClass(app.status)}">
      <strong>${escapeHtml(app.statusLabel)}</strong>
      <span>${app.matchScore || 0}% · ${escapeHtml(app.compatibilityLabel || 'Compatibilidad por calcular')}</span>
      ${app.recruiterSeenAt ? '<span>El reclutador ya vio tu perfil.</span>' : '<span>Esperando revisión del reclutador.</span>'}
    </div>
    ${renderStatusFlow(app.status)}
    ${renderJourneyNotes(journeyItem)}
  ` : '';
  const testButton = app && ['test_pending', 'applied'].includes(app.status)
    ? '<button id="startChallengeBtn" type="button" class="btn-main">Abrir reto de talento</button>'
    : '';
  const courseButton = app && ['in_review', 'viewed', 'shortlisted'].includes(app.status) && (app.matchScore || 0) < 100
    ? '<button id="completeCourseQuickBtn" type="button" class="btn-muted">Completar microcurso</button>'
    : '';
  const chatButton = app
    ? '<button id="openChatBtn" type="button" class="ghost-btn">Chat en vivo con reclutador</button>'
    : '';

  $('details').innerHTML = `
    <h2>${escapeHtml(job.title)}</h2>
    <p><b>Empresa:</b> ${escapeHtml(job.company)}</p>
    <p><b>Ubicación:</b> ${escapeHtml(job.address)} · ${escapeHtml(job.reference || '')}</p>
    <p><b>Área:</b> ${escapeHtml(job.area)} · <b>Contrato:</b> ${escapeHtml(job.employmentType)}</p>
    <p>${escapeHtml(job.description || job.flowLabel || '')}</p>
    ${renderMedia(detail.media)}
    ${appActions}
    <div class="detail-actions">
      <button id="applyBtn" type="button" class="salary-btn">${app ? 'Ver postulación' : `Aplicar por ${job.salaryLabel}`}</button>
      ${chatButton}
      ${testButton}
      ${courseButton}
      <button id="routeBtn" type="button" class="ghost-btn">Marcar ruta a oficina</button>
    </div>
  `;

  $('applyBtn').addEventListener('click', () => {
    if (app) {
      showToast(`Estado actual: ${app.statusLabel}`);
      return;
    }
    openApplyDialog();
  });
  $('routeBtn').addEventListener('click', () => showToast(`Ruta marcada: llegarás a ${job.company} en 25 min aprox.`));
  $('openChatBtn')?.addEventListener('click', () => openChat(app.id));
  $('startChallengeBtn')?.addEventListener('click', openChallenge);
  $('completeCourseQuickBtn')?.addEventListener('click', () => completeCourse(app.id));
}

function openApplyDialog() {
  $('fullName').value = profile().fullName;
  $('email').value = profile().email;
  $('phone').value = profile().phone;
  $('applyDialog').showModal();
}

async function submitApply(event) {
  event.preventDefault();
  if (!state.selectedJob) return;
  const body = {
    jobId: state.selectedJob.id,
    fullName: $('fullName').value.trim(),
    email: $('email').value.trim(),
    phone: $('phone').value.trim()
  };
  $('profileName').value = body.fullName;
  $('profileEmail').value = body.email;
  $('profilePhone').value = body.phone;

  const submitButton = event.submitter || $('applyForm').querySelector('.btn-main');
  setBusy(submitButton, true, 'Aplicando...');
  try {
    const result = await api('/api/applications/express', { method: 'POST', body: JSON.stringify(body) });
    $('applyDialog').close();
    showToast(result.message || 'Aplicación express registrada');
    await Promise.all([loadJobs(), loadJourney()]);
    state.selectedApplication = result.application;
    if (result.nextStep === 'talent_challenge') openChallenge();
    else openJob(state.selectedJob.id);
  } catch (error) {
    showToast(error.message);
  } finally {
    setBusy(submitButton, false);
  }
}

async function openChallenge() {
  if (!state.selectedJob) return;
  state.challenge = await api('/api/talent-challenge');
  $('coursePanel').classList.add('hidden');
  $('completeChallengeBtn').classList.remove('hidden');
  $('challengeBody').innerHTML = state.challenge.questions.map((question, index) => `
    <fieldset class="question-card">
      <legend>${index + 1}. ${escapeHtml(question.question)}</legend>
      ${question.options.map((option) => `
        <label>
          <input type="radio" name="q-${question.id}" value="${option.id}" data-question="${question.id}" />
          <span>${escapeHtml(option.text)}</span>
        </label>
      `).join('')}
    </fieldset>
  `).join('');
  $('testDialog').showModal();
}

async function completeChallenge() {
  if (!state.challenge || !state.selectedJob) return;
  const answers = state.challenge.questions.map((question) => {
    const checked = document.querySelector(`input[name="q-${question.id}"]:checked`);
    return checked ? { questionId: question.id, optionId: checked.value } : null;
  }).filter(Boolean);

  if (answers.length !== state.challenge.questions.length) {
    showToast('Completa todas las preguntas del reto.');
    return;
  }

  setBusy($('completeChallengeBtn'), true, 'Calculando...');
  try {
    const result = await api('/api/talent-challenge/complete', {
      method: 'POST',
      body: JSON.stringify({
        jobId: state.selectedJob.id,
        email: profile().email,
        answers
      })
    });
    state.selectedApplication = result.application;
    $('challengeBody').innerHTML = `
      <div class="result-card">
        <strong>${escapeHtml(result.profile)}</strong>
        <span>${result.compatibility}% compatible</span>
        <p>${escapeHtml(result.message)}</p>
      </div>
    `;
    $('coursePanel').innerHTML = `
      <h4>${escapeHtml(result.course.title)}</h4>
      <p>${escapeHtml(result.course.reason)}</p>
      <button id="completeCourseBtn" type="button" class="btn-main">Tomar curso gratis</button>
    `;
    $('coursePanel').classList.remove('hidden');
    $('completeChallengeBtn').classList.add('hidden');
    $('completeCourseBtn').addEventListener('click', () => completeCourse(result.application.id));
    await Promise.all([loadJobs(), loadJourney()]);
    renderMap();
  } catch (error) {
    showToast(error.message);
  } finally {
    setBusy($('completeChallengeBtn'), false);
  }
}

async function completeCourse(applicationId) {
  if (!applicationId) return;
  try {
    const result = await api('/api/courses/complete', {
      method: 'POST',
      body: JSON.stringify({ applicationId, email: profile().email })
    });
    showToast(result.message);
    $('testDialog').close();
    await Promise.all([loadJobs(), loadJourney()]);
    if (state.selectedJob) await openJob(state.selectedJob.id);
  } catch (error) {
    showToast(error.message);
  }
}

function setRole(role) {
  state.role = role;
  $('candidateTab').classList.toggle('active', role === 'candidate');
  $('recruiterTab').classList.toggle('active', role === 'recruiter');
  $('candidateProfile').classList.toggle('hidden', role !== 'candidate');
  $('candidateToolbar').classList.toggle('hidden', role !== 'candidate');
  $('recruiterShell').classList.toggle('hidden', role !== 'recruiter');
  if (role === 'candidate' && state.draftMarker) state.draftMarker.setMap(null);
  state.infoWindow?.close();
  $('mapTitle').textContent = role === 'candidate' ? 'Mapa de oportunidades' : 'Mapa de ofertas y talentos';
  $('mapSubtitle').textContent = role === 'candidate' ? 'Quito, radio activo' : 'Radar operativo del reclutador';
  if (role === 'candidate') {
    loadJobs().then(loadJourney).catch((error) => showToast(error.message));
  } else {
    loadRecruiterDashboard().catch((error) => showToast(error.message));
  }
}

async function createCompany({ reload = true, silent = false } = {}) {
  const result = await api('/api/recruiter/company', {
    method: 'POST',
    body: JSON.stringify({
      companyName: $('companyNameInput').value,
      industryName: $('industryInput').value,
      recruiterName: $('recruiterNameInput').value,
      recruiterEmail: $('recruiterEmailInput').value,
      address: $('companyAddressInput').value,
      reference: $('companyReferenceInput').value,
      lat: Number($('jobLatInput').value),
      lng: Number($('jobLngInput').value)
    })
  });
  state.companyId = result.company.id;
  $('companyResult').textContent = `${result.company.tradeName} registrada.`;
  if (!silent) showToast('Empresa lista para publicar ofertas.');
  if (reload) await loadRecruiterDashboard();
  return result.company;
}

async function saveCompany() {
  setBusy($('saveCompanyBtn'), true, 'Registrando...');
  try {
    await createCompany();
  } catch (error) {
    showToast(error.message);
  } finally {
    setBusy($('saveCompanyBtn'), false);
  }
}

async function updateSalaryInsight() {
  const params = new URLSearchParams({
    area: $('jobAreaInput').value,
    salary: $('jobSalaryInput').value,
    lat: $('jobLatInput').value,
    lng: $('jobLngInput').value
  });
  try {
    const insight = await api(`/api/recruiter/salary-insight?${params}`);
    $('salaryInsight').textContent = insight.message;
  } catch {
    $('salaryInsight').textContent = 'No se pudo calcular el promedio todavía.';
  }
}

async function publishJob({ fromMap = false } = {}) {
  let companyId = state.companyId || $('recruiterCompanySelect').value;
  if (!fromMap) setBusy($('publishJobBtn'), true, 'Publicando...');
  try {
    if (!companyId) {
      const company = await createCompany({ reload: false, silent: fromMap });
      companyId = company.id;
    }
    const result = await api('/api/recruiter/jobs', {
      method: 'POST',
      body: JSON.stringify({
        companyId,
        title: $('jobTitleInput').value,
        area: $('jobAreaInput').value,
        employmentType: $('jobEmploymentInput').value,
        salary: Number($('jobSalaryInput').value),
        description: $('jobDescriptionInput').value,
        address: $('companyAddressInput').value,
        reference: $('companyReferenceInput').value,
        lat: Number($('jobLatInput').value),
        lng: Number($('jobLngInput').value),
        firstJob: $('zeroExperienceInput').checked,
        zeroExperience: $('zeroExperienceInput').checked,
        psychometricRequired: $('psychometricInput').checked,
        skills: ['SQL', 'Git', 'JavaScript']
      })
    });
    showToast(fromMap ? 'Oferta creada en el punto seleccionado.' : result.salaryInsight.message);
    state.companyId = companyId;
    await loadRecruiterDashboard();
    if (result.job?.job) {
      state.selectedJob = result.job.job;
      focusJobOnMap(result.job.job);
    }
    return result;
  } catch (error) {
    showToast(error.message);
    if (fromMap) throw error;
    return null;
  } finally {
    if (!fromMap) setBusy($('publishJobBtn'), false);
  }
}

async function loadRecruiterDashboard() {
  const requestSeq = ++state.dashboardRequestSeq;
  const companyParam = state.companyId || $('recruiterCompanySelect').value || '';
  const params = new URLSearchParams({ limit: String(perf.listLimit) });
  if (companyParam) params.set('companyId', companyParam);
  const dashboard = await api(`/api/recruiter/dashboard?${params}`);
  if (requestSeq !== state.dashboardRequestSeq) return;
  state.dashboard = dashboard;
  state.companyId = dashboard.selectedCompanyId;
  renderRecruiterDashboard();
  renderJobList();
  renderMap();
}

function renderRecruiterDashboard() {
  const select = $('recruiterCompanySelect');
  select.innerHTML = (state.dashboard.companies || []).map((company) =>
    `<option value="${company.id}" ${company.id === state.dashboard.selectedCompanyId ? 'selected' : ''}>${escapeHtml(company.tradeName)}</option>`
  ).join('');

  const applications = state.dashboard.applications || [];
  const radar = state.dashboard.talentRadar || [];
  $('recruiterDashboard').innerHTML = `
    <div class="metric"><strong>${state.dashboard.jobs.length}</strong><span>Ofertas</span></div>
    <div class="metric"><strong>${applications.length}</strong><span>Aplicantes</span></div>
    <div class="metric"><strong>${radar.length}</strong><span>Talentos cerca</span></div>
    <div class="applicant-list">
      ${applications.map((item) => {
        const lastInterview = (item.interviews || []).filter((interview) => interview.id).at(-1);
        return `
        <article class="applicant-card">
          <div>
            <strong>${escapeHtml(item.candidate.name)}</strong>
            <span>${escapeHtml(item.job.title)} · ${item.application.matchScore || 0}%</span>
            <small>${escapeHtml(item.candidate.talentAvatar || 'Perfil por evaluar')}</small>
            <div class="applicant-meta">
              <span class="badge ${statusClass(item.application.status)}">${escapeHtml(item.application.statusLabel)}</span>
              ${lastInterview ? `<span class="badge blue">Entrevista ${escapeHtml(lastInterview.status)}</span>` : ''}
            </div>
            ${renderStatusFlow(item.application.status)}
          </div>
          <div class="applicant-actions">
            <button data-action="view" data-id="${item.application.id}" type="button">Ver</button>
            <button data-action="chat" data-id="${item.application.id}" type="button">Chat</button>
            <button data-action="schedule" data-id="${item.application.id}" type="button">Entrevista</button>
            <button data-action="completeInterview" data-id="${item.application.id}" type="button">Completar</button>
            <button data-action="hire" data-id="${item.application.id}" type="button">Contratar</button>
            <button data-action="reject" data-id="${item.application.id}" type="button">Rechazar</button>
          </div>
        </article>
      `;
      }).join('') || '<p class="empty">Aún no hay postulantes. Publica una oferta o aplica desde el rol candidato.</p>'}
    </div>
  `;
  document.querySelectorAll('[data-action]').forEach((button) => {
    button.addEventListener('click', () => handleRecruiterAction(button.dataset.action, button.dataset.id));
  });
}

function stopChatPolling() {
  window.clearInterval(state.chatPollTimer);
  state.chatPollTimer = null;
}

function renderChatMessages(messages) {
  const hash = messages.map((message) => `${message.id}:${message.body}`).join('|');
  if (hash === state.chatMessagesHash) return;
  state.chatMessagesHash = hash;
  const ownRole = state.role === 'recruiter' ? 'recruiter' : 'candidate';
  $('chatMessages').innerHTML = messages.length ? messages.map((message) => `
    <div class="chat-bubble ${message.senderRole === ownRole ? 'me' : ''}">
      <strong>${escapeHtml(message.senderName)}</strong>
      <p>${escapeHtml(message.body)}</p>
      <span class="chat-time">${shortDate(message.createdAt)}</span>
    </div>
  `).join('') : '<div class="chat-empty">Aún no hay mensajes. Inicia la conversación.</div>';
  $('chatMessages').scrollTop = $('chatMessages').scrollHeight;
}

async function loadChat({ silent = false } = {}) {
  if (!state.chatApplicationId) return;
  try {
    const data = await api(`/api/applications/${state.chatApplicationId}/chat`);
    $('chatTitle').textContent = state.role === 'recruiter'
      ? `Chat con ${data.candidate.name}`
      : `Chat con ${data.job.company}`;
    $('chatSubtitle').textContent = `${data.job.title} · ${data.application.statusLabel}`;
    renderChatMessages(data.messages || []);
  } catch (error) {
    if (!silent) showToast(error.message);
  }
}

function openChat(applicationId) {
  state.chatApplicationId = applicationId;
  state.chatMessagesHash = '';
  $('chatMessages').innerHTML = '<div class="chat-empty">Cargando conversación...</div>';
  $('chatInput').value = '';
  $('chatDialog').showModal();
  stopChatPolling();
  loadChat().catch((error) => showToast(error.message));
  state.chatPollTimer = window.setInterval(() => loadChat({ silent: true }), 3500);
}

async function submitChat(event) {
  event.preventDefault();
  if (!state.chatApplicationId) return;
  const text = $('chatInput').value.trim();
  if (!text) return;

  const senderRole = state.role === 'recruiter' ? 'recruiter' : 'candidate';
  setBusy($('sendChatBtn'), true, 'Enviando...');
  try {
    await api(`/api/applications/${state.chatApplicationId}/chat/messages`, {
      method: 'POST',
      body: JSON.stringify({
        senderRole,
        email: senderRole === 'candidate' ? profile().email : $('recruiterEmailInput').value,
        name: senderRole === 'candidate' ? profile().fullName : $('recruiterNameInput').value,
        body: text
      })
    });
    $('chatInput').value = '';
    await loadChat();
  } catch (error) {
    showToast(error.message);
  } finally {
    setBusy($('sendChatBtn'), false);
  }
}

async function handleRecruiterAction(action, applicationId) {
  try {
    if (action === 'chat') {
      openChat(applicationId);
      return;
    }
    if (action === 'view') {
      await api(`/api/recruiter/applications/${applicationId}/view`, { method: 'POST', body: '{}' });
      showToast('Perfil marcado como visto.');
    }
    if (action === 'schedule') {
      const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
      tomorrow.setHours(10, 30, 0, 0);
      await api(`/api/recruiter/applications/${applicationId}/schedule`, {
        method: 'POST',
        body: JSON.stringify({ scheduledAt: tomorrow.toISOString(), locationText: 'Oficina principal' })
      });
      showToast('Entrevista agendada y notificada.');
    }
    if (action === 'completeInterview') {
      await api(`/api/recruiter/applications/${applicationId}/interview/complete`, {
        method: 'POST',
        body: JSON.stringify({ offer: true, note: 'Entrevista completada. Candidato listo para oferta.' })
      });
      showToast('Entrevista completada. Estado movido a oferta.');
    }
    if (action === 'hire') {
      await api(`/api/recruiter/applications/${applicationId}/hire`, { method: 'POST', body: '{}' });
      showToast('Contratación cerrada. La oferta desaparece del mapa público.');
    }
    if (action === 'reject') {
      await api(`/api/recruiter/applications/${applicationId}/reject`, { method: 'POST', body: '{}' });
      showToast('Postulación actualizada.');
    }
    await loadRecruiterDashboard();
    if (state.role === 'candidate') await Promise.all([loadJobs(), loadJourney()]);
  } catch (error) {
    showToast(error.message);
  }
}

function attachEvents() {
  const runLoadJobs = () => loadJobs().catch((error) => showToast(error.message));
  const debouncedLoadJobs = debounce(runLoadJobs, perf.searchDebounceMs);
  const debouncedSalaryInsight = debounce(() => updateSalaryInsight(), perf.insightDebounceMs);
  ['searchInput', 'companyFilter', 'areaFilter', 'contractFilter', 'radiusFilter', 'firstJobFilter'].forEach((id) => {
    $(id).addEventListener(id === 'searchInput' ? 'input' : 'change', id === 'searchInput' ? debouncedLoadJobs : runLoadJobs);
  });
  ['profileEmail', 'profileName', 'profilePhone'].forEach((id) => {
    $(id).addEventListener('change', () => Promise.all([loadJobs(), loadJourney()]).catch((error) => showToast(error.message)));
  });
  $('refreshJourneyBtn').addEventListener('click', () => Promise.all([loadJobs(), loadJourney()]));
  $('candidateTab').addEventListener('click', () => setRole('candidate'));
  $('recruiterTab').addEventListener('click', () => setRole('recruiter'));
  $('applyForm').addEventListener('submit', submitApply);
  $('mapJobForm').addEventListener('submit', submitMapJob);
  $('chatForm').addEventListener('submit', submitChat);
  $('completeChallengeBtn').addEventListener('click', completeChallenge);
  $('saveCompanyBtn').addEventListener('click', saveCompany);
  $('publishJobBtn').addEventListener('click', publishJob);
  $('recruiterCompanySelect').addEventListener('change', () => {
    state.companyId = $('recruiterCompanySelect').value;
    loadRecruiterDashboard().catch((error) => showToast(error.message));
  });
  ['jobAreaInput', 'jobSalaryInput', 'jobLatInput', 'jobLngInput'].forEach((id) => {
    $(id).addEventListener('input', debouncedSalaryInsight);
  });
  $('locateBtn').addEventListener('click', () => {
    state.map?.setCenter(centerQuito);
    state.map?.setZoom(12);
  });
  document.querySelectorAll('.xclose').forEach((button) => {
    button.addEventListener('click', () => $(button.dataset.close).close());
  });
  $('chatDialog').addEventListener('close', () => {
    stopChatPolling();
    state.chatApplicationId = null;
  });
  $('mapJobDialog').addEventListener('close', () => {
    if (state.mapDraftPoint) {
      state.draftMarker?.setMap(null);
      state.draftMarker = null;
      state.mapDraftPoint = null;
    }
  });
}

async function bootstrap() {
  attachEvents();
  await loadFilters();
  await Promise.all([loadJobs(), loadJourney(), updateSalaryInsight()]);
}

window.initMap = () => {
  state.map = new google.maps.Map($('map'), {
    center: centerQuito,
    zoom: 12,
    minZoom: 10,
    maxZoom: 19,
    gestureHandling: 'greedy',
    zoomControl: true,
    fullscreenControl: !perf.lowEnd,
    mapTypeControl: false,
    streetViewControl: false,
    clickableIcons: false,
    keyboardShortcuts: !perf.lowEnd,
    styles: perf.lowEnd ? [
      { featureType: 'poi', stylers: [{ visibility: 'off' }] },
      { featureType: 'transit', stylers: [{ visibility: 'off' }] },
      { featureType: 'administrative.land_parcel', stylers: [{ visibility: 'off' }] }
    ] : []
  });
  state.geocoder = new google.maps.Geocoder();
  state.infoWindow = new google.maps.InfoWindow();
  state.map.addListener('click', handleRecruiterMapClick);
  state.map.addListener('zoom_changed', () => {
    window.clearTimeout(state.mapRenderTimer);
    state.mapRenderTimer = window.setTimeout(refreshMarkerLabels, 90);
  });
  renderMap();
};

bootstrap().catch((error) => showToast(error.message));
