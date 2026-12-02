export function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (url) {
    try {
      const database = new URL(url);
      if (['postgres:', 'postgresql:'].includes(database.protocol) && database.pathname.endsWith('_test')) {
        return url;
      }
    } catch {
      // Report the required format without printing the connection string.
    }
  }
  throw new Error('Set TEST_DATABASE_URL to a disposable Postgres database whose name ends in _test.');
}
