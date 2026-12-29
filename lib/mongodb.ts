import { MongoClient, Db } from "mongodb";
import { logPerf } from "@/lib/perf";

const uri = process.env.db_url || process.env.MONGODB_URI || "";

if (!uri) {
  console.warn("[MongoDB] Warning: db_url / MONGODB_URI is not set in environment.");
}

let client: MongoClient | null = null;

declare global {
  // eslint-disable-next-line no-var
  var _mongoClientPromise: Promise<MongoClient> | undefined;
}

export async function getMongoClient(): Promise<MongoClient> {
  if (!uri) {
    throw new Error("MONGODB_URI or db_url environment variable is missing in environment variables.");
  }

  if (!global._mongoClientPromise) {
    const connectStartedAt = performance.now();
    client = new MongoClient(uri, {
      monitorCommands: true,
      maxPoolSize: 10,
      minPoolSize: 0,
      maxIdleTimeMS: 60_000,
      serverSelectionTimeoutMS: 5_000,
      connectTimeoutMS: 10_000,
    });
    client.on("commandSucceeded", (event) => {
      if (event.duration < 200 && process.env.MONGODB_VERBOSE_METRICS !== "true") return;
      logPerf("mongodb_command_ms", event.duration, true, {
        command: event.commandName,
        database: event.databaseName,
      });
    });
    client.on("commandFailed", (event) => {
      logPerf("mongodb_command_ms", event.duration, false, {
        command: event.commandName,
        database: event.databaseName,
      });
    });
    global._mongoClientPromise = client
      .connect()
      .then((connected) => {
        logPerf("mongodb_connect_ms", performance.now() - connectStartedAt, true);
        return connected;
      })
      .catch((err) => {
        logPerf("mongodb_connect_ms", performance.now() - connectStartedAt, false);
        global._mongoClientPromise = undefined;
        throw err;
      });
  }
  return global._mongoClientPromise;
}

export async function getDb(): Promise<Db> {
  const c = await getMongoClient();
  return c.db("national_id");
}
