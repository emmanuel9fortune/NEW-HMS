type Queryable = {
  query: (sql: string) => Promise<{ rows: Array<{ name: string; port: string }> }>;
};

/** Confirm an importer is connected to the database and port from DATABASE_URL. */
export async function assertMigrationTarget(client: Queryable): Promise<{ name: string; port: string }> {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL is required');

  let expectedDatabase = '';
  let expectedPort = '';
  try {
    const connection = new URL(connectionString);
    expectedDatabase = decodeURIComponent(connection.pathname.replace(/^\//, ''));
    expectedPort = connection.port || '5432';
  } catch {
    throw new Error('DATABASE_URL must be a valid PostgreSQL connection URL');
  }
  if (!expectedDatabase || !/^\d+$/.test(expectedPort)) {
    throw new Error('DATABASE_URL must include a database name and valid port');
  }

  const actual = await client.query("SELECT current_database() AS name, current_setting('port') AS port");
  const target = actual.rows[0];
  if (target?.name !== expectedDatabase || target?.port !== expectedPort) {
    throw new Error(`Refusing to import into PostgreSQL target ${target?.name}:${target?.port}; DATABASE_URL expects ${expectedDatabase}:${expectedPort}`);
  }
  return target;
}
