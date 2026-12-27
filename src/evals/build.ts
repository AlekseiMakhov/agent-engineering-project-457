import { APPLICATION, buildApplication, loadSources } from "./corpus.ts";

const built = await buildApplication(process.env.APP_REPOSITORY || undefined);
const { sources } = loadSources();
for (const [name, sha] of built) {
  const matches = sources[name]!.sha === sha;
  console.log(`${matches ? "совпал" : "НЕ СОВПАЛ"} ${sha} ${name}`);
  if (!matches) process.exitCode = 1;
}
console.log(`Версии приложения: ${APPLICATION}`);
