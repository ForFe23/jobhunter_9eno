import { pool, query } from '../db.js';

async function main() {
  const now = await query('select now() as now, current_database() as database, current_user as user');
  const tables = await query(`
    select table_schema, table_name
    from information_schema.tables
    where table_schema not in ('pg_catalog', 'information_schema')
    order by table_schema, table_name
  `);
  const columns = await query(`
    select table_schema, table_name, column_name, data_type, is_nullable
    from information_schema.columns
    where table_schema not in ('pg_catalog', 'information_schema')
    order by table_schema, table_name, ordinal_position
  `);

  console.log(JSON.stringify({
    connection: now.rows[0],
    tables: tables.rows,
    columns: columns.rows
  }, null, 2));
}

main()
  .catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
