import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { sha256 } from "../domain.ts";

const read = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8");

/** Меняется вместе с правилами грейдера. Результаты с разными значениями несравнимы. */
export const graderHash = sha256(["grade.ts", "replay.ts", "probe.ts"].map(read));

/** Входы в программу: разбор запроса и вывод. На решения агента они не влияют. */
const ADAPTERS = ["check.ts", "cli.ts", "main.ts", "server.ts"];

/** Отпечаток исходников агента без кода эвалов. Доступен и в образе, где нет Git. */
export const agentHash = sha256(
  readdirSync(new URL("..", import.meta.url))
    .filter((name) => name.endsWith(".ts") && !ADAPTERS.includes(name))
    .toSorted()
    .map((name) => [name, read(`../${name}`)]),
);

/** Коммит репозитория. Незафиксированные правки кода помечаются, без Git значение неизвестно. */
export function agentCommit(): string | null {
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: new URL("../..", import.meta.url),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  try {
    const changed = git("status", "--porcelain", "--", "src", "package-lock.json");
    return `${git("rev-parse", "HEAD")}${changed === "" ? "" : "-dirty"}`;
  } catch {
    return null;
  }
}
