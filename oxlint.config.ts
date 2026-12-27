export default {
  plugins: ["typescript", "unicorn", "oxc", "import", "promise", "node"],
  categories: { correctness: "error" },
  ignorePatterns: ["node_modules/**", "var/**"],
};
