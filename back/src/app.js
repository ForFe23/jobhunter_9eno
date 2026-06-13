import cors from 'cors';
import express from 'express';
import helmet from 'helmet';
import morgan from 'morgan';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { DEFAULT_CENTER, DEFAULT_RADIUS_METERS } from './config.js';
import { pool, query, withTransaction } from './db.js';
import {
  asyncHandler,
  badRequest,
  emailSchema,
  ensureImageUrl,
  mapApplication,
  mapJobCard,
  normalizeArea,
  normalizeEmployment,
  normalizeExperience,
  nullableFilter,
  parseSchema,
  statusLabel,
  toNumber,
  uuidSchema
} from './http.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const frontDir = path.resolve(__dirname, '../../front');

const app = express();

app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors());
app.use(express.json({ limit: '1mb' }));
app.use(morgan('dev'));

const expressApplySchema = z.object({
  jobId: uuidSchema,
  email: emailSchema,
  fullName: z.string().trim().min(2).max(140),
  phone: z.string().trim().min(7).max(30)
});

const talentChallengeSchema = z.object({
  jobId: uuidSchema,
  email: emailSchema,
  answers: z.array(z.object({
    questionId: uuidSchema,
    optionId: uuidSchema
  })).default([])
});

const courseCompleteSchema = z.object({
  applicationId: uuidSchema,
  email: emailSchema.optional()
});

const chatMessageSchema = z.object({
  senderRole: z.enum(['candidate', 'recruiter']).default('candidate'),
  email: emailSchema.optional(),
  name: z.string().trim().min(2).max(140).optional(),
  body: z.string().trim().min(1).max(2000)
});

const interviewCompleteSchema = z.object({
  note: z.string().trim().max(1000).optional().default('Entrevista completada desde el panel del reclutador.'),
  offer: z.coerce.boolean().default(true)
});

const companySchema = z.object({
  companyName: z.string().trim().min(2).max(160),
  industryName: z.string().trim().min(2).max(120).default('Tecnología'),
  recruiterName: z.string().trim().min(2).max(140).default('Reclutador Demo'),
  recruiterEmail: emailSchema.default('reclutador.demo@odss.local'),
  phone: z.string().trim().max(30).optional().default('0999999999'),
  ruc: z.string().trim().max(20).optional().nullable(),
  address: z.string().trim().min(4).max(220).default('Quito'),
  reference: z.string().trim().max(220).optional().default('Sede geolocalizada'),
  lat: z.coerce.number().min(-90).max(90).default(DEFAULT_CENTER.lat),
  lng: z.coerce.number().min(-180).max(180).default(DEFAULT_CENTER.lng),
  logoUrl: z.string().url().optional().nullable(),
  brandColor: z.string().trim().max(32).optional().nullable()
});

const recruiterJobSchema = z.object({
  companyId: uuidSchema,
  title: z.string().trim().min(3).max(160),
  area: z.string().trim().min(2).max(120).default('Sistemas'),
  employmentType: z.string().trim().default('part_time'),
  workplaceType: z.enum(['onsite', 'hybrid', 'remote']).default('onsite'),
  salary: z.coerce.number().min(0).max(100000),
  description: z.string().trim().min(10).max(2000),
  requirements: z.string().trim().max(2000).optional().default('Perfil compatible con ODSS Job Hunter.'),
  benefits: z.string().trim().max(2000).optional().default('Aplicación express, reto de talento y entrevista directa.'),
  firstJob: z.coerce.boolean().default(true),
  zeroExperience: z.coerce.boolean().default(true),
  minYearsExperience: z.coerce.number().min(0).max(40).default(0),
  psychometricRequired: z.coerce.boolean().default(true),
  maxDistanceKm: z.coerce.number().min(1).max(50).default(6),
  address: z.string().trim().min(4).max(220),
  reference: z.string().trim().max(220).optional().default('Punto publicado desde el mapa'),
  lat: z.coerce.number().min(-90).max(90).default(DEFAULT_CENTER.lat),
  lng: z.coerce.number().min(-180).max(180).default(DEFAULT_CENTER.lng),
  imageUrl: z.string().url().optional().nullable(),
  videoUrl: z.string().url().optional().nullable(),
  skills: z.array(z.string().trim().min(1).max(80)).default([])
});

function isUuid(value) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

async function resolveCompanyFilter(value) {
  const filter = nullableFilter(value);
  if (!filter) return null;
  if (!isUuid(filter)) return filter;
  const result = await query('select trade_name from jobhunter.companies where id = $1', [filter]);
  return result.rows[0]?.trade_name || filter;
}

async function getCandidateByEmail(email) {
  const result = await query(`
    select
      u.id as user_id,
      u.email,
      u.full_name,
      u.phone,
      u.avatar_url,
      cp.id as candidate_id,
      cp.headline,
      cp.bio,
      cp.profile_completion,
      cp.talent_avatar,
      cp.talent_profile,
      cp.psychometric_completed,
      cp.psychometric_score,
      cp.frontend_display_name,
      cp.preferred_phone,
      st_x(cp.current_location::geometry) as lng,
      st_y(cp.current_location::geometry) as lat
    from jobhunter.users u
    join jobhunter.candidate_profiles cp on cp.user_id = u.id
    where lower(u.email::text) = lower($1)
    limit 1
  `, [email]);
  return result.rows[0] || null;
}

async function getApplicationForEmail(jobId, email) {
  if (!email) return null;
  const result = await query(`
    select ap.*
    from jobhunter.applications ap
    join jobhunter.candidate_profiles cp on cp.id = ap.candidate_id
    join jobhunter.users u on u.id = cp.user_id
    where ap.job_id = $1 and lower(u.email::text) = lower($2)
    limit 1
  `, [jobId, email]);
  return result.rows[0] ? mapApplication(result.rows[0]) : null;
}

