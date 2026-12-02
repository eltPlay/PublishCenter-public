import { PGlite, type Transaction } from '@electric-sql/pglite';
import type { HubDatabase, QueryResult, SqlValue } from '../src/database.js';

export class PGliteDatabase implements HubDatabase {
  constructor(readonly client: PGlite | Transaction) {}

  async query<T>(text: string, params: SqlValue[] = []): Promise<QueryResult<T>> {
    const result = await this.client.query<T>(text, params);
    return { rows: result.rows, rowCount: result.rows.length > 0 ? result.rows.length : (result.affectedRows ?? 0) };
  }

  async execute(text: string): Promise<void> {
    await this.client.exec(text);
  }

  async transaction<T>(work: (database: HubDatabase) => Promise<T>): Promise<T> {
    if (!(this.client instanceof PGlite)) throw new Error('不支持嵌套事务');
    return this.client.transaction(async (transaction) => work(new PGliteDatabase(transaction)));
  }

  async close(): Promise<void> {
    if (!(this.client instanceof PGlite)) throw new Error('事务连接由外层事务管理');
    await this.client.close();
  }
}
