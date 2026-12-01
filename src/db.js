export function databaseConfig(env = process.env) {
  return {
    host: env.POSTGRES_HOST || '127.0.0.1',
    port: Number(env.POSTGRES_PORT || 5432),
    database: env.POSTGRES_DB || 'agent',
    user: env.POSTGRES_USER || 'agent',
    password: env.POSTGRES_PASSWORD,
    connectionTimeoutMillis: 5000,
  };
}
