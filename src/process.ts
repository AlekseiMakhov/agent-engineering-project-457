import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { dirname, delimiter } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const OUTPUT_LIMIT = 64_000;
const TERMINATION_MS = 2_000;

export type CommandResult = {
  code: number | null;
  output: string;
  /** Процесс остановлен по времени или вместе с этапом. */
  stopped: boolean;
};
export type CommandOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal | undefined;
};

const groups = new Set<number>();
/** Рабочие каталоги, которые нужно удалить, даже если программу прервали. */
export const temporaryDirectories = new Set<string>();

function killGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    // Отрицательный pid адресует всю группу: vitest и серверы, запущенные тестами.
    process.kill(-pid, signal);
  } catch {
    // Группа уже завершилась.
  }
}

process.on("exit", () => {
  for (const pid of groups) killGroup(pid, "SIGKILL");
  for (const path of temporaryDirectories)
    rmSync(path, { recursive: true, force: true, maxRetries: 3 });
});

/** Прерывание программы проходит через `exit`, где завершаются дочерние процессы. */
export function exitOnSignals(): void {
  process.once("SIGINT", () => process.exit(130));
  process.once("SIGTERM", () => process.exit(143));
}

/** Окружение команд приложения. Ключи и личные настройки в него не попадают. */
export function applicationEnvironment(home: string): NodeJS.ProcessEnv {
  return {
    // Приложению нужен тот же Node 26, на котором работает агент.
    PATH: [dirname(process.execPath), process.env.PATH].join(delimiter),
    HOME: home,
    TMPDIR: home,
    LANG: "C.UTF-8",
    CI: "true",
    NO_COLOR: "1",
  };
}

export type RunningProcess = {
  /** Код завершения, null для сигнала и для команды, которая не запустилась. */
  exited: Promise<number | null>;
  running(): boolean;
  output(): string;
  /** Завершает процесс вместе с потомками. Безопасно вызывать после его выхода. */
  stop(): Promise<void>;
};

/** Запускает процесс в отдельной группе, чтобы завершать его вместе с потомками. */
export function startProcess(
  command: string,
  args: string[],
  { cwd, env, signal }: Omit<CommandOptions, "timeoutMs">,
): RunningProcess {
  const child = spawn(command, args, {
    cwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const { pid } = child;
  let output = "";
  let running = true;
  let killTimer: NodeJS.Timeout | undefined;
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8").on("data", (chunk: string) => {
      output = (output + chunk).slice(-OUTPUT_LIMIT);
    });
  }
  const terminate = () => {
    if (pid === undefined || !running || killTimer) return;
    killGroup(pid, "SIGTERM");
    killTimer = setTimeout(() => killGroup(pid, "SIGKILL"), TERMINATION_MS);
  };
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const exited = new Promise<number | null>((resolve) => {
    const finish = (code: number | null) => {
      running = false;
      signal?.removeEventListener("abort", terminate);
      clearTimeout(killTimer);
      if (pid !== undefined) {
        // Лидер группы вышел, оставшиеся потомки больше никому не нужны.
        killGroup(pid, "SIGKILL");
        groups.delete(pid);
      }
      resolve(code);
    };
    child.once("exit", finish);
    child.once("error", (error) => {
      output += error.message;
      if (pid === undefined) finish(null);
    });
  });
  if (pid !== undefined) groups.add(pid);
  if (signal?.aborted) terminate();
  else signal?.addEventListener("abort", terminate, { once: true });

  return {
    exited,
    running: () => running,
    output: () => output,
    async stop() {
      terminate();
      await exited;
      // Поток вывода закрывается после завершения потомков, остаток ждём недолго.
      if (pid !== undefined) await Promise.race([closed, sleep(1_000)]);
    },
  };
}

/** Выполняет команду до конца или до предела времени и не оставляет её потомков. */
export async function runCommand(
  command: string,
  args: string[],
  { timeoutMs = 120_000, signal, ...options }: CommandOptions,
): Promise<CommandResult> {
  const limit = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  if (limit.aborted) return { code: null, output: "", stopped: true };
  const child = startProcess(command, args, { ...options, signal: limit });
  const code = await child.exited;
  const stopped = limit.aborted;
  await child.stop();
  return { code, output: child.output(), stopped };
}
