import { pool, query, withTransaction } from '../db.js';

const challengeQuestions = [
  {
    order: 1,
    question: 'Cuando tienes un problema nuevo, ¿qué haces primero?',
    options: [
      ['Divido el problema en partes y busco patrones', 'arquitecto_soluciones', 10, 1],
      ['Pregunto y organizo al equipo', 'lider_colaborativo', 8, 2],
      ['Pruebo rápido una solución y mido resultado', 'constructor_valor', 9, 3]
    ]
  },
  {
    order: 2,
    question: 'En un equipo, ¿qué rol tomas naturalmente?',
    options: [
      ['Me enfoco en construir la solución', 'constructor_valor', 9, 1],
      ['Conecto ideas y reparto tareas', 'lider_colaborativo', 9, 2],
      ['Diseño una estructura clara antes de avanzar', 'arquitecto_soluciones', 10, 3]
    ]
  },
  {
    order: 3,
    question: 'Si algo falla, ¿cómo reaccionas?',
    options: [
      ['Analizo la causa y documento el aprendizaje', 'arquitecto_soluciones', 10, 1],
      ['Pido feedback y vuelvo a coordinar al equipo', 'lider_colaborativo', 8, 2],
      ['Cambio el enfoque y vuelvo a probar', 'constructor_valor', 9, 3]
    ]
  }
];

async function functionExists(name) {
  const result = await query(`
    select exists (
      select 1
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'jobhunter' and p.proname = $1
    ) as exists
  `, [name]);
  return result.rows[0].exists;
}

async function ensureChallenge() {
  await withTransaction(async (client) => {
    const test = await client.query(`
      insert into jobhunter.psychometric_tests(name, description, active)
      values ('Reto de Talento Job Hunter', 'Test psicotécnico interactivo para clasificar talento.', true)
      on conflict(name) do update set active = true
      returning id
    `);
    const testId = test.rows[0].id;

    for (const item of challengeQuestions) {
      let question = await client.query(`
        select id from jobhunter.psychometric_questions
        where test_id = $1 and sort_order = $2
        limit 1
      `, [testId, item.order]);

      if (question.rowCount === 0) {
        question = await client.query(`
          insert into jobhunter.psychometric_questions(test_id, question, sort_order, metadata)
          values ($1, $2, $3, '{}'::jsonb)
          returning id
        `, [testId, item.question, item.order]);
      } else {
        await client.query(`
          update jobhunter.psychometric_questions
          set question = $2
          where id = $1
        `, [question.rows[0].id, item.question]);
      }

      const questionId = question.rows[0].id;
      for (const [text, trait, score, order] of item.options) {
        await client.query(`
          insert into jobhunter.psychometric_options(question_id, option_text, trait_key, score, sort_order)
          select $1, $2, $3, $4, $5
          where not exists (
            select 1
            from jobhunter.psychometric_options
            where question_id = $1 and option_text = $2
          )
        `, [questionId, text, trait, score, order]);
      }
    }
  });
}

async function ensureShowcaseMedia() {
  await query(`
    insert into jobhunter.job_media(job_id, media_type, title, url, duration_seconds, sort_order)
    select
      j.id,
      'video'::jobhunter.media_type,
      'Equipo saludando (15s)',
      'https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4',
      15,
      2
    from jobhunter.jobs j
    where j.status = 'published'::jobhunter.job_status
      and not exists (
        select 1
        from jobhunter.job_media jm
        where jm.job_id = j.id and jm.media_type = 'video'::jobhunter.media_type and jm.active
      )
  `);

  await query(`
    insert into jobhunter.company_media(company_id, media_type, title, url, sort_order)
    select
      c.id,
      'image'::jobhunter.media_type,
      c.trade_name || ' oficina demo',
      coalesce(c.logo_url, 'https://images.unsplash.com/photo-1497366754035-f200968a6e72'),
      1
    from jobhunter.companies c
    where not exists (
      select 1
      from jobhunter.company_media cm
      where cm.company_id = c.id and cm.media_type = 'image'::jobhunter.media_type and cm.active
    )
  `);
}

async function ensureLiveChatSchema() {
  await query(`
    create table if not exists jobhunter.chat_threads (
      id uuid primary key default gen_random_uuid(),
      application_id uuid not null unique references jobhunter.applications(id) on delete cascade,
      candidate_user_id uuid not null references jobhunter.users(id),
      recruiter_user_id uuid references jobhunter.users(id),
      company_id uuid not null references jobhunter.companies(id),
      job_id uuid not null references jobhunter.jobs(id),
      created_at timestamptz not null default now(),
      updated_at timestamptz not null default now()
    )
  `);

  await query(`
    create table if not exists jobhunter.chat_messages (
      id uuid primary key default gen_random_uuid(),
      thread_id uuid not null references jobhunter.chat_threads(id) on delete cascade,
      sender_user_id uuid references jobhunter.users(id),
      sender_role text not null check (sender_role in ('candidate', 'recruiter', 'system')),
      body text not null check (length(trim(body)) between 1 and 2000),
      read_at timestamptz,
      metadata jsonb not null default '{}'::jsonb,
      created_at timestamptz not null default now()
    )
  `);

  await query('create index if not exists idx_chat_messages_thread_created on jobhunter.chat_messages(thread_id, created_at)');
  await query('create index if not exists idx_chat_threads_recruiter on jobhunter.chat_threads(recruiter_user_id, updated_at desc)');
  await query('create index if not exists idx_chat_threads_candidate on jobhunter.chat_threads(candidate_user_id, updated_at desc)');
}

async function main() {
  if (await functionExists('seed_frontend_demo_data')) {
    const seed = await query('select jobhunter.seed_frontend_demo_data() as result');
    console.log(seed.rows[0].result);
  }

  await ensureChallenge();
  await ensureShowcaseMedia();
  await ensureLiveChatSchema();

  const checks = await query('select * from jobhunter.get_jobhunter_frontend_health_check()');
  console.table(checks.rows);
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
