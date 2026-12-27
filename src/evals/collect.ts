import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { CORPUS, exportSource, journalPath, loadSources } from "./corpus.ts";
import { pool } from "./pool.ts";

const run = promisify(execFile);
const docker = async (...args: string[]) =>
  (await run("docker", args, { maxBuffer: 64 * 1024 * 1024 })).stdout;

/**
 * Собирает журналы настоящего приложения в отдельных контейнерах. Готовый журнал не
 * перезаписывается: на его event_id ссылаются случаи и разметка.
 */
const { sources, journals } = loadSources();
await mkdir(`${CORPUS}/journals`, { recursive: true });
await pool(Object.entries(journals), 3, async ([name, { source, runId, rounds, release }]) => {
  if (existsSync(journalPath(name))) {
    console.log(`${name}: журнал уже есть`);
    return;
  }
  const { sha } = sources[source]!;
  const temporary = await mkdtemp(join(tmpdir(), "incident-corpus-"));
  const image = `incident-corpus:${name}`;
  await exportSource(sha, join(temporary, "app"));
  await docker("build", "--quiet", "--tag", image, join(temporary, "app"));
  const variables = [`RELEASE=${release ?? sha}`, `RUN_ID=${runId}`];
  const environment = variables.flatMap((item) => ["--env", item]);
  const id = (await docker("run", "--detach", ...environment, image)).trim();
  try {
    const ready = `for i in $(seq 100); do wget -q -O /dev/null http://127.0.0.1:8080/health && exit 0; sleep 0.1; done; exit 1`;
    await docker("exec", id, "sh", "-c", ready);
    const load = ["--env", `TRAFFIC_RUN_ID=${runId}`, "--env", `ROUNDS=${rounds}`];
    await docker("exec", ...load, id, "node", "scripts/traffic.ts");
    for (const kind of ["events", "requests"] as const) {
      const path = `var/${kind}.jsonl`;
      const text = await docker("exec", id, "sh", "-c", `[ ! -f ${path} ] || cat ${path}`);
      await writeFile(journalPath(name, kind), text);
    }
    console.log(`${name}: собран на ${sha.slice(0, 12)}`);
  } finally {
    // Команда ждёт удаления контейнера, иначе образ ещё занят.
    await docker("rm", "--force", "--volumes", id);
    await docker("image", "rm", image);
    await rm(temporary, { recursive: true, force: true });
  }
});
