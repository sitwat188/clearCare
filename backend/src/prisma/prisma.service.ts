import { Injectable, Logger, OnModuleInit, OnModuleDestroy } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';

// Queries go through node-postgres (pg) instead of Prisma's built-in engine
// networking. Node falls back to IPv4 when IPv6 is unreachable, which
// Prisma's engine does not do.
@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit, OnModuleDestroy {
  private readonly pool: Pool;

  constructor() {
    // Neon closes idle connections (pooler timeouts, compute auto-suspend). Keep pooled connections short-lived
    // so a dead one is never handed to a query ("Connection terminated unexpectedly").
    const pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      idleTimeoutMillis: 10_000, // drop idle connections before the server does
      maxLifetimeSeconds: 300, // recycle every connection after 5 minutes
      connectionTimeoutMillis: 15_000, // allow time for a suspended Neon compute to wake
      keepAlive: true,
    });
    // An idle connection closed by the server emits 'error' on the pool; without a listener Node crashes the process.
    pool.on('error', (err) => {
      new Logger(PrismaService.name).warn(`Idle database connection closed: ${err.message}`);
    });
    super({ adapter: new PrismaPg(pool) });
    this.pool = pool;
  }

  async onModuleInit() {
    await this.$connect();
  }

  async onModuleDestroy() {
    await this.$disconnect();
    await this.pool.end();
  }
}
