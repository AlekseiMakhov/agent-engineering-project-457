export type Secrets = { openaiKey?: string; modelKey?: string; githubToken?: string };

/** Забирает ключи из окружения, чтобы дочерние процессы и журнал их не увидели. */
export function takeSecrets(env: NodeJS.ProcessEnv = process.env): Secrets {
  const take = (name: string) => {
    const value = env[name]?.trim();
    delete env[name];
    return value || undefined;
  };
  return {
    openaiKey: take("OPENAI_API_KEY"),
    modelKey: take("MODEL_API_KEY"),
    githubToken: take("GITHUB_TOKEN"),
  };
}