async function getApplicationById(applicationId) {
  const result = await query(`
    select
      ap.*,
      cp.user_id as candidate_user_id,
      cp.id as candidate_id,
      u.email as candidate_email,
      u.full_name as candidate_name,
      j.id as job_id,
      j.title as job_title,
      j.company_id,
      c.trade_name as company_name,
      coalesce(j.created_by, c.created_by) as recruiter_user_id
    from jobhunter.applications ap
    join jobhunter.candidate_profiles cp on cp.id = ap.candidate_id
    join jobhunter.users u on u.id = cp.user_id
    join jobhunter.jobs j on j.id = ap.job_id
    join jobhunter.companies c on c.id = j.company_id
    where ap.id = $1
  `, [applicationId]);
  return result.rows[0] || null;
}

async function ensureChatThread(client, application) {
  const result = await client.query(`
    insert into jobhunter.chat_threads(application_id, candidate_user_id, recruiter_user_id, company_id, job_id)
    values ($1, $2, $3, $4, $5)
    on conflict(application_id) do update set
      recruiter_user_id = coalesce(jobhunter.chat_threads.recruiter_user_id, excluded.recruiter_user_id),
      company_id = excluded.company_id,
      job_id = excluded.job_id,
      updated_at = now()
    returning id, application_id, candidate_user_id, recruiter_user_id, company_id, job_id, created_at, updated_at
  `, [
    application.application_id || application.id,
    application.candidate_user_id,
    application.recruiter_user_id,
    application.company_id,
    application.job_id
  ]);
  return result.rows[0];
}

function mapChatMessage(row) {
  return {
    id: row.id,
    threadId: row.thread_id,
    senderRole: row.sender_role,
    senderName: row.sender_name || (row.sender_role === 'recruiter' ? 'Reclutador' : 'Candidato'),
    body: row.body,
    readAt: row.read_at,
    createdAt: row.created_at
  };
}

async function ensureArea(client, areaName) {
  const result = await client.query(`
    insert into jobhunter.job_areas(name)
    values ($1)
    on conflict(name) do update set name = excluded.name
    returning id, name
  `, [normalizeArea(areaName) || areaName]);
  return result.rows[0];
}

async function ensureIndustry(client, industryName) {
  const result = await client.query(`
    insert into jobhunter.industries(name)
    values ($1)
    on conflict(name) do update set name = excluded.name
    returning id, name
  `, [industryName]);
  return result.rows[0];
}

async function ensureQuitoCity(client) {
  const country = await client.query(`
    insert into jobhunter.countries(iso2, name)
    values ('EC', 'Ecuador')
    on conflict(iso2) do update set name = excluded.name
    returning id
  `);
  const city = await client.query(`
    insert into jobhunter.cities(country_id, name, province, center)
    values ($1, 'Quito', 'Pichincha', ST_SetSRID(ST_MakePoint($2, $3), 4326)::geography)
    on conflict(country_id, name, province) do update set center = excluded.center
    returning id
  `, [country.rows[0].id, DEFAULT_CENTER.lng, DEFAULT_CENTER.lat]);
  return city.rows[0].id;
}

async function ensureRecruiterUser(client, email, fullName, phone) {
  const result = await client.query(`
    select jobhunter.ensure_seed_user($1::citext, $2, $3, 'employer'::jobhunter.user_role) as id
  `, [email, fullName, phone || null]);
  return result.rows[0].id;
}

async function getSalaryInsight({ area, salary, lat = DEFAULT_CENTER.lat, lng = DEFAULT_CENTER.lng, radiusMeters = DEFAULT_RADIUS_METERS }) {
  const areaName = normalizeArea(area);
  const result = await query(`
    with point as (
      select ST_SetSRID(ST_MakePoint($1, $2), 4326)::geography as g
    ), nearby as (
      select j.salary_min, j.salary_max
      from jobhunter.jobs j
      left join jobhunter.job_areas a on a.id = j.area_id
      cross join point
      where j.status in ('published'::jobhunter.job_status, 'filled'::jobhunter.job_status)
        and j.public_location is not null
        and ST_DWithin(j.public_location, point.g, $3)
        and ($4::text is null or unaccent(a.name) ilike unaccent($4))
    )
    select
      count(*)::int as samples,
      round(avg((salary_min + salary_max) / 2), 2) as average_salary,
      min(salary_min) as min_salary,
      max(salary_max) as max_salary
    from nearby
  `, [lng, lat, radiusMeters, areaName]);

  const row = result.rows[0] || {};
  const average = Number(row.average_salary || salary || 0);
  let position = 'mantenerte';
  if (salary && average) {
    if (salary >= average * 1.08) position = 'competir fuerte';
    else if (salary < average * 0.92) position = 'subir la oferta';
  }

  return {
    samples: row.samples || 0,
    averageSalary: Number(row.average_salary || 0),
    minSalary: row.min_salary === null ? null : Number(row.min_salary),
    maxSalary: row.max_salary === null ? null : Number(row.max_salary),
    suggestedAction: position,
    message: average
      ? `El promedio en esta zona para este perfil es de $${Math.round(average)}. Recomendación: ${position}.`
      : 'Aún no hay suficientes referencias en la zona; puedes publicar como oferta piloto.'
  };
}

function mapJobDetail(detail, application = null) {
  if (!detail) return null;
  const job = detail.job || {};
  return {
    job: {
      id: job.job_id,
      title: job.title,
      status: job.status,
      company: job.company_name,
      companyId: job.company_id,
      area: job.area_name,
      employmentType: job.employment_type,
      workplaceType: job.workplace_type,
      salaryMin: Number(job.salary_min || 0),
      salaryMax: Number(job.salary_max || 0),
      salaryLabel: job.salary_label,
      description: job.short_description,
      firstJob: job.first_job,
      zeroExperience: job.zero_experience,
      minYearsExperience: Number(job.min_years_experience || 0),
      psychometricRequired: job.psychometric_required,
      publicationBadge: job.publication_badge,
      imageUrl: ensureImageUrl(job.image_url),
      lat: Number(job.latitude),
      lng: Number(job.longitude),
      address: job.address,
      reference: job.reference,
      flowLabel: job.flow_label
    },
    media: (detail.media || []).map((item) => ({
      type: item.type,
      title: item.title,
      url: ensureImageUrl(item.url),
      durationSeconds: item.duration_seconds,
      sortOrder: item.sort_order
    })),
    company: detail.company,
    location: detail.location,
    actions: detail.actions,
    application
  };
}

