import { defineConfig } from "vitest/config";

/** Source uses NodeNext `.js` import specifiers; help Vite resolve them to `.ts`. */
export default defineConfig({
  plugins: [
    {
      name: "js-to-ts-resolver",
      enforce: "pre",
      async resolveId(source, importer) {
        if (importer && source.startsWith(".") && source.endsWith(".js")) {
          const resolved = await this.resolve(source.slice(0, -3) + ".ts", importer, { skipSelf: true });
          if (resolved) return resolved;
        }
        return null;
      },
    },
  ],
  test: { environment: "node", include: ["test/**/*.test.ts"], pool: "forks" },
});
