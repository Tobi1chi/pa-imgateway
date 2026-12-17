import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ChannelSink, InboundMessage } from "../../core/src/index.ts";
import { createFakeHarness, defineConformance, FakeAdapter, FakePlatform, type ConformanceHarness } from "../src/index.ts";

defineConformance("FakeAdapter + FakePlatform", createFakeHarness);

class SpoolingFake extends FakeAdapter {
  private db?: DatabaseSync;
  private timer?: ReturnType<typeof setInterval>;
  private pumping?: Promise<void>;

  async start(sink: ChannelSink) {
    const db = new DatabaseSync(join(this.platform.directory, "spool.sqlite"));
    this.db = db;
    db.exec("CREATE TABLE IF NOT EXISTS queued (id TEXT PRIMARY KEY, payload TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0)");
    const pump = () => {
      if (this.pumping) return;
      this.pumping = (async () => {
        const row = db.prepare("SELECT id,payload FROM queued WHERE done=0 ORDER BY rowid LIMIT 1").get() as
          { id: string; payload: string } | undefined;
        if (!row) return;
        try { await sink.message(JSON.parse(row.payload) as InboundMessage); }
        catch { return; }
        db.prepare("UPDATE queued SET done=1 WHERE id=?").run(row.id);
      })().finally(() => { this.pumping = undefined; });
    };
    await super.start({ ...sink, async message(m) {
      db.prepare("INSERT OR IGNORE INTO queued (id,payload) VALUES (?,?)").run(m.id, JSON.stringify(m));
    } });
    this.timer = setInterval(pump, 10);
  }

  async stop() {
    clearInterval(this.timer);
    await super.stop();
    await this.pumping;
    this.db?.close();
    this.db = undefined;
  }
}

defineConformance("FakeAdapter + SQLite spool", async ({ dataDir }): Promise<ConformanceHarness> => {
  const platform = new FakePlatform(dataDir);
  let adapter = new SpoolingFake(platform, { editNeedsPartial: true });
  return { adapter, platform, async restart() {
    await adapter.stop();
    adapter = new SpoolingFake(platform, { editNeedsPartial: true });
    return adapter;
  }, stop: () => adapter.stop() };
}, { ack: "durable-spool" });