app.get('/api/health', asyncHandler(async (_req, res) => {
  const db = await query('select now() as now, current_database() as database, current_user as user');
  const checks = await query('select * from jobhunter.get_jobhunter_frontend_health_check()');
  res.json({
    ok: checks.rows.every((check) => check.status === 'ok'),
    database: db.rows[0],
    checks: checks.rows
  });
}));

app.get('/api/filters', asyncHandler(async (_req, res) => {
  const result = await query('select * from jobhunter.v_frontend_filter_options order by filter_type, label');
  const grouped = result.rows.reduce((acc, row) => {
    acc[row.filter_type] ||= [];
    acc[row.filter_type].push({ label: row.label, value: row.value });
    return acc;
  }, {});

  res.json({
    companies: grouped.companies || [],
    areas: grouped.areas || [],
    employmentTypes: grouped.employment_type || [],
    experienceTypes: [
      { label: 'Todas', value: 'all' },
      { label: 'Cero experiencia', value: 'zero' },
      { label: '1 año o menos', value: 'one_year' },
      { label: 'Pasantía', value: 'internship' }
    ]
  });
}));

app.get('/api/jobs', asyncHandler(async (req, res) => {
  const lat = toNumber(req.query.lat, DEFAULT_CENTER.lat);
  const lng = toNumber(req.query.lng, DEFAULT_CENTER.lng);
  const radiusMeters = Math.round(toNumber(req.query.radiusMeters, toNumber(req.query.radiusKm, 6) * 1000));
  const company = await resolveCompanyFilter(req.query.company);
  const area = normalizeArea(req.query.area || req.query.profession);
  const employmentType = normalizeEmployment(req.query.employmentType || req.query.contract);
  const experience = normalizeExperience(req.query.experience);
  const limit = Math.min(Math.max(Math.round(toNumber(req.query.limit, 240)), 10), 500);

  const result = await query(`
    select *
    from jobhunter.frontend_get_jobs($1, $2, $3, $4, $5, $6, $7, $8)
  `, [
    lng,
    lat,
    Math.min(Math.max(radiusMeters, 500), 50000),
    nullableFilter(req.query.search),
    company,
    area,
    employmentType,
    experience
  ]);

  let jobs = result.rows.slice(0, limit).map(mapJobCard);

  if (req.query.email && jobs.length > 0) {
    const ids = jobs.map((job) => job.id);
    const statuses = await query(`
      select ap.*
      from jobhunter.applications ap
      join jobhunter.candidate_profiles cp on cp.id = ap.candidate_id
      join jobhunter.users u on u.id = cp.user_id
      where lower(u.email::text) = lower($1)
        and ap.job_id = any($2::uuid[])
    `, [req.query.email, ids]);
    const byJobId = new Map(statuses.rows.map((row) => [row.job_id, mapApplication(row)]));
    jobs = jobs.map((job) => ({ ...job, application: byJobId.get(job.id) || null }));
  }

  res.json({
    center: { lat, lng },
    radiusMeters,
    count: jobs.length,
    jobs
  });
}));

app.get('/api/jobs/:id', asyncHandler(async (req, res) => {
  const id = parseSchema(uuidSchema, req.params.id);
  const detail = await query('select jobhunter.frontend_get_job_detail($1) as detail', [id]);
  if (!detail.rows[0]?.detail) {
    res.status(404).json({ ok: false, message: 'Vacante no encontrada' });
    return;
  }
  const application = await getApplicationForEmail(id, req.query.email);
  res.json(mapJobDetail(detail.rows[0].detail, application));
}));

app.post('/api/jobs/:id/view', asyncHandler(async (req, res) => {
  const jobId = parseSchema(uuidSchema, req.params.id);
  const email = req.body?.email ? parseSchema(emailSchema, req.body.email) : null;
  const candidate = email ? await getCandidateByEmail(email) : null;

  await query(`
    insert into jobhunter.job_views(job_id, candidate_id, user_id, metadata)
    values ($1, $2, $3, $4::jsonb)
  `, [
    jobId,
    candidate?.candidate_id || null,
    candidate?.user_id || null,
    JSON.stringify({ source: 'frontend', email })
  ]);
  await query('update jobhunter.jobs set view_count = view_count + 1, updated_at = now() where id = $1', [jobId]);
  res.json({ ok: true });
}));

app.post('/api/applications/express', asyncHandler(async (req, res) => {
  const body = parseSchema(expressApplySchema, req.body);
  const result = await query(`
    select jobhunter.frontend_apply_by_email($1::citext, $2, $3, $4) as payload
  `, [body.email.toLowerCase(), body.fullName, body.phone, body.jobId]);
  const payload = result.rows[0].payload;
  const application = await getApplicationForEmail(body.jobId, body.email);

  res.status(201).json({
    ...payload,
    application,
    nextStep: application?.status === 'test_pending' ? 'talent_challenge' : 'tracking'
  });
}));

app.get('/api/talent-challenge', asyncHandler(async (_req, res) => {
  const result = await query(`
    select
      t.id as test_id,
      t.name,
      t.description,
      q.id as question_id,
      q.question,
      q.sort_order as question_order,
      coalesce(json_agg(json_build_object(
        'id', o.id,
        'text', o.option_text,
        'trait', o.trait_key,
        'score', o.score,
        'sortOrder', o.sort_order
      ) order by o.sort_order) filter (where o.id is not null), '[]'::json) as options
    from jobhunter.psychometric_tests t
    join jobhunter.psychometric_questions q on q.test_id = t.id
    left join jobhunter.psychometric_options o on o.question_id = q.id
    where t.active = true
    group by t.id, t.name, t.description, q.id, q.question, q.sort_order
    order by q.sort_order
  `);

  const first = result.rows[0];
  res.json({
    id: first?.test_id || null,
    name: first?.name || 'Reto de Talento',
    description: first?.description || '',
    questions: result.rows.map((row) => ({
      id: row.question_id,
      question: row.question,
      sortOrder: row.question_order,
      options: row.options
    }))
  });
}));

