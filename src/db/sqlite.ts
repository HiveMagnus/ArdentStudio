// The storage boundary shared by the suite products: @photostructure/sqlite bundles patched SQLite
// independently of the host Node version, and HiveCommon enforces the suite's minimum version.
import { SqliteDatabase, type SqliteDatabaseOptions } from '@hivemagnus/hive-common/sqlite';

export { assertPatchedSqliteVersion } from '@hivemagnus/hive-common/sqlite';

/**
 * Prepared statements kept per connection, the least recently used dropped first. Preparing a statement
 * costs several times more than running a typical query, and the repositories prepare on every call.
 */
const STATEMENT_CACHE_SIZE = 500;

/** Application storage boundary. Keep transaction ownership on the same connection. */
class Database extends SqliteDatabase {
  constructor(path: string, options: Omit<SqliteDatabaseOptions, 'statementCacheSize' | 'blobsAsBuffers'> = {}) {
    super(path, { ...options, statementCacheSize: STATEMENT_CACHE_SIZE });
  }
}

export default Database;
