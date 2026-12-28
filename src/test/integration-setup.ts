/**
 * Runs before every integration test file. The application reads DATABASE_URL,
 * so point it at the dedicated test database and provide a signing secret.
 * The tests themselves refuse to run unless the URL looks like a test database.
 */
if (process.env.TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
}
if (!process.env.AUTH_SECRET) {
  process.env.AUTH_SECRET = 'integration-test-secret-0123456789';
}