app.post('/api/talent-challenge/complete', asyncHandler(async (req, res) => {
  const body = parseSchema(talentChallengeSchema, req.body);
  const result = await query(`
    select jobhunter.frontend_take_talent_challenge($1::citext, $2) as payload
  `, [body.email.toLowerCase(), body.jobId]);
  const payload = result.rows[0].payload;

  if (payload?.attempt_id && body.answers.length > 0) {
    for (const answer of body.answers) {
      await query(`
        insert into jobhunter.test_answers(attempt_id, question_id, option_id)
        values ($1, $2, $3)
        on conflict(attempt_id, question_id) do update set option_id = excluded.option_id
      `, [payload.attempt_id, answer.questionId, answer.optionId]);
    }
  }

  const application = await getApplicationForEmail(body.jobId, body.email);
  res.json({
    ...payload,
    application,
    course: {
      title: payload.suggested_course,
      reason: 'Para llegar al 100%, toma este micro-curso de 10 min sobre Control de Versiones.',
      durationMinutes: 10,
      free: true
    }
  });
}));

app.post('/api/courses/complete', asyncHandler(async (req, res) => {
  const body = parseSchema(courseCompleteSchema, req.body);
  const application = await getApplicationById(body.applicationId);
  if (!application) throw badRequest('Aplicación no encontrada');

  const result = await withTransaction(async (client) => {
    let course = await client.query(`
      select id, title
      from jobhunter.courses
      where title ilike '%Git%'
      order by created_at
      limit 1
    `);
    if (course.rowCount === 0) {
      const area = await ensureArea(client, 'Sistemas');
      course = await client.query(`
        insert into jobhunter.courses(area_id, title, description, duration_minutes, free, url)
        values ($1, 'Control de Versiones con Git en 10 minutos', 'Microcurso sugerido para subir compatibilidad al 100%.', 10, true, 'https://example.com/cursos/git-10-min')
        returning id, title
      `, [area.id]);
    }

    await client.query(`
      insert into jobhunter.candidate_courses(candidate_id, course_id, application_id, status, progress_percent, suggested_reason)
      values ($1, $2, $3, 'completed', 100, 'Curso completado desde el journey del candidato.')
      on conflict(candidate_id, course_id, application_id) do update set
        status = 'completed',
        progress_percent = 100,
        updated_at = now()
    `, [application.candidate_id, course.rows[0].id, body.applicationId]);

    await client.query(`
      update jobhunter.applications
      set match_score = 100,
          compatibility_label = 'Arquitecto de Soluciones',
          status = case when status = 'hired' then status else 'in_review'::jobhunter.application_status end,
          updated_at = now()
      where id = $1
    `, [body.applicationId]);

    await client.query(`
      insert into jobhunter.notifications(user_id, type, title, body, data)
      values ($1, 'course', 'Curso completado', 'Tu compatibilidad subió al 100%.', $2::jsonb)
    `, [
      application.candidate_user_id,
      JSON.stringify({ application_id: body.applicationId, course_id: course.rows[0].id })
    ]);

    return course.rows[0];
  });

  const updated = await getApplicationById(body.applicationId);
  res.json({
    ok: true,
    course: result,
    application: mapApplication(updated),
    message: 'Curso completado. Tu compatibilidad subió al 100%.'
  });
}));

app.get('/api/candidate/journey', asyncHandler(async (req, res) => {
  const email = parseSchema(emailSchema, req.query.email || '');
  const candidate = await getCandidateByEmail(email);
  if (!candidate) {
    res.json({ candidate: null, applications: [], notifications: [] });
    return;
  }

  const applications = await query(`
    select
      ap.id as application_id,
      ap.status,
      ap.match_score,
      ap.compatibility_label,
      ap.recruiter_seen_at,
      ap.applied_at,
      ap.updated_at,
      j.id as job_id,
      j.title,
      j.short_description,
      cpy.id as company_id,
      cpy.trade_name as company_name,
      cpy.logo_url,
      area.name as area_name,
      j.employment_type::text as employment_type,
      j.workplace_type::text as workplace_type,
      j.salary_min,
      j.salary_max,
      j.currency,
      ('$'::text || trim(to_char(j.salary_min, '999999999'))) as salary_label,
      j.frontend_badge as publication_badge,
      j.first_job,
      j.zero_experience,
      j.min_years_experience,
      j.psychometric_required,
      j.pin_color,
      j.frontend_priority,
      loc.address,
      loc.reference,
      st_x(j.public_location::geometry) as longitude,
      st_y(j.public_location::geometry) as latitude,
      coalesce((
        select jm.url
        from jobhunter.job_media jm
        where jm.job_id = j.id and jm.active
        order by jm.sort_order, jm.created_at
        limit 1
      ), cpy.logo_url) as image_url,
      'Escaparate + aplicación + test + match.'::text as flow_label,
      j.status as job_status,
      j.published_at,
      j.updated_at as job_updated_at,
      coalesce(json_agg(distinct jsonb_build_object(
        'id', cc.id,
        'status', cc.status,
        'progressPercent', cc.progress_percent,
        'title', c.title,
        'durationMinutes', c.duration_minutes,
        'free', c.free,
        'suggestedReason', cc.suggested_reason
      )) filter (where cc.id is not null), '[]'::json) as courses,
      coalesce(json_agg(distinct jsonb_build_object(
        'id', i.id,
        'status', i.status,
        'scheduledAt', i.scheduled_at,
        'durationMinutes', i.duration_minutes,
        'locationText', i.location_text,
        'meetingUrl', i.meeting_url
      )) filter (where i.id is not null), '[]'::json) as interviews
    from jobhunter.applications ap
    join jobhunter.jobs j on j.id = ap.job_id
    join jobhunter.companies cpy on cpy.id = j.company_id
    join jobhunter.company_locations loc on loc.id = j.location_id
    left join jobhunter.job_areas area on area.id = j.area_id
    left join jobhunter.candidate_courses cc on cc.application_id = ap.id
    left join jobhunter.courses c on c.id = cc.course_id
    left join jobhunter.interviews i on i.application_id = ap.id
    where ap.candidate_id = $1
    group by ap.id, j.id, cpy.id, area.id, loc.id
    order by ap.updated_at desc
  `, [candidate.candidate_id]);

  const notifications = await query(`
    select id, type, title, body, data, read_at, created_at
    from jobhunter.notifications
    where user_id = $1
    order by created_at desc
    limit 20
  `, [candidate.user_id]);

  res.json({
    candidate,
    applications: applications.rows.map((row) => ({
      application: mapApplication(row),
      job: mapJobCard(row),
      courses: row.courses,
      interviews: row.interviews
    })),
    notifications: notifications.rows
  });
}));

