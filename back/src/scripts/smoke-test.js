import { app, pool } from '../app.js';

function listen() {
  return new Promise((resolve) => {
    const server = app.listen(0, () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

async function request(baseUrl, path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    ...options
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(`${options.method || 'GET'} ${path} -> ${response.status}: ${data.message || 'sin detalle'}`);
  }
  return data;
}

async function main() {
  const { server, baseUrl } = await listen();
  const stamp = Date.now();
  const candidateEmail = `smoke.candidate.${stamp}@odss.local`;
  const recruiterEmail = `smoke.recruiter.${stamp}@odss.local`;

  try {
    const health = await request(baseUrl, '/api/health');
    if (!health.ok) throw new Error('Health check reportó fallos.');

    const filters = await request(baseUrl, '/api/filters');
    if (!filters.companies.length || !filters.areas.length) throw new Error('Filtros vacíos.');

    const company = await request(baseUrl, '/api/recruiter/company', {
      method: 'POST',
      body: JSON.stringify({
        companyName: `Smoke Tech ${stamp}`,
        industryName: 'Tecnología',
        recruiterName: 'Smoke Recruiter',
        recruiterEmail,
        address: 'Av. Amazonas y República, Quito',
        reference: 'Prueba automática',
        lat: -0.1801,
        lng: -78.4844
      })
    });

    const published = await request(baseUrl, '/api/recruiter/jobs', {
      method: 'POST',
      body: JSON.stringify({
        companyId: company.company.id,
        title: 'Smoke Junior Developer',
        area: 'Sistemas',
        employmentType: 'part_time',
        salary: 810,
        description: 'Vacante creada por prueba automática para validar el journey completo.',
        address: 'Av. Amazonas y República, Quito',
        reference: 'Prueba automática',
        lat: -0.1801,
        lng: -78.4844,
        firstJob: true,
        zeroExperience: true,
        psychometricRequired: true,
        skills: ['Git', 'SQL', 'JavaScript']
      })
    });
    const jobId = published.job.job.id;

    const jobs = await request(baseUrl, `/api/jobs?radiusKm=8&area=Sistemas&email=${encodeURIComponent(candidateEmail)}`);
    if (!jobs.jobs.some((job) => job.id === jobId)) throw new Error('La vacante publicada no aparece en el mapa.');

    const detail = await request(baseUrl, `/api/jobs/${jobId}?email=${encodeURIComponent(candidateEmail)}`);
    if (!detail.job || detail.job.id !== jobId) throw new Error('Detalle de vacante inválido.');

    const apply = await request(baseUrl, '/api/applications/express', {
      method: 'POST',
      body: JSON.stringify({
        jobId,
        email: candidateEmail,
        fullName: 'Smoke Candidate',
        phone: '0999999999'
      })
    });
    if (!apply.application?.id) throw new Error('Aplicación express no devolvió application id.');

    const challenge = await request(baseUrl, '/api/talent-challenge');
    const answers = challenge.questions.map((question) => ({
      questionId: question.id,
      optionId: question.options[0].id
    }));
    const challengeResult = await request(baseUrl, '/api/talent-challenge/complete', {
      method: 'POST',
      body: JSON.stringify({ jobId, email: candidateEmail, answers })
    });
    if (challengeResult.compatibility < 85) throw new Error('Reto de talento no completó compatibilidad esperada.');

    const course = await request(baseUrl, '/api/courses/complete', {
      method: 'POST',
      body: JSON.stringify({ applicationId: apply.application.id, email: candidateEmail })
    });
    if (course.application.matchScore !== 100) throw new Error('Microcurso no subió compatibilidad a 100%.');

    const dashboard = await request(baseUrl, `/api/recruiter/dashboard?companyId=${company.company.id}`);
    if (!dashboard.applications.length) throw new Error('Dashboard del reclutador no muestra aplicantes.');

    await request(baseUrl, `/api/recruiter/applications/${apply.application.id}/view`, { method: 'POST', body: '{}' });
    await request(baseUrl, `/api/recruiter/applications/${apply.application.id}/schedule`, {
      method: 'POST',
      body: JSON.stringify({ scheduledAt: new Date(Date.now() + 86400000).toISOString(), locationText: 'Oficina principal' })
    });
    const completedInterview = await request(baseUrl, `/api/recruiter/applications/${apply.application.id}/interview/complete`, {
      method: 'POST',
      body: JSON.stringify({ offer: true, note: 'Entrevista validada por smoke test.' })
    });
    if (completedInterview.application.status !== 'offered') throw new Error('Entrevista completada no movió la aplicación a oferta.');

    const candidateMessage = await request(baseUrl, `/api/applications/${apply.application.id}/chat/messages`, {
      method: 'POST',
      body: JSON.stringify({
        senderRole: 'candidate',
        email: candidateEmail,
        name: 'Smoke Candidate',
        body: 'Hola, confirmo disponibilidad para la entrevista.'
      })
    });
    if (!candidateMessage.message?.id) throw new Error('Chat no guardó mensaje del candidato.');
    const recruiterMessage = await request(baseUrl, `/api/applications/${apply.application.id}/chat/messages`, {
      method: 'POST',
      body: JSON.stringify({
        senderRole: 'recruiter',
        email: recruiterEmail,
        name: 'Smoke Recruiter',
        body: 'Gracias, seguimos con la oferta.'
      })
    });
    if (!recruiterMessage.message?.id) throw new Error('Chat no guardó mensaje del reclutador.');
    const chat = await request(baseUrl, `/api/applications/${apply.application.id}/chat`);
    if (chat.messages.length < 2) throw new Error('Chat en vivo no devuelve la conversación completa.');

    await request(baseUrl, `/api/recruiter/applications/${apply.application.id}/hire`, { method: 'POST', body: '{}' });

    const journey = await request(baseUrl, `/api/candidate/journey?email=${encodeURIComponent(candidateEmail)}`);
    const hired = journey.applications.some((item) => item.application.status === 'hired');
    if (!hired) throw new Error('Journey del candidato no refleja contratación.');

    console.log('Smoke test OK: journey candidato y reclutador completo.');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
