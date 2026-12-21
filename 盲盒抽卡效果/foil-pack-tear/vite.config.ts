import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

function shellSpaFallback(): Plugin {
  const rewrite = (
    req: { url?: string },
    _res: unknown,
    next: () => void,
  ) => {
    const url = req.url?.split("?")[0] ?? "";
    if (
      url === "/shell" ||
      (url.startsWith("/shell/") && !/\.[a-zA-Z0-9]+$/.test(url))
    ) {
      req.url = "/shell/index.html";
    }
    next();
  };

  return {
    name: "shell-spa-fallback",
    configureServer(server) {
      server.middlewares.use(rewrite);
    },
    configurePreviewServer(server) {
      server.middlewares.use(rewrite);
    },
  };
}

export default defineConfig({
  plugins: [react(), shellSpaFallback()],
  server: {
    port: 5211,
    strictPort: true,
  },
});