app.get('/api/applications/:id/chat', asyncHandler(async (req, res) => {
  const applicationId = parseSchema(uuidSchema, req.params.id);
  const application = await getApplicationById(applicationId);
  if (!application) throw badRequest('Aplicación no encontrada');

  const thread = await withTransaction((client) => ensureChatThread(client, application));
  const messages = await query(`
    select
      m.id,
      m.thread_id,
      m.sender_role,
      m.body,
      m.read_at,
      m.created_at,
      u.full_name as sender_name
    from jobhunter.chat_messages m
    left join jobhunter.users u on u.id = m.sender_user_id
    where m.thread_id = $1
    order by m.created_at asc
    limit 80
  `, [thread.id]);

  res.json({
    thread,
    application: mapApplication(application),
    job: { id: application.job_id, title: application.job_title, company: application.company_name },
    candidate: { name: application.candidate_name, email: application.candidate_email },
    messages: messages.rows.map(mapChatMessage)
  });
}));

app.post('/api/applications/:id/chat/messages', asyncHandler(async (req, res) => {
  const applicationId = parseSchema(uuidSchema, req.params.id);
  const body = parseSchema(chatMessageSchema, req.body);
  const application = await getApplicationById(applicationId);
  if (!application) throw badRequest('Aplicación no encontrada');

  const result = await withTransaction(async (client) => {
    const thread = await ensureChatThread(client, application);
    let senderUserId = body.senderRole === 'recruiter' ? application.recruiter_user_id : application.candidate_user_id;

    if (body.senderRole === 'candidate' && body.email) {
      const candidate = await client.query(`
        select u.id
        from jobhunter.users u
        join jobhunter.candidate_profiles cp on cp.user_id = u.id
        where cp.id = $1 and lower(u.email::text) = lower($2)
        limit 1
      `, [application.candidate_id, body.email]);
      senderUserId = candidate.rows[0]?.id || senderUserId;
    }

    const message = await client.query(`
      insert into jobhunter.chat_messages(thread_id, sender_user_id, sender_role, body, metadata)
      values ($1, $2, $3, $4, $5::jsonb)
      returning id, thread_id, sender_role, body, read_at, created_at
    `, [
      thread.id,
      senderUserId,
      body.senderRole,
      body.body,
      JSON.stringify({ source: 'frontend-live-chat', display_name: body.name || null })
    ]);

    await client.query('update jobhunter.chat_threads set updated_at = now() where id = $1', [thread.id]);

    const recipientUserId = body.senderRole === 'recruiter' ? application.candidate_user_id : application.recruiter_user_id;
    if (recipientUserId) {
      await client.query(`
        insert into jobhunter.notifications(user_id, type, title, body, data)
        values ($1, 'application', $2, $3, $4::jsonb)
      `, [
        recipientUserId,
        'Nuevo mensaje en el chat',
        `${body.senderRole === 'recruiter' ? application.company_name : application.candidate_name} escribió sobre ${application.job_title}.`,
        JSON.stringify({ application_id: applicationId, job_id: application.job_id, thread_id: thread.id })
      ]);
    }

    return { thread, message: message.rows[0] };
  });

  res.status(201).json({
    ok: true,
    thread: result.thread,
    message: mapChatMessage({
      ...result.message,
      sender_name: body.name || (body.senderRole === 'recruiter' ? 'Reclutador' : application.candidate_name)
    })
  });
}));

app.get('/api/recruiter/salary-insight', asyncHandler(async (req, res) => {
  const salary = req.query.salary ? Number(req.query.salary) : null;
  const insight = await getSalaryInsight({
    area: req.query.area,
    salary,
    lat: toNumber(req.query.lat, DEFAULT_CENTER.lat),
    lng: toNumber(req.query.lng, DEFAULT_CENTER.lng),
    radiusMeters: Math.round(toNumber(req.query.radiusMeters, DEFAULT_RADIUS_METERS))
  });
  res.json(insight);
}));

app.post('/api/recruiter/company', asyncHandler(async (req, res) => {
  const body = parseSchema(companySchema, req.body);
  const company = await withTransaction(async (client) => {
    const industry = await ensureIndustry(client, body.industryName);
    const cityId = await ensureQuitoCity(client);
    const recruiterId = await ensureRecruiterUser(client, body.recruiterEmail.toLowerCase(), body.recruiterName, body.phone);

    let companyResult = await client.query(`
      select id from jobhunter.companies where lower(trade_name) = lower($1) limit 1
    `, [body.companyName]);

    if (companyResult.rowCount === 0) {
      companyResult = await client.query(`
        insert into jobhunter.companies(
          industry_id, legal_name, trade_name, ruc, description, status, verified_at, created_by, brand_color, logo_url
        )
        values ($1, $2, $3, $4, $5, 'verified', now(), $6, $7, $8)
        returning id, trade_name
      `, [
        industry.id,
        `${body.companyName} Demo S.A.`,
        body.companyName,
        body.ruc || null,
        `Empresa registrada desde el journey del reclutador.`,
        recruiterId,
        body.brandColor || '#37c737',
        body.logoUrl || null
      ]);
    } else {
      companyResult = await client.query(`
        update jobhunter.companies
        set industry_id = $2,
            status = 'verified',
            verified_at = coalesce(verified_at, now()),
            created_by = coalesce(created_by, $3),
            brand_color = coalesce($4, brand_color),
            logo_url = coalesce($5, logo_url),
            updated_at = now()
        where id = $1
        returning id, trade_name
      `, [
        companyResult.rows[0].id,
        industry.id,
        recruiterId,
        body.brandColor || null,
        body.logoUrl || null
      ]);
    }

    const companyId = companyResult.rows[0].id;
    const location = await client.query(`
      insert into jobhunter.company_locations(company_id, city_id, name, address, reference, location, is_main)
      values ($1, $2, 'Sede principal', $3, $4, ST_SetSRID(ST_MakePoint($5, $6), 4326)::geography, true)
      returning id, address, reference, st_x(location::geometry) as lng, st_y(location::geometry) as lat
    `, [companyId, cityId, body.address, body.reference, body.lng, body.lat]);

    await client.query(`
      insert into jobhunter.company_members(company_id, user_id, member_role, active)
      values ($1, $2, 'recruiter', true)
      on conflict(company_id, user_id) do update set active = true
    `, [companyId, recruiterId]);

    return {
      id: companyId,
      tradeName: companyResult.rows[0].trade_name,
      recruiterId,
      location: location.rows[0]
    };
  });

  res.status(201).json({ ok: true, company });
}));

