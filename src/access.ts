/** Какие пути приложения доступны модели. Проверка идёт по пути, ссылки проверяет Toolbox. */
export const APPLICATION_DIRECTORIES = ["src", "public", "tests"];
export const READABLE_FILES = ["README.md", "Makefile", "package.json", "tsconfig.json"];
const PROTECTED_FILES = ["src/telemetry.ts"];

function isInside(path: string): boolean {
  if (path.includes("\\") || path.includes("\0")) return false;
  const [directory, ...rest] = path.split("/");
  return (
    APPLICATION_DIRECTORIES.includes(directory ?? "") &&
    rest.length > 0 &&
    // Отсекает пустые сегменты, «.», «..», .git и .env.
    rest.every((part) => part !== "" && !part.startsWith(".") && part !== "node_modules")
  );
}

export function isReadable(path: string): boolean {
  return READABLE_FILES.includes(path) || isInside(path);
}

/** Телеметрия и тесты исходной версии защищены, иначе модель могла бы ослабить проверку. */
export function isWritable(path: string, baseTests: ReadonlySet<string>): boolean {
  // На macOS имена, отличающиеся регистром, указывают на один файл.
  const name = path.toLowerCase();
  return (
    isInside(path) &&
    !PROTECTED_FILES.includes(name) &&
    ![...baseTests].some((test) => test.toLowerCase() === name)
  );
}
