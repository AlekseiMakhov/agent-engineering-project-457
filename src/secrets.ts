export type Secrets = { modelKey?: string; modelBaseUrl?: string; githubToken?: string };

/** Забирает ключи из окружения, чтобы дочерние процессы и журнал их не увидели. */
export function takeSecrets(env: NodeJS.ProcessEnv = process.env): Secrets {
  const take = (name: string) => {
    const value = env[name]?.trim();
    delete env[name];
    return value || undefined;
  };
  return {
    modelKey: take("MODEL_API_KEY"),
    modelBaseUrl: take("MODEL_BASE_URL"),
    githubToken: take("GITHUB_TOKEN"),
  };
}