app.post('/api/recruiter/jobs', asyncHandler(async (req, res) => {
  const body = parseSchema(recruiterJobSchema, req.body);
  const employmentType = normalizeEmployment(body.employmentType);
  const insight = await getSalaryInsight({
    area: body.area,
    salary: body.salary,
    lat: body.lat,
    lng: body.lng,
    radiusMeters: body.maxDistanceKm * 1000
  });

  const jobId = await withTransaction(async (client) => {
    const company = await client.query('select id, created_by from jobhunter.companies where id = $1', [body.companyId]);
    if (company.rowCount === 0) throw badRequest('Empresa no encontrada');

    const cityId = await ensureQuitoCity(client);
    const area = await ensureArea(client, body.area);

    const location = await client.query(`
      insert into jobhunter.company_locations(company_id, city_id, name, address, reference, location, is_main)
      values ($1, $2, $3, $4, $5, ST_SetSRID(ST_MakePoint($6, $7), 4326)::geography, false)
      returning id
    `, [
      body.companyId,
      cityId,
      `${body.title} - punto de vacante`,
      body.address,
      body.reference,
      body.lng,
      body.lat
    ]);

    const job = await client.query(`
      insert into jobhunter.jobs(
        company_id, location_id, area_id, title, description, requirements, benefits,
        employment_type, workplace_type, status, salary_min, salary_max, currency,
        first_job, zero_experience, min_years_experience, psychometric_required,
        max_distance_meters, public_location, pin_color, published_at, expires_at,
        created_by, frontend_badge, frontend_priority, short_description
      )
      values (
        $1, $2, $3, $4, $5, $6, $7,
        $8::jobhunter.employment_type, $9::jobhunter.workplace_type, 'published',
        $10, $10, 'USD',
        $11, $12, $13, $14,
        $15, ST_SetSRID(ST_MakePoint($16, $17), 4326)::geography, 'green', now(), now() + interval '90 days',
        $18, 'fresh', 95, left($5, 240)
      )
      returning id
    `, [
      body.companyId,
      location.rows[0].id,
      area.id,
      body.title,
      body.description,
      body.requirements,
      body.benefits,
      employmentType,
      body.workplaceType,
      body.salary,
      body.firstJob,
      body.zeroExperience,
      body.minYearsExperience,
      body.psychometricRequired,
      Math.round(body.maxDistanceKm * 1000),
      body.lng,
      body.lat,
      company.rows[0].created_by
    ]);

    const media = [
      { type: 'image', title: `${body.title} imagen principal`, url: body.imageUrl || 'https://images.unsplash.com/photo-1497366754035-f200968a6e72', duration: null, order: 1 },
      { type: 'video', title: 'Equipo saludando (15s)', url: body.videoUrl || 'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4', duration: 15, order: 2 }
    ];
    for (const item of media) {
      await client.query(`
        insert into jobhunter.job_media(job_id, media_type, title, url, duration_seconds, sort_order)
        values ($1, $2::jobhunter.media_type, $3, $4, $5, $6)
      `, [job.rows[0].id, item.type, item.title, item.url, item.duration, item.order]);
    }

    for (const skillName of body.skills) {
      const skill = await client.query(`
        insert into jobhunter.skills(name, area_id)
        values ($1, $2)
        on conflict(name) do update set area_id = coalesce(jobhunter.skills.area_id, excluded.area_id)
        returning id
      `, [skillName, area.id]);
      await client.query(`
        insert into jobhunter.job_skills(job_id, skill_id, required, weight)
        values ($1, $2, true, 1)
        on conflict(job_id, skill_id) do nothing
      `, [job.rows[0].id, skill.rows[0].id]);
    }

    return job.rows[0].id;
  });

  const detail = await query('select jobhunter.frontend_get_job_detail($1) as detail', [jobId]);
  res.status(201).json({
    ok: true,
    salaryInsight: insight,
    job: mapJobDetail(detail.rows[0].detail)
  });
}));

