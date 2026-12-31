/**
 * D1 schema 自动初始化。
 *
 * 绑定 D1 只会提供数据库连接，不会自动建表。空库首次访问时执行与
 * database/init.sql 一致的建表语句，保证索引、设置和默认管理员初始化可用。
 */

// 与 database/init.sql 保持一致；每条语句单独执行，兼容 D1 prepare() 单语句限制。
export const D1_SCHEMA_STATEMENTS = [
    `CREATE TABLE IF NOT EXISTS files (
        id TEXT PRIMARY KEY,
        value TEXT,
        metadata TEXT NOT NULL,
        file_name TEXT,
        file_type TEXT,
        file_size TEXT,
        upload_ip TEXT,
        upload_address TEXT,
        list_type TEXT,
        timestamp INTEGER,
        label TEXT,
        directory TEXT,
        channel TEXT,
        channel_name TEXT,
        tg_file_id TEXT,
        tg_chat_id TEXT,
        tg_bot_token TEXT,
        is_chunked BOOLEAN DEFAULT FALSE,
        tags TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        category TEXT,
        description TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS index_operations (
        id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        timestamp INTEGER NOT NULL,
        data TEXT NOT NULL,
        processed BOOLEAN DEFAULT FALSE,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS index_metadata (
        key TEXT PRIMARY KEY,
        last_updated INTEGER,
        total_count INTEGER DEFAULT 0,
        last_operation_id TEXT,
        chunk_count INTEGER DEFAULT 0,
        chunk_size INTEGER DEFAULT 0,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    `CREATE TABLE IF NOT EXISTS other_data (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        type TEXT,
        description TEXT,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`,
    'CREATE INDEX IF NOT EXISTS idx_files_timestamp ON files(timestamp DESC)',
    'CREATE INDEX IF NOT EXISTS idx_files_directory ON files(directory)',
    'CREATE INDEX IF NOT EXISTS idx_files_channel ON files(channel)',
    'CREATE INDEX IF NOT EXISTS idx_files_file_type ON files(file_type)',
    'CREATE INDEX IF NOT EXISTS idx_files_upload_ip ON files(upload_ip)',
    'CREATE INDEX IF NOT EXISTS idx_files_created_at ON files(created_at DESC)',
    'CREATE INDEX IF NOT EXISTS idx_files_tags ON files(tags)',
    "CREATE INDEX IF NOT EXISTS idx_files_expires ON files(json_extract(metadata, '$.ExpiresAt')) WHERE json_extract(metadata, '$.ExpiresAt') IS NOT NULL",
    'CREATE INDEX IF NOT EXISTS idx_settings_category ON settings(category)',
    'CREATE INDEX IF NOT EXISTS idx_index_operations_timestamp ON index_operations(timestamp)',
    'CREATE INDEX IF NOT EXISTS idx_index_operations_processed ON index_operations(processed)',
    'CREATE INDEX IF NOT EXISTS idx_index_operations_type ON index_operations(type)',
    'CREATE INDEX IF NOT EXISTS idx_other_data_type ON other_data(type)',
    `CREATE TRIGGER IF NOT EXISTS update_files_updated_at
        AFTER UPDATE ON files
        BEGIN
            UPDATE files SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id;
        END`,
    `CREATE TRIGGER IF NOT EXISTS update_settings_updated_at
        AFTER UPDATE ON settings
        BEGIN
            UPDATE settings SET updated_at = CURRENT_TIMESTAMP WHERE key = NEW.key;
        END`,
    `CREATE TRIGGER IF NOT EXISTS update_index_metadata_updated_at
        AFTER UPDATE ON index_metadata
        BEGIN
            UPDATE index_metadata SET updated_at = CURRENT_TIMESTAMP WHERE key = NEW.key;
        END`,
    `CREATE TRIGGER IF NOT EXISTS update_other_data_updated_at
        AFTER UPDATE ON other_data
        BEGIN
            UPDATE other_data SET updated_at = CURRENT_TIMESTAMP WHERE key = NEW.key;
        END`,
];

const REQUIRED_TABLES = ['files', 'settings', 'index_operations', 'index_metadata', 'other_data'];

let schemaVerified = false;
let lastFailureAt = 0;
const SCHEMA_RETRY_MS = 60 * 1000;

/**
 * 确保 D1 数据库存在所需表结构。幂等，可在每次请求前调用。
 * @param {Object} env
 * @returns {Promise<boolean>} 是否已就绪
 */
export async function ensureD1Schema(env) {
    const d1 = env && env.img_d1;
    if (!d1 || typeof d1.prepare !== 'function') return false;
    if (schemaVerified) return true;
    if (Date.now() - lastFailureAt < SCHEMA_RETRY_MS) return false;

    try {
        const result = await d1.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('files', 'settings', 'index_operations', 'index_metadata', 'other_data')"
        ).all();
        const existing = new Set((result && result.results ? result.results : []).map(row => row.name));
        const complete = REQUIRED_TABLES.every(name => existing.has(name));

        if (!complete) {
            for (const statement of D1_SCHEMA_STATEMENTS) {
                await d1.prepare(statement).run();
            }
            console.log('D1 schema initialized');
        } else {
            // 兼容旧库：补 v2.2.1 的 tags 列和 v2.7.9 的到期索引。
            const columns = await d1.prepare('PRAGMA table_info(files)').all();
            const hasTags = (columns && columns.results ? columns.results : []).some(column => column.name === 'tags');
            if (!hasTags) {
                await d1.prepare('ALTER TABLE files ADD COLUMN tags TEXT').run();
            }
            await d1.prepare(
                "CREATE INDEX IF NOT EXISTS idx_files_expires ON files(json_extract(metadata, '$.ExpiresAt')) WHERE json_extract(metadata, '$.ExpiresAt') IS NOT NULL"
            ).run();
        }

        schemaVerified = true;
        return true;
    } catch (error) {
        lastFailureAt = Date.now();
        console.error('Failed to ensure D1 schema:', error);
        return false;
    }
}
