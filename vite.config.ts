import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  root: "web",
  base: "./",
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    proxy: { "/api": "http://127.0.0.1:3000" },
  },
  build: {
    outDir: "../dist/web",
    emptyOutDir: true,
    license: { fileName: "third-party-licenses.txt" },
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            { name: "react", test: /node_modules\/(?:react(?:-dom|-router(?:-dom)?)?|scheduler)\// },
            { name: "data", test: /node_modules\/(?:zod|@tanstack)\// },
            {
              name: "ui-runtime",
              test: /node_modules\/(?:@fluentui\/tokens|@griffel|tabster|@floating-ui)\//,
            },
          ],
        },
      },
    },
  },
});