app.get('/api/recruiter/dashboard', asyncHandler(async (req, res) => {
  const companyId = req.query.companyId && isUuid(req.query.companyId) ? req.query.companyId : null;
  const limit = Math.min(Math.max(Math.round(toNumber(req.query.limit, 160)), 10), 300);
  const companies = await query(`
    select id, trade_name as "tradeName", logo_url as "logoUrl"
    from jobhunter.companies
    where status in ('active'::jobhunter.company_status, 'verified'::jobhunter.company_status)
    order by created_at desc
  `);
  const selectedCompanyId = companyId || companies.rows[0]?.id || null;

  const jobs = selectedCompanyId
    ? await query(`
      select v.*, j.application_count, j.view_count
      from jobhunter.v_frontend_job_cards v
      join jobhunter.jobs j on j.id = v.job_id
      where v.company_id = $1
      order by v.published_at desc
      limit $2
    `, [selectedCompanyId, limit])
    : { rows: [] };

  const applications = selectedCompanyId
    ? await query(`
      select
        ap.id as application_id,
        ap.status,
        ap.match_score,
        ap.compatibility_label,
        ap.recruiter_seen_at,
        ap.applied_at,
        ap.updated_at,
        j.id as job_id,
        j.title as job_title,
        u.full_name as candidate_name,
        u.email as candidate_email,
        u.phone as candidate_phone,
        u.avatar_url,
        cp.id as candidate_id,
        cp.headline,
        cp.profile_completion,
        cp.talent_avatar,
        cp.talent_profile,
        cp.psychometric_completed,
        cp.psychometric_score,
        st_x(cp.current_location::geometry) as lng,
        st_y(cp.current_location::geometry) as lat,
        coalesce(json_agg(distinct jsonb_build_object(
          'title', c.title,
          'status', cc.status,
          'progressPercent', cc.progress_percent
        )) filter (where cc.id is not null), '[]'::json) as courses,
        coalesce(json_agg(distinct jsonb_build_object(
          'id', i.id,
          'status', i.status,
          'scheduledAt', i.scheduled_at,
          'durationMinutes', i.duration_minutes,
          'locationText', i.location_text,
          'meetingUrl', i.meeting_url
        )) filter (where i.id is not null), '[]'::json) as interviews
      from jobhunter.applications ap
      join jobhunter.jobs j on j.id = ap.job_id
      join jobhunter.candidate_profiles cp on cp.id = ap.candidate_id
      join jobhunter.users u on u.id = cp.user_id
      left join jobhunter.candidate_courses cc on cc.application_id = ap.id
      left join jobhunter.courses c on c.id = cc.course_id
      left join jobhunter.interviews i on i.application_id = ap.id
      where j.company_id = $1
      group by ap.id, j.id, u.id, cp.id
      order by ap.match_score desc nulls last, ap.updated_at desc
      limit $2
    `, [selectedCompanyId, limit])
    : { rows: [] };

  const talentRadar = selectedCompanyId
    ? await query(`
      with origin as (
        select location
        from jobhunter.company_locations
        where company_id = $1 and active
        order by is_main desc, created_at desc
        limit 1
      )
      select
        cp.id as candidate_id,
        u.full_name as candidate_name,
        u.email as candidate_email,
        cp.headline,
        cp.talent_avatar,
        cp.psychometric_score,
        cp.psychometric_completed,
        cp.profile_completion,
        round(ST_Distance(cp.current_location, origin.location)::numeric, 2) as distance_meters,
        st_x(cp.current_location::geometry) as lng,
        st_y(cp.current_location::geometry) as lat
      from jobhunter.candidate_profiles cp
      join jobhunter.users u on u.id = cp.user_id
      cross join origin
      where cp.public_profile = true
      order by cp.psychometric_score desc nulls last, distance_meters asc
      limit 20
    `, [selectedCompanyId])
    : { rows: [] };

  res.json({
    companies: companies.rows,
    selectedCompanyId,
    jobs: jobs.rows.map((row) => ({ ...mapJobCard(row), applicationCount: row.application_count, viewCount: row.view_count })),
    applications: applications.rows.map((row) => ({
      application: mapApplication(row),
      job: { id: row.job_id, title: row.job_title },
      candidate: {
        id: row.candidate_id,
        name: row.candidate_name,
        email: row.candidate_email,
        phone: row.candidate_phone,
        avatarUrl: row.avatar_url,
        headline: row.headline,
        profileCompletion: row.profile_completion,
        talentAvatar: row.talent_avatar,
        talentProfile: row.talent_profile,
        psychometricCompleted: row.psychometric_completed,
        psychometricScore: row.psychometric_score === null ? null : Number(row.psychometric_score),
        lat: row.lat === null ? null : Number(row.lat),
        lng: row.lng === null ? null : Number(row.lng),
        courses: row.courses
      },
      interviews: row.interviews
    })),
    talentRadar: talentRadar.rows.map((row) => ({
      id: row.candidate_id,
      name: row.candidate_name,
      email: row.candidate_email,
      headline: row.headline,
      talentAvatar: row.talent_avatar,
      psychometricScore: row.psychometric_score === null ? null : Number(row.psychometric_score),
      psychometricCompleted: row.psychometric_completed,
      profileCompletion: row.profile_completion,
      distanceMeters: row.distance_meters === null ? null : Number(row.distance_meters),
      lat: row.lat === null ? null : Number(row.lat),
      lng: row.lng === null ? null : Number(row.lng)
    }))
  });
}));

app.post('/api/recruiter/applications/:id/view', asyncHandler(async (req, res) => {
  const applicationId = parseSchema(uuidSchema, req.params.id);
  const application = await getApplicationById(applicationId);
  if (!application) throw badRequest('Aplicación no encontrada');

  await withTransaction(async (client) => {
    await client.query(`
      update jobhunter.applications
      set status = case
            when status in ('hired'::jobhunter.application_status, 'rejected'::jobhunter.application_status) then status
            else 'viewed'::jobhunter.application_status
          end,
          recruiter_seen_at = coalesce(recruiter_seen_at, now()),
          updated_at = now()
      where id = $1
    `, [applicationId]);

    if (application.recruiter_user_id) {
      await client.query(`
        insert into jobhunter.recruiter_profile_views(company_id, recruiter_user_id, candidate_id, application_id)
        values ($1, $2, $3, $4)
      `, [application.company_id, application.recruiter_user_id, application.candidate_id, applicationId]);
    }

    await client.query(`
      insert into jobhunter.notifications(user_id, type, title, body, data)
      values ($1, 'application', 'Tu perfil fue visto', $2, $3::jsonb)
    `, [
      application.candidate_user_id,
      `${application.company_name} revisó tu perfil para ${application.job_title}.`,
      JSON.stringify({ application_id: applicationId, job_id: application.job_id })
    ]);
  });

  const updated = await getApplicationById(applicationId);
  res.json({ ok: true, application: mapApplication(updated) });
}));

