import { localQueueTarget, summarizeRefreshQueue } from "./refresh-queue-inventory";

async function inspect() {
  const target = localQueueTarget(process.env.NODE_ENV, process.env.DATABASE_URL);
  if (!target || process.argv.length !== 2) throw new Error("Local test database required.");
  const { PrismaClient } = await import("@prisma/client");
  const db = new PrismaClient({ datasourceUrl: target.datasourceUrl, log: [] });
  try {
    return await db.$transaction(async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      // A filtered view could appear empty while work is still pending.
      const [connection] = await tx.$queryRaw<{ local: boolean }[]>`
        SELECT current_database() = ${target.database} AND current_schema() = 'public'
          AND host(inet_server_addr()) IN ('127.0.0.1', '::1')
          AND NOT row_security_active('public."LzyumiRefreshQueue"'::regclass) AS local`;
      if (!connection?.local) throw new Error("Unexpected connection.");
      const groups = await tx.lzyumiRefreshQueue.groupBy({
        by: ["status"], _count: { _all: true },
      });
      return summarizeRefreshQueue(groups);
    });
  } finally {
    await db.$disconnect();
  }
}

inspect().then(report => {
  console.log(JSON.stringify(report));
  process.exitCode = report.state === "drained" ? 0 : 2;
}).catch(() => {
  console.error("Refresh queue preflight unavailable.");
  process.exitCode = 1;
});
