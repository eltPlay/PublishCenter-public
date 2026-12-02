import { Client, Pool, type PoolClient, type QueryResult as PgQueryResult } from 'pg';
import type { ClientConfig } from 'pg';

export type SqlValue = string | number | boolean | null | Date | string[] | Uint8Array;

export interface QueryResult<T> {
  rows: T[];
  rowCount: number;
}

export interface HubDatabase {
  query<T>(text: string, params?: SqlValue[]): Promise<QueryResult<T>>;
  execute(text: string): Promise<void>;
  transaction<T>(work: (database: HubDatabase) => Promise<T>): Promise<T>;
  notifyJobAvailable?(payload: string): Promise<void>;
  listenForJobNotifications?(callback: (payload: string) => void): Promise<void>;
  close(): Promise<void>;
}

export const WORKER_JOB_CHANNEL = 'publishcenter_worker_jobs';

function result<T>(queryResult: PgQueryResult): QueryResult<T> {
  return { rows: queryResult.rows as T[], rowCount: queryResult.rowCount ?? 0 };
}

class PgTransactionDatabase implements HubDatabase {
  constructor(private readonly client: PoolClient) {}

  async query<T>(text: string, params: SqlValue[] = []): Promise<QueryResult<T>> {
    return result<T>(await this.client.query(text, params));
  }

  async execute(text: string): Promise<void> {
    await this.client.query(text);
  }

  async transaction<T>(): Promise<T> {
    throw new Error('不支持嵌套事务');
  }

  async close(): Promise<void> {
    throw new Error('事务连接由外层事务管理');
  }
}

class PgJobNotificationListener {
  private client: Client | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(private readonly config: ClientConfig, private readonly callback: (payload: string) => void) {}

  async start() {
    await this.connect();
  }

  private async connect() {
    if (this.closed) return;
    const client = new Client(this.config);
    this.client = client;
    client.on('notification', (message) => {
      if (message.channel === WORKER_JOB_CHANNEL && !this.closed && this.client === client) {
        this.callback(message.payload ?? '{}');
      }
    });
    client.on('error', () => this.scheduleReconnect(client));
    client.on('end', () => this.scheduleReconnect(client));
    try {
      await client.connect();
      await client.query(`LISTEN ${WORKER_JOB_CHANNEL}`);
    } catch (error) {
      if (this.client === client) this.client = null;
      await client.end().catch(() => {});
      throw error;
    }
  }

  private scheduleReconnect(client?: Client) {
    if (this.closed || this.reconnectTimer || (client && this.client !== client)) return;
    if (client) {
      this.client = null;
      void client.end().catch(() => {});
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect().catch(() => this.scheduleReconnect());
    }, 1000);
  }

  async close() {
    this.closed = true;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const client = this.client;
    this.client = null;
    if (client) {
      client.removeAllListeners();
      await client.end().catch(() => {});
    }
  }
}

export class PgDatabase implements HubDatabase {
  private readonly pool: Pool;
  private readonly listenerConfig: ClientConfig;
  private jobListener: PgJobNotificationListener | null = null;

  constructor(connectionString: string) {
    const ssl = process.env.HUB_DATABASE_SSL === '1'
      ? { rejectUnauthorized: process.env.HUB_DATABASE_SSL_REJECT_UNAUTHORIZED !== '0' }
      : undefined;
    this.listenerConfig = {
      connectionString,
      application_name: 'publishcenter-hub-worker-listener',
      connectionTimeoutMillis: 5000,
      ssl,
    };
    this.pool = new Pool({
      ...this.listenerConfig,
      application_name: 'publishcenter-hub',
      max: 10,
      idleTimeoutMillis: 30000,
    });
  }

  async query<T>(text: string, params: SqlValue[] = []): Promise<QueryResult<T>> {
    return result<T>(await this.pool.query(text, params));
  }

  async execute(text: string): Promise<void> {
    await this.pool.query(text);
  }

  async transaction<T>(work: (database: HubDatabase) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const output = await work(new PgTransactionDatabase(client));
      await client.query('COMMIT');
      return output;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async notifyJobAvailable(payload: string) {
    await this.pool.query('SELECT pg_notify($1, $2)', [WORKER_JOB_CHANNEL, payload]);
  }

  async listenForJobNotifications(callback: (payload: string) => void) {
    if (this.jobListener) throw new Error('Worker job listener is already running');
    this.jobListener = new PgJobNotificationListener(this.listenerConfig, callback);
    await this.jobListener.start();
  }

  async close(): Promise<void> {
    if (this.jobListener) {
      await this.jobListener.close();
      this.jobListener = null;
    }
    await this.pool.end();
  }
}