app.post('/api/recruiter/applications/:id/schedule', asyncHandler(async (req, res) => {
  const applicationId = parseSchema(uuidSchema, req.params.id);
  const scheduledAt = req.body?.scheduledAt ? new Date(req.body.scheduledAt) : new Date(Date.now() + 24 * 60 * 60 * 1000);
  if (Number.isNaN(scheduledAt.getTime())) throw badRequest('scheduledAt inválido');

  const result = await query(`
    select jobhunter.frontend_schedule_interview($1, $2, $3, $4, $5) as payload
  `, [
    applicationId,
    scheduledAt.toISOString(),
    toNumber(req.body?.durationMinutes, 30),
    req.body?.locationText || 'Oficina principal',
    req.body?.meetingUrl || null
  ]);
  res.json(result.rows[0].payload);
}));

app.post('/api/recruiter/applications/:id/interview/complete', asyncHandler(async (req, res) => {
  const applicationId = parseSchema(uuidSchema, req.params.id);
  const body = parseSchema(interviewCompleteSchema, req.body || {});
  const application = await getApplicationById(applicationId);
  if (!application) throw badRequest('Aplicación no encontrada');

  await withTransaction(async (client) => {
    const interview = await client.query(`
      select id
      from jobhunter.interviews
      where application_id = $1
      order by scheduled_at desc
      limit 1
    `, [applicationId]);

    if (interview.rowCount === 0) {
      await client.query(`
        insert into jobhunter.interviews(application_id, scheduled_by, scheduled_at, duration_minutes, status, location_text, notes, frontend_source)
        values ($1, $2, now(), 30, 'completed', 'Entrevista directa', $3, 'frontend')
      `, [applicationId, application.recruiter_user_id, body.note]);
    } else {
      await client.query(`
        update jobhunter.interviews
        set status = 'completed',
            notes = coalesce(nullif($2, ''), notes),
            updated_at = now()
        where id = $1
      `, [interview.rows[0].id, body.note]);
    }

    await client.query(`
      update jobhunter.applications
      set status = case
            when status in ('hired'::jobhunter.application_status, 'rejected'::jobhunter.application_status) then status
            else $2::jobhunter.application_status
          end,
          employer_note = $3,
          updated_at = now()
      where id = $1
    `, [applicationId, body.offer ? 'offered' : 'interview', body.note]);

    await client.query(`
      insert into jobhunter.notifications(user_id, type, title, body, data)
      values ($1, 'application', 'Entrevista completada', $2, $3::jsonb)
    `, [
      application.candidate_user_id,
      body.offer
        ? `${application.company_name} completó tu entrevista y te movió a oferta.`
        : `${application.company_name} completó tu entrevista.`,
      JSON.stringify({ application_id: applicationId, job_id: application.job_id })
    ]);
  });

  const updated = await getApplicationById(applicationId);
  res.json({
    ok: true,
    application: mapApplication(updated),
    message: body.offer ? 'Entrevista completada. Candidato movido a oferta.' : 'Entrevista completada.'
  });
}));

app.post('/api/recruiter/applications/:id/hire', asyncHandler(async (req, res) => {
  const applicationId = parseSchema(uuidSchema, req.params.id);
  const application = await getApplicationById(applicationId);
  if (!application) throw badRequest('Aplicación no encontrada');

  await withTransaction(async (client) => {
    await client.query('select jobhunter.mark_candidate_hired($1)', [applicationId]);
    await client.query(`
      insert into jobhunter.notifications(user_id, type, title, body, data)
      values ($1, 'match', '¡Felicitaciones, contratado!', $2, $3::jsonb)
    `, [
      application.candidate_user_id,
      `${application.company_name} marcó tu postulación como contratada.`,
      JSON.stringify({ application_id: applicationId, job_id: application.job_id })
    ]);
  });

  res.json({
    ok: true,
    message: 'Candidato contratado. La vacante salió del mapa público.'
  });
}));

app.post('/api/recruiter/applications/:id/reject', asyncHandler(async (req, res) => {
  const applicationId = parseSchema(uuidSchema, req.params.id);
  const application = await getApplicationById(applicationId);
  if (!application) throw badRequest('Aplicación no encontrada');

  await withTransaction(async (client) => {
    await client.query(`
      update jobhunter.applications
      set status = 'rejected', employer_note = $2, updated_at = now()
      where id = $1
    `, [applicationId, req.body?.note || 'No avanza en esta etapa.']);
    await client.query(`
      insert into jobhunter.notifications(user_id, type, title, body, data)
      values ($1, 'application', 'Actualización de postulación', $2, $3::jsonb)
    `, [
      application.candidate_user_id,
      `${application.company_name} actualizó el estado de tu postulación.`,
      JSON.stringify({ application_id: applicationId, job_id: application.job_id })
    ]);
  });

  const updated = await getApplicationById(applicationId);
  res.json({ ok: true, application: mapApplication(updated) });
}));

app.post('/api/recruiter/jobs/:id/close', asyncHandler(async (req, res) => {
  const jobId = parseSchema(uuidSchema, req.params.id);
  await query(`
    update jobhunter.jobs
    set status = 'closed', pin_color = 'blue', filled_at = coalesce(filled_at, now()), updated_at = now()
    where id = $1
  `, [jobId]);
  res.json({ ok: true, message: 'Oferta cerrada y retirada del mapa público.' });
}));

app.post('/api/notifications/:id/read', asyncHandler(async (req, res) => {
  const id = parseSchema(uuidSchema, req.params.id);
  await query('update jobhunter.notifications set read_at = now() where id = $1', [id]);
  res.json({ ok: true });
}));

app.use(express.static(frontDir));

app.get(/^\/(?!api\/).*/, (_req, res) => {
  res.sendFile(path.join(frontDir, 'index.html'));
});

app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  const payload = {
    ok: false,
    message: err.message || 'Error interno'
  };
  if (err.details) payload.details = err.details;
  if (process.env.NODE_ENV !== 'production' && status >= 500) payload.stack = err.stack;
  res.status(status).json(payload);
});

export { app, pool };
